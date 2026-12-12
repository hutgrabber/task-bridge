/**
 * Pure mapping from a Notion page object (public API JSON shape) to a planned `tasks` row and
 * its `task_events` create row. No I/O, no logging: callers print counts only.
 *
 * Notion "Todos" schema: see docs/DECISIONS.md ("Import: Notion Todos") and CLAUDE.md phase 3.
 * Runs both under Node (type stripping, so imports carry `.ts` and type-only imports use
 * `import type`) and in the Workers test runtime.
 */

import type { AddedBy, Area, Account, Kind, Priority, Source, Status, TaskRow } from "../../src/db/schema.ts";
import { normalizeDateInput, parseDateInput, toZonedIso } from "../../src/time.ts";

export const IMPORT_TIMEZONE = "America/Chicago";

/* ------------------------------------------------------------------ */
/* Notion public API shapes (only what we read; everything is checked */
/* at runtime because the data comes from the network).               */
/* ------------------------------------------------------------------ */

export interface NotionRichText {
  plain_text?: string;
  [k: string]: unknown;
}

export interface NotionProperty {
  type: string;
  [k: string]: unknown;
}

export interface NotionPage {
  object?: string;
  id: string;
  created_time: string;
  last_edited_time: string;
  archived?: boolean;
  in_trash?: boolean;
  properties: Record<string, NotionProperty>;
  [k: string]: unknown;
}

/** Notion property names, verified against the live schema on 2026-12-12. */
export const PROP = {
  title: "Task",
  todoId: "Todo ID",
  kind: "Kind",
  status: "Status",
  area: "Area",
  account: "Account",
  priority: "Priority",
  due: "Due date",
  doDate: "Do date",
  completedOn: "Completed on",
  waitingOn: "Waiting on",
  needsAttention: "Needs attention",
  notes: "Notes",
  source: "Source",
  addedBy: "Added by",
  link: "Link",
} as const;

const KIND_MAP: Record<string, Kind> = { "To do": "todo", Event: "event", Bill: "bill", Tracking: "tracking" };
const STATUS_MAP: Record<string, Status> = {
  "Not started": "not_started",
  "In progress": "in_progress",
  Waiting: "waiting",
  Done: "done",
};
const AREA_MAP: Record<string, Area> = {
  Work: "work",
  Mentoring: "mentoring",
  Bills: "bills",
  Home: "home",
  Shopping: "shopping",
  Travel: "travel",
  Blog: "blog",
  Learning: "learning",
  Personal: "personal",
};
const ACCOUNT_MAP: Record<string, Account> = { Personal: "personal", Work: "work" };
const PRIORITY_MAP: Record<string, Priority> = { High: "high", Medium: "medium", Low: "low" };
/** `null` = known option with no equivalent: dropped and counted. */
const SOURCE_MAP: Record<string, Source | null> = {
  Calendar: "calendar",
  "Personal Gmail": "personal_gmail",
  "Work Gmail": "work_gmail",
  "Claude task": "claude_task",
  Manual: "manual",
  "Old page": null,
};
const ADDED_BY_MAP: Record<string, { added_by: AddedBy; user_locked: 0 | 1 }> = {
  You: { added_by: "sparsh", user_locked: 1 },
  Claude: { added_by: "claude", user_locked: 0 },
};

/* ------------------------------------------------------------------ */
/* Result types                                                        */
/* ------------------------------------------------------------------ */

export const CLEANUP_RULES = [
  "title_over_8_words",
  "title_emoji",
  "title_digit_run",
  "notes_url",
  "notes_digit_run",
  "notes_currency",
  "event_without_times",
  "bill_without_due",
  "tracking_not_waiting",
  "tracking_without_waiting_on",
  "waiting_without_waiting_on",
] as const;
export type CleanupRule = (typeof CLEANUP_RULES)[number];

export interface RowFlags {
  hadLink: boolean;
  hadOldPageSource: boolean;
  completedAtFallback: boolean;
  completedOnDateOnly: boolean;
  missingKind: boolean;
  droppedDueEnd: boolean;
  missingSeq: boolean;
  cleanup: CleanupRule[];
}

export interface PlannedEvent {
  task_id: string;
  at: string;
  actor: "import";
  action: "create";
  /** JSON object `{field: [null, value]}` for every set field. */
  changes: string;
}

/** A task row whose `seq` may still be unknown (Todo ID missing); the planner assigns it. */
export type PlannedTask = Omit<TaskRow, "seq"> & { seq: number | null };

export interface MappedRow {
  ok: true;
  pageId: string;
  task: PlannedTask;
  flags: RowFlags;
}

/** Error codes name a property or rule, never a value (values can be task content). */
export interface MapError {
  ok: false;
  pageId: string;
  code: string;
}

export type MapResult = MappedRow | MapError;

export interface MapOptions {
  /** Source of random bytes for the ULID; defaults to crypto.getRandomValues. */
  random?: (n: number) => Uint8Array;
}

// No parameter properties: Node's type stripping does not support them.
class RowError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Property readers                                                    */
/* ------------------------------------------------------------------ */

function prop(page: NotionPage, name: string, type: string): NotionProperty | undefined {
  const p = page.properties[name];
  if (p === undefined || p === null) return undefined;
  if (typeof p !== "object" || p.type !== type) throw new RowError(`wrong_type:${name}`);
  return p;
}

function cleanText(s: string): string {
  // NUL bytes cannot be stored safely in a SQL text literal; nothing legitimate uses them.
  return s.replace(/\u0000/g, "");
}

function richTextToPlain(value: unknown, name: string): string {
  if (value === undefined || value === null) return "";
  if (!Array.isArray(value)) throw new RowError(`wrong_type:${name}`);
  let out = "";
  for (const part of value) {
    if (part && typeof part === "object" && typeof (part as NotionRichText).plain_text === "string") {
      out += (part as NotionRichText).plain_text;
    }
  }
  return cleanText(out);
}

function readTitle(page: NotionPage): string {
  const p = prop(page, PROP.title, "title");
  return p ? richTextToPlain(p.title, PROP.title).trim() : "";
}

function readRichText(page: NotionPage, name: string): string {
  const p = prop(page, name, "rich_text");
  return p ? richTextToPlain(p.rich_text, name) : "";
}

function readOptionName(page: NotionPage, name: string, type: "select" | "status"): string | null {
  const p = prop(page, name, type);
  if (!p) return null;
  const v = p[type];
  if (v === null || v === undefined) return null;
  if (typeof v !== "object" || typeof (v as { name?: unknown }).name !== "string") {
    throw new RowError(`wrong_type:${name}`);
  }
  return (v as { name: string }).name;
}

function mapOption<T>(page: NotionPage, name: string, type: "select" | "status", map: Record<string, T>): T | null {
  const raw = readOptionName(page, name, type);
  if (raw === null) return null;
  if (!Object.prototype.hasOwnProperty.call(map, raw)) throw new RowError(`unknown_option:${name}`);
  return map[raw] as T;
}

function readMultiSelect(page: NotionPage, name: string): string[] {
  const p = prop(page, name, "multi_select");
  if (!p) return [];
  const v = p.multi_select;
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v)) throw new RowError(`wrong_type:${name}`);
  return v.map((o) => {
    if (!o || typeof o !== "object" || typeof (o as { name?: unknown }).name !== "string") {
      throw new RowError(`wrong_type:${name}`);
    }
    return (o as { name: string }).name;
  });
}

function readCheckbox(page: NotionPage, name: string): boolean {
  const p = prop(page, name, "checkbox");
  return p ? p.checkbox === true : false;
}

function readUniqueId(page: NotionPage, name: string): number | null {
  const p = prop(page, name, "unique_id");
  if (!p) return null;
  const v = p.unique_id as { number?: unknown } | null | undefined;
  if (v === null || v === undefined || v.number === null || v.number === undefined) return null;
  if (typeof v.number !== "number" || !Number.isSafeInteger(v.number) || v.number < 1) {
    throw new RowError(`wrong_type:${name}`);
  }
  return v.number;
}

function readUrl(page: NotionPage, name: string): string | null {
  const p = prop(page, name, "url");
  if (!p) return null;
  return typeof p.url === "string" && p.url !== "" ? p.url : null;
}

interface NormalizedDate {
  value: string;
  hasTime: boolean;
}

/**
 * Normalize one Notion date string to the storage format. Notion sends either `YYYY-MM-DD`,
 * a date-time with offset, or (when `time_zone` is set) a date-time without offset to be read
 * in that zone. Output is always Chicago-offset ISO for timed values.
 */
function normalizeNotionDate(value: unknown, timeZone: unknown, name: string): NormalizedDate {
  if (typeof value !== "string") throw new RowError(`invalid_date:${name}`);
  if (typeof timeZone === "string" && timeZone !== "") {
    let parsed;
    try {
      parsed = parseDateInput(value, timeZone);
    } catch {
      throw new RowError(`invalid_time_zone:${name}`);
    }
    if (!parsed) throw new RowError(`invalid_date:${name}`);
    if (parsed.kind === "date") return { value: parsed.date, hasTime: false };
    return { value: toZonedIso(parsed.instant, IMPORT_TIMEZONE), hasTime: true };
  }
  const n = normalizeDateInput(value, IMPORT_TIMEZONE);
  if (!n) throw new RowError(`invalid_date:${name}`);
  return n;
}

function readDate(page: NotionPage, name: string): { start: NormalizedDate; end: NormalizedDate | null } | null {
  const p = prop(page, name, "date");
  if (!p) return null;
  const d = p.date as { start?: unknown; end?: unknown; time_zone?: unknown } | null | undefined;
  if (d === null || d === undefined) return null;
  if (typeof d !== "object") throw new RowError(`invalid_date:${name}`);
  if (d.start === null || d.start === undefined) return null;
  const start = normalizeNotionDate(d.start, d.time_zone, name);
  const end = d.end === null || d.end === undefined ? null : normalizeNotionDate(d.end, d.time_zone, name);
  return { start, end };
}

/** API timestamps (`created_time`, `last_edited_time`): always timed, stored Chicago-offset. */
function normalizeTimestamp(value: unknown, name: string): string {
  if (typeof value !== "string") throw new RowError(`invalid_timestamp:${name}`);
  const n = normalizeDateInput(value, IMPORT_TIMEZONE);
  if (!n || !n.hasTime) throw new RowError(`invalid_timestamp:${name}`);
  return n.value;
}

/**
 * `completed_at` uses the timed format. A date-only "Completed on" becomes 12:00 Chicago time
 * on that date (noon cannot shift to a neighbouring day in any display zone near Chicago).
 */
function dateToTimed(d: NormalizedDate): string {
  if (d.hasTime) return d.value;
  const n = normalizeDateInput(`${d.value}T12:00:00`, IMPORT_TIMEZONE);
  if (!n) throw new RowError("invalid_date:completed");
  return n.value;
}

/* ------------------------------------------------------------------ */
/* ULID                                                                */
/* ------------------------------------------------------------------ */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function defaultRandom(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/** ULID: 48-bit millisecond time (10 chars) + 80 random bits (16 chars), Crockford base32. */
export function ulid(timeMs: number, random: (n: number) => Uint8Array = defaultRandom): string {
  if (!Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs > 0xffffffffffff) {
    throw new Error("ulid: time out of range");
  }
  let time = "";
  let t = timeMs;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = random(10);
  if (bytes.length < 10) throw new Error("ulid: not enough random bytes");
  // 80 bits -> 16 base32 chars, 5 bits at a time.
  let rand = "";
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < 10; i++) {
    buffer = (buffer << 8) | (bytes[i] as number);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      rand += CROCKFORD[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return time + rand;
}

/* ------------------------------------------------------------------ */
/* Cleanup checks (mirror of the connector's mechanical entry rules,   */
/* reported only; never enforced on import).                           */
/* ------------------------------------------------------------------ */

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const DIGIT_RUN_RE = /\d{6,}/;
const URL_RE = /\bhttps?:\/\/|\bwww\.[^\s.]+\.[a-z]{2,}/i;
const CURRENCY_RE = /[$€£₹¥]\s?\d/;

export function wordCount(title: string): number {
  const t = title.trim();
  return t === "" ? 0 : t.split(/\s+/).length;
}

export function cleanupFindings(task: PlannedTask): CleanupRule[] {
  const out: CleanupRule[] = [];
  if (wordCount(task.title) > 8) out.push("title_over_8_words");
  if (EMOJI_RE.test(task.title)) out.push("title_emoji");
  if (DIGIT_RUN_RE.test(task.title)) out.push("title_digit_run");
  if (URL_RE.test(task.notes)) out.push("notes_url");
  if (DIGIT_RUN_RE.test(task.notes)) out.push("notes_digit_run");
  if (CURRENCY_RE.test(task.notes)) out.push("notes_currency");
  if (task.kind === "event" && !(task.due_at !== null && task.due_has_time === 1 && task.event_end_at !== null)) {
    out.push("event_without_times");
  }
  if (task.kind === "bill" && task.due_at === null) out.push("bill_without_due");
  if (task.kind === "tracking" && task.status !== "waiting" && task.status !== "done") {
    out.push("tracking_not_waiting");
  }
  if (task.kind === "tracking" && task.waiting_on === null) out.push("tracking_without_waiting_on");
  if (task.status === "waiting" && task.waiting_on === null) out.push("waiting_without_waiting_on");
  return out;
}

/* ------------------------------------------------------------------ */
/* Page -> row                                                         */
/* ------------------------------------------------------------------ */

export function mapPage(page: NotionPage, options: MapOptions = {}): MapResult {
  const pageId = typeof page?.id === "string" ? page.id : "(missing id)";
  try {
    return { ok: true, pageId, ...mapPageOrThrow(page, options) };
  } catch (e) {
    if (e instanceof RowError) return { ok: false, pageId, code: e.code };
    return { ok: false, pageId, code: "unexpected" };
  }
}

function mapPageOrThrow(page: NotionPage, options: MapOptions): { task: PlannedTask; flags: RowFlags } {
  if (typeof page.id !== "string" || page.id === "") throw new RowError("missing_id");
  if (!page.properties || typeof page.properties !== "object") throw new RowError("missing_properties");

  const createdAt = normalizeTimestamp(page.created_time, "created_time");
  const updatedAt = normalizeTimestamp(page.last_edited_time, "last_edited_time");

  const title = readTitle(page);
  if (title === "") throw new RowError("empty_title");

  const seq = readUniqueId(page, PROP.todoId);

  const kindValue = mapOption(page, PROP.kind, "select", KIND_MAP);
  const kind: Kind = kindValue ?? "todo";
  const status: Status = mapOption(page, PROP.status, "status", STATUS_MAP) ?? "not_started";
  const area = mapOption(page, PROP.area, "select", AREA_MAP);
  const account: Account = mapOption(page, PROP.account, "select", ACCOUNT_MAP) ?? "personal";
  const priority = mapOption(page, PROP.priority, "select", PRIORITY_MAP);
  const who = mapOption(page, PROP.addedBy, "select", ADDED_BY_MAP) ?? { added_by: "claude" as const, user_locked: 0 as const };

  const due = readDate(page, PROP.due);
  const doDate = readDate(page, PROP.doDate);
  const completedOn = readDate(page, PROP.completedOn);

  let eventEnd: string | null = null;
  let droppedDueEnd = false;
  if (due?.end) {
    if (kind === "event") eventEnd = due.end.value;
    else droppedDueEnd = true;
  }

  let completedAt: string | null = null;
  let completedAtFallback = false;
  let completedOnDateOnly = false;
  if (completedOn) {
    completedAt = dateToTimed(completedOn.start);
    completedOnDateOnly = !completedOn.start.hasTime;
  } else if (status === "done") {
    completedAt = updatedAt;
    completedAtFallback = true;
  }

  const sources: Source[] = [];
  let hadOldPageSource = false;
  for (const name of readMultiSelect(page, PROP.source)) {
    if (!Object.prototype.hasOwnProperty.call(SOURCE_MAP, name)) throw new RowError(`unknown_option:${PROP.source}`);
    const mapped = SOURCE_MAP[name];
    if (mapped === null || mapped === undefined) hadOldPageSource = true;
    else if (!sources.includes(mapped)) sources.push(mapped);
  }
  if (!sources.includes("notion_import")) sources.push("notion_import");

  const waitingOnText = readRichText(page, PROP.waitingOn).trim();
  const notes = readRichText(page, PROP.notes).trim();

  const id = ulid(Date.parse(page.created_time), options.random);

  const task: PlannedTask = {
    id,
    seq,
    title,
    kind,
    status,
    area,
    account,
    priority,
    due_at: due ? due.start.value : null,
    due_has_time: due?.start.hasTime ? 1 : 0,
    do_at: doDate ? doDate.start.value : null,
    do_has_time: doDate?.start.hasTime ? 1 : 0,
    event_end_at: eventEnd,
    waiting_on: waitingOnText === "" ? null : waitingOnText,
    needs_attention: readCheckbox(page, PROP.needsAttention) ? 1 : 0,
    notes,
    source: JSON.stringify(sources),
    source_ref: `notion:${page.id}`,
    added_by: who.added_by,
    user_locked: who.user_locked,
    completed_at: completedAt,
    created_at: createdAt,
    updated_at: updatedAt,
    version: 1,
  };

  const flags: RowFlags = {
    hadLink: readUrl(page, PROP.link) !== null,
    hadOldPageSource,
    completedAtFallback,
    completedOnDateOnly,
    missingKind: kindValue === null,
    droppedDueEnd,
    missingSeq: seq === null,
    cleanup: cleanupFindings(task),
  };
  return { task, flags };
}

/** Columns recorded in the create event, in table order. `id` is the event's task_id. */
const EVENT_FIELDS = [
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

/** The `task_events` create row: `{field: [null, value]}` for every field that is set. */
export function buildCreateEvent(task: TaskRow, at: string): PlannedEvent {
  const changes: Record<string, [null, unknown]> = {};
  for (const f of EVENT_FIELDS) {
    const v = task[f];
    if (v === null || v === "") continue;
    changes[f] = [null, f === "source" ? JSON.parse(task.source) : v];
  }
  return { task_id: task.id, at, actor: "import", action: "create", changes: JSON.stringify(changes) };
}
