import { describe, expect, it } from "vitest";
import {
  addDays,
  isDateOnly,
  normalizeDateInput,
  offsetMinutes,
  parseDateInput,
  parseDateTime,
  toZonedIso,
  weekdayOf,
  zonedDate,
  zonedParts,
  zonedWallTimeToInstant,
} from "../src/time";

const TZ = "America/Chicago";

describe("offsets and daylight saving time (2026: Mar 8 and Nov 1)", () => {
  it("standard time in winter is -06:00", () => {
    expect(offsetMinutes(new Date("2026-01-15T12:00:00Z"), TZ)).toBe(-360);
  });

  it("daylight time in summer is -05:00", () => {
    expect(offsetMinutes(new Date("2026-07-15T12:00:00Z"), TZ)).toBe(-300);
  });

  it("switches to daylight time at 08:00 UTC on March 8", () => {
    expect(toZonedIso(new Date("2026-03-08T07:59:00Z"), TZ)).toBe("2026-03-08T01:59:00-06:00");
    expect(toZonedIso(new Date("2026-03-08T08:00:00Z"), TZ)).toBe("2026-03-08T03:00:00-05:00");
  });

  it("switches back to standard time at 07:00 UTC on November 1", () => {
    expect(toZonedIso(new Date("2026-11-01T06:59:00Z"), TZ)).toBe("2026-11-01T01:59:00-05:00");
    expect(toZonedIso(new Date("2026-11-01T07:00:00Z"), TZ)).toBe("2026-11-01T01:00:00-06:00");
  });
});

describe("zonedWallTimeToInstant", () => {
  it("handles ordinary winter and summer times", () => {
    expect(zonedWallTimeToInstant(2026, 12, 2, 9, 0, TZ).toISOString()).toBe("2026-12-02T15:00:00.000Z");
    expect(zonedWallTimeToInstant(2026, 7, 2, 9, 0, TZ).toISOString()).toBe("2026-07-02T14:00:00.000Z");
  });

  it("moves a time inside the spring-forward gap to after the gap", () => {
    const t = zonedWallTimeToInstant(2026, 3, 8, 2, 30, TZ);
    expect(toZonedIso(t, TZ)).toBe("2026-03-08T03:30:00-05:00");
  });

  it("resolves 03:30 on the spring-forward day correctly", () => {
    expect(toZonedIso(zonedWallTimeToInstant(2026, 3, 8, 3, 30, TZ), TZ)).toBe("2026-03-08T03:30:00-05:00");
  });

  it("resolves the ambiguous fall-back hour to the first occurrence", () => {
    const t = zonedWallTimeToInstant(2026, 11, 1, 1, 30, TZ);
    expect(t.toISOString()).toBe("2026-11-01T06:30:00.000Z");
    expect(toZonedIso(t, TZ)).toBe("2026-11-01T01:30:00-05:00");
  });

  it("round-trips every hour of both change days", () => {
    for (const [m, d] of [
      [3, 8],
      [11, 1],
    ] as const) {
      for (let h = 0; h < 24; h++) {
        if (m === 3 && h === 2) continue; // gap
        const p = zonedParts(zonedWallTimeToInstant(2026, m, d, h, 15, TZ), TZ);
        expect([p.month, p.day, p.hour, p.minute]).toEqual([m, d, h, 15]);
      }
    }
  });
});

describe("zonedDate and zonedParts", () => {
  it("uses the Chicago calendar date, not the UTC one", () => {
    expect(zonedDate(new Date("2026-12-03T03:00:00Z"), TZ)).toBe("2026-12-02");
  });

  it("reports weekday (Wednesday Dec 2 2026)", () => {
    expect(zonedParts(new Date("2026-12-02T18:00:00Z"), TZ).weekday).toBe(3);
  });
});

describe("date-only helpers", () => {
  it("validates real calendar dates", () => {
    expect(isDateOnly("2026-02-28")).toBe(true);
    expect(isDateOnly("2026-02-29")).toBe(false);
    expect(isDateOnly("2028-02-29")).toBe(true);
    expect(isDateOnly("2026-13-01")).toBe(false);
    expect(isDateOnly("2026-1-01")).toBe(false);
  });

  it("adds days across month and year boundaries", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("gives the weekday of a date", () => {
    expect(weekdayOf("2026-12-04")).toBe(5); // Friday
    expect(weekdayOf("2026-12-06")).toBe(0); // Sunday
  });
});

describe("parsing caller input", () => {
  it("uses an explicit offset when given", () => {
    expect(parseDateTime("2026-12-02T09:00:00-06:00", TZ)?.toISOString()).toBe("2026-12-02T15:00:00.000Z");
    expect(parseDateTime("2026-12-02T15:00:00Z", TZ)?.toISOString()).toBe("2026-12-02T15:00:00.000Z");
  });

  it("reads a date-time without offset as Chicago wall time", () => {
    expect(parseDateTime("2026-07-02T09:00", TZ)?.toISOString()).toBe("2026-07-02T14:00:00.000Z");
  });

  it("rejects malformed and out-of-range values", () => {
    for (const bad of ["2026-02-30T10:00:00Z", "2026-12-02T24:00", "2026-12-02 09:00", "tomorrow", "2026-12-02T09:00+25:00"]) {
      expect(parseDateTime(bad, TZ)).toBeNull();
    }
  });

  it("distinguishes date-only from date-time", () => {
    expect(parseDateInput("2026-12-02", TZ)).toEqual({ kind: "date", date: "2026-12-02" });
    expect(parseDateInput("2026-12-02T09:00", TZ)?.kind).toBe("datetime");
    expect(parseDateInput("2026-02-30", TZ)).toBeNull();
  });

  it("normalizes to the storage format", () => {
    expect(normalizeDateInput("2026-12-02", TZ)).toEqual({ value: "2026-12-02", hasTime: false });
    expect(normalizeDateInput("2026-12-02T15:00:00Z", TZ)).toEqual({
      value: "2026-12-02T09:00:00-06:00",
      hasTime: true,
    });
    expect(normalizeDateInput("nope", TZ)).toBeNull();
  });
});

import { effectiveDueInstant } from "../src/time";

describe("effectiveDueInstant", () => {
  it("uses the stored instant for timed deadlines", () => {
    expect(effectiveDueInstant("2026-12-02T09:00:00-06:00", true, TZ)?.toISOString()).toBe("2026-12-02T15:00:00.000Z");
  });

  it("uses the end of the local day for date-only deadlines", () => {
    expect(effectiveDueInstant("2026-12-02", false, TZ)?.toISOString()).toBe("2026-12-03T05:59:59.000Z");
    expect(effectiveDueInstant("2026-07-02", false, TZ)?.toISOString()).toBe("2026-07-03T04:59:59.000Z");
  });

  it("returns null for missing or malformed values", () => {
    expect(effectiveDueInstant(null, false, TZ)).toBeNull();
    expect(effectiveDueInstant("2026-02-30", false, TZ)).toBeNull();
  });
});
