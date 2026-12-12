/**
 * Time zone helpers. All local-time logic goes through here, using Intl.DateTimeFormat
 * so daylight saving time is handled by the runtime's time zone database.
 *
 * Nothing in the codebase should call `new Date()` for "now" directly: take a Clock so
 * tests can inject fixed instants.
 */

export type Clock = () => Date;
export const systemClock: Clock = () => new Date();

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number;
  second: number;
  /** 0 = Sunday ... 6 = Saturday */
  weekday: number;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatterCache.set(timeZone, f);
  }
  return f;
}

/** Wall-clock parts of `instant` in `timeZone`. */
export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  const hour = Number(get("hour"));
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: hour === 24 ? 0 : hour,
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: WEEKDAYS[get("weekday")] ?? 0,
  };
}

/** Offset of `timeZone` from UTC at `instant`, in minutes (Chicago is -360 or -300). */
export function offsetMinutes(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncated = Math.floor(instant.getTime() / 1000) * 1000;
  return Math.round((asUtc - truncated) / 60000);
}

const pad2 = (n: number): string => String(n).padStart(2, "0");
const pad4 = (n: number): string => String(n).padStart(4, "0");

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** ISO 8601 in local time with offset, seconds precision: `2026-12-02T09:00:00-06:00`. */
export function toZonedIso(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  const off = offsetMinutes(instant, timeZone);
  return (
    `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}` +
    `T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${formatOffset(off)}`
  );
}

/** Local calendar date `YYYY-MM-DD` of `instant` in `timeZone`. */
export function zonedDate(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  return `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}`;
}

/**
 * Instant for a wall-clock time in `timeZone`.
 * - Times inside the spring-forward gap (02:00-02:59 on the March change day in Chicago)
 *   resolve to the instant after the gap (02:30 becomes 03:30 daylight time).
 * - Ambiguous times in the fall-back hour resolve to the first occurrence (daylight time).
 */
export function zonedWallTimeToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const o1 = offsetMinutes(new Date(guess), timeZone);
  const t1 = guess - o1 * 60000;
  const o2 = offsetMinutes(new Date(t1), timeZone);
  if (o1 === o2) return new Date(t1);

  const t2 = guess - o2 * 60000;
  const matches = (t: number): boolean => {
    const p = zonedParts(new Date(t), timeZone);
    return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
  };
  const candidates = [t1, t2].filter(matches).sort((a, b) => a - b);
  if (candidates.length > 0) return new Date(candidates[0] as number);
  return new Date(Math.max(t1, t2)); // in the gap: take the later instant
}

/* ------------------------------------------------------------------ */
/* Date-only strings (YYYY-MM-DD). Arithmetic is done in UTC so it is */
/* independent of any time zone.                                      */
/* ------------------------------------------------------------------ */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface DateParts {
  year: number;
  month: number;
  day: number;
}

export function parseDateOnly(value: string): DateParts | null {
  const m = DATE_RE.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return { year, month, day };
}

export function isDateOnly(value: string): boolean {
  return parseDateOnly(value) !== null;
}

/** Add `days` (may be negative) to a `YYYY-MM-DD` string. Throws on invalid input. */
export function addDays(date: string, days: number): string {
  const p = parseDateOnly(date);
  if (!p) throw new Error("addDays: invalid date");
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** Weekday of a `YYYY-MM-DD` string: 0 = Sunday ... 6 = Saturday. Throws on invalid input. */
export function weekdayOf(date: string): number {
  const p = parseDateOnly(date);
  if (!p) throw new Error("weekdayOf: invalid date");
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
}

/* ------------------------------------------------------------------ */
/* Parsing inputs from callers                                         */
/* ------------------------------------------------------------------ */

const DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?$/;

/**
 * Parse an ISO 8601 date-time. With an offset (`Z` or `±HH:MM`) the offset is used;
 * without one the value is read as wall-clock time in `timeZone`.
 * Returns null for anything malformed or out of range.
 */
export function parseDateTime(value: string, timeZone: string): Date | null {
  const m = DATETIME_RE.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const offset = m[7];

  if (!parseDateOnly(`${m[1]}-${m[2]}-${m[3]}`)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  if (offset === undefined) {
    const base = zonedWallTimeToInstant(year, month, day, hour, minute, timeZone);
    return new Date(base.getTime() + second * 1000);
  }

  let offMinutes = 0;
  if (offset !== "Z") {
    const sign = offset.startsWith("-") ? -1 : 1;
    const oh = Number(offset.slice(1, 3));
    const om = Number(offset.slice(4, 6));
    if (oh > 14 || om > 59) return null;
    offMinutes = sign * (oh * 60 + om);
  }
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second) - offMinutes * 60000);
}

export type DateInput = { kind: "date"; date: string } | { kind: "datetime"; instant: Date };

/** Accepts `YYYY-MM-DD` or an ISO 8601 date-time (offset optional, see parseDateTime). */
export function parseDateInput(value: string, timeZone: string): DateInput | null {
  if (DATE_RE.test(value)) {
    return isDateOnly(value) ? { kind: "date", date: value } : null;
  }
  const instant = parseDateTime(value, timeZone);
  return instant ? { kind: "datetime", instant } : null;
}

/**
 * Normalize a caller-supplied date or date-time to the storage format
 * (see schema.ts): date-only stays `YYYY-MM-DD`; date-times become Chicago-offset ISO.
 */
export function normalizeDateInput(
  value: string,
  timeZone: string,
): { value: string; hasTime: boolean } | null {
  const parsed = parseDateInput(value, timeZone);
  if (!parsed) return null;
  if (parsed.kind === "date") return { value: parsed.date, hasTime: false };
  return { value: toZonedIso(parsed.instant, timeZone), hasTime: true };
}

/**
 * The instant a deadline falls due, used by every "due within N hours" and "overdue" rule
 * (needs_attention, the Urgent tag, priority hints) so they all agree.
 * - Timed: the stored instant.
 * - Date-only: 23:59:59 local time on that date (a deadline of "Friday" is met until Friday ends).
 * Returns null when there is no deadline or the value is malformed.
 */
export function effectiveDueInstant(dueAt: string | null, hasTime: boolean, timeZone: string): Date | null {
  if (dueAt === null) return null;
  if (hasTime) return parseDateTime(dueAt, timeZone);
  const p = parseDateOnly(dueAt);
  if (!p) return null;
  const start = zonedWallTimeToInstant(p.year, p.month, p.day, 23, 59, timeZone);
  return new Date(start.getTime() + 59 * 1000);
}

/* ------------------------------------------------------------------ */
/* Display labels                                                      */
/* ------------------------------------------------------------------ */

const WEEKDAY_ABBR = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * Human label for a local wall-clock time: `Wed Dec 2, 12:00 PM`.
 * English abbreviations, no leading zero on the day or hour. Throws on an invalid date.
 */
export function formatWallLabel(date: string, hour: number, minute: number): string {
  const p = parseDateOnly(date);
  if (!p) throw new Error("formatWallLabel: invalid date");
  const weekday = WEEKDAY_ABBR[weekdayOf(date)];
  const month = MONTH_ABBR[p.month - 1];
  const suffix = hour < 12 ? "AM" : "PM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${weekday} ${month} ${p.day}, ${h12}:${pad2(minute)} ${suffix}`;
}
