/** Section 8.3: Things tags. */
import { TAG_BRIDGE, TAG_HIGH, TAG_MEDIUM, TAG_URGENT, TAG_WAITING, URGENT_WINDOW_HOURS } from "../config";
import type { Task } from "../db/schema";
import { effectiveDueInstant } from "../time";

const HOUR_MS = 60 * 60 * 1000;

/**
 * Open decision 13.4, the only place the urgent rule lives.
 * Urgent when (priority high and the effective due moment is within URGENT_WINDOW_HOURS from
 * now, inclusive) or (overdue and needs_attention). Date-only deadlines are due at 23:59:59 local.
 */
export function isUrgent(
  task: Pick<Task, "priority" | "due_at" | "due_has_time" | "needs_attention">,
  now: Date,
  timeZone: string,
): boolean {
  const due = effectiveDueInstant(task.due_at, task.due_has_time, timeZone);
  if (!due) return false;
  const untilDue = due.getTime() - now.getTime();
  if (task.priority === "high" && untilDue >= 0 && untilDue <= URGENT_WINDOW_HOURS * HOUR_MS) return true;
  return untilDue < 0 && task.needs_attention;
}

function isWaiting(task: Pick<Task, "kind" | "status">): boolean {
  return task.kind === "tracking" || task.status === "waiting";
}

/**
 * Tags for a task given whether it is urgent. Order is fixed: Bridge, then Waiting | Urgent+!! |
 * !! | ! | nothing (first matching row of the 8.3 table).
 */
export function tagsFor(task: Pick<Task, "kind" | "status" | "priority">, urgent: boolean): string[] {
  if (isWaiting(task)) return [TAG_BRIDGE, TAG_WAITING];
  if (urgent) return [TAG_BRIDGE, TAG_URGENT, TAG_HIGH];
  if (task.priority === "high") return [TAG_BRIDGE, TAG_HIGH];
  if (task.priority === "medium") return [TAG_BRIDGE, TAG_MEDIUM];
  return [TAG_BRIDGE];
}

/** Tags sent to Things at `now`. */
export function computeTags(task: Task, now: Date, timeZone: string): string[] {
  return tagsFor(task, isUrgent(task, now, timeZone));
}
