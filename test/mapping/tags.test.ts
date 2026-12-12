import { describe, expect, it } from "vitest";
import { computeTags, isUrgent, tagsFor } from "../../src/mapping/tags";
import { at, makeTask, TZ } from "./fixtures";

const NOW = at("2026-12-02T08:00:00-06:00");

describe("tags (section 8.3)", () => {
  it("Bridge always; low or null priority → nothing else", () => {
    expect(computeTags(makeTask(), NOW, TZ)).toEqual(["Bridge"]);
    expect(computeTags(makeTask({ priority: "low" }), NOW, TZ)).toEqual(["Bridge"]);
  });

  it("medium → !", () => {
    expect(computeTags(makeTask({ priority: "medium" }), NOW, TZ)).toEqual(["Bridge", "!"]);
  });

  it("high without a near deadline → !!", () => {
    expect(computeTags(makeTask({ priority: "high", due_at: "2026-12-10" }), NOW, TZ)).toEqual(["Bridge", "!!"]);
    expect(computeTags(makeTask({ priority: "high" }), NOW, TZ)).toEqual(["Bridge", "!!"]);
  });

  it("tracking → Waiting only, overriding high priority and urgency", () => {
    const t = makeTask({
      kind: "tracking",
      status: "waiting",
      waiting_on: "Alex",
      priority: "high",
      due_at: "2026-12-02T10:00:00-06:00",
      due_has_time: true,
    });
    expect(computeTags(t, NOW, TZ)).toEqual(["Bridge", "Waiting"]);
  });

  it("status waiting on a todo → Waiting only", () => {
    expect(computeTags(makeTask({ status: "waiting", waiting_on: "Alex", priority: "medium" }), NOW, TZ)).toEqual([
      "Bridge",
      "Waiting",
    ]);
  });

  it("urgent by window: high and due within 24 hours", () => {
    const t = makeTask({ priority: "high", due_at: "2026-12-03T07:00:00-06:00", due_has_time: true });
    expect(computeTags(t, NOW, TZ)).toEqual(["Bridge", "Urgent", "!!"]);
  });

  it("window boundary: exactly 24 hours is urgent, one minute more is not", () => {
    const due = (iso: string) => makeTask({ priority: "high", due_at: iso, due_has_time: true });
    expect(isUrgent(due("2026-12-03T08:00:00-06:00"), NOW, TZ)).toBe(true);
    expect(isUrgent(due("2026-12-03T08:01:00-06:00"), NOW, TZ)).toBe(false);
  });

  it("date-only deadline counts as 23:59:59 local", () => {
    // due today (Dec 2) → within window; due Dec 3 ends 23:59:59 Dec 3, which is >24h from 08:00 Dec 2
    expect(isUrgent(makeTask({ priority: "high", due_at: "2026-12-02" }), NOW, TZ)).toBe(true);
    expect(isUrgent(makeTask({ priority: "high", due_at: "2026-12-03" }), NOW, TZ)).toBe(false);
    expect(isUrgent(makeTask({ priority: "high", due_at: "2026-12-03" }), at("2026-12-03T00:00:00-06:00"), TZ)).toBe(true);
  });

  it("medium due within 24 hours is not urgent", () => {
    const t = makeTask({ priority: "medium", due_at: "2026-12-02T12:00:00-06:00", due_has_time: true });
    expect(computeTags(t, NOW, TZ)).toEqual(["Bridge", "!"]);
  });

  it("urgent by overdue + needs_attention, any priority", () => {
    const t = makeTask({ priority: "medium", due_at: "2026-12-01", needs_attention: true });
    expect(computeTags(t, NOW, TZ)).toEqual(["Bridge", "Urgent", "!!"]);
    expect(computeTags({ ...t, priority: null }, NOW, TZ)).toEqual(["Bridge", "Urgent", "!!"]);
  });

  it("overdue without needs_attention is not urgent", () => {
    const t = makeTask({ priority: "high", due_at: "2026-12-01" });
    expect(computeTags(t, NOW, TZ)).toEqual(["Bridge", "!!"]);
  });

  it("needs_attention without a deadline is not urgent", () => {
    expect(isUrgent(makeTask({ needs_attention: true, priority: "high" }), NOW, TZ)).toBe(false);
  });

  it("tagsFor is the time-independent table", () => {
    expect(tagsFor(makeTask({ priority: "medium" }), true)).toEqual(["Bridge", "Urgent", "!!"]);
    expect(tagsFor(makeTask({ priority: "medium" }), false)).toEqual(["Bridge", "!"]);
  });
});
