/**
 * Entry-rule validation (CLAUDE.md 6.3). Pure functions: no database, no clock.
 *
 * Every failure throws `DomainError("validation_failed", "<rule>")` where `<rule>` is one of
 * VALIDATION_RULES. The detail names the rule and field only, never the offending content.
 */
import { DomainError } from "../errors";
import {
  ACCOUNTS,
  AREAS,
  KINDS,
  OPEN_STATUSES,
  PRIORITIES,
  SOURCES,
  STATUSES,
  type Account,
  type Area,
  type Kind,
  type Priority,
  type Source,
  type Status,
  type Task,
} from "../db/schema";
import { normalizeDateInput, parseDateTime } from "../time";

export const VALIDATION_RULES = [
  "title.required",
  "title.invalid_type",
  "title.max_words",
  "title.max_length",
  "title.no_emoji",
  "title.no_long_digit_runs",
  "notes.invalid_type",
  "notes.max_length",
  "notes.no_urls",
  "notes.no_long_digit_runs",
  "notes.no_currency",
  "notes.no_bridge_marker",
  "notes.required",
  "waiting_on.invalid_type",
  "waiting_on.max_length",
  "waiting_on.no_urls",
  "waiting_on.no_long_digit_runs",
  "waiting_on.no_bridge_marker",
  "kind.invalid",
  "status.invalid",
  "status.closed_not_allowed",
  "area.invalid",
  "account.invalid",
  "priority.invalid",
  "source.invalid",
  "needs_attention.invalid_type",
  "due_at.invalid_date",
  "do_at.invalid_date",
  "event_end_at.invalid_date",
  "event_end_at.events_only",
  "kind.event_requires_times",
  "kind.event_end_after_start",
  "kind.bill_requires_due",
  "kind.tracking_requires_waiting",
  "status.waiting_requires_waiting_on",
  "source_ref.invalid_type",
  "source_ref.max_length",
  "source_ref.invalid_format",
  "source_ref.taken",
  "completed_at.invalid_date",
  "canceled_at.invalid_date",
  "reason.required",
  "request_reason.required",
  "request_reason.max_length",
  "request_reason.no_urls",
  "request_reason.no_long_digit_runs",
  "request_reason.no_currency",
  "request_reason.no_bridge_marker",
  "changes.unknown_field",
] as const;
export type ValidationRule = (typeof VALIDATION_RULES)[number];

export const LIMITS = {
  titleMaxWords: 8,
  titleMaxLength: 120,
  notesMaxLength: 2000,
  waitingOnMaxLength: 100,
  sourceRefMaxLength: 200,
  requestReasonMaxLength: 200,
} as const;

export type OpenStatus = (typeof OPEN_STATUSES)[number];

export interface CreateTaskInput {
  title: string;
  kind: Kind;
  status?: Status;
  area?: Area | null;
  account?: Account;
  priority?: Priority | null;
  due_at?: string | null;
  do_at?: string | null;
  event_end_at?: string | null;
  waiting_on?: string | null;
  needs_attention?: boolean;
  notes?: string;
  source?: Source[];
  source_ref?: string | null;
  requested_by_sparsh?: boolean;
  request_reason?: string;
}

export interface TaskChanges {
  title?: string;
  kind?: Kind;
  /** Open statuses only; done/canceled go through completeTask/cancelTask. */
  status?: OpenStatus;
  area?: Area | null;
  account?: Account;
  priority?: Priority | null;
  due_at?: string | null;
  do_at?: string | null;
  event_end_at?: string | null;
  waiting_on?: string | null;
  needs_attention?: boolean;
  notes?: string;
  source?: Source[];
  source_ref?: string | null;
}

export const EDITABLE_FIELDS = [
  "title",
  "kind",
  "status",
  "area",
  "account",
  "priority",
  "due_at",
  "do_at",
  "event_end_at",
  "waiting_on",
  "needs_attention",
  "notes",
  "source",
  "source_ref",
] as const satisfies readonly (keyof TaskChanges)[];

export interface UpdateTaskInput {
  id: string;
  expected_version: number;
  changes: TaskChanges;
  requested_by_sparsh?: boolean;
  request_reason?: string;
}

/** Normalized, validated task fields: the columns a caller controls. */
export interface TaskFields {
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
}

function fail(rule: ValidationRule): never {
  throw new DomainError("validation_failed", rule);
}

/* ------------------------------------------------------------------ */
/* Text patterns                                                       */
/* ------------------------------------------------------------------ */

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const LONG_DIGIT_RUN_RE = /\d{6,}/;

const URL_SCHEME_RE = /\b(?:https?|ftp|mailto):/i;
const WWW_RE = /\bwww\./i;
/**
 * Bare domains: one or more labels followed by a common top-level domain. A fixed list keeps
 * "Node.js" or a missing space after a period ("done.Next") from being read as a link.
 */
const BARE_DOMAIN_RE =
  /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|edu|gov|mil|int|io|co|us|uk|ca|au|de|fr|es|it|nl|in|jp|cn|ru|br|ai|app|dev|me|info|biz|ly|gg|xyz|tv|cc|ws|to|so|link|site|online|store|shop|page|cloud|tech|blog|news|live|email)\b/i;

const CURRENCY_SYMBOL_RE = /[$€£¥₹]\s?\d|\d\s?[$€£¥₹]/;
const CURRENCY_CODE_BEFORE_RE = /\b(?:USD|EUR|GBP|INR|CAD|AUD)\s?\d/i;
const CURRENCY_WORD_AFTER_RE =
  /\d(?:[.,]\d+)*\s?(?:USD|EUR|GBP|INR|CAD|AUD|dollars?|bucks|euros?|rupees?|cents?)\b/i;

export function containsUrl(text: string): boolean {
  return URL_SCHEME_RE.test(text) || WWW_RE.test(text) || BARE_DOMAIN_RE.test(text);
}

export function containsLongDigitRun(text: string): boolean {
  return LONG_DIGIT_RUN_RE.test(text);
}

export function containsCurrency(text: string): boolean {
  return (
    CURRENCY_SYMBOL_RE.test(text) || CURRENCY_CODE_BEFORE_RE.test(text) || CURRENCY_WORD_AFTER_RE.test(text)
  );
}

/* ------------------------------------------------------------------ */
/* Field validators (each returns the normalized value)               */
/* ------------------------------------------------------------------ */

export function validateTitle(value: unknown): string {
  if (value === undefined || value === null) fail("title.required");
  if (typeof value !== "string") fail("title.invalid_type");
  const title = value.trim();
  if (title.length === 0) fail("title.required");
  if (title.length > LIMITS.titleMaxLength) fail("title.max_length");
  if (title.split(/\s+/).length > LIMITS.titleMaxWords) fail("title.max_words");
  if (EMOJI_RE.test(title)) fail("title.no_emoji");
  if (containsLongDigitRun(title)) fail("title.no_long_digit_runs");
  return title;
}

/**
 * `tb:` / `tb2:` / `rev:` are the Things join markers (CLAUDE.md 7.4). If one appeared in the
 * notes part, the Shortcut's lookups could match it and complete or edit a different task.
 * Rejected in every free-text field that reaches Things notes or the audit log.
 */
const BRIDGE_MARKER_RE = /\b(?:tb2?|rev)\s*:/i;

export function containsBridgeMarker(text: string): boolean {
  return BRIDGE_MARKER_RE.test(text);
}

/** Content rules for anything that ends up in notes (no length check). */
function checkNotesContent(text: string): void {
  if (containsBridgeMarker(text)) fail("notes.no_bridge_marker");
  if (containsUrl(text)) fail("notes.no_urls");
  if (containsLongDigitRun(text)) fail("notes.no_long_digit_runs");
  if (containsCurrency(text)) fail("notes.no_currency");
}

export function validateNotes(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") fail("notes.invalid_type");
  const notes = value.trim();
  if (notes.length > LIMITS.notesMaxLength) fail("notes.max_length");
  checkNotesContent(notes);
  return notes;
}

/**
 * One line to append to notes (append_note, cancel and reopen reasons). Must be non-empty,
 * single-line, and pass the notes content rules. The merged-length check is the caller's.
 */
export function validateNoteLine(value: unknown): string {
  if (typeof value !== "string") fail("notes.invalid_type");
  const line = value.replace(/\s+/g, " ").trim();
  if (line.length === 0) fail("notes.required");
  if (line.length > LIMITS.notesMaxLength) fail("notes.max_length");
  checkNotesContent(line);
  return line;
}

export function validateWaitingOn(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") fail("waiting_on.invalid_type");
  const w = value.trim();
  if (w.length === 0) return null;
  if (w.length > LIMITS.waitingOnMaxLength) fail("waiting_on.max_length");
  if (containsUrl(w)) fail("waiting_on.no_urls");
  if (containsLongDigitRun(w)) fail("waiting_on.no_long_digit_runs");
  if (containsBridgeMarker(w)) fail("waiting_on.no_bridge_marker");
  return w;
}

const SOURCE_REF_RE = /^(?:(?:cal|gmail|duet|notion):\S+|bill:[^\s:]+:\d{4}-(?:0[1-9]|1[0-2]))$/;

export function validateSourceRef(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") fail("source_ref.invalid_type");
  if (value.length > LIMITS.sourceRefMaxLength) fail("source_ref.max_length");
  if (!SOURCE_REF_RE.test(value)) fail("source_ref.invalid_format");
  return value;
}

/** `requested_by_sparsh: true` needs a short, non-empty reason. Returns the trimmed reason or null. */
export function validateRequest(requested: unknown, reason: unknown): string | null {
  if (requested !== true) return null;
  if (typeof reason !== "string" || reason.trim().length === 0) fail("request_reason.required");
  const r = reason.trim();
  if (r.length > LIMITS.requestReasonMaxLength) fail("request_reason.max_length");
  // Same content rules as notes: the reason is stored in task_events and returned by get_task.
  if (containsBridgeMarker(r)) fail("request_reason.no_bridge_marker");
  if (containsUrl(r)) fail("request_reason.no_urls");
  if (containsLongDigitRun(r)) fail("request_reason.no_long_digit_runs");
  if (containsCurrency(r)) fail("request_reason.no_currency");
  return r;
}

function oneOf<T extends string>(list: readonly T[], value: unknown, rule: ValidationRule): T {
  if (typeof value !== "string" || !(list as readonly string[]).includes(value)) fail(rule);
  return value as T;
}

function nullableOneOf<T extends string>(list: readonly T[], value: unknown, rule: ValidationRule): T | null {
  if (value === undefined || value === null) return null;
  return oneOf(list, value, rule);
}

export function validateSource(value: unknown): Source[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail("source.invalid");
  const out: Source[] = [];
  for (const v of value) {
    const s = oneOf(SOURCES, v, "source.invalid");
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

function validateBool(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") fail("needs_attention.invalid_type");
  return value;
}

function normalizeDate(
  value: unknown,
  timeZone: string,
  rule: "due_at.invalid_date" | "do_at.invalid_date" | "event_end_at.invalid_date",
): { value: string | null; hasTime: boolean } {
  if (value === undefined || value === null) return { value: null, hasTime: false };
  if (typeof value !== "string") fail(rule);
  const n = normalizeDateInput(value.trim(), timeZone);
  if (!n) fail(rule);
  return n;
}

function validateOpenStatus(value: unknown): OpenStatus {
  const s = oneOf(STATUSES, value, "status.invalid");
  if (!(OPEN_STATUSES as readonly string[]).includes(s)) fail("status.closed_not_allowed");
  return s as OpenStatus;
}

/* ------------------------------------------------------------------ */
/* Cross-field rules                                                   */
/* ------------------------------------------------------------------ */

/** Rules that depend on more than one field. Applied to the whole (merged) task. */
export function validateTaskShape(t: TaskFields, timeZone: string): void {
  if (t.kind === "event") {
    if (t.due_at === null || !t.due_has_time || t.event_end_at === null) fail("kind.event_requires_times");
    const start = parseDateTime(t.due_at, timeZone);
    const end = parseDateTime(t.event_end_at, timeZone);
    if (!start || !end) fail("kind.event_requires_times"); // date-only end_at does not parse as a date-time
    if (end.getTime() <= start.getTime()) fail("kind.event_end_after_start");
  } else if (t.event_end_at !== null) {
    fail("event_end_at.events_only");
  }
  if (t.kind === "bill" && t.due_at === null) fail("kind.bill_requires_due");
  // Closed tracking tasks (done/canceled) keep their kind; the waiting rule applies while open.
  const open = (OPEN_STATUSES as readonly string[]).includes(t.status);
  if (t.kind === "tracking" && open && (t.status !== "waiting" || t.waiting_on === null)) {
    fail("kind.tracking_requires_waiting");
  }
  if (t.status === "waiting" && t.waiting_on === null) fail("status.waiting_requires_waiting_on");
}

/* ------------------------------------------------------------------ */
/* Create and update                                                   */
/* ------------------------------------------------------------------ */

/**
 * Validate and normalize a create request. Status defaults to `waiting` for kind `tracking`
 * (the only status it allows) and `not_started` otherwise. Only open statuses are accepted.
 */
export function validateCreateInput(input: CreateTaskInput, timeZone: string): TaskFields {
  const kind = oneOf(KINDS, input.kind, "kind.invalid");
  const status: Status =
    input.status === undefined ? (kind === "tracking" ? "waiting" : "not_started") : validateOpenStatus(input.status);
  const due = normalizeDate(input.due_at, timeZone, "due_at.invalid_date");
  const doAt = normalizeDate(input.do_at, timeZone, "do_at.invalid_date");
  const end = normalizeDate(input.event_end_at, timeZone, "event_end_at.invalid_date");
  const fields: TaskFields = {
    title: validateTitle(input.title),
    kind,
    status,
    area: nullableOneOf(AREAS, input.area, "area.invalid"),
    account: input.account === undefined ? "personal" : oneOf(ACCOUNTS, input.account, "account.invalid"),
    priority: nullableOneOf(PRIORITIES, input.priority, "priority.invalid"),
    due_at: due.value,
    due_has_time: due.hasTime,
    do_at: doAt.value,
    do_has_time: doAt.hasTime,
    event_end_at: end.value,
    waiting_on: validateWaitingOn(input.waiting_on),
    needs_attention: validateBool(input.needs_attention),
    notes: validateNotes(input.notes),
    source: validateSource(input.source),
    source_ref: validateSourceRef(input.source_ref),
  };
  validateTaskShape(fields, timeZone);
  return fields;
}

export function taskToFields(t: Task): TaskFields {
  return {
    title: t.title,
    kind: t.kind,
    status: t.status,
    area: t.area,
    account: t.account,
    priority: t.priority,
    due_at: t.due_at,
    due_has_time: t.due_has_time,
    do_at: t.do_at,
    do_has_time: t.do_has_time,
    event_end_at: t.event_end_at,
    waiting_on: t.waiting_on,
    needs_attention: t.needs_attention,
    notes: t.notes,
    source: [...t.source],
    source_ref: t.source_ref,
  };
}

/**
 * Merge `changes` into `existing` and validate. Field rules run on the fields being changed
 * (stored values were validated when written, and imported legacy values must not block
 * unrelated edits); cross-field rules run on the merged task. Returns the merged fields.
 */
export function validateUpdate(existing: Task, changes: TaskChanges, timeZone: string): TaskFields {
  if (changes === null || typeof changes !== "object" || Array.isArray(changes)) fail("changes.unknown_field");
  for (const key of Object.keys(changes)) {
    if (!(EDITABLE_FIELDS as readonly string[]).includes(key)) fail("changes.unknown_field");
  }
  const has = (k: keyof TaskChanges): boolean => Object.prototype.hasOwnProperty.call(changes, k);
  const m = taskToFields(existing);

  if (has("title")) m.title = validateTitle(changes.title);
  if (has("kind")) m.kind = oneOf(KINDS, changes.kind, "kind.invalid");
  if (has("status")) m.status = validateOpenStatus(changes.status);
  if (has("area")) m.area = nullableOneOf(AREAS, changes.area, "area.invalid");
  if (has("account")) m.account = oneOf(ACCOUNTS, changes.account, "account.invalid");
  if (has("priority")) m.priority = nullableOneOf(PRIORITIES, changes.priority, "priority.invalid");
  if (has("due_at")) {
    const d = normalizeDate(changes.due_at, timeZone, "due_at.invalid_date");
    m.due_at = d.value;
    m.due_has_time = d.hasTime;
  }
  if (has("do_at")) {
    const d = normalizeDate(changes.do_at, timeZone, "do_at.invalid_date");
    m.do_at = d.value;
    m.do_has_time = d.hasTime;
  }
  if (has("event_end_at")) {
    m.event_end_at = normalizeDate(changes.event_end_at, timeZone, "event_end_at.invalid_date").value;
  }
  if (has("waiting_on")) m.waiting_on = validateWaitingOn(changes.waiting_on);
  if (has("needs_attention")) m.needs_attention = validateBool(changes.needs_attention);
  if (has("notes")) m.notes = validateNotes(changes.notes);
  if (has("source")) m.source = validateSource(changes.source);
  if (has("source_ref")) m.source_ref = validateSourceRef(changes.source_ref);

  validateTaskShape(m, timeZone);
  return m;
}
