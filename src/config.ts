/** Typed environment for the Worker. Secrets are declared here but never logged. */
export interface Env {
  DB: D1Database;
  /** Worker secret: REST bearer token for /v1/* (section 5.1). */
  BRIDGE_TOKEN: string;
  /** Worker variable: IANA zone for all local-time logic. */
  TIMEZONE: string;
  /** Optional build identifier, set by the deploy workflow. */
  GIT_SHA?: string;
}

export const DEFAULT_TIMEZONE = "America/Chicago";
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;

/* ------------------------------------------------------------------ */
/* Mapping tunables (CLAUDE.md section 8 and open decisions in 13).   */
/* Each open decision lives in exactly one constant so it is easy to  */
/* change.                                                            */
/* ------------------------------------------------------------------ */

/** Open decision 13.2: send `event` tasks to Things. */
export const INCLUDE_EVENTS = false;
/** Section 8.1: how far back closed tasks are reported in `closed[]`. */
export const CLOSED_LOOKBACK_DAYS = 14;
/** Open decision 13.4: a high-priority task due within this many hours is urgent. */
export const URGENT_WINDOW_HOURS = 24;
/** Open decision 13.6: bill reminders fire this many days before the due date. */
export const BILL_LEAD_DAYS = 2;
/** Section 8.4: event reminders fire this many minutes before the start. */
export const EVENT_LEAD_MINUTES = 30;
/** Section 8.5: maximum characters of task notes copied to Things. */
export const NOTES_CAP = 2000;

export interface WallClockTime {
  hour: number;
  minute: number;
}

/**
 * Open decision 13.5: default reminder time for date-only items, by weekday of the target date
 * (index 0 = Sunday ... 6 = Saturday). Monday and Friday are work-from-home days (09:00),
 * Tuesday to Thursday are office days (12:00), weekends 10:00.
 */
export const DEFAULT_TIME_BY_WEEKDAY: readonly WallClockTime[] = [
  { hour: 10, minute: 0 }, // Sun
  { hour: 9, minute: 0 }, // Mon
  { hour: 12, minute: 0 }, // Tue
  { hour: 12, minute: 0 }, // Wed
  { hour: 12, minute: 0 }, // Thu
  { hour: 9, minute: 0 }, // Fri
  { hour: 10, minute: 0 }, // Sat
];

/** Section 8.4 overdue rule: a rescheduled reminder is never earlier than this hour today... */
export const OVERDUE_EARLIEST_HOUR = 7;
/** ...and never later than this hour (past it, the reminder moves to tomorrow's default time). */
export const OVERDUE_LATEST_HOUR = 21;

/** Things tag titles (section 7.1). Open decision 13.7: `!!`/`!` may fall back to `P1`/`P2`. */
export const TAG_BRIDGE = "Bridge";
export const TAG_WAITING = "Waiting";
export const TAG_URGENT = "Urgent";
export const TAG_HIGH = "!!";
export const TAG_MEDIUM = "!";
