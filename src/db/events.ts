/** task_events: append-only audit log (CLAUDE.md 4.2). */
import { eventRowToEvent, type EventAction, type Task, type TaskEvent, type TaskEventRow } from "./schema";

export type EventChanges = Record<string, [unknown, unknown]>;

export interface NewEvent {
  taskId: string;
  at: string;
  actor: string;
  action: EventAction;
  changes: EventChanges;
}

/**
 * Prepared INSERT for a db.batch. With `onlyIfVersion`, the row is written only if the task
 * currently has that version. Put it BEFORE the conditional UPDATE (`WHERE version = ?` with the
 * same value) in the batch: both statements then see the same state inside the batch's
 * transaction, so the event exists exactly when the update applies.
 */
export function insertEventStatement(db: D1Database, ev: NewEvent, onlyIfVersion?: number): D1PreparedStatement {
  const changes = JSON.stringify(ev.changes);
  if (onlyIfVersion === undefined) {
    return db
      .prepare("INSERT INTO task_events (task_id, at, actor, action, changes) VALUES (?, ?, ?, ?, ?)")
      .bind(ev.taskId, ev.at, ev.actor, ev.action, changes);
  }
  return db
    .prepare(
      "INSERT INTO task_events (task_id, at, actor, action, changes) " +
        "SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ? AND version = ?)",
    )
    .bind(ev.taskId, ev.at, ev.actor, ev.action, changes, ev.taskId, onlyIfVersion);
}

/** Newest first. */
export async function listEvents(db: D1Database, taskId: string, limit = 10): Promise<TaskEvent[]> {
  const n = Math.max(1, Math.min(Math.trunc(limit) || 10, 1000));
  const res = await db
    .prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?")
    .bind(taskId, n)
    .all<TaskEventRow>();
  return res.results.map(eventRowToEvent);
}

/** Fields compared by diffTasks: everything except bookkeeping (id, seq, timestamps, version). */
export const DIFFED_FIELDS = [
  "title",
  "kind",
  "status",
  "area",
  "account",
  "priority",
  "due_at",
  "due_has_time",
  "do_at",
  "do_has_time",
  "event_end_at",
  "waiting_on",
  "needs_attention",
  "notes",
  "source",
  "source_ref",
  "added_by",
  "user_locked",
  "completed_at",
] as const satisfies readonly (keyof Task)[];

type Diffable = Pick<Task, (typeof DIFFED_FIELDS)[number]>;

function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

/** `{ field: [old, new] }` for each field that differs. */
export function diffTasks(before: Diffable, after: Diffable): EventChanges {
  const out: EventChanges = {};
  for (const f of DIFFED_FIELDS) {
    if (!same(before[f], after[f])) out[f] = [before[f], after[f]];
  }
  return out;
}
