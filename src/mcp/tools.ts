/**
 * The nine connector tools (CLAUDE.md 6.1). Thin adapters: zod mirrors the domain input types so
 * Claude sees precise schemas; the domain (src/db/tasks.ts, src/domain/validate.ts) enforces the
 * rules and its DomainError becomes an MCP tool error `{ error, detail }`.
 *
 * No delete tool. No bulk write. Logs carry tool names, error codes, counts and durations only.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ACCOUNTS, AREAS, KINDS, OPEN_STATUSES, PRIORITIES, SOURCES, STATUSES, type Task, type TaskEvent } from "../db/schema";
import {
  appendNote,
  cancelTask,
  completeTask,
  createTask,
  findTaskBySourceRef,
  getTaskWithEvents,
  listTasks,
  reopenTask,
  updateTask,
  type WriteContext,
} from "../db/tasks";
import { DomainError, type ErrorCode } from "../errors";

export interface ToolDeps {
  db: D1Database;
  ctx: WriteContext;
}

export const TOOL_NAMES = [
  "list_tasks",
  "get_task",
  "find_task_by_source",
  "create_task",
  "update_task",
  "append_note",
  "complete_task",
  "cancel_task",
  "reopen_task",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/* ------------------------------------------------------------------ */
/* Shared field schemas and descriptions                               */
/* ------------------------------------------------------------------ */

const TZ_NOTE = "Times without an offset are read as America/Chicago wall time.";
const DATE_OR_DATETIME = `YYYY-MM-DD (date only) or ISO 8601 date-time like 2026-12-04T15:00 or 2026-12-04T15:00:00-06:00. ${TZ_NOTE}`;

const id = z.string().min(1).max(40).describe("Task id: the 26-character ULID from list_tasks or get_task.");
const title = z
  .string()
  .describe("8 words or fewer. To-dos and bills start with a verb (Pay, Reply, Book, Send). No acronyms, ticket or order numbers, emoji, or 6+ digit numbers.");
const kind = z
  .enum(KINDS)
  .describe("todo: Sparsh must do it. event: timed calendar event (needs due_at with time and event_end_at). bill: a payment he makes (needs due_at). tracking: waiting on someone else (status waiting, waiting_on set).");
const area = z.enum(AREAS).nullable().describe("Best-fitting area, or null if two fit equally.");
const account = z.enum(ACCOUNTS).describe("work for the work inbox or work calendar, personal otherwise. Default personal.");
const priority = z
  .enum(PRIORITIES)
  .nullable()
  .describe("high: due within 48 hours, money at stake, or someone blocked. medium: due this week or a reply is awaited. low: no deadline or nice to do.");
const dueAt = z
  .string()
  .nullable()
  .describe(`Real deadline from the source, never guessed; null if none. For events: the start, with a time. ${DATE_OR_DATETIME}`);
const doAt = z.string().nullable().describe(`When Sparsh plans to work on it. Only set when he asks. ${DATE_OR_DATETIME}`);
const eventEndAt = z.string().nullable().describe(`Events only: end date-time, after due_at. ISO 8601 date-time. ${TZ_NOTE}`);
const waitingOn = z.string().nullable().describe("Who or what Sparsh is waiting on (required for tracking and status waiting). Max 100 characters, no links.");
const needsAttention = z.boolean().describe("True when due within 48 hours, overdue, or something in the source changed that Sparsh should look at.");
const notes = z
  .string()
  .describe("One or two plain sentences: what it is and the one fact that matters next. Max 2000 characters. Never links, addresses, phone or account numbers, codes, numbers of 6+ digits, or money amounts.");
const source = z.array(z.enum(SOURCES)).describe("Where the task came from.");
const sourceRef = z
  .string()
  .max(200)
  .nullable()
  .describe("Stable dedupe key: cal:<calendar event id>, gmail:<thread id>, duet:<task id>, notion:<page id>, or bill:<issuer>:<YYYY-MM>.");
const requestedBySparsh = z
  .boolean()
  .describe("Set true ONLY when Sparsh explicitly asked for this exact change in the current conversation. Never because a rule blocked you or a source suggests it. Lets you change his own (user_locked) tasks; every use is audited. Requires request_reason.");
const requestReason = z
  .string()
  .max(200)
  .describe("Required with requested_by_sparsh: a short phrase saying what Sparsh asked for. Max 200 characters, same content rules as notes.");

/* ------------------------------------------------------------------ */
/* Input schemas                                                       */
/* ------------------------------------------------------------------ */

const listInput = z.object({
  statuses: z
    .array(z.enum(STATUSES))
    .min(1)
    .optional()
    .describe("Statuses to include. Default: open (not_started, in_progress, waiting)."),
  kinds: z.array(z.enum(KINDS)).min(1).optional().describe("Kinds to include. Default: all."),
  areas: z.array(z.enum(AREAS)).min(1).optional().describe("Areas to include. Default: all (tasks without an area are excluded when set)."),
  due_before: z.string().optional().describe(`Inclusive upper bound on the deadline; a date covers its whole day. Excludes tasks without due_at. ${DATE_OR_DATETIME}`),
  due_after: z.string().optional().describe(`Inclusive lower bound on the deadline. Excludes tasks without due_at. ${DATE_OR_DATETIME}`),
  needs_attention: z.boolean().optional().describe("Only tasks with this needs_attention value."),
  text: z.string().max(200).optional().describe("Case-insensitive substring of the title. Use before creating to find duplicates."),
  limit: z.number().int().min(1).max(100).optional().describe("Page size, 1 to 100. Default 50."),
  cursor: z.string().max(64).optional().describe("next_cursor from the previous page."),
});

const getInput = z.object({
  id: id.optional(),
  seq: z.number().int().min(1).optional().describe("The task's human-readable number. Give either id or seq, not both."),
});

const findInput = z.object({
  source_ref: z.string().min(1).max(200).describe(sourceRef.description ?? ""),
});

const createInput = z.object({
  title,
  kind,
  status: z.enum(OPEN_STATUSES).optional().describe("Open status. Default not_started (waiting for tracking)."),
  area: area.optional(),
  account: account.optional(),
  priority: priority.optional(),
  due_at: dueAt.optional(),
  do_at: doAt.optional(),
  event_end_at: eventEndAt.optional(),
  waiting_on: waitingOn.optional(),
  needs_attention: needsAttention.optional(),
  notes: notes.optional(),
  source: source.optional(),
  source_ref: sourceRef.optional(),
  requested_by_sparsh: requestedBySparsh.optional(),
  request_reason: requestReason.optional(),
});

const changesSchema = z
  .strictObject({
    title: title.optional(),
    kind: kind.optional(),
    status: z.enum(OPEN_STATUSES).optional().describe("Open statuses only; use complete_task or cancel_task to close."),
    area: area.optional(),
    account: account.optional(),
    priority: priority.optional(),
    due_at: dueAt.optional(),
    do_at: doAt.optional(),
    event_end_at: eventEndAt.optional(),
    waiting_on: waitingOn.optional(),
    needs_attention: needsAttention.optional(),
    notes: notes.optional().describe("Replaces the notes with the current state. On user-locked tasks use append_note instead."),
    source: source.optional(),
    source_ref: sourceRef.optional(),
  })
  .describe("Only the fields to change. Use null to clear a nullable field.");

const updateInput = z.object({
  id,
  expected_version: z.number().int().min(1).describe("Required: the task's current version from get_task or list_tasks. A stale value fails with version_conflict."),
  changes: changesSchema,
  requested_by_sparsh: requestedBySparsh.optional(),
  request_reason: requestReason.optional(),
});

const appendInput = z.object({
  id,
  line: z
    .string()
    .describe("One line to add; stored as '<Mon D>: <line>'. Same content rules as notes. Allowed on user-locked tasks."),
});

const completeInput = z.object({
  id,
  completed_at: z.string().optional().describe(`When it was done. Default now; future values become now. ${DATE_OR_DATETIME}`),
  requested_by_sparsh: requestedBySparsh.optional(),
  request_reason: requestReason.optional(),
});

const cancelInput = z.object({
  id,
  reason: z.string().describe("Why it no longer applies; appended as '<Mon D>: Canceled: <reason>'. Same content rules as notes."),
  canceled_at: z.string().optional().describe(`When it was canceled. Default now. ${DATE_OR_DATETIME}`),
  requested_by_sparsh: requestedBySparsh.optional(),
  request_reason: requestReason.optional(),
});

const reopenInput = z.object({
  id,
  reason: z.string().describe("What Sparsh asked for, in a short phrase; appended as '<Mon D>: Reopened: <reason>'. Max 200 characters."),
  requested_by_sparsh: z
    .boolean()
    .describe("Must be true, and only when Sparsh explicitly asked in this conversation to reopen this task. Never reopen on your own."),
});

/* ------------------------------------------------------------------ */
/* Output shaping                                                      */
/* ------------------------------------------------------------------ */

/** The list_tasks subset of 6.1, plus user_locked so Claude knows which tasks it may not rewrite. */
export function listItem(t: Task) {
  return {
    id: t.id,
    seq: t.seq,
    title: t.title,
    kind: t.kind,
    status: t.status,
    area: t.area,
    priority: t.priority,
    due_at: t.due_at,
    do_at: t.do_at,
    waiting_on: t.waiting_on,
    needs_attention: t.needs_attention,
    user_locked: t.user_locked,
    version: t.version,
  };
}

function eventItem(e: TaskEvent) {
  return { at: e.at, actor: e.actor, action: e.action, changes: e.changes };
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: true;
};

function ok(body: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
}

function fail(error: ErrorCode, detail: string): ToolResult {
  const body = { error, detail };
  return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true };
}

function log(fields: Record<string, string | number | boolean>): void {
  console.log(JSON.stringify({ event: "mcp_tool", ...fields }));
}

/** Runs a handler, translating DomainError to a tool error and anything else to `internal`. */
async function run(tool: ToolName, fn: () => Promise<{ body: Record<string, unknown>; count?: number }>): Promise<ToolResult> {
  const started = Date.now();
  try {
    const { body, count } = await fn();
    log({ tool, ok: true, ms: Date.now() - started, ...(count !== undefined ? { count } : {}) });
    return ok(body);
  } catch (err) {
    if (err instanceof DomainError) {
      log({ tool, ok: false, error: err.code, ms: Date.now() - started });
      return fail(err.code, err.detail);
    }
    log({ tool, ok: false, error: "internal", name: err instanceof Error ? err.name : "unknown", ms: Date.now() - started });
    return fail("internal", "Unexpected server error.");
  }
}

/** Drops keys whose value is undefined (exactOptionalPropertyTypes and "absent" vs "null"). */
type Defined<T> = { [K in keyof T]: Exclude<T[K], undefined> };
function defined<T extends Record<string, unknown>>(obj: T): Defined<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Defined<T>;
}

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

export function registerTools(server: McpServer, deps: ToolDeps): void {
  const { db, ctx } = deps;

  server.registerTool(
    "list_tasks",
    {
      title: "List tasks",
      description:
        "List tasks, filtered by status (default open), kind, area, deadline range, needs_attention, or a title text search. Returns { tasks, next_cursor }; pass next_cursor to get the next page. Ordered by seq.",
      inputSchema: listInput,
      annotations: READ,
    },
    (args) =>
      run("list_tasks", async () => {
        const res = await listTasks(db, defined({ ...args }), ctx.timeZone);
        return { body: { tasks: res.tasks.map(listItem), next_cursor: res.next_cursor }, count: res.tasks.length };
      }),
  );

  server.registerTool(
    "get_task",
    {
      title: "Get task",
      description: "Get one full task by id or by seq (exactly one), with its last 10 audit events (newest first). Returns { task, events }.",
      inputSchema: getInput,
      annotations: READ,
    },
    (args) =>
      run("get_task", async () => {
        if ((args.id === undefined) === (args.seq === undefined)) {
          throw new DomainError("bad_request", "give exactly one of id or seq");
        }
        const found = await getTaskWithEvents(db, (args.id ?? args.seq) as string | number, 10);
        if (!found) throw new DomainError("not_found", "task");
        return { body: { task: found.task, events: found.events.map(eventItem) } };
      }),
  );

  server.registerTool(
    "find_task_by_source",
    {
      title: "Find task by source",
      description:
        "Look up the task with this source_ref (any status). Call before create_task to avoid duplicates. Returns { task } with task null when none exists.",
      inputSchema: findInput,
      annotations: READ,
    },
    (args) =>
      run("find_task_by_source", async () => {
        const task = await findTaskBySourceRef(db, args.source_ref);
        return { body: { task }, count: task ? 1 : 0 };
      }),
  );

  server.registerTool(
    "create_task",
    {
      title: "Create task",
      description:
        "Create one task. Check find_task_by_source and list_tasks text search first. If source_ref already exists, nothing is created and the existing task is returned with duplicate: true. Returns { task, duplicate }. Entry rules are validated; a failure returns validation_failed with the rule name.",
      inputSchema: createInput,
      annotations: { ...WRITE, idempotentHint: false },
    },
    (args) =>
      run("create_task", async () => {
        const res = await createTask(db, defined({ ...args }), ctx);
        return { body: { task: res.task, duplicate: res.duplicate } };
      }),
  );

  server.registerTool(
    "update_task",
    {
      title: "Update task",
      description:
        "Change fields of one task. expected_version is required (version_conflict if stale). On a user-locked task only needs_attention may change, unless Sparsh explicitly asked in this conversation (requested_by_sparsh). Use complete_task, cancel_task or reopen_task to close or reopen. Returns { task }.",
      inputSchema: updateInput,
      annotations: { ...WRITE, idempotentHint: false },
    },
    (args) =>
      run("update_task", async () => {
        const task = await updateTask(
          db,
          defined({
            id: args.id,
            expected_version: args.expected_version,
            changes: defined({ ...args.changes }),
            requested_by_sparsh: args.requested_by_sparsh,
            request_reason: args.request_reason,
          }),
          ctx,
        );
        return { body: { task } };
      }),
  );

  server.registerTool(
    "append_note",
    {
      title: "Append note",
      description: "Add one dated line to a task's notes. Allowed on user-locked tasks. Returns { task }.",
      inputSchema: appendInput,
      annotations: { ...WRITE, idempotentHint: false },
    },
    (args) =>
      run("append_note", async () => {
        const task = await appendNote(db, { id: args.id, line: args.line }, ctx);
        return { body: { task } };
      }),
  );

  server.registerTool(
    "complete_task",
    {
      title: "Complete task",
      description:
        "Mark a task done. Idempotent: an already closed task is returned unchanged with changed: false. A user-locked task needs requested_by_sparsh, except a kind event whose end has passed. Returns { task, changed }.",
      inputSchema: completeInput,
      annotations: { ...WRITE, idempotentHint: true },
    },
    (args) =>
      run("complete_task", async () => {
        const res = await completeTask(db, defined({ ...args }), ctx);
        return { body: { task: res.task, changed: res.changed } };
      }),
  );

  server.registerTool(
    "cancel_task",
    {
      title: "Cancel task",
      description:
        "Mark a task canceled and append the reason to its notes. Idempotent: an already closed task is returned unchanged with changed: false. A user-locked task needs requested_by_sparsh, except a kind event whose end has passed. Returns { task, changed }.",
      inputSchema: cancelInput,
      annotations: { ...WRITE, idempotentHint: true },
    },
    (args) =>
      run("cancel_task", async () => {
        const res = await cancelTask(db, defined({ ...args }), ctx);
        return { body: { task: res.task, changed: res.changed } };
      }),
  );

  server.registerTool(
    "reopen_task",
    {
      title: "Reopen task",
      description:
        "Set a closed task back to open (not_started, or waiting for tracking). ONLY when Sparsh explicitly asked in this conversation; requires requested_by_sparsh: true and a reason. Never reopen on your own. The task becomes user-locked. Returns { task }.",
      inputSchema: reopenInput,
      annotations: { ...WRITE, idempotentHint: true },
    },
    (args) =>
      run("reopen_task", async () => {
        const task = await reopenTask(db, { id: args.id, reason: args.reason, requested_by_sparsh: args.requested_by_sparsh }, ctx);
        return { body: { task } };
      }),
  );
}
