import { describe, expect, it } from "vitest";
import { closedSince, isClosedInWindow, isIncluded } from "../../src/mapping/index";
import { KINDS, STATUSES } from "../../src/db/schema";
import { at, makeTask, TZ } from "./fixtures";

const OPTS = { timeZone: TZ };
const NOW = at("2026-12-02T07:31:04-06:00");

describe("isIncluded (section 8.1)", () => {
  it("open todo, bill, tracking are included; events are not by default", () => {
    for (const status of ["not_started", "in_progress", "waiting"] as const) {
      expect(isIncluded(makeTask({ status, kind: "todo" }), OPTS)).toBe(true);
      expect(isIncluded(makeTask({ status, kind: "bill" }), OPTS)).toBe(true);
      expect(isIncluded(makeTask({ status, kind: "tracking" }), OPTS)).toBe(true);
      expect(isIncluded(makeTask({ status, kind: "event" }), OPTS)).toBe(false);
    }
  });

  it("events are included with includeEvents", () => {
    expect(isIncluded(makeTask({ kind: "event" }), { ...OPTS, includeEvents: true })).toBe(true);
  });

  it("closed statuses are never items", () => {
    for (const kind of KINDS) {
      for (const status of STATUSES.filter((s) => s === "done" || s === "canceled")) {
        expect(isIncluded(makeTask({ kind, status }), { ...OPTS, includeEvents: true })).toBe(false);
      }
    }
  });
});

describe("closed window", () => {
  it("closedSince is now minus 14 days in storage format", () => {
    expect(closedSince(NOW, OPTS)).toBe("2026-11-18T07:31:04-06:00");
    expect(closedSince(NOW, { ...OPTS, closedLookbackDays: 1 })).toBe("2026-12-01T07:31:04-06:00");
  });

  it("done uses completed_at, boundary inclusive", () => {
    const done = (completed_at: string) => makeTask({ status: "done", completed_at });
    expect(isClosedInWindow(done("2026-11-18T07:31:04-06:00"), NOW, OPTS)).toBe(true);
    expect(isClosedInWindow(done("2026-11-18T07:31:03-06:00"), NOW, OPTS)).toBe(false);
    expect(isClosedInWindow(done("2026-12-01T20:00:00-06:00"), NOW, OPTS)).toBe(true);
  });

  it("canceled uses completed_at if set, else updated_at", () => {
    const old = "2026-10-01T09:00:00-05:00";
    const recent = "2026-11-30T09:00:00-06:00";
    expect(isClosedInWindow(makeTask({ status: "canceled", completed_at: null, updated_at: recent }), NOW, OPTS)).toBe(true);
    expect(isClosedInWindow(makeTask({ status: "canceled", completed_at: null, updated_at: old }), NOW, OPTS)).toBe(false);
    expect(isClosedInWindow(makeTask({ status: "canceled", completed_at: recent, updated_at: old }), NOW, OPTS)).toBe(true);
  });

  it("open tasks are never closed entries", () => {
    expect(isClosedInWindow(makeTask({ completed_at: "2026-12-01T09:00:00-06:00" }), NOW, OPTS)).toBe(false);
  });

  it("respects a custom lookback", () => {
    const t = makeTask({ status: "done", completed_at: "2026-11-28T09:00:00-06:00" });
    expect(isClosedInWindow(t, NOW, { ...OPTS, closedLookbackDays: 3 })).toBe(false);
  });
});
