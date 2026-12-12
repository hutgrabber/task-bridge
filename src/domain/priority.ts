/**
 * Priority and needs_attention HINTS (CLAUDE.md 6.3). Nothing here is enforced: validation
 * only checks that priority is one of the allowed values. Claude (and later the updater job)
 * may use these to pick values, and mapping code may use the same due-moment rule.
 *
 * All rules use effectiveDueInstant: a timed deadline is its instant; a date-only deadline
 * falls due at 23:59:59 local time on that date.
 */
import { isOpenStatus, type Priority, type Task } from "../db/schema";
import { effectiveDueInstant } from "../time";

type DueFields = Pick<Task, "due_at" | "due_has_time">;
type DueStatusFields = DueFields & Pick<Task, "status">;

const HOUR_MS = 60 * 60 * 1000;

function dueInstant(task: DueFields, timeZone: string): Date | null {
  return effectiveDueInstant(task.due_at, task.due_has_time, timeZone);
}

/** The due moment has passed. Tasks without a deadline are never overdue. */
export function isOverdue(task: DueFields, now: Date, timeZone: string): boolean {
  const due = dueInstant(task, timeZone);
  return due !== null && due.getTime() < now.getTime();
}

/** The due moment is in [now, now + hours]. Overdue tasks are NOT included (see isOverdue). */
export function isDueWithinHours(task: DueFields, hours: number, now: Date, timeZone: string): boolean {
  const due = dueInstant(task, timeZone);
  if (due === null) return false;
  const t = due.getTime();
  return t >= now.getTime() && t <= now.getTime() + hours * HOUR_MS;
}

/** Open task due within 48 hours or overdue. Source changes are a separate, human judgment. */
export function shouldNeedAttention(task: DueStatusFields, now: Date, timeZone: string): boolean {
  if (!isOpenStatus(task.status)) return false;
  return isOverdue(task, now, timeZone) || isDueWithinHours(task, 48, now, timeZone);
}

/**
 * Deadline-only suggestion: high if due within 48 hours or overdue, medium if due within
 * 7 days, else low. It cannot see money at stake or someone blocked, which also make a task
 * high (6.3), so treat it as a floor for Claude to raise, not a final answer.
 */
export function suggestPriority(task: DueFields, now: Date, timeZone: string): Priority {
  if (isOverdue(task, now, timeZone) || isDueWithinHours(task, 48, now, timeZone)) return "high";
  if (isDueWithinHours(task, 7 * 24, now, timeZone)) return "medium";
  return "low";
}
