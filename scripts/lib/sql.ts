/**
 * SQL text for D1 (SQLite) built from planned rows. Every value goes through `sqlValue`.
 *
 * Idempotency guards:
 * - the task INSERT is skipped when a row with the same source_ref already exists;
 * - the event INSERT only runs when a task with this exact id and source_ref exists, so a
 *   second run (new ULIDs, task insert skipped) writes no orphan or duplicate event.
 */

import type { TaskRow } from "../../src/db/schema.ts";
import type { PlannedInsert } from "./plan.ts";

export type SqlScalar = string | number | null;

/** SQLite literal: NULL, a safe integer, or a single-quoted string with quotes doubled. */
export function sqlValue(v: SqlScalar): string {
  if (v === null) return "NULL";
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error("sqlValue: only safe integers are allowed");
    return String(v);
  }
  if (typeof v === "string") {
    if (v.includes("\u0000")) throw new Error("sqlValue: NUL byte in string");
    return `'${v.replace(/'/g, "''")}'`;
  }
  throw new Error("sqlValue: unsupported type");
}

export const TASK_COLUMNS = [
  "id",
  "seq",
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
  "created_at",
  "updated_at",
  "version",
] as const satisfies readonly (keyof TaskRow)[];

export function taskInsertSql(task: TaskRow): string {
  if (task.source_ref === null) throw new Error("taskInsertSql: source_ref is required for the duplicate guard");
  const values = TASK_COLUMNS.map((c) => sqlValue(task[c])).join(", ");
  return (
    `INSERT INTO tasks (${TASK_COLUMNS.join(", ")}) SELECT ${values} ` +
    `WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE source_ref = ${sqlValue(task.source_ref)});`
  );
}

export function eventInsertSql(row: PlannedInsert): string {
  const e = row.event;
  const values = [e.task_id, e.at, e.actor, e.action, e.changes].map(sqlValue).join(", ");
  return (
    `INSERT INTO task_events (task_id, at, actor, action, changes) SELECT ${values} ` +
    `WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ${sqlValue(e.task_id)} ` +
    `AND source_ref = ${sqlValue(row.task.source_ref)});`
  );
}

/** Statements in execution order: each task INSERT followed by its event INSERT. */
export function buildStatements(rows: PlannedInsert[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (r.event.task_id !== r.task.id) throw new Error("buildStatements: event does not belong to task");
    out.push(taskInsertSql(r.task), eventInsertSql(r));
  }
  return out;
}

/** File content for `wrangler d1 execute --file`. */
export function buildSqlFile(rows: PlannedInsert[]): string {
  return buildStatements(rows).join("\n") + "\n";
}
