/**
 * Task storage. Every write updates `updated_at`, bumps `version`, and writes exactly one
 * task_events row in the same db.batch (a D1 batch is one transaction). No-op calls write nothing.
 *
 * Never log task content from here (see docs/DECISIONS.md conventions).
 */
import { DomainError } from "../errors";
import {
  AREAS,
  KINDS,
  OPEN_STATUSES,
  STATUSES,
  isOpenStatus,
  rowToTask,
  type Actor,
  type Area,
  type EventAction,
  type Kind,
  type Status,
  type Task,
  type TaskEvent,
  type TaskRow,
} from "./schema";
import { diffTasks, insertEventStatement, listEvents, type EventChanges } from "./events";
import { ulid } from "./ulid";
import {
  LIMITS,
  validateCreateInput,
  validateNoteLine,
  validateRequest,
  validateUpdate,
  type CreateTaskInput,
  type UpdateTaskInput,
} from "../domain/validate";
import {
  effectiveDueInstant,
  normalizeDateInput,
  parseDateOnly,
  parseDateTime,
  toZonedIso,
  zonedParts,
  zonedWallTimeToInstant,
  type Clock,
} from "../time";

export interface WriteContext {
  actor: Actor;
  clock: Clock;
  timeZone: string;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Dec 2` for `instant` in `timeZone`: the prefix of appended note lines. */
export function formatMonthDay(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  return `${MONTHS[p.month - 1]} ${p.day}`;
}

/** The exact line the Shortcut path appends when a task is canceled in Things (CLAUDE.md 8.8). */
export function thingsCanceledNoteLine(ctx: Pick<WriteContext, "clock" | "timeZone">): string {
  return `Canceled in Things on ${formatMonthDay(ctx.clock(), ctx.timeZone)}.`;
}

function isConnector(actor: Actor): boolean {
  return actor.startsWith("connector:");
}

function appendLine(notes: string, line: string): string {
  return notes.length === 0 ? line : `${notes}\n${line}`;
}

const SOURCE_REF_UNIQUE_RE = /UNIQUE constraint failed: tasks\.source_ref/;

function isSourceRefConflict(err: unknown): boolean {
  return err instanceof Error && SOURCE_REF_UNIQUE_RE.test(err.message);
}

/** Thrown internally when a conditional update lost a race. */
class LostRace extends Error {}

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

const SEQ_RE = /^\d{1,15}$/;

/** Look up by ULID id, or by seq (a number or an all-digit string). */
export async function getTask(db: D1Database, idOrSeq: string | number): Promise<Task | null> {
  let row: TaskRow | null;
  if (typeof idOrSeq === "number" || SEQ_RE.test(idOrSeq)) {
    const seq = Number(idOrSeq);
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    row = await db.prepare("SELECT * FROM tasks WHERE seq = ?").bind(seq).first<TaskRow>();
  } else {
    row = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(idOrSeq).first<TaskRow>();
  }
  return row ? rowToTask(row) : null;
}

export async function getTaskWithEvents(
  db: D1Database,
  idOrSeq: string | number,
  limit = 10,
): Promise<{ task: Task; events: TaskEvent[] } | null> {
  const task = await getTask(db, idOrSeq);
  if (!task) return null;
  return { task, events: await listEvents(db, task.id, limit) };
}

export async function findTaskBySourceRef(db: D1Database, sourceRef: string): Promise<Task | null> {
  const row = await db.prepare("SELECT * FROM tasks WHERE source_ref = ?").bind(sourceRef).first<TaskRow>();
  return row ? rowToTask(row) : null;
}

export interface ListFilter {
  /** Default: open statuses. */
  statuses?: Status[];
  kinds?: Kind[];
  areas?: Area[];
  /**
   * Due bounds, inclusive. `YYYY-MM-DD` or ISO date-time (no offset = local wall time).
   * A date-only task counts as due at 23:59:59 on its date (same rule as effectiveDueInstant).
   * A date-only bound covers its whole day: due_before D keeps tasks due on or before D,
   * due_after D keeps tasks due on or after D. Tasks without due_at are excluded when either
   * bound is given. Comparison is on local wall time (see DECISIONS D8).
   */
  due_before?: string;
  due_after?: string;
  needs_attention?: boolean;
  /** Case-insensitive (ASCII) substring of the title. `%`, `_` and `\` are literal. */
  text?: string;
  /** Default 50; values above 100 are capped at 100. */
  limit?: number;
  cursor?: string | null;
}

function encodeCursor(seq: number): string {
  return btoa(`s:${seq}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): number {
  try {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(cursor)) throw new Error();
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    const m = /^s:(\d{1,15})$/.exec(raw);
    if (!m) throw new Error();
    return Number(m[1]);
  } catch {
    throw new DomainError("bad_request", "cursor.invalid");
  }
}

function checkEnumList<T extends string>(list: readonly T[], values: unknown, field: string): T[] {
  if (!Array.isArray(values) || values.length === 0) throw new DomainError("bad_request", `${field}.invalid`);
  for (const v of values) {
    if (typeof v !== "string" || !(list as readonly string[]).includes(v)) {
      throw new DomainError("bad_request", `${field}.invalid`);
    }
  }
  return values as T[];
}

/** Local wall time `YYYY-MM-DDTHH:MM:SS` for a bound; date-only bounds widen to their whole day. */
function boundKey(value: string, timeZone: string, edge: "start" | "end", field: string): string {
  const n = normalizeDateInput(value, timeZone);
  if (!n) throw new DomainError("bad_request", `${field}.invalid`);
  if (!n.hasTime) return `${n.value}T${edge === "start" ? "00:00:00" : "23:59:59"}`;
  return n.value.slice(0, 19);
}

/** SQL for a task's effective due moment as local wall time (date-only = end of day). */
const DUE_KEY_SQL = "(CASE WHEN due_has_time = 1 THEN substr(due_at, 1, 19) ELSE due_at || 'T23:59:59' END)";

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export async function listTasks(
  db: D1Database,
  filter: ListFilter = {},
  timeZone = "America/Chicago",
): Promise<{ tasks: Task[]; next_cursor: string | null }> {
  const where: string[] = [];
  const binds: unknown[] = [];
  const inList = (col: string, values: readonly string[]): void => {
    where.push(`${col} IN (${values.map(() => "?").join(", ")})`);
    binds.push(...values);
  };

  inList("status", filter.statuses === undefined ? OPEN_STATUSES : checkEnumList(STATUSES, filter.statuses, "statuses"));
  if (filter.kinds !== undefined) inList("kind", checkEnumList(KINDS, filter.kinds, "kinds"));
  if (filter.areas !== undefined) inList("area", checkEnumList(AREAS, filter.areas, "areas"));
  if (filter.due_before !== undefined) {
    where.push(`due_at IS NOT NULL AND ${DUE_KEY_SQL} <= ?`);
    binds.push(boundKey(filter.due_before, timeZone, "end", "due_before"));
  }
  if (filter.due_after !== undefined) {
    where.push(`due_at IS NOT NULL AND ${DUE_KEY_SQL} >= ?`);
    binds.push(boundKey(filter.due_after, timeZone, "start", "due_after"));
  }
  if (filter.needs_attention !== undefined) {
    if (typeof filter.needs_attention !== "boolean") throw new DomainError("bad_request", "needs_attention.invalid");
    where.push("needs_attention = ?");
    binds.push(filter.needs_attention ? 1 : 0);
  }
  if (filter.text !== undefined) {
    if (typeof filter.text !== "string") throw new DomainError("bad_request", "text.invalid");
    const text = filter.text.trim();
    if (text.length > 0) {
      where.push("title LIKE ? ESCAPE '\\'");
      binds.push(`%${escapeLike(text)}%`);
    }
  }
  if (filter.cursor !== undefined && filter.cursor !== null) {
    where.push("seq > ?");
    binds.push(decodeCursor(filter.cursor));
  }

  let limit = 50;
  if (filter.limit !== undefined) {
    if (!Number.isInteger(filter.limit) || filter.limit < 1) throw new DomainError("bad_request", "limit.invalid");
    limit = Math.min(filter.limit, 100);
  }

  const sql = `SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ?`;
  const res = await db
    .prepare(sql)
    .bind(...binds, limit + 1)
    .all<TaskRow>();
  const rows = res.results;
  const more = rows.length > limit;
  const tasks = rows.slice(0, limit).map(rowToTask);
  const last = tasks[tasks.length - 1];
  return { tasks, next_cursor: more && last ? encodeCursor(last.seq) : null };
}

/**
 * Everything the REST pull needs in one query: all open tasks, plus done tasks with
 * completed_at >= closedSince and canceled tasks with updated_at >= closedSince (CLAUDE.md 8.1).
 * `closedSince` is a date-time (normalized to the storage format before comparing).
 */
export async function listForSync(
  db: D1Database,
  opts: { closedSince: string },
  timeZone = "America/Chicago",
): Promise<{ open: Task[]; closed: Task[] }> {
  const n = typeof opts.closedSince === "string" ? normalizeDateInput(opts.closedSince, timeZone) : null;
  if (!n || !n.hasTime) throw new DomainError("bad_request", "closed_since.invalid");
  const res = await db
    .prepare(
      "SELECT * FROM tasks WHERE status IN ('not_started', 'in_progress', 'waiting') " +
        "OR (status = 'done' AND completed_at >= ?) OR (status = 'canceled' AND updated_at >= ?) " +
        "ORDER BY seq ASC",
    )
    .bind(n.value, n.value)
    .all<TaskRow>();
  const open: Task[] = [];
  const closed: Task[] = [];
  for (const row of res.results) {
    const t = rowToTask(row);
    (isOpenStatus(t.status) ? open : closed).push(t);
  }
  return { open, closed };
}

/* ------------------------------------------------------------------ */
/* Create                                                              */
/* ------------------------------------------------------------------ */

const CREATE_SKIP_EMPTY = new Set<unknown>([null, "", false]);

export async function createTask(
  db: D1Database,
  input: CreateTaskInput,
  ctx: WriteContext,
): Promise<{ task: Task; duplicate: boolean }> {
  const fields = validateCreateInput(input, ctx.timeZone);
  const requestReason = validateRequest(input.requested_by_sparsh, input.request_reason);

  if (fields.source_ref !== null) {
    const existing = await findTaskBySourceRef(db, fields.source_ref);
    if (existing) return { task: existing, duplicate: true };
  }

  const bySparsh = requestReason !== null || ctx.actor === "shortcut";
  const now = toZonedIso(ctx.clock(), ctx.timeZone);
  const id = ulid(ctx.clock);
  const addedBy = bySparsh ? "sparsh" : "claude";

  const insert = db
    .prepare(
      `INSERT INTO tasks (id, seq, title, kind, status, area, account, priority, due_at, due_has_time,
        do_at, do_has_time, event_end_at, waiting_on, needs_attention, notes, source, source_ref,
        added_by, user_locked, completed_at, created_at, updated_at, version)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM tasks), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, NULL, ?, ?, 1)
       RETURNING *`,
    )
    .bind(
      id,
      fields.title,
      fields.kind,
      fields.status,
      fields.area,
      fields.account,
      fields.priority,
      fields.due_at,
      fields.due_has_time ? 1 : 0,
      fields.do_at,
      fields.do_has_time ? 1 : 0,
      fields.event_end_at,
      fields.waiting_on,
      fields.needs_attention ? 1 : 0,
      fields.notes,
      JSON.stringify(fields.source),
      fields.source_ref,
      addedBy,
      bySparsh ? 1 : 0,
      now,
      now,
    );

  const changes: EventChanges = {};
  const created: Record<string, unknown> = { ...fields, added_by: addedBy, user_locked: bySparsh };
  for (const [k, v] of Object.entries(created)) {
    if (CREATE_SKIP_EMPTY.has(v) || (Array.isArray(v) && v.length === 0)) continue;
    changes[k] = [null, v];
  }
  if (requestReason !== null) changes._request_reason = [null, requestReason];
  const event = insertEventStatement(db, { taskId: id, at: now, actor: ctx.actor, action: "create", changes });

  try {
    const [res] = await db.batch<TaskRow>([insert, event]);
    const row = res?.results[0];
    if (!row) throw new DomainError("internal", "create.no_row");
    return { task: rowToTask(row), duplicate: false };
  } catch (err) {
    // Two creates with the same source_ref raced past the lookup; the unique index caught it
    // and the batch rolled back, so nothing was written for this call.
    if (fields.source_ref !== null && isSourceRefConflict(err)) {
      const existing = await findTaskBySourceRef(db, fields.source_ref);
      if (existing) return { task: existing, duplicate: true };
    }
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Conditional write shared by every update path                       */
/* ------------------------------------------------------------------ */

/**
 * Write `after` over `before` if the row still has `before.version`. Batch order: the event
 * insert (conditional on the OLD version) first, then the UPDATE with the same condition; inside
 * the batch's transaction both see the same row, so the event is written iff the update applies.
 */
async function writeTask(
  db: D1Database,
  before: Task,
  after: Task,
  action: EventAction,
  ctx: WriteContext,
  extra: EventChanges = {},
): Promise<Task> {
  const now = toZonedIso(ctx.clock(), ctx.timeZone);
  const changes = { ...diffTasks(before, after), ...extra };
  const event = insertEventStatement(db, { taskId: before.id, at: now, actor: ctx.actor, action, changes }, before.version);
  const update = db
    .prepare(
      `UPDATE tasks SET title = ?, kind = ?, status = ?, area = ?, account = ?, priority = ?,
        due_at = ?, due_has_time = ?, do_at = ?, do_has_time = ?, event_end_at = ?, waiting_on = ?,
        needs_attention = ?, notes = ?, source = ?, source_ref = ?, user_locked = ?, completed_at = ?,
        updated_at = ?, version = version + 1
       WHERE id = ? AND version = ?
       RETURNING *`,
    )
    .bind(
      after.title,
      after.kind,
      after.status,
      after.area,
      after.account,
      after.priority,
      after.due_at,
      after.due_has_time ? 1 : 0,
      after.do_at,
      after.do_has_time ? 1 : 0,
      after.event_end_at,
      after.waiting_on,
      after.needs_attention ? 1 : 0,
      after.notes,
      JSON.stringify(after.source),
      after.source_ref,
      after.user_locked ? 1 : 0,
      after.completed_at,
      now,
      before.id,
      before.version,
    );
  let results: D1Result<TaskRow>[];
  try {
    results = await db.batch<TaskRow>([event, update]);
  } catch (err) {
    if (isSourceRefConflict(err)) throw new DomainError("validation_failed", "source_ref.taken");
    throw err;
  }
  const row = results[1]?.results[0];
  if (!row) throw new LostRace();
  return rowToTask(row);
}

/**
 * For writes without a caller-supplied version (append, complete, cancel, reopen): read, plan,
 * write; on a lost race re-read and re-plan, up to 3 attempts. `plan` returns null for a no-op.
 */
async function mutate<R>(
  db: D1Database,
  idOrSeq: string,
  ctx: WriteContext,
  plan: (task: Task) => { after: Task; action: EventAction; extra?: EventChanges } | null,
  result: (task: Task, changed: boolean) => R,
): Promise<R> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const task = await getTask(db, idOrSeq);
    if (!task) throw new DomainError("not_found", "task");
    const p = plan(task);
    if (!p) return result(task, false);
    try {
      return result(await writeTask(db, task, p.after, p.action, ctx, p.extra), true);
    } catch (err) {
      if (err instanceof LostRace) continue;
      throw err;
    }
  }
  throw new DomainError("version_conflict", "task changed concurrently; retry");
}

/* ------------------------------------------------------------------ */
/* Update and append                                                   */
/* ------------------------------------------------------------------ */

export async function updateTask(db: D1Database, input: UpdateTaskInput, ctx: WriteContext): Promise<Task> {
  const task = await getTask(db, input.id);
  if (!task) throw new DomainError("not_found", "task");
  if (task.version !== input.expected_version) throw new DomainError("version_conflict", "expected_version is stale");

  const requestReason = validateRequest(input.requested_by_sparsh, input.request_reason);
  if (!isOpenStatus(task.status) && input.changes?.status !== undefined) {
    throw new DomainError("forbidden", "status of a closed task changes only through reopen_task");
  }
  const merged = validateUpdate(task, input.changes, ctx.timeZone);
  const fieldChanges = diffTasks(task, { ...task, ...merged });
  const changedKeys = Object.keys(fieldChanges);
  if (changedKeys.length === 0) return task;

  if (
    task.user_locked &&
    isConnector(ctx.actor) &&
    requestReason === null &&
    changedKeys.some((k) => k !== "needs_attention")
  ) {
    throw new DomainError("locked_by_user", "task is user_locked: only needs_attention and append_note are allowed");
  }

  const lock = task.user_locked || requestReason !== null || ctx.actor === "shortcut";
  const after: Task = { ...task, ...merged, user_locked: lock };
  const extra: EventChanges = requestReason !== null ? { _request_reason: [null, requestReason] } : {};
  try {
    return await writeTask(db, task, after, "update", ctx, extra);
  } catch (err) {
    if (err instanceof LostRace) throw new DomainError("version_conflict", "expected_version is stale");
    throw err;
  }
}

/** Append `<Mon D>: <line>` to notes. Allowed on user-locked tasks; the task stays as locked as it was. */
export async function appendNote(
  db: D1Database,
  input: { id: string; line: string },
  ctx: WriteContext,
): Promise<Task> {
  const line = validateNoteLine(input.line);
  return mutate(
    db,
    input.id,
    ctx,
    (task) => {
      const entry = `${formatMonthDay(ctx.clock(), ctx.timeZone)}: ${line}`;
      const notes = appendLine(task.notes, entry);
      if (notes.length > LIMITS.notesMaxLength) throw new DomainError("validation_failed", "notes.max_length");
      const lock = task.user_locked || ctx.actor === "shortcut";
      return { after: { ...task, notes, user_locked: lock }, action: "update" };
    },
    (task) => task,
  );
}

/* ------------------------------------------------------------------ */
/* Complete, cancel, reopen                                            */
/* ------------------------------------------------------------------ */

/**
 * Normalize a caller's completion/cancel moment to the timed storage format. Date-only input
 * becomes 12:00 local on that date (noon always exists, even on DST change days). Moments in the
 * future are clamped to now.
 */
function normalizeClosedAt(
  value: string | undefined,
  ctx: WriteContext,
  rule: "completed_at.invalid_date" | "canceled_at.invalid_date",
): string {
  const now = ctx.clock();
  if (value === undefined) return toZonedIso(now, ctx.timeZone);
  if (typeof value !== "string") throw new DomainError("validation_failed", rule);
  const n = normalizeDateInput(value.trim(), ctx.timeZone);
  if (!n) throw new DomainError("validation_failed", rule);
  let instant: Date | null;
  if (n.hasTime) {
    instant = parseDateTime(n.value, ctx.timeZone);
  } else {
    const p = parseDateOnly(n.value);
    instant = p ? zonedWallTimeToInstant(p.year, p.month, p.day, 12, 0, ctx.timeZone) : null;
  }
  if (!instant) throw new DomainError("validation_failed", rule);
  return toZonedIso(instant.getTime() > now.getTime() ? now : instant, ctx.timeZone);
}

/** An event whose end (event_end_at, else due_at) is in the past. */
function isPassedEvent(task: Task, now: Date, timeZone: string): boolean {
  if (task.kind !== "event") return false;
  const end =
    task.event_end_at !== null
      ? parseDateTime(task.event_end_at, timeZone)
      : effectiveDueInstant(task.due_at, task.due_has_time, timeZone);
  return end !== null && end.getTime() < now.getTime();
}

/** Decision D5: who may close a user-locked task. */
function assertMayClose(task: Task, requested: boolean, ctx: WriteContext): void {
  if (!task.user_locked || !isConnector(ctx.actor) || requested) return;
  if (isPassedEvent(task, ctx.clock(), ctx.timeZone)) return;
  throw new DomainError("locked_by_user", "task is user_locked: closing it needs requested_by_sparsh");
}

export interface CompleteTaskInput {
  id: string;
  completed_at?: string;
  requested_by_sparsh?: boolean;
  request_reason?: string;
}

export async function completeTask(
  db: D1Database,
  input: CompleteTaskInput,
  ctx: WriteContext,
): Promise<{ task: Task; changed: boolean }> {
  const requestReason = validateRequest(input.requested_by_sparsh, input.request_reason);
  const completedAt = normalizeClosedAt(input.completed_at, ctx, "completed_at.invalid_date");
  return mutate(
    db,
    input.id,
    ctx,
    (task) => {
      if (!isOpenStatus(task.status)) return null;
      assertMayClose(task, requestReason !== null, ctx);
      const lock = task.user_locked || requestReason !== null || ctx.actor === "shortcut";
      const after: Task = { ...task, status: "done", completed_at: completedAt, user_locked: lock };
      const extra: EventChanges = requestReason !== null ? { _request_reason: [null, requestReason] } : {};
      return { after, action: "complete", extra };
    },
    (task, changed) => ({ task, changed }),
  );
}

export interface CancelTaskInput {
  id: string;
  /** Required unless `rawNoteLine` is given. Appended as `<Mon D>: Canceled: <reason>`. */
  reason: string;
  canceled_at?: string;
  requested_by_sparsh?: boolean;
  request_reason?: string;
  /**
   * Internal callers only (Shortcut, system): append this exact line instead of the
   * `Canceled: <reason>` line, e.g. thingsCanceledNoteLine(ctx). Rejected for connector actors.
   */
  rawNoteLine?: string;
}

/**
 * Cancel a task. Sets status `canceled` and `completed_at` to the cancel moment (decision D6).
 * Generated cancel lines are exempt from the 2,000-character notes cap so a long-noted task can
 * still be closed.
 */
export async function cancelTask(
  db: D1Database,
  input: CancelTaskInput,
  ctx: WriteContext,
): Promise<{ task: Task; changed: boolean }> {
  const requestReason = validateRequest(input.requested_by_sparsh, input.request_reason);
  let line: string;
  if (input.rawNoteLine !== undefined) {
    if (isConnector(ctx.actor)) throw new DomainError("bad_request", "rawNoteLine is not available to the connector");
    line = validateNoteLine(input.rawNoteLine);
  } else {
    if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
      throw new DomainError("validation_failed", "reason.required");
    }
    line = `${formatMonthDay(ctx.clock(), ctx.timeZone)}: Canceled: ${validateNoteLine(input.reason)}`;
  }
  const canceledAt = normalizeClosedAt(input.canceled_at, ctx, "canceled_at.invalid_date");
  return mutate(
    db,
    input.id,
    ctx,
    (task) => {
      if (!isOpenStatus(task.status)) return null;
      assertMayClose(task, requestReason !== null, ctx);
      const lock = task.user_locked || requestReason !== null || ctx.actor === "shortcut";
      const after: Task = {
        ...task,
        status: "canceled",
        completed_at: canceledAt,
        notes: appendLine(task.notes, line),
        user_locked: lock,
      };
      const extra: EventChanges = requestReason !== null ? { _request_reason: [null, requestReason] } : {};
      return { after, action: "cancel", extra };
    },
    (task, changed) => ({ task, changed }),
  );
}

/**
 * Reopen a closed task. Only when Sparsh explicitly asked (`requested_by_sparsh: true`) with a
 * reason; otherwise `forbidden`. Status becomes `not_started` (`waiting` for kind tracking, the
 * only open status it allows), completed_at is cleared, the task becomes user_locked, and
 * `<Mon D>: Reopened: <reason>` is appended. Already open: no write.
 */
export async function reopenTask(
  db: D1Database,
  input: { id: string; reason: string; requested_by_sparsh: boolean },
  ctx: WriteContext,
): Promise<Task> {
  if (input.requested_by_sparsh !== true) throw new DomainError("forbidden", "reopen requires requested_by_sparsh");
  if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
    throw new DomainError("forbidden", "reopen requires a reason");
  }
  const reason = validateNoteLine(input.reason);
  if (reason.length > LIMITS.requestReasonMaxLength) throw new DomainError("validation_failed", "request_reason.max_length");
  return mutate(
    db,
    input.id,
    ctx,
    (task) => {
      if (isOpenStatus(task.status)) return null;
      const line = `${formatMonthDay(ctx.clock(), ctx.timeZone)}: Reopened: ${reason}`;
      const status: Status = task.kind === "tracking" && task.waiting_on !== null ? "waiting" : "not_started";
      const after: Task = {
        ...task,
        status,
        completed_at: null,
        notes: appendLine(task.notes, line),
        user_locked: true,
      };
      return { after, action: "reopen", extra: { _request_reason: [null, reason] } };
    },
    (task) => task,
  );
}

// Re-exported so callers can import the whole write API from one module.
export type { CreateTaskInput, UpdateTaskInput, TaskChanges } from "../domain/validate";
