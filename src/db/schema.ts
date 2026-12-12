/**
 * Row types and enums matching migrations/0001_init.sql.
 * This file is the single definition of the task shape; every other module imports from here.
 */

export const KINDS = ["todo", "event", "bill", "tracking"] as const;
export type Kind = (typeof KINDS)[number];

export const STATUSES = ["not_started", "in_progress", "waiting", "done", "canceled"] as const;
export type Status = (typeof STATUSES)[number];

export const OPEN_STATUSES = ["not_started", "in_progress", "waiting"] as const satisfies readonly Status[];
export const CLOSED_STATUSES = ["done", "canceled"] as const satisfies readonly Status[];

export const AREAS = [
  "work",
  "mentoring",
  "bills",
  "home",
  "shopping",
  "travel",
  "blog",
  "learning",
  "personal",
] as const;
export type Area = (typeof AREAS)[number];

export const ACCOUNTS = ["personal", "work"] as const;
export type Account = (typeof ACCOUNTS)[number];

export const PRIORITIES = ["high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const SOURCES = [
  "calendar",
  "personal_gmail",
  "work_gmail",
  "claude_task",
  "notion_import",
  "manual",
  "things",
] as const;
export type Source = (typeof SOURCES)[number];

export const ADDED_BY = ["sparsh", "claude"] as const;
export type AddedBy = (typeof ADDED_BY)[number];

export const EVENT_ACTIONS = ["create", "update", "complete", "cancel", "reopen"] as const;
export type EventAction = (typeof EVENT_ACTIONS)[number];

/**
 * Who performed a write. `connector:<client>` for Model Context Protocol calls,
 * `shortcut` for the iPhone Shortcut, `import` for the Notion import, `system` for internal jobs.
 */
export type Actor = `connector:${string}` | "shortcut" | "import" | "system";

/**
 * Storage conventions (decided in phase 2, see docs/DECISIONS.md):
 * - Timed values (`*_has_time = 1`) are stored as ISO 8601 in America/Chicago local
 *   time with its offset, e.g. `2026-12-02T09:00:00-06:00`.
 * - Date-only values (`*_has_time = 0`) are stored as `YYYY-MM-DD`.
 * - `created_at`, `updated_at`, `completed_at`, and `task_events.at` are timed values in
 *   the same Chicago-offset format.
 */
export interface TaskRow {
  id: string;
  seq: number;
  title: string;
  kind: Kind;
  status: Status;
  area: Area | null;
  account: Account;
  priority: Priority | null;
  due_at: string | null;
  due_has_time: 0 | 1;
  do_at: string | null;
  do_has_time: 0 | 1;
  event_end_at: string | null;
  waiting_on: string | null;
  needs_attention: 0 | 1;
  notes: string;
  /** JSON array of Source values. */
  source: string;
  source_ref: string | null;
  added_by: AddedBy;
  user_locked: 0 | 1;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

/** Parsed task: booleans instead of 0/1, `source` decoded. What the rest of the code works with. */
export interface Task {
  id: string;
  seq: number;
  title: string;
  kind: Kind;
  status: Status;
  area: Area | null;
  account: Account;
  priority: Priority | null;
  due_at: string | null;
  due_has_time: boolean;
  do_at: string | null;
  do_has_time: boolean;
  event_end_at: string | null;
  waiting_on: string | null;
  needs_attention: boolean;
  notes: string;
  source: Source[];
  source_ref: string | null;
  added_by: AddedBy;
  user_locked: boolean;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

export interface TaskEventRow {
  id: number;
  task_id: string;
  at: string;
  actor: string;
  action: EventAction;
  /** JSON object: { field: [old, new], ... } */
  changes: string;
}

export interface TaskEvent {
  id: number;
  task_id: string;
  at: string;
  actor: string;
  action: EventAction;
  changes: Record<string, [unknown, unknown]>;
}

function isSource(value: unknown): value is Source {
  return typeof value === "string" && (SOURCES as readonly string[]).includes(value);
}

export function parseSourceJson(raw: string): Source[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isSource) : [];
  } catch {
    return [];
  }
}

export function rowToTask(row: TaskRow): Task {
  return {
    ...row,
    due_has_time: row.due_has_time === 1,
    do_has_time: row.do_has_time === 1,
    needs_attention: row.needs_attention === 1,
    user_locked: row.user_locked === 1,
    source: parseSourceJson(row.source),
  };
}

export function eventRowToEvent(row: TaskEventRow): TaskEvent {
  let changes: Record<string, [unknown, unknown]> = {};
  try {
    const parsed: unknown = JSON.parse(row.changes);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      changes = parsed as Record<string, [unknown, unknown]>;
    }
  } catch {
    // Keep empty: a corrupt audit row must not break reads.
  }
  return { ...row, changes };
}

export function isOpenStatus(status: Status): boolean {
  return (OPEN_STATUSES as readonly Status[]).includes(status);
}
