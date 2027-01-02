import { createRequire } from "node:module";
import type { Board } from "./client.js";

const MINUTE = 60_000;
type Sql = ((text: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>) & {
  begin<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  end(): Promise<void>;
};
const postgres = createRequire(new URL("../../packages/db/package.json", import.meta.url))("postgres") as (url: string, options: object) => Sql;

export class Clock {
  private skippedMs = 0;
  private readonly firstSeen = new Map<string, number>();
  now() { return Date.now() + this.skippedMs; }
  skip(minutes: number) { this.skippedMs += minutes * MINUTE; }
  when(key: string, recordedAt: number) {
    if (!recordedAt) return recordedAt;
    const known = this.firstSeen.get(key);
    if (known !== undefined) return known;
    const at = recordedAt + this.skippedMs;
    this.firstSeen.set(key, at);
    return at;
  }
}

export class TimeMachine {
  private readonly sql: Sql;
  private sweeper: string | null = null;
  constructor(databaseUrl: string, private readonly board: Board) {
    if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(databaseUrl).hostname)) throw new Error("--database must point at the database of a local instance");
    this.sql = postgres(databaseUrl, { max: 2, onnotice: () => {} });
  }

  async pass(companyId: string, minutes: number) {
    const gap = `${minutes} minutes`, seconds = minutes * 60;
    await this.sql.begin(async sql => {
      await sql`update issues set created_at = created_at - ${gap}::interval, started_at = started_at - ${gap}::interval,
        completed_at = completed_at - ${gap}::interval where company_id = ${companyId}`;
      await sql`update issue_comments set created_at = created_at - ${gap}::interval, updated_at = updated_at - ${gap}::interval where company_id = ${companyId}`;
      await sql`update issue_comment_reactions set created_at = created_at - ${gap}::interval where company_id = ${companyId}`;
      await sql`update issue_documents set created_at = created_at - ${gap}::interval, updated_at = updated_at - ${gap}::interval where company_id = ${companyId}`;
      await sql`update documents set created_at = created_at - ${gap}::interval, updated_at = updated_at - ${gap}::interval where company_id = ${companyId}`;
      await sql`update issue_thread_interactions set created_at = created_at - ${gap}::interval, resolved_at = resolved_at - ${gap}::interval where company_id = ${companyId}`;
      await sql`update heartbeat_runs set created_at = created_at - ${gap}::interval where company_id = ${companyId}`;
      await sql`update heartbeat_run_events set created_at = created_at - ${gap}::interval
        where company_id = ${companyId} and event_type = 'chat_handoff.completed_read'`;
      await sql`update activity_log set created_at = created_at - ${gap}::interval where company_id = ${companyId}`;
      await sql`update chat_task_handoffs set created_at = created_at - ${gap}::interval where company_id = ${companyId}`;
      await sql`update chat_completion_deliveries set created_at = created_at - ${gap}::interval, next_attempt_at = next_attempt_at - ${gap}::interval,
        event_key = case when event_key ~ '^progress:[0-9.]+$' then 'progress:' || (substring(event_key from 10)::numeric - ${seconds}::numeric)::text else event_key end
        where company_id = ${companyId}`;
      await sql`update user_presence set last_active_at = last_active_at - ${gap}::interval where company_id = ${companyId}`;
    });
  }

  async backdate(taskId: string, days: number) {
    const gap = `${days} days`;
    await this.sql.begin(async sql => {
      await sql`update issues set created_at = created_at - ${gap}::interval, updated_at = updated_at - ${gap}::interval, started_at = started_at - ${gap}::interval,
        completed_at = completed_at - ${gap}::interval where id = ${taskId}`;
      await sql`update issue_comments set created_at = created_at - ${gap}::interval, updated_at = updated_at - ${gap}::interval where issue_id = ${taskId}`;
      await sql`update activity_log set created_at = created_at - ${gap}::interval where entity_id = ${taskId}`;
    });
  }

  async sweep() {
    this.sweeper ??= (await this.board.post("/companies", { name: `Clock ${Date.now().toString(36)}` })).id as string;
    await this.board.post(`/companies/${this.sweeper}/presence`);
    await this.sql`update user_presence set last_active_at = now() - interval '1 hour' where company_id = ${this.sweeper}`;
    await this.board.post(`/companies/${this.sweeper}/presence`);
  }

  close() { return this.sql.end(); }
}
