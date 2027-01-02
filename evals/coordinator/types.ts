export type Actor = "person" | "agent";
export interface TraceMessage {
  id: string;
  at: number;
  actor: Actor;
  body: string;
  step: string | null;
  runId: string | null;
  replyTo: string[];
  steeredIntoRunId?: string | null;
  reactions: { emoji: string; actor: Actor; at: number }[];
}
export interface TraceTask {
  id: string;
  identifier: string;
  title: string;
  description: string;
  createdAt: number;
  createdByRunId: string | null;
  parentId: string | null;
  sourceMessageId?: string | null;
  handedOff: boolean;
  morningCheck?: boolean;
  statuses: { status: string; at: number }[];
  groups: { group: string; at: number }[];
  documents: { key: string; title: string; body: string; updatedAt?: number; versions?: { at: number; body: string }[] }[];
  comments: { actor: Actor; body: string; at: number; runId?: string | null }[];
}
export interface TraceCard {
  id: string;
  issueId: string;
  kind: string;
  status: string;
  at: number;
  prompt: string;
  sourceMessageIds?: string[];
  inChat: boolean;
  shownAt?: number | null;
  answer?: { text: string; at: number };
}
export interface TraceRun {
  id: string;
  issueId: string | null;
  reason: string | null;
  wokenByMessageIds?: string[];
  startedAt: number | null;
  finishedAt: number | null;
  status: string;
}
export interface Moment {
  key: string;
  at: number;
  kind: "passed" | "returned" | "morning-check";
  minutes?: number;
  person?: "here" | "away";
}
export interface Trace {
  scenario: string;
  label: string;
  agent: string;
  startedAt: number;
  endedAt: number;
  timedOut: boolean;
  chatId: string;
  chatDocuments?: TraceTask["documents"];
  messages: TraceMessage[];
  tasks: TraceTask[];
  cards: TraceCard[];
  runs: TraceRun[];
  updateLevel: string | null;
  projects: { id: string; name: string; status: string }[];
  moments?: Moment[];
  history?: { id: string; identifier: string; title: string; daysAgo: number }[];
  routines?: { id: string; title: string; status: string; fixture: boolean }[];
}
export interface Check {
  id: string;
  passed: boolean;
  detail: string;
}
export type WaitFor = "reply" | "task-created" | "task-running" | "task-progress" | "task-done" | "task-stuck" | "tasks-settled" | "chat-idle" | "handed-off" | "task-question";
interface Timing { key: string; waitFor?: WaitFor; after?: number }
export interface SayStep extends Timing {
  say: string;
  answersTaskQuestion?: boolean;
  replyTo?: string;
  replyToAnswerOf?: string;
  file?: { name: string; text: string };
  restartFirst?: boolean;
}
export interface PassStep extends Timing { passMinutes: number; person: "here" | "away" }
export interface ReturnStep extends Timing { returns: true }
export interface MorningCheckStep extends Timing { morningCheck: true }
export type Step = SayStep | PassStep | ReturnStep | MorningCheckStep;
export interface PastTask { title: string; description: string; notes: string[]; daysAgo: number }
export interface Scenario {
  id: string;
  title: string;
  good: string;
  projects?: { name: string; description: string }[];
  steps: Step[];
  task?: { title: string; description: string };
  taskFirst?: boolean;
  maxSeconds: number;
  startWithoutAsking: boolean;
  reportsWithheld?: boolean;
  needsRestart?: boolean;
  needsClock?: boolean;
  history?: PastTask[];
  routines?: { title: string; description: string }[];
  checks: (trace: Trace) => Check[];
  expects?: Record<string, string>;
}
