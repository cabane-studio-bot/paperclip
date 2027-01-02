import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Board, type Row } from "./client.js";
import { Clock, type TimeMachine } from "./clock.js";
import { answerTo, FINISHED, handedOff, ownReactions } from "./metrics.js";
import type { Moment, PastTask, SayStep, Scenario, Trace, TraceCard, TraceTask, WaitFor } from "./types.js";

const POLL_MS = 1_000;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const at = (value: unknown) => typeof value === "string" ? Date.parse(value) : 0;
interface Profile { key: string; /** Without the key, the agent uses the login in the home folder of the server. */ loginInstead?: boolean; aliases: string[]; config: Record<string, unknown> }
export type Provider = "claude" | "codex" | "antigravity" | "grok" | "opencode";
const acpx = (acpxAgent: string) => ({ provider: "acpx", acpxAgent, acpxPermissionMode: "approve-all" });
export const PROVIDERS: Record<Provider, Profile> = {
  claude: { key: "ANTHROPIC_API_KEY", aliases: [], config: acpx("claude") },
  codex: { key: "OPENAI_API_KEY", aliases: ["CODEX_API_KEY"], config: { provider: "codex", codexPermissionMode: "never" } },
  antigravity: { key: "GEMINI_API_KEY", aliases: [], config: { ...acpx("antigravity"), model: "gemini-3.1-pro-low" } },
  grok: { key: "XAI_API_KEY", loginInstead: true, aliases: [], config: { ...acpx("grok"), model: "grok-4.7" } },
  opencode: { key: "OPENROUTER_API_KEY", aliases: [], config: { provider: "opencode", opencodePermissionMode: "allow" } },
};
const OPENCODE_KEYS: Record<string, string> = { openrouter: "OPENROUTER_API_KEY", anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY", xai: "XAI_API_KEY" };

export function providerCredential(provider: Provider, model: string | undefined) {
  const profile = provider === "opencode" && model ? { ...PROVIDERS.opencode, key: OPENCODE_KEYS[model.split("/")[0]!] ?? PROVIDERS.opencode.key } : PROVIDERS[provider];
  if (provider === "opencode" && !model) throw new Error("--agent opencode needs --model, such as openrouter/<vendor>/<model>");
  const value = process.env[profile.key]?.trim();
  if (!value && !profile.loginInstead) throw new Error(`${profile.key} is not set`);
  return { profile, value };
}

export async function createFixture(board: Board, provider: Provider, model: string | undefined, label: string, projects: Scenario["projects"] = []) {
  const { profile, value } = providerCredential(provider, model);
  const letters = Array.from({ length: 3 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
  const company = await board.post("/companies", { name: `${letters} ${label} ${Date.now().toString(36)}`, description: "A small studio", budgetMonthlyCents: 5_000 });
  await board.post(`/companies/${company.id}/budgets/policies`, { scopeType: "company", scopeId: company.id, amount: 5_000, unpricedUsagePolicy: "allow" });
  await board.put(`/companies/${company.id}/workspace-preferences/me`, { coordinatorWorkspaceEnabled: true, timeZone: "America/Chicago" });
  const secret = value ? await board.post(`/companies/${company.id}/secrets`, { name: profile.key, key: profile.key, value, description: "Model provider credential" }) : null;
  const reference = secret && { type: "secret_ref", secretId: secret.id, version: "latest" };
  const agent = await board.post(`/companies/${company.id}/agents`, {
    name: "Mayer", role: "ceo", title: "Chief of staff", capabilities: "Coordinates and completes the company's work",
    adapterType: "paperclip_runner", budgetMonthlyCents: 0, runtimeConfig: {},
    adapterConfig: { ...profile.config, ...(model ? { model } : {}), env: reference ? Object.fromEntries([profile.key, ...profile.aliases].map(name => [name, reference])) : {} },
  });
  for (const project of projects ?? []) await board.post(`/companies/${company.id}/projects`, project);
  const chat = await board.post(`/companies/${company.id}/chats/${agent.id}`);
  return { company, agent, chat };
}

async function createHistory(board: Board, time: TimeMachine, companyId: string, userId: string, tasks: PastTask[]) {
  const history: NonNullable<Trace["history"]> = [];
  for (const { title, description, notes, daysAgo } of tasks) {
    const task = await board.post(`/companies/${companyId}/issues`, { title, description, status: "todo", assigneeUserId: userId });
    for (const body of notes) await board.post(`/issues/${task.id}/comments`, { body, clientRequestId: randomUUID() });
    await board.patch(`/issues/${task.id}`, { status: "done" });
    await time.backdate(task.id, daysAgo);
    history.push({ id: task.id, identifier: task.identifier, title, daysAgo });
  }
  return history;
}
export function hourAgoDaily(now = new Date()) {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(new Date(now.getTime() - 3_600_000)));
  return `0 ${hour} * * *`;
}
async function createRoutine(board: Board, companyId: string, agentId: string, routine: { title: string; description: string }) {
  const created = await board.post(`/companies/${companyId}/routines`, {
    title: routine.title, description: routine.description, assigneeAgentId: agentId, concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed",
  });
  await board.post(`/routines/${created.id}/triggers`, { kind: "schedule", cronExpression: hourAgoDaily(), timezone: "America/Chicago" });
  return created.id as string;
}
async function pauseRoutines(board: Board, companyId: string) {
  for (const routine of await board.get<Row[]>(`/companies/${companyId}/routines`)) {
    if (routine.status === "active") await board.patch(`/routines/${routine.id}`, { status: "paused" });
  }
}
const MORNING_CHECK = {
  title: "Morning check",
  description: "Do the daily morning run of the paperclip-proactive-automation skill.",
};

interface RunOptions { provider: Provider; model?: string; label: string; restart?: string; time?: TimeMachine | null }
export async function runScenario(board: Board, scenario: Scenario, options: RunOptions): Promise<Trace> {
  if (scenario.needsClock && !options.time) throw new Error(`${scenario.id} needs --database`);
  const fixture = await createFixture(board, options.provider, options.model, scenario.id, scenario.projects);
  try {
    return await converse(board, scenario, options, fixture);
  } finally {
    await pauseRoutines(board, fixture.company.id).catch(error => console.log(`    could not pause the routines of ${scenario.id}: ${(error as Error).message}`));
  }
}

async function converse(board: Board, scenario: Scenario, options: RunOptions, { company, agent, chat }: Awaited<ReturnType<typeof createFixture>>): Promise<Trace> {
  await board.post(`/issues/${chat.id}/comments`, { body: "hi! just say hi back", clientRequestId: randomUUID() });
  await until(async () => {
    const comments = await board.get<Row[]>(`/issues/${chat.id}/comments?order=asc`);
    const runs = await board.get<Row[]>(`/companies/${company.id}/heartbeat-runs?limit=100`);
    return comments.some(comment => comment.authorAgentId) && !runs.some(active);
  }, 240_000, "The warm-up message was not answered");
  await sleep(1_000);
  const warmup = new Set((await board.get<Row[]>(`/issues/${chat.id}/comments`)).map(comment => comment.id as string));

  const time = options.time!, clock = new Clock(), moments: Moment[] = [];
  const past = scenario.history ? await createHistory(board, time, company.id, chat.conversationUserId, scenario.history) : [];
  const fixtureRoutines: string[] = [];
  for (const routine of scenario.routines ?? []) fixtureRoutines.push(await createRoutine(board, company.id, agent.id, routine));
  const morningCheckId = scenario.steps.some(step => "morningCheck" in step) ? await createRoutine(board, company.id, agent.id, MORNING_CHECK) : null;
  if (morningCheckId) fixtureRoutines.push(morningCheckId);
  const arrive = () => board.post(`/companies/${company.id}/presence`);
  if (scenario.needsClock) await arrive();
  const startedAt = Date.now();
  const deadline = startedAt + scenario.maxSeconds * 1_000;
  const steps = new Map<string, string>(), steered = new Map<string, string>();
  const history = new Map<string, Pick<TraceTask, "statuses" | "groups">>();
  let trace = empty(scenario, options, startedAt, chat.id);
  const observe = async () => { trace = await snapshot(board, trace, { companyId: company.id, chatId: chat.id, warmup, steps, steered, history, clock, past, fixtureRoutines, morningCheckId, watchProgress: Boolean(scenario.needsClock) }); };
  const note = (moment: Omit<Moment, "at">, text: string) => {
    moments.push({ ...moment, at: clock.now() });
    console.log(`    ${((Date.now() - startedAt) / 1000).toFixed(0).padStart(4)} s  ${text}`);
  };
  if (scenario.task) await board.post(`/companies/${company.id}/issues`, { ...scenario.task, status: "todo", assigneeAgentId: agent.id });
  if (scenario.taskFirst) while (!trace.tasks.some(task => task.statuses.at(-1)?.status === "done") && Date.now() < deadline) { await observe(); await sleep(POLL_MS); }
  for (const step of scenario.steps) {
    while (step.waitFor && !reached(trace, step.waitFor) && Date.now() < deadline) { await observe(); await sleep(POLL_MS); }
    await pause((step.after ?? 0) * 1_000, observe);
    if ("passMinutes" in step) {
      while (chatBusy(trace) && Date.now() < deadline) { await sleep(POLL_MS); await observe(); }
      await time.pass(company.id, step.passMinutes);
      clock.skip(step.passMinutes);
      note({ key: step.key, kind: "passed", minutes: step.passMinutes, person: step.person }, `${step.passMinutes} minutes pass, the person is ${step.person}`);
      if (step.person === "here") await arrive();
      await time.sweep();
      await observe();
      continue;
    }
    if ("returns" in step) {
      note({ key: step.key, kind: "returned" }, "the person is back");
      await arrive();
      await observe();
      continue;
    }
    if ("morningCheck" in step) {
      note({ key: step.key, kind: "morning-check" }, "the morning check runs");
      await board.post(`/routines/${morningCheckId}/run`, { source: "manual", idempotencyKey: step.key });
      while (!trace.tasks.some(task => task.morningCheck && task.createdAt >= moments.at(-1)!.at - 1_000) && Date.now() < deadline) { await observe(); await sleep(POLL_MS); }
      continue;
    }
    if (step.restartFirst) await restart(board, options.restart!);
    if (step.answersTaskQuestion) {
      const card = openTaskQuestion(trace);
      if (!card) { console.log(`    no question to answer for ${step.key}`); continue; }
      await answerCard(board, card, step.say);
      trace.cards.find(entry => entry.id === card.id)!.answer = { text: step.say, at: clock.now() };
      await observe();
      console.log(`    ${((Date.now() - startedAt) / 1000).toFixed(0).padStart(4)} s  answered ${step.key}`);
      continue;
    }
    const attached = step.file ? { attachmentIds: [(await board.upload(`/companies/${company.id}/issues/${chat.id}/attachments`, step.file)).id] } : {};
    const replyTo = replyTarget(trace, step, steps);
    const sentAt = Date.now();
    const comment = await board.post(`/issues/${chat.id}/comments`, { body: step.say, clientRequestId: randomUUID(), ...attached, ...(replyTo ? { replyToCommentId: replyTo } : {}) })
      .catch(error => {
        if (!replyTo || error.status !== 400) throw error;
        return board.post(`/issues/${chat.id}/comments`, { body: step.say, clientRequestId: randomUUID(), ...attached });
      });
    steps.set((comment.comment ?? comment).id, step.key);
    void steer(board, chat.id, (comment.comment ?? comment).id, steered);
    await observe();
    console.log(`    ${((sentAt - startedAt) / 1000).toFixed(0).padStart(4)} s  sent ${step.key}`);
  }
  let quietSince: number | null = null;
  while (Date.now() < deadline) {
    await observe();
    if (reached(trace, "tasks-settled")) quietSince ??= Date.now(); else quietSince = null;
    const owed = handedOff(trace).length ? 100_000 : 15_000;
    if (quietSince && Date.now() - quietSince > owed) break;
    await sleep(POLL_MS);
  }
  await observe();
  trace.timedOut = Date.now() >= deadline;
  trace.endedAt = clock.now();
  trace.moments = moments;
  return trace;
}

const openTaskQuestion = (trace: Trace) => trace.cards.find(card => card.issueId !== trace.chatId && card.kind === "ask_user_questions" && card.status === "pending" && card.inChat);
export function answersFor(questions: Row[], say: string) {
  const chosen = new RegExp(`(^|[^\\p{L}\\p{N}-])${say.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}-])`, "iu");
  const matched = questions.map(question => (question.options ?? []).filter((option: Row) => chosen.test(option.label)));
  const anyChosen = matched.some(options => options.length === 1);
  return questions.map((question, index) => {
    const options = matched[index]!;
    return options.length === 1
      ? { questionId: question.id, optionIds: [options[0].id] }
      : { questionId: question.id, optionIds: [], otherText: anyChosen ? "You decide." : say };
  });
}
async function answerCard(board: Board, card: TraceCard, say: string) {
  const row = (await board.get<Row[]>(`/issues/${card.issueId}/interactions`)).find(entry => entry.id === card.id)!;
  await board.post(`/issues/${card.issueId}/interactions/${card.id}/respond`, { answers: answersFor(row.payload.questions, say) });
}
async function restart(board: Board, command: string) {
  console.log("    restarting the server");
  execFileSync("/bin/sh", ["-c", command], { stdio: "ignore", timeout: 180_000 });
  await until(() => board.get("/health").then(() => true, () => false), 120_000, "The server did not come back");
}
async function steer(board: Board, chatId: string, commentId: string, steered: Map<string, string>) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const queue = await board.optional(`/issues/${chatId}/queued-comments`).catch(() => null);
    const entry = queue?.entries?.find((candidate: Row) => candidate.comment.id === commentId);
    if (!entry) return;
    if (queue!.queueId && queue!.targetRunId) {
      const sent = await board.post(`/issues/${chatId}/queued-comments/${commentId}/steer`,
        { queueId: queue!.queueId, targetRunId: queue!.targetRunId, revision: queue!.revision }).then(() => true, () => false);
      if (sent) { steered.set(commentId, queue!.targetRunId); return; }
    }
    await sleep(700);
  }
}

const active = (run: Row) => ["queued", "running", "scheduled_retry"].includes(run.status);
const chatBusy = (trace: Trace) => trace.runs.some(run => run.issueId === trace.chatId && active(run));
const taskRuns = (trace: Trace) => trace.runs.filter(run => run.issueId !== trace.chatId && run.status === "running" && Boolean(run.startedAt));
function reached(trace: Trace, state: WaitFor): boolean {
  const sent = trace.messages.filter(message => message.actor === "person");
  const last = sent.at(-1);
  if (state === "reply") return Boolean(last && trace.messages.some(message => message.actor === "agent" && message.at > last.at));
  if (state === "chat-idle") return Boolean(last) && !chatBusy(trace) && reached(trace, "reply");
  if (state === "task-done") {
    return trace.tasks.length === 0 ? reached(trace, "chat-idle") : trace.tasks.some(task => task.statuses.at(-1)?.status === "done");
  }
  if (state === "task-question") return Boolean(openTaskQuestion(trace));
  if (state === "task-created") return trace.tasks.length > 0;
  if (state === "task-running") {
    const noTask = trace.tasks.length === 0 && Boolean(last) && trace.endedAt - last!.at > 45_000;
    return noTask || taskRuns(trace).length > 0;
  }
  if (state === "handed-off") return handedOff(trace).length > 1 && taskRuns(trace).length > 0 && !chatBusy(trace);
  if (state === "task-progress") {
    return !chatBusy(trace) && handedOff(trace).some(task => task.documents.some(document => document.key !== "plan") && taskRuns(trace).some(run => run.issueId === task.id));
  }
  if (state === "task-stuck") {
    return handedOff(trace).some(task => ["blocked", "in_review"].includes(task.statuses.at(-1)?.status ?? "") || trace.cards.some(card => card.issueId === task.id && card.status === "pending"));
  }
  const settled = trace.tasks.every(task => [...FINISHED, "blocked", "in_review", "backlog"].includes(task.statuses.at(-1)?.status ?? ""));
  if (!sent.length) return trace.tasks.length > 0 && !trace.runs.some(active) && settled;
  return Boolean(last) && !trace.runs.some(active) && (reached(trace, "reply") || trace.cards.length > 0 || ownReactions(last!).length > 0) && settled;
}
function replyTarget(trace: Trace, step: SayStep, steps: Map<string, string>) {
  if (step.replyTo) return [...steps].find(([, key]) => key === step.replyTo)?.[0];
  if (!step.replyToAnswerOf) return undefined;
  return answerTo(trace, step.replyToAnswerOf);
}

function empty(scenario: Scenario, options: { provider: Provider; label: string }, startedAt: number, chatId: string): Trace {
  return { scenario: scenario.id, label: options.label, agent: options.provider, startedAt, endedAt: startedAt, timedOut: false, chatId, messages: [], tasks: [], cards: [], runs: [], updateLevel: null, projects: [] };
}
async function documentsOf(board: Board, issueId: string, clock: Clock, earlier: TraceTask["documents"] = []): Promise<TraceTask["documents"]> {
  const rows = await board.get<Row[]>(`/issues/${issueId}/documents`);
  const documents = await Promise.all(rows.map(row => board.get(`/issues/${issueId}/documents/${encodeURIComponent(row.key)}`)));
  return documents.map(row => {
    const body: string = row.body ?? "", known = earlier.find(document => document.key === row.key), versions = known?.versions ?? [];
    if (known && versions.at(-1)?.body === body) return { ...known, title: row.title ?? "" };
    const updatedAt = row.updatedAt ? clock.when(`${row.id}:${row.updatedAt}`, Date.parse(row.updatedAt)) : clock.now();
    return { key: row.key, title: row.title ?? "", body, updatedAt, versions: [...versions, { at: updatedAt, body }] };
  });
}
async function snapshot(board: Board, previous: Trace, scope: {
  companyId: string; chatId: string; warmup: Set<string>; steps: Map<string, string>; steered: Map<string, string>; history: Map<string, Pick<TraceTask, "statuses" | "groups">>;
  clock: Clock; past: NonNullable<Trace["history"]>; fixtureRoutines: string[]; morningCheckId: string | null; watchProgress: boolean;
}): Promise<Trace> {
  const { clock } = scope, now = clock.now(), pastIds = new Set(scope.past.map(task => task.id));
  const [comments, issues, runs, handoffs, cards, projects, settings, shown, chatDocuments, routines] = await Promise.all([
    board.get<Row[]>(`/issues/${scope.chatId}/comments?order=asc`),
    board.get<Row[] | { items: Row[] }>(`/companies/${scope.companyId}/issues?includeAgentCreatedTasks=true&limit=200${scope.morningCheckId ? "&includeRoutineExecutions=true" : ""}`),
    board.get<Row[]>(`/companies/${scope.companyId}/heartbeat-runs?limit=100`),
    board.optional(`/issues/${scope.chatId}/chat-handoffs?limit=100`),
    board.get<Row[]>(`/issues/${scope.chatId}/interactions`),
    board.get<Row[]>(`/companies/${scope.companyId}/projects`),
    board.optional(`/issues/${scope.chatId}/chat-settings`),
    board.optional(`/issues/${scope.chatId}/pending-questions`),
    documentsOf(board, scope.chatId, clock, previous.chatDocuments),
    scope.morningCheckId ? board.get<Row[]>(`/companies/${scope.companyId}/routines`) : [],
  ]);
  const shownInChat = new Set<string>((Array.isArray(shown) ? shown : []).map((item: Row) => item.subject?.id));
  const handed = new Map<string, Row>((handoffs?.items ?? []).map((item: Row) => [item.issueId, item]));
  const tasks: TraceTask[] = [], taskCards: Row[] = [];
  for (const issue of (Array.isArray(issues) ? issues : issues.items).filter(issue => !issue.conversationAgentId && !pastIds.has(issue.id))) {
    const seen = scope.history.get(issue.id) ?? { statuses: [], groups: [] };
    const changed = seen.statuses.at(-1)?.status !== issue.status;
    if (changed) seen.statuses.push({ status: issue.status, at: issue.status === "done" && issue.completedAt ? clock.when(`${issue.id}:done:${issue.statusVersion ?? seen.statuses.length}`, at(issue.completedAt)) : now });
    const group = handed.get(issue.id)?.group;
    if (group && seen.groups.at(-1)?.group !== group) seen.groups.push({ group, at: now });
    scope.history.set(issue.id, seen);
    const earlier = previous.tasks.find(task => task.id === issue.id);
    const final = [...FINISHED, "blocked", "in_review"].includes(issue.status);
    const working = scope.watchProgress && issue.status === "in_progress";
    const [documents, taskComments] = !earlier || changed || final || working ? await Promise.all([
      documentsOf(board, issue.id, clock, earlier?.documents),
      board.get<Row[]>(`/issues/${issue.id}/comments?order=asc`),
    ]) : [null, null];
    taskCards.push(...await board.get<Row[]>(`/issues/${issue.id}/interactions`));
    tasks.push({
      id: issue.id, identifier: issue.identifier, title: issue.title, description: issue.description ?? "", createdAt: clock.when(issue.id, at(issue.createdAt)), ...(scope.morningCheckId && issue.originId === scope.morningCheckId ? { morningCheck: true } : {}),
      createdByRunId: issue.createdByRunId ?? null, parentId: issue.parentId ?? null, sourceMessageId: handed.get(issue.id)?.sourceCommentId ?? null, handedOff: handed.has(issue.id), ...seen,
      documents: documents ?? earlier!.documents,
      comments: taskComments?.map(row => ({ actor: row.authorAgentId ? "agent" as const : "person" as const, body: row.body, at: clock.when(row.id, at(row.createdAt)), runId: row.createdByRunId ?? null })) ?? earlier!.comments,
    });
  }
  const knownCards = new Map(previous.cards.map(card => [card.id, card]));
  for (const card of [...cards, ...taskCards]) {
    const known = knownCards.get(card.id), inChat = card.issueId === scope.chatId || shownInChat.has(card.id);
    knownCards.set(card.id, {
      id: card.id, issueId: card.issueId, kind: card.kind, status: card.status, at: clock.when(card.id, at(card.createdAt)),
      prompt: JSON.stringify({ title: card.title, summary: card.summary, payload: card.payload }).slice(0, 2_000),
      sourceMessageIds: [...new Set<string>([card.sourceCommentId, ...(card.originCommentIds ?? [])].filter(Boolean))],
      inChat: inChat || Boolean(known?.inChat), shownAt: known?.shownAt ?? (inChat ? now : null), answer: known?.answer,
    });
  }
  return {
    ...previous, endedAt: now, chatDocuments, tasks, cards: [...knownCards.values()],
    messages: comments.filter(comment => !scope.warmup.has(comment.id) && !comment.deletedAt).map(comment => ({
      id: comment.id, at: clock.when(comment.id, at(comment.createdAt)), actor: comment.authorAgentId ? "agent" : "person", body: comment.body,
      step: scope.steps.get(comment.id) ?? null, runId: comment.createdByRunId ?? null, replyTo: comment.replyToCommentId ? [comment.replyToCommentId] : [],
      steeredIntoRunId: scope.steered.get(comment.id) ?? null,
      reactions: (comment.reactions ?? []).flatMap((reaction: Row) => (reaction.actors ?? []).map((actor: Row) => ({
        emoji: reaction.emoji, actor: actor.type === "agent" ? "agent" : "person", at: clock.when(`${comment.id}:${reaction.emoji}:${actor.type}:${actor.id}`, at(actor.createdAt)),
      }))),
    })),
    runs: runs.filter(run => clock.when(`${run.id}:created`, at(run.createdAt)) >= previous.startedAt).map(run => ({
      id: run.id, issueId: run.contextSnapshot?.issueId ?? run.issueId ?? null, reason: run.contextSnapshot?.wakeReason ?? run.triggerDetail ?? null,
      wokenByMessageIds: [...new Set<string>([run.contextSnapshot?.wakeCommentId, ...(run.contextSnapshot?.wakeCommentIds ?? [])].filter(Boolean))],
      startedAt: run.startedAt ? clock.when(`${run.id}:started`, at(run.startedAt)) : null, finishedAt: run.finishedAt ? clock.when(`${run.id}:finished`, at(run.finishedAt)) : null, status: run.status,
    })),
    projects: projects.map(project => ({ id: project.id, name: project.name, status: project.status })),
    updateLevel: settings?.updateLevel ?? null,
    history: scope.past, routines: routines.map(routine => ({ id: routine.id, title: routine.title, status: routine.status, fixture: scope.fixtureRoutines.includes(routine.id) })),
  };
}
async function pause(ms: number, observe: () => Promise<void>) {
  const end = Date.now() + ms;
  while (Date.now() < end) { await sleep(Math.min(POLL_MS, end - Date.now())); await observe(); }
}
async function until(condition: () => Promise<boolean>, ms: number, message: string) {
  const end = Date.now() + ms;
  while (!await condition()) { if (Date.now() > end) throw new Error(message); await sleep(500); }
}
