/** Section 8.4: Things `when` (with reminder), `when_label`, and `deadline`. */
import {
  BILL_LEAD_DAYS,
  DEFAULT_TIME_BY_WEEKDAY,
  EVENT_LEAD_MINUTES,
  OVERDUE_EARLIEST_HOUR,
  OVERDUE_LATEST_HOUR,
} from "../config";
import type { Task } from "../db/schema";
import {
  addDays,
  formatWallLabel,
  parseDateOnly,
  parseDateTime,
  weekdayOf,
  zonedDate,
  zonedParts,
  zonedWallTimeToInstant,
} from "../time";

export const WHEN_ANYTIME = "anytime";
export const WHEN_ANYTIME_LABEL = "Anytime";

/** A local wall-clock minute plus the instant it denotes. */
export interface WhenMoment {
  date: string; // YYYY-MM-DD, local
  hour: number;
  minute: number;
  instant: Date;
}

export type WhenTarget = { kind: "anytime" } | ({ kind: "at" } & WhenMoment);

export interface WhenResult {
  /** `anytime` or `yyyy-mm-dd@HH:MM` (local, 24-hour); never in the past. */
  when: string;
  when_label: string;
  deadline: string | null;
  /** `when` before the overdue adjustment (hashed into the revision). */
  baseWhen: string;
  overdueAdjusted: boolean;
}

const MINUTE_MS = 60 * 1000;
const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Open decision 13.5: default reminder time for a local date, by its weekday. */
export function defaultTimeFor(date: string): { hour: number; minute: number } {
  const t = DEFAULT_TIME_BY_WEEKDAY[weekdayOf(date)];
  if (!t) throw new Error("defaultTimeFor: no default time for weekday");
  return t;
}

function atWall(date: string, hour: number, minute: number, timeZone: string): WhenTarget {
  const p = parseDateOnly(date);
  if (!p) throw new Error("atWall: invalid date");
  return { kind: "at", date, hour, minute, instant: zonedWallTimeToInstant(p.year, p.month, p.day, hour, minute, timeZone) };
}

function atDefaultTime(date: string, timeZone: string): WhenTarget {
  const t = defaultTimeFor(date);
  return atWall(date, t.hour, t.minute, timeZone);
}

/** Target for an exact instant, truncated to the minute and expressed in local wall time. */
function atInstant(instant: Date, timeZone: string): WhenTarget {
  const truncated = new Date(Math.floor(instant.getTime() / MINUTE_MS) * MINUTE_MS);
  const p = zonedParts(truncated, timeZone);
  return { kind: "at", date: zonedDate(truncated, timeZone), hour: p.hour, minute: p.minute, instant: truncated };
}

/** Local date of a stored date or date-time value, or null if malformed. */
function localDateOf(value: string, hasTime: boolean, timeZone: string): string | null {
  if (hasTime) {
    const instant = parseDateTime(value, timeZone);
    return instant ? zonedDate(instant, timeZone) : null;
  }
  return parseDateOnly(value) ? value : null;
}

/** Target for a stored do_at/due_at value: its moment if timed, else the default time on its date. */
function targetForStored(value: string, hasTime: boolean, timeZone: string): WhenTarget | null {
  if (hasTime) {
    const instant = parseDateTime(value, timeZone);
    return instant ? atInstant(instant, timeZone) : null;
  }
  return parseDateOnly(value) ? atDefaultTime(value, timeZone) : null;
}

/** Section 8.4 deadline: local calendar date of due_at, or null. */
export function computeDeadline(task: Pick<Task, "due_at" | "due_has_time">, timeZone: string): string | null {
  return task.due_at === null ? null : localDateOf(task.due_at, task.due_has_time, timeZone);
}

/**
 * The `when` target before the overdue adjustment. Rules in section 8.4 order, first match wins.
 * Malformed stored values are skipped as if absent. Events (only reachable when INCLUDE_EVENTS)
 * use rule 4 with the start moved EVENT_LEAD_MINUTES earlier.
 */
export function baseWhenTarget(task: Task, timeZone: string): WhenTarget {
  // 1. tracking or waiting → anytime
  if (task.kind === "tracking" || task.status === "waiting") return { kind: "anytime" };

  // 2. do_at
  if (task.do_at !== null) {
    const t = targetForStored(task.do_at, task.do_has_time, timeZone);
    if (t) return t;
  }

  if (task.due_at !== null) {
    // 3. bill: BILL_LEAD_DAYS before the due date, at that day's default time
    if (task.kind === "bill") {
      const dueDate = localDateOf(task.due_at, task.due_has_time, timeZone);
      if (dueDate) return atDefaultTime(addDays(dueDate, -BILL_LEAD_DAYS), timeZone);
    }
    // 4. timed due_at → that moment (events: minus the lead)
    if (task.due_has_time) {
      const instant = parseDateTime(task.due_at, timeZone);
      if (instant) {
        const lead = task.kind === "event" ? EVENT_LEAD_MINUTES * MINUTE_MS : 0;
        return atInstant(new Date(instant.getTime() - lead), timeZone);
      }
    } else if (parseDateOnly(task.due_at)) {
      // 5. date-only due_at → default time on that date
      return atDefaultTime(task.due_at, timeZone);
    }
  }

  // 6. nothing → anytime
  return { kind: "anytime" };
}

/**
 * Section 8.4 overdue slot: today at the next full hour after `now` (exactly on the hour moves to
 * the following hour), not before OVERDUE_EARLIEST_HOUR; past OVERDUE_LATEST_HOUR it moves to
 * tomorrow at tomorrow's default time. Always strictly after `now`.
 */
export function nextReminderSlot(now: Date, timeZone: string): WhenTarget {
  const today = zonedDate(now, timeZone);
  const tomorrow = (): WhenTarget => atDefaultTime(addDays(today, 1), timeZone);
  let hour = zonedParts(now, timeZone).hour + 1;
  if (hour < OVERDUE_EARLIEST_HOUR) hour = OVERDUE_EARLIEST_HOUR;
  if (hour > OVERDUE_LATEST_HOUR) return tomorrow();
  const slot = atWall(today, hour, 0, timeZone);
  if (slot.kind === "at" && slot.instant.getTime() <= now.getTime()) return tomorrow();
  return slot;
}

export function formatWhen(t: WhenTarget): string {
  return t.kind === "anytime" ? WHEN_ANYTIME : `${t.date}@${pad2(t.hour)}:${pad2(t.minute)}`;
}

export function formatWhenLabel(t: WhenTarget): string {
  return t.kind === "anytime" ? WHEN_ANYTIME_LABEL : formatWallLabel(t.date, t.hour, t.minute);
}

/** when, when_label, deadline at `now`, plus the pre-adjustment value for the revision hash. */
export function computeWhen(task: Task, now: Date, timeZone: string): WhenResult {
  const base = baseWhenTarget(task, timeZone);
  const overdue = base.kind === "at" && base.instant.getTime() < now.getTime();
  const final = overdue ? nextReminderSlot(now, timeZone) : base;
  return {
    when: formatWhen(final),
    when_label: formatWhenLabel(final),
    deadline: computeDeadline(task, timeZone),
    baseWhen: formatWhen(base),
    overdueAdjusted: overdue,
  };
}
