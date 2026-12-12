/** Section 8.1: which tasks go to Things as items, and which closed tasks are reported. */
import { CLOSED_LOOKBACK_DAYS, INCLUDE_EVENTS } from "../config";
import type { Kind, Task } from "../db/schema";
import { isOpenStatus } from "../db/schema";
import { parseDateTime, toZonedIso } from "../time";

export interface MappingOptions {
  timeZone: string;
  /** Default INCLUDE_EVENTS. */
  includeEvents?: boolean;
  /** Default CLOSED_LOOKBACK_DAYS. */
  closedLookbackDays?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const ITEM_KINDS: readonly Kind[] = ["todo", "bill", "tracking"];

function lookbackDays(opts: MappingOptions): number {
  return opts.closedLookbackDays ?? CLOSED_LOOKBACK_DAYS;
}

/** Start of the closed window as a storage-format timestamp (now minus the lookback, in exact days). */
export function closedSince(now: Date, opts: MappingOptions): string {
  return toZonedIso(new Date(now.getTime() - lookbackDays(opts) * DAY_MS), opts.timeZone);
}

/** Section 8.1 `items` rule: open status, kind todo/bill/tracking (plus event when enabled). */
export function isIncluded(task: Task, opts: MappingOptions): boolean {
  if (!isOpenStatus(task.status)) return false;
  if (ITEM_KINDS.includes(task.kind)) return true;
  return task.kind === "event" && (opts.includeEvents ?? INCLUDE_EVENTS);
}

/**
 * The timestamp a closed task closed at.
 * done: completed_at. canceled: completed_at when set (cancellations from Things carry one),
 * else updated_at. A done row without completed_at (should not exist) falls back to updated_at.
 */
export function closedAt(task: Task): string {
  return task.completed_at ?? task.updated_at;
}

/** Section 8.1 `closed` rule: done or canceled, closed at or after `closedSince(now)`. */
export function isClosedInWindow(task: Task, now: Date, opts: MappingOptions): boolean {
  if (task.status !== "done" && task.status !== "canceled") return false;
  const at = parseDateTime(closedAt(task), opts.timeZone);
  if (!at) return false;
  return at.getTime() >= now.getTime() - lookbackDays(opts) * DAY_MS;
}
