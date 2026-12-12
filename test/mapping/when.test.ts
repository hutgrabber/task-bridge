import { describe, expect, it } from "vitest";
import { computeDeadline, computeWhen, defaultTimeFor, nextReminderSlot, formatWhen } from "../../src/mapping/when";
import { at, makeTask, TZ } from "./fixtures";

// Wed Nov 25 2026, 08:00 Chicago (standard time, -06:00). All targets below are later than this.
const NOW = at("2026-11-25T08:00:00-06:00");

describe("default time rule (open decision 13.5)", () => {
  it.each([
    ["2026-11-29", "Sun", 10],
    ["2026-11-30", "Mon", 9],
    ["2026-12-01", "Tue", 12],
    ["2026-12-02", "Wed", 12],
    ["2026-12-03", "Thu", 12],
    ["2026-12-04", "Fri", 9],
    ["2026-12-05", "Sat", 10],
  ])("%s (%s) → %i:00", (date, _wd, hour) => {
    expect(defaultTimeFor(date)).toEqual({ hour, minute: 0 });
    const r = computeWhen(makeTask({ due_at: date }), NOW, TZ);
    expect(r.when).toBe(`${date}@${String(hour).padStart(2, "0")}:00`);
  });
});

describe("rule order (section 8.4)", () => {
  it("1. tracking → anytime even with do_at and due_at", () => {
    const r = computeWhen(
      makeTask({ kind: "tracking", status: "waiting", waiting_on: "Alex", do_at: "2026-12-02", due_at: "2026-12-03" }),
      NOW,
      TZ,
    );
    expect(r.when).toBe("anytime");
    expect(r.when_label).toBe("Anytime");
    expect(r.deadline).toBe("2026-12-03");
  });

  it("1. status waiting on a todo → anytime", () => {
    const r = computeWhen(makeTask({ status: "waiting", waiting_on: "Alex", due_at: "2026-12-03" }), NOW, TZ);
    expect(r.when).toBe("anytime");
  });

  it("2. do_at with time → that moment, beats bill and due", () => {
    const r = computeWhen(
      makeTask({
        kind: "bill",
        do_at: "2026-11-27T15:45:00-06:00",
        do_has_time: true,
        due_at: "2026-12-10",
      }),
      NOW,
      TZ,
    );
    expect(r.when).toBe("2026-11-27@15:45");
    expect(r.when_label).toBe("Fri Nov 27, 3:45 PM");
    expect(r.deadline).toBe("2026-12-10");
  });

  it("2. do_at date-only → default time on that date", () => {
    const r = computeWhen(makeTask({ do_at: "2026-12-02", due_at: "2026-12-04T17:00:00-06:00", due_has_time: true }), NOW, TZ);
    expect(r.when).toBe("2026-12-02@12:00");
    expect(r.when_label).toBe("Wed Dec 2, 12:00 PM");
  });

  it("3. bill → two days before the due date at that day's default time", () => {
    // due Fri Dec 4 → Wed Dec 2 at 12:00
    const r = computeWhen(makeTask({ kind: "bill", due_at: "2026-12-04" }), NOW, TZ);
    expect(r.when).toBe("2026-12-02@12:00");
    expect(r.deadline).toBe("2026-12-04");
  });

  it("3. bill with a timed due_at uses the local due date", () => {
    // due Mon Nov 30 23:30 → Sat Nov 28 at 10:00
    const r = computeWhen(makeTask({ kind: "bill", due_at: "2026-11-30T23:30:00-06:00", due_has_time: true }), NOW, TZ);
    expect(r.when).toBe("2026-11-28@10:00");
    expect(r.deadline).toBe("2026-11-30");
  });

  it("3. bill lead crosses a month boundary", () => {
    // due Tue Dec 1 → Sun Nov 29 at 10:00
    const r = computeWhen(makeTask({ kind: "bill", due_at: "2026-12-01" }), NOW, TZ);
    expect(r.when).toBe("2026-11-29@10:00");
    expect(r.when_label).toBe("Sun Nov 29, 10:00 AM");
  });

  it("4. timed due_at → that moment", () => {
    const r = computeWhen(makeTask({ due_at: "2026-12-03T07:05:00-06:00", due_has_time: true }), NOW, TZ);
    expect(r.when).toBe("2026-12-03@07:05");
    expect(r.when_label).toBe("Thu Dec 3, 7:05 AM");
    expect(r.deadline).toBe("2026-12-03");
  });

  it("4. timed due_at near midnight keeps the Chicago date for when and deadline", () => {
    const r = computeWhen(makeTask({ due_at: "2026-12-03T23:30:00-06:00", due_has_time: true }), NOW, TZ);
    expect(r.when).toBe("2026-12-03@23:30");
    expect(r.deadline).toBe("2026-12-03");
  });

  it("5. date-only due_at → default time on that date", () => {
    const r = computeWhen(makeTask({ due_at: "2026-12-04" }), NOW, TZ);
    expect(r.when).toBe("2026-12-04@09:00");
    expect(r.when_label).toBe("Fri Dec 4, 9:00 AM");
  });

  it("6. nothing → anytime, no deadline", () => {
    const r = computeWhen(makeTask(), NOW, TZ);
    expect(r).toMatchObject({ when: "anytime", when_label: "Anytime", deadline: null, baseWhen: "anytime" });
  });

  it("events: start minus 30 minutes", () => {
    const r = computeWhen(
      makeTask({ kind: "event", due_at: "2026-12-02T10:15:00-06:00", due_has_time: true, event_end_at: "2026-12-02T11:00:00-06:00" }),
      NOW,
      TZ,
    );
    expect(r.when).toBe("2026-12-02@09:45");
    expect(r.deadline).toBe("2026-12-02");
  });

  it("malformed stored values are skipped", () => {
    const r = computeWhen(makeTask({ do_at: "not-a-date", due_at: "2026-12-04" }), NOW, TZ);
    expect(r.when).toBe("2026-12-04@09:00");
  });
});

describe("overdue adjustment", () => {
  const overdueTask = makeTask({ due_at: "2026-11-20" }); // Fri Nov 20 09:00, long past

  it("mid-day: next full hour", () => {
    const r = computeWhen(overdueTask, at("2026-11-25T10:20:00-06:00"), TZ);
    expect(r.when).toBe("2026-11-25@11:00");
    expect(r.when_label).toBe("Wed Nov 25, 11:00 AM");
    expect(r.baseWhen).toBe("2026-11-20@09:00");
    expect(r.overdueAdjusted).toBe(true);
  });

  it("exactly on the hour moves to the following hour", () => {
    expect(computeWhen(overdueTask, at("2026-11-25T10:00:00-06:00"), TZ).when).toBe("2026-11-25@11:00");
  });

  it("before 07:00 → 07:00 today", () => {
    expect(computeWhen(overdueTask, at("2026-11-25T03:10:00-06:00"), TZ).when).toBe("2026-11-25@07:00");
    expect(computeWhen(overdueTask, at("2026-11-25T06:59:00-06:00"), TZ).when).toBe("2026-11-25@07:00");
  });

  it("20:xx → 21:00 is still allowed", () => {
    expect(computeWhen(overdueTask, at("2026-11-25T20:30:00-06:00"), TZ).when).toBe("2026-11-25@21:00");
  });

  it("after 21:00 → tomorrow at tomorrow's default time", () => {
    // Wed 21:00 → Thu 12:00; Thu 22:15 → Fri 09:00; Fri 23:59 → Sat 10:00
    expect(computeWhen(overdueTask, at("2026-11-25T21:00:00-06:00"), TZ).when).toBe("2026-11-26@12:00");
    expect(computeWhen(overdueTask, at("2026-11-26T22:15:00-06:00"), TZ).when).toBe("2026-11-27@09:00");
    expect(computeWhen(overdueTask, at("2026-11-27T23:59:00-06:00"), TZ).when).toBe("2026-11-28@10:00");
  });

  it("a moment equal to now is not overdue", () => {
    const t = makeTask({ due_at: "2026-11-25T10:00:00-06:00", due_has_time: true });
    const r = computeWhen(t, at("2026-11-25T10:00:00-06:00"), TZ);
    expect(r.when).toBe("2026-11-25@10:00");
    expect(r.overdueAdjusted).toBe(false);
  });

  it("a timed moment earlier the same minute counts as past", () => {
    const t = makeTask({ due_at: "2026-11-25T10:00:00-06:00", due_has_time: true });
    expect(computeWhen(t, at("2026-11-25T10:00:30-06:00"), TZ).when).toBe("2026-11-25@11:00");
  });

  it("anytime is never adjusted", () => {
    expect(computeWhen(makeTask(), at("2026-11-25T23:00:00-06:00"), TZ).when).toBe("anytime");
  });

  it("never emits a past reminder across every minute of a day", () => {
    for (let m = 0; m < 24 * 60; m += 7) {
      const now = new Date(at("2026-11-25T00:00:00-06:00").getTime() + m * 60000);
      const slot = nextReminderSlot(now, TZ);
      expect(slot.kind).toBe("at");
      if (slot.kind === "at") expect(slot.instant.getTime()).toBeGreaterThan(now.getTime());
    }
  });
});

describe("daylight saving time days", () => {
  it("March 8 2026: a 02:30 target (inside the gap) resolves to 03:30 daylight time", () => {
    // Stored as written by a caller before normalization; parses to 08:30 UTC = 03:30 CDT.
    const t = makeTask({ do_at: "2026-03-08T02:30:00-06:00", do_has_time: true });
    const r = computeWhen(t, at("2026-03-07T12:00:00-06:00"), TZ);
    expect(r.when).toBe("2026-03-08@03:30");
    expect(r.when_label).toBe("Sun Mar 8, 3:30 AM");
  });

  it("March 8 2026: a date-only item gets 10:00 daylight time", () => {
    const t = makeTask({ due_at: "2026-03-08" });
    expect(computeWhen(t, at("2026-03-07T12:00:00-06:00"), TZ).when).toBe("2026-03-08@10:00");
  });

  it("March 8 2026: overdue run at 01:30 standard time → 07:00 daylight time", () => {
    const slot = nextReminderSlot(at("2026-03-08T01:30:00-06:00"), TZ);
    expect(formatWhen(slot)).toBe("2026-03-08@07:00");
    if (slot.kind === "at") expect(slot.instant.toISOString()).toBe("2026-03-08T12:00:00.000Z");
  });

  it("March 8 2026: overdue run at 03:10 daylight time → 07:00", () => {
    expect(computeWhen(makeTask({ due_at: "2026-03-01" }), at("2026-03-08T03:10:00-05:00"), TZ).when).toBe("2026-03-08@07:00");
  });

  it("November 1 2026: overdue run at 01:30 (first, daylight) → 07:00 standard time", () => {
    const t = makeTask({ due_at: "2026-10-30" });
    const r = computeWhen(t, at("2026-11-01T01:30:00-05:00"), TZ);
    expect(r.when).toBe("2026-11-01@07:00");
    const slot = nextReminderSlot(at("2026-11-01T01:30:00-05:00"), TZ);
    if (slot.kind === "at") expect(slot.instant.toISOString()).toBe("2026-11-01T13:00:00.000Z");
  });

  it("November 1 2026: overdue run at 01:30 (second, standard) → 07:00", () => {
    const t = makeTask({ due_at: "2026-10-30" });
    expect(computeWhen(t, at("2026-11-01T01:30:00-06:00"), TZ).when).toBe("2026-11-01@07:00");
  });

  it("November 1 2026: next-hour slot after the change is local time", () => {
    // 10:20 CST → 11:00 CST
    expect(computeWhen(makeTask({ due_at: "2026-10-30" }), at("2026-11-01T10:20:00-06:00"), TZ).when).toBe("2026-11-01@11:00");
  });
});

describe("deadline", () => {
  it("null without due_at", () => {
    expect(computeDeadline({ due_at: null, due_has_time: false }, TZ)).toBeNull();
  });
  it("UTC instants map to the Chicago date", () => {
    expect(computeDeadline({ due_at: "2026-12-03T03:00:00Z", due_has_time: true }, TZ)).toBe("2026-12-02");
  });
});
