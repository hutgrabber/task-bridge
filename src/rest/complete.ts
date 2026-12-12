import { DEFAULT_TIMEZONE, type Env } from "../config";
import { cancelTask, completeTask, getTask, thingsCanceledNoteLine, type WriteContext } from "../db/tasks";
import { DomainError, errorResponse, jsonResponse } from "../errors";
import { normalizeDateInput, type Clock } from "../time";
import { readJsonBody } from "./body";

/** Section 8.8: at most this many items per request. */
export const MAX_COMPLETE_ITEMS = 100;

/** Task ids are ULIDs (Crockford base32, 26 characters). */
const ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** An invalid id is echoed back only if it is a short string; anything else becomes null. */
const MAX_ECHO_ID_LENGTH = 64;

export type CompleteResultKind = "completed" | "canceled" | "already_closed" | "not_found" | "error";

export interface CompleteItemResult {
  id: string | null;
  result: CompleteResultKind;
  detail?: string;
}

export interface CompleteResponse {
  ok: true;
  results: CompleteItemResult[];
  counts: Record<CompleteResultKind, number>;
}

export type CompleteOutcome = { ok: true; body: CompleteResponse } | { ok: false; response: Response };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function itemError(id: string | null, detail: string): CompleteItemResult {
  return { id, result: "error", detail };
}

/** Process one already-shape-checked item. Never throws. */
async function processItem(db: D1Database, item: Record<string, unknown>, ctx: WriteContext): Promise<CompleteItemResult> {
  const rawId = item.id;
  if (typeof rawId !== "string" || !ID_RE.test(rawId)) {
    const echo = typeof rawId === "string" && rawId.length <= MAX_ECHO_ID_LENGTH ? rawId : null;
    return itemError(echo, "invalid_id");
  }
  const id = rawId;

  const completedAt = item.completed_at;
  if (completedAt !== undefined && completedAt !== null) {
    if (typeof completedAt !== "string" || normalizeDateInput(completedAt.trim(), ctx.timeZone) === null) {
      return itemError(id, "invalid_completed_at");
    }
  }
  const canceled = item.canceled;
  if (canceled !== undefined && canceled !== null && typeof canceled !== "boolean") {
    return itemError(id, "invalid_canceled");
  }

  try {
    const task = await getTask(db, id);
    if (!task) return { id, result: "not_found" };
    if (task.status === "done" || task.status === "canceled") return { id, result: "already_closed" };

    const at = typeof completedAt === "string" ? completedAt.trim() : undefined;
    if (canceled === true) {
      const res = await cancelTask(
        db,
        {
          id,
          reason: "",
          rawNoteLine: thingsCanceledNoteLine(ctx),
          ...(at !== undefined ? { canceled_at: at } : {}),
        },
        ctx,
      );
      return { id, result: res.changed ? "canceled" : "already_closed" };
    }
    const res = await completeTask(db, { id, ...(at !== undefined ? { completed_at: at } : {}) }, ctx);
    return { id, result: res.changed ? "completed" : "already_closed" };
  } catch (err) {
    if (err instanceof DomainError) {
      if (err.code === "not_found") return { id, result: "not_found" };
      return itemError(id, err.code);
    }
    return itemError(id, "internal");
  }
}

/**
 * Apply a parsed POST /v1/complete body. Returns a batch-level error response for a malformed
 * envelope; per-item problems become per-item results and never fail the batch. Items are
 * processed sequentially, in request order, so a duplicate id reports `already_closed`.
 */
export async function applyCompletions(db: D1Database, body: unknown, ctx: WriteContext): Promise<CompleteOutcome> {
  if (!isPlainObject(body) || !Array.isArray(body.items)) {
    return { ok: false, response: errorResponse("bad_request", "Body must be an object with an items array.") };
  }
  const items: unknown[] = body.items;
  if (items.length > MAX_COMPLETE_ITEMS) {
    return {
      ok: false,
      response: errorResponse("too_many_items", `At most ${MAX_COMPLETE_ITEMS} items per request.`),
    };
  }
  if (!items.every(isPlainObject)) {
    return { ok: false, response: errorResponse("bad_request", "Every entry in items must be an object.") };
  }

  const counts: Record<CompleteResultKind, number> = {
    completed: 0,
    canceled: 0,
    already_closed: 0,
    not_found: 0,
    error: 0,
  };
  const results: CompleteItemResult[] = [];
  for (const item of items as Record<string, unknown>[]) {
    const r = await processItem(db, item, ctx);
    counts[r.result]++;
    results.push(r);
  }
  return { ok: true, body: { ok: true, results, counts } };
}

/** POST /v1/complete (section 8.8). Logs one line with counts and duration only. */
export async function handleComplete(request: Request, env: Env, clock: Clock): Promise<Response> {
  const started = performance.now();
  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const ctx: WriteContext = { actor: "shortcut", clock, timeZone: env.TIMEZONE || DEFAULT_TIMEZONE };
  const outcome = await applyCompletions(env.DB, parsed.value, ctx);
  if (!outcome.ok) return outcome.response;

  console.log(JSON.stringify({ event: "complete", ...outcome.body.counts, ms: Math.round(performance.now() - started) }));
  return jsonResponse(outcome.body);
}
