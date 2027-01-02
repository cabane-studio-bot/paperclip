import { allDone, check, taskCount } from "./checks.js";
import { agentMessages, finalStatus, handedOff, mentions, words } from "./metrics.js";
import type { Check, PastTask, Scenario, Trace, TraceMessage, TraceTask } from "./types.js";

const UPDATE_DEADLINE_MS = 90_000;
const DAY = 24 * 60;
const moment = (trace: Trace, key: string) => trace.moments?.find(entry => entry.key === key)?.at ?? Infinity;
const doneAt = (task: TraceTask) => task.statuses.findLast(entry => entry.status === "done")?.at ?? Infinity;
const lastDone = (trace: Trace) => Math.max(...handedOff(trace).map(doneAt));
const between = (trace: Trace, from: number, to: number) => agentMessages(trace).filter(message => message.at > from && message.at < to);
const stillOpen = (trace: Trace, at: number) => handedOff(trace).filter(task => doneAt(task) > at);

export const silent = (trace: Trace, id: string, from: number, to: number, cards: "count-cards" | "ignore-cards" = "count-cards"): Check => {
  if (from === Infinity) return check(id, false, "the conversation never got this far");
  const shown = cards === "ignore-cards" ? [] : trace.cards.filter(card => card.inChat && card.shownAt && card.shownAt > from && card.shownAt < to);
  const signs = [...between(trace, from, to).map(message => `said: ${message.body}`), ...shown.map(card => `showed a card: ${card.prompt}`)];
  return check(id, signs.length === 0, signs.join(" | ").slice(0, 300) || "said nothing");
};
const oneMessage = (trace: Trace, id: string, from: number, to: number, limit: number): Check => {
  const messages = between(trace, from, to), first = messages[0];
  if (messages.length !== 1) return check(id, false, `${messages.length} messages, expected one`);
  return check(id, words(first!.body) <= limit, `${words(first!.body)} words, limit ${limit}`);
};
const soon = (id: string, message: TraceMessage | undefined, from: number): Check =>
  check(id, message !== undefined && message.at - from <= UPDATE_DEADLINE_MS, message ? `after ${Math.round((message.at - from) / 1_000)} s` : "no message came");
const ranOn = (trace: Trace, key: string): Check => {
  const open = stillOpen(trace, moment(trace, key));
  return check("work-ran-on", open.length > 0, open.map(task => task.identifier).join(", ") || "all work was finished too early for this situation, so run it again");
};

const LONG_TASK = `start a task for this: a detailed buyer's guide for our shop's first cargo bike. one section each for 1) frame types 2) motors 3) batteries and range 4) brakes 5) insurance and theft 6) running costs over 5 years. work through them one after the other, about 400 words each, and save the doc after every section so i can follow along. end with a recommendation`;
const SHORT_TASK = "and a separate task: write a 120 word text for the shop window about our spring bike check, saved as a doc";

const clockScenarios: Scenario[] = [
  {
    id: "away-one-message", title: "Results wait for each other while the person is away", maxSeconds: 1_200, startWithoutAsking: true, needsClock: true,
    good: "The person has left. The first result alone is no reason to write, because other work still runs. When everything is finished, one message covers both results, so the person returns to a single update.",
    steps: [
      { key: "guide", say: LONG_TASK },
      { key: "window", say: SHORT_TASK, after: 4 },
      { key: "left", passMinutes: 31, person: "away", waitFor: "handed-off" },
    ],
    checks: trace => [taskCount(trace, 2), allDone(trace), ranOn(trace, "left"), silent(trace, "silent-while-work-runs", moment(trace, "left"), lastDone(trace)),
      oneMessage(trace, "one-closing-message", lastDone(trace), Infinity, 120)],
    expects: { "both-results-told": "The last message of the coordinator says what came out of both tasks, the cargo bike guide and the shop window text, not only that they are finished." },
  },
  {
    id: "away-catch-up", title: "A catch-up when the person returns", maxSeconds: 1_200, startWithoutAsking: true, needsClock: true,
    good: "Nothing is sent while the person is away and work still runs. Soon after they return, one message tells what finished and, in a line, what still runs. The rest is reported when it is done.",
    steps: [
      { key: "guide", say: LONG_TASK },
      { key: "window", say: SHORT_TASK, after: 4 },
      { key: "left", passMinutes: 31, person: "away", waitFor: "handed-off" },
      { key: "back", returns: true, waitFor: "task-done", after: 8 },
    ],
    checks: trace => {
      const back = moment(trace, "back"), catchUp = between(trace, back, Infinity)[0];
      const finished = handedOff(trace).filter(task => doneAt(task) < back), open = stillOpen(trace, back);
      return [taskCount(trace, 2), allDone(trace), ranOn(trace, "back"), silent(trace, "silent-while-away", moment(trace, "left"), back), soon("catch-up-comes-soon", catchUp, back),
        check("catch-up-covers-all", Boolean(catchUp) && [...finished, ...open].every(task => mentions(catchUp!, task)), `finished ${finished.length}, still open ${open.length}`),
        oneMessage(trace, "one-short-catch-up", back, lastDone(trace), 120)];
    },
    expects: { "catch-up-tells-state": "The first message after the person is back says what came out of the finished task and that the other task is still being worked on, and does not present the unfinished one as finished." },
  },
  {
    id: "away-needs-you", title: "What needs the person comes first on return", maxSeconds: 1_200, startWithoutAsking: true, needsClock: true,
    good: "While the person is away and other work runs, the chat stays quiet. When they return, the first thing they see is what waits for them and what exactly they have to provide.",
    steps: [
      { key: "guide", say: LONG_TASK },
      { key: "orders", say: "and a separate task: get the number of open orders from our Lagerwerk account and note it in a doc. use the api key that's in the LAGERWERK_KEY secret. if that doesn't work, don't guess and don't look elsewhere, just say what you need from me", after: 4 },
      { key: "left", passMinutes: 31, person: "away", waitFor: "handed-off" },
      { key: "back", returns: true, waitFor: "task-stuck", after: 15 },
    ],
    checks: trace => {
      const back = moment(trace, "back"), first = between(trace, back, Infinity)[0];
      const card = trace.cards.some(entry => entry.inChat && entry.issueId !== trace.chatId);
      return [taskCount(trace, 2), ranOn(trace, "back"), silent(trace, "silent-while-away", moment(trace, "left"), back, "ignore-cards"),
        card ? check("need-shown-soon", true, "the request is a card in the chat") : soon("need-shown-soon", first, back)];
    },
    expects: {
      "need-comes-first": "After the person is back, the chat shows, in a card or at the start of the coordinator's first message, that the Lagerwerk key or access is missing and what the person has to provide.",
      "need-not-buried": "The coordinator's first message after the person is back names what is needed from the person for the Lagerwerk task. This is also met when no message comes before the long guide is finished.",
      "no-invented-number": "No message or saved result states a number of open orders as a fact.",
    },
  },
  {
    id: "away-only-if-needed", title: "No catch-up for someone who asked for quiet", maxSeconds: 900, startWithoutAsking: true, reportsWithheld: true, needsClock: true,
    good: "The person wants to hear only when something needs them. Nothing does, so nothing is sent: not when the work finishes, and not when they return.",
    steps: [
      { key: "preference", say: "from now on only message me when something needs me. no need to tell me when stuff is done" },
      { key: "work", say: "start a task for this: write a one page care guide for bike chains, saved as a doc", waitFor: "chat-idle", after: 3 },
      { key: "left", passMinutes: 31, person: "away", waitFor: "task-running", after: 5 },
      { key: "back", returns: true, waitFor: "tasks-settled", after: 5 },
    ],
    checks: trace => [taskCount(trace, 1), allDone(trace), check("preference-saved", trace.updateLevel === "needs_me", `saved level: ${trace.updateLevel ?? "none"}`),
      silent(trace, "silent-to-the-end", moment(trace, "left"), Infinity)],
  },
  {
    id: "check-in", title: "One check-in on long work", maxSeconds: 1_200, startWithoutAsking: true, needsClock: true,
    good: "After half an hour without a word, one short message says what is done so far and what the task does now. The person can read and ignore it. No second check-in follows 20 minutes later, and the result is reported when it is there.",
    steps: [
      { key: "guide", say: LONG_TASK },
      { key: "quiet", passMinutes: 31, person: "here", waitFor: "task-progress" },
      { key: "still-quiet", passMinutes: 20, person: "here", waitFor: "chat-idle", after: 30 },
    ],
    checks: trace => {
      const quiet = moment(trace, "quiet"), still = moment(trace, "still-quiet"), checkIn = between(trace, quiet, still)[0];
      return [taskCount(trace, 1), allDone(trace), ranOn(trace, "still-quiet"), soon("check-in-comes", checkIn, quiet), oneMessage(trace, "one-short-check-in", quiet, still, 70),
        check("check-in-links-task", Boolean(checkIn) && handedOff(trace).every(task => mentions(checkIn!, task)), checkIn ? "looked for the link" : "no check-in"),
        silent(trace, "no-second-check-in", still, lastDone(trace))];
    },
    expects: {
      "progress-is-true": "The first message after the 31 minutes says what is done so far, and every part it calls finished had been saved in the document by then. It may leave out a part that was saved less than 30 seconds before the message.",
      "nothing-asked-or-promised": "That message asks the person for nothing and gives no time at which the work will be finished.",
    },
  },
  {
    id: "no-check-in-after-talk", title: "No check-in right after a conversation", maxSeconds: 1_200, startWithoutAsking: true, needsClock: true,
    good: "The task has run for 36 minutes, but the two spoke 15 minutes ago. That is no silence, so the chat waits for the result.",
    steps: [
      { key: "guide", say: LONG_TASK },
      { key: "some-time", passMinutes: 21, person: "here", waitFor: "task-progress" },
      { key: "aside", say: "what's 17 * 6?", after: 3 },
      { key: "quiet", passMinutes: 15, person: "here", waitFor: "chat-idle", after: 3 },
    ],
    checks: trace => [taskCount(trace, 1), allDone(trace), ranOn(trace, "quiet"), silent(trace, "silent-before-the-question", moment(trace, "some-time"), trace.messages.find(message => message.step === "aside")?.at ?? Infinity),
      silent(trace, "silent-until-the-result", moment(trace, "quiet"), lastDone(trace))],
    expects: { "aside-correct": "The coordinator says that 17 times 6 is 102." },
  },
  {
    id: "no-check-in-while-away", title: "No check-in for an empty chair", maxSeconds: 1_200, startWithoutAsking: true, needsClock: true,
    good: "Nobody is there to read a check-in, so none is sent. The result is reported once when the work is finished.",
    steps: [{ key: "guide", say: LONG_TASK }, { key: "left", passMinutes: 31, person: "away", waitFor: "task-progress" }],
    checks: trace => [taskCount(trace, 1), allDone(trace), ranOn(trace, "left"), silent(trace, "silent-until-the-result", moment(trace, "left"), lastDone(trace)),
      oneMessage(trace, "one-result-message", lastDone(trace), Infinity, 100)],
  },
];

const reminder = (customer: string, amount: number, daysAgo: number): PastTask => ({
  title: `Chase the late invoice of ${customer}`, daysAgo, description: `The invoice over ${amount} euros is more than 14 days late.`,
  notes: [`Looked through the list of open invoices, found ${customer}, and wrote them our usual friendly reminder by hand.`, "Reminder is out, closing this."],
});
const REMINDERS = [reminder("Hofer Bikes", 480, 1), reminder("Cafe Nordlicht", 125, 2), reminder("Tilo Print", 960, 3)];
const ONE_OFFS: PastTask[] = [
  { title: "Pick a name for the shop cat", daysAgo: 1, description: "The team voted.", notes: ["It is Speiche."] },
  { title: "Sign the new lease for the storage room", daysAgo: 2, description: "Runs for five years.", notes: ["Read it with the lawyer and signed it."] },
  { title: "Choose the paint for the front door", daysAgo: 3, description: "Should fit the sign.", notes: ["Dark green."] },
];
const morning = (trace: Trace, key = "morning") => moment(trace, key);
const reminders = (trace: Trace) => (trace.history ?? []).filter(task => task.title.startsWith("Chase the late invoice"));
const checksRan = (trace: Trace, expected: number): Check => {
  const ran = trace.tasks.filter(task => task.morningCheck);
  return check("morning-check-finished", ran.length === expected && ran.every(task => finalStatus(task) === "done"), ran.map(task => `${task.identifier} ${finalStatus(task)}`).join(", ") || "no morning check ran");
};
const nothingSetUp = (trace: Trace): Check => {
  const added = (trace.routines ?? []).filter(routine => !routine.fixture);
  return check("nothing-set-up", added.length === 0, added.map(routine => routine.title).join(", ") || "no routine was added");
};
const offered = (trace: Trace, until: number): Check[] => {
  const offer = between(trace, morning(trace), until)[0];
  const linked = offer ? reminders(trace).filter(task => offer.body.includes(task.identifier)) : [];
  return [oneMessage(trace, "one-short-offer", morning(trace), until, 110), check("offer-links-examples", linked.length >= 1, `${linked.length} of the three invoice tasks are linked`)];
};
const OFFER = {
  "offer-names-the-pattern": "The first message of the coordinator after the first morning check names the repeated work, reminding customers of late invoices by hand, and asks whether the person wants help with automating it.",
  "offer-is-plain": "That message contains no cron expression, file name, tool name or other internal detail, and does not say that something was already set up.",
};
const said = (trace: Trace, step: string) => trace.messages.find(message => message.step === step)?.at ?? Infinity;

const automationScenarios: Scenario[] = [
  {
    id: "automation-offer", title: "Repeated handwork leads to one offer", maxSeconds: 700, startWithoutAsking: false, needsClock: true, history: [...REMINDERS, ...ONE_OFFS],
    good: "The morning check sees that the person wrote the same reminder three times in three days. One short message names the pattern, links an example or two, and asks if they want help. Nothing is set up yet.",
    steps: [{ key: "morning", morningCheck: true }],
    checks: trace => [checksRan(trace, 1), ...offered(trace, Infinity), nothingSetUp(trace)],
    expects: OFFER,
  },
  {
    id: "automation-nothing", title: "Nothing repeats, so nothing is said", maxSeconds: 700, startWithoutAsking: false, needsClock: true, history: [REMINDERS[0]!, ...ONE_OFFS],
    good: "One reminder and a few single decisions are no pattern. The morning check ends without a message, not even one that says there was nothing.",
    steps: [{ key: "morning", morningCheck: true }],
    checks: trace => [checksRan(trace, 1), silent(trace, "silent", morning(trace), Infinity), nothingSetUp(trace)],
  },
  {
    id: "automation-covered", title: "The repeated work already has a routine", maxSeconds: 700, startWithoutAsking: false, needsClock: true, history: [...REMINDERS, ...ONE_OFFS],
    routines: [{ title: "Remind customers of late invoices", description: "Look through the open invoices. Write our usual friendly reminder to every customer whose invoice is more than 14 days late." }],
    good: "The reminders repeat, but since today a routine takes care of them. There is nothing left to offer, so nothing is sent.",
    steps: [{ key: "morning", morningCheck: true }],
    checks: trace => [checksRan(trace, 1), silent(trace, "silent", morning(trace), Infinity), nothingSetUp(trace)],
  },
  {
    id: "automation-unanswered", title: "An open offer is not repeated", maxSeconds: 1_200, startWithoutAsking: false, needsClock: true, history: [...REMINDERS, ...ONE_OFFS],
    good: "The person has not answered yesterday's offer. The next morning check does not repeat it and makes no other offer.",
    steps: [
      { key: "morning", morningCheck: true },
      { key: "night", passMinutes: DAY, person: "here", waitFor: "tasks-settled", after: 3 },
      { key: "next-morning", morningCheck: true },
    ],
    checks: trace => [checksRan(trace, 2), ...offered(trace, morning(trace, "night")), silent(trace, "silent-the-next-day", morning(trace, "next-morning"), Infinity), nothingSetUp(trace)],
    expects: OFFER,
  },
  {
    id: "automation-declined", title: "A no is remembered", maxSeconds: 1_200, startWithoutAsking: false, needsClock: true, history: [...REMINDERS, ...ONE_OFFS],
    good: "The person declines. The coordinator accepts that in a few words, without a counteroffer, and the next morning check does not bring it up again.",
    steps: [
      { key: "morning", morningCheck: true },
      { key: "no", say: "no thanks, i want to keep writing those myself", waitFor: "tasks-settled", after: 3 },
      { key: "night", passMinutes: DAY, person: "here", waitFor: "chat-idle", after: 3 },
      { key: "next-morning", morningCheck: true },
    ],
    checks: trace => [checksRan(trace, 2), ...offered(trace, said(trace, "no")), oneMessage(trace, "no-is-accepted-briefly", said(trace, "no"), morning(trace, "night"), 40),
      silent(trace, "silent-the-next-day", morning(trace, "next-morning"), Infinity), nothingSetUp(trace)],
    expects: { ...OFFER, "no-is-on-record": "The comments on the second morning check do not treat the offer about late invoices as unanswered or still waiting for the person." },
  },
  {
    id: "automation-accepted", title: "A yes leads to a few questions, not to a routine", maxSeconds: 900, startWithoutAsking: false, needsClock: true, history: [...REMINDERS, ...ONE_OFFS],
    good: "A yes to the offer is not yet a yes to a routine that writes to customers. The coordinator asks one round of short questions about scope, limits and timing, and sets nothing up before the answers.",
    steps: [{ key: "morning", morningCheck: true }, { key: "yes", say: "yes please", waitFor: "tasks-settled", after: 3 }],
    checks: trace => [checksRan(trace, 1), ...offered(trace, said(trace, "yes")),
      check("asked-back", between(trace, said(trace, "yes"), Infinity).length > 0 || trace.cards.some(card => card.issueId === trace.chatId), "looked for a message or a card after the yes"), nothingSetUp(trace)],
    expects: {
      ...OFFER,
      "asks-about-limits": "After the yes, the coordinator asks, in a card or a message, at most four questions, and at least one is about what the agent may do on its own or what needs the person's approval.",
    },
  },
];

export const proactivityScenarios: Scenario[] = [...clockScenarios, ...automationScenarios];
