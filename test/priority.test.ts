import { describe, expect, it } from "vitest";
import { isDueWithinHours, isOverdue, shouldNeedAttention, suggestPriority } from "../src/domain/priority";
import { ULID_RE, ulid } from "../src/db/ulid";
import type { Status } from "../src/db/schema";

const TZ = "America/Chicago";
const NOW = new Date("2026-12-02T15:00:00Z"); // Wed Dec 2, 09:00 Chicago

const timed = (due_at: string, status: Status = "not_started") => ({ due_at, due_has_time: true, status });
const dated = (due_at: string, status: Status = "not_started") => ({ due_at, due_has_time: false, status });
const none = { due_at: null, due_has_time: false, status: "not_started" as Status };

describe("isOverdue", () => {
  it("timed deadline in the past is overdue; in the future is not", () => {
    expect(isOverdue(timed("2026-12-02T08:59:00-06:00"), NOW, TZ)).toBe(true);
    expect(isOverdue(timed("2026-12-02T09:01:00-06:00"), NOW, TZ)).toBe(false);
  });
  it("date-only deadline today is not overdue until the day ends", () => {
    expect(isOverdue(dated("2026-12-02"), NOW, TZ)).toBe(false);
    expect(isOverdue(dated("2026-12-01"), NOW, TZ)).toBe(true);
  });
  it("no deadline is never overdue", () => {
    expect(isOverdue(none, NOW, TZ)).toBe(false);
  });
});

describe("isDueWithinHours", () => {
  it("includes the window edges and excludes overdue", () => {
    expect(isDueWithinHours(timed("2026-12-03T09:00:00-06:00"), 24, NOW, TZ)).toBe(true);
    expect(isDueWithinHours(timed("2026-12-03T09:00:01-06:00"), 24, NOW, TZ)).toBe(false);
    expect(isDueWithinHours(timed("2026-12-02T08:00:00-06:00"), 24, NOW, TZ)).toBe(false);
  });
  it("date-only uses end of day", () => {
    // Dec 3 23:59:59 is 38h59m59s away.
    expect(isDueWithinHours(dated("2026-12-03"), 39, NOW, TZ)).toBe(true);
    expect(isDueWithinHours(dated("2026-12-03"), 38, NOW, TZ)).toBe(false);
  });
});

describe("shouldNeedAttention", () => {
  it("open and due within 48h or overdue", () => {
    expect(shouldNeedAttention(dated("2026-12-03"), NOW, TZ)).toBe(true);
    expect(shouldNeedAttention(dated("2026-11-20"), NOW, TZ)).toBe(true);
    expect(shouldNeedAttention(dated("2026-12-10"), NOW, TZ)).toBe(false);
    expect(shouldNeedAttention(none, NOW, TZ)).toBe(false);
  });
  it("closed tasks never need attention", () => {
    expect(shouldNeedAttention(dated("2026-11-20", "done"), NOW, TZ)).toBe(false);
  });
});

describe("suggestPriority", () => {
  it("high within 48h or overdue, medium within 7 days, else low", () => {
    expect(suggestPriority(timed("2026-12-04T08:00:00-06:00"), NOW, TZ)).toBe("high");
    expect(suggestPriority(dated("2026-11-30"), NOW, TZ)).toBe("high");
    expect(suggestPriority(dated("2026-12-08"), NOW, TZ)).toBe("medium");
    expect(suggestPriority(dated("2026-12-20"), NOW, TZ)).toBe("low");
    expect(suggestPriority(none, NOW, TZ)).toBe("low");
  });
});

describe("ulid", () => {
  it("is 26 Crockford base32 characters and encodes the clock", () => {
    const a = ulid(() => new Date(0));
    expect(a).toMatch(ULID_RE);
    expect(a.slice(0, 10)).toBe("0000000000");
    const b = ulid(() => NOW);
    expect(b).toMatch(ULID_RE);
    expect(b.slice(0, 10) > a.slice(0, 10)).toBe(true);
  });
  it("is unique across many calls with the same clock", () => {
    const set = new Set(Array.from({ length: 500 }, () => ulid(() => NOW)));
    expect(set.size).toBe(500);
    for (const id of set) expect(id).toMatch(ULID_RE);
  });
  it("sorts by time", () => {
    const early = ulid(() => new Date("2026-01-01T00:00:00Z"));
    const late = ulid(() => new Date("2026-06-01T00:00:00Z"));
    expect(early < late).toBe(true);
  });
});
