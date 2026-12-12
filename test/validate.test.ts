import { describe, expect, it } from "vitest";
import type { Task } from "../src/db/schema";
import { DomainError } from "../src/errors";
import {
  VALIDATION_RULES,
  containsCurrency,
  containsUrl,
  validateCreateInput,
  validateNoteLine,
  validateRequest,
  validateUpdate,
  type CreateTaskInput,
  type ValidationRule,
} from "../src/domain/validate";
import { TZ, bill, event, todo, tracking } from "./fixtures/tasks";

function ruleOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    if (err instanceof DomainError) {
      expect(err.code).toBe("validation_failed");
      return err.detail;
    }
    throw err;
  }
}

function expectRule(fn: () => unknown, rule: ValidationRule): void {
  expect(VALIDATION_RULES).toContain(rule);
  expect(ruleOf(fn)).toBe(rule);
}

const create = (input: CreateTaskInput) => () => validateCreateInput(input, TZ);

describe("title rules", () => {
  it("accepts a short plain title and trims it", () => {
    expect(validateCreateInput(todo({ title: "  Send the mentee a note  " }), TZ).title).toBe("Send the mentee a note");
  });
  it("title.required", () => {
    expectRule(create(todo({ title: "   " })), "title.required");
    expectRule(create(todo({ title: undefined as unknown as string })), "title.required");
  });
  it("title.max_words: 8 ok, 9 rejected", () => {
    expect(ruleOf(create(todo({ title: "one two three four five six seven eight" })))).toBeNull();
    expectRule(create(todo({ title: "one two three four five six seven eight nine" })), "title.max_words");
  });
  it("title.max_length: 120 ok, 121 rejected", () => {
    expect(ruleOf(create(todo({ title: "a".repeat(120) })))).toBeNull();
    expectRule(create(todo({ title: "a".repeat(121) })), "title.max_length");
  });
  it("title.no_emoji", () => {
    expectRule(create(todo({ title: "Buy flowers 🌷" })), "title.no_emoji");
    expect(ruleOf(create(todo({ title: "Buy flowers" })))).toBeNull();
  });
  it("title.no_long_digit_runs: 5 digits ok, 6 rejected", () => {
    expect(ruleOf(create(todo({ title: "Return parcel 12345" })))).toBeNull();
    expectRule(create(todo({ title: "Return parcel 123456" })), "title.no_long_digit_runs");
  });
  it("title.invalid_type", () => {
    expectRule(create(todo({ title: 5 as unknown as string })), "title.invalid_type");
  });
});

describe("notes rules", () => {
  it("accepts plain sentences, including Node.js-style words and short numbers", () => {
    expect(
      ruleOf(create(todo({ notes: "Alex asked on Monday. Bring 3 chairs. Uses Node.js for the demo." }))),
    ).toBeNull();
  });
  it.each([
    "See https://example.test/page",
    "See http://example.test",
    "Look at www.example",
    "Details at example.com today",
    "Mail jo@example.org",
  ])("notes.no_urls rejects %s", (notes) => {
    expectRule(create(todo({ notes })), "notes.no_urls");
  });
  it("notes.no_long_digit_runs", () => {
    expectRule(create(todo({ notes: "Order 9876543 shipped" })), "notes.no_long_digit_runs");
    expect(ruleOf(create(todo({ notes: "Room 98765" })))).toBeNull();
  });
  it.each(["Owes $12", "Owes $12.34", "Fee €5", "Fee £5", "Total 12.34 USD", "About 40 dollars", "USD 30 due"])(
    "notes.no_currency rejects %s",
    (notes) => {
      expectRule(create(todo({ notes })), "notes.no_currency");
    },
  );
  it("notes without amounts pass the currency check", () => {
    expect(containsCurrency("Bring 2 friends and 40 chairs")).toBe(false);
    expect(containsCurrency("Costs money")).toBe(false);
  });
  it("notes.max_length: 2000 ok, 2001 rejected", () => {
    expect(ruleOf(create(todo({ notes: "a".repeat(2000) })))).toBeNull();
    expectRule(create(todo({ notes: "a".repeat(2001) })), "notes.max_length");
  });
  it("containsUrl false positives stay out", () => {
    expect(containsUrl("Done.Next step is lunch")).toBe(false);
    expect(containsUrl("St. Louis trip")).toBe(false);
  });
  it("validateNoteLine applies the same rules and collapses newlines", () => {
    expect(validateNoteLine("  first\nsecond  ")).toBe("first second");
    expect(ruleOf(() => validateNoteLine("   "))).toBe("notes.required");
    expect(ruleOf(() => validateNoteLine("pay $5"))).toBe("notes.no_currency");
  });
});

describe("waiting_on rules", () => {
  it("accepts a short name", () => {
    expect(validateCreateInput(tracking({ waiting_on: "  Pat  " }), TZ).waiting_on).toBe("Pat");
  });
  it("waiting_on.max_length: 100 ok, 101 rejected", () => {
    expect(ruleOf(create(tracking({ waiting_on: "a".repeat(100) })))).toBeNull();
    expectRule(create(tracking({ waiting_on: "a".repeat(101) })), "waiting_on.max_length");
  });
  it("waiting_on.no_urls", () => {
    expectRule(create(tracking({ waiting_on: "shop.example.com" })), "waiting_on.no_urls");
  });
  it("waiting_on.no_long_digit_runs", () => {
    expectRule(create(tracking({ waiting_on: "Ticket 1234567" })), "waiting_on.no_long_digit_runs");
  });
});

describe("kind rules", () => {
  it("event with timed start and later end passes; dates normalized to Chicago offset", () => {
    const f = validateCreateInput(event(), TZ);
    expect(f.due_at).toBe("2026-12-05T18:00:00-06:00");
    expect(f.due_has_time).toBe(true);
    expect(f.event_end_at).toBe("2026-12-05T20:00:00-06:00");
  });
  it("kind.event_requires_times: date-only start, missing end, or date-only end", () => {
    expectRule(create(event({ due_at: "2026-12-05" })), "kind.event_requires_times");
    expectRule(create(event({ event_end_at: null })), "kind.event_requires_times");
    expectRule(create(event({ event_end_at: "2026-12-06" })), "kind.event_requires_times");
    expectRule(create(event({ due_at: null })), "kind.event_requires_times");
  });
  it("kind.event_end_after_start", () => {
    expectRule(create(event({ event_end_at: "2026-12-05T18:00:00" })), "kind.event_end_after_start");
    expectRule(create(event({ event_end_at: "2026-12-05T17:00:00" })), "kind.event_end_after_start");
  });
  it("kind.bill_requires_due", () => {
    expect(ruleOf(create(bill()))).toBeNull();
    expectRule(create(bill({ due_at: null })), "kind.bill_requires_due");
  });
  it("kind.tracking_requires_waiting", () => {
    expect(ruleOf(create(tracking()))).toBeNull();
    expectRule(create(tracking({ status: "in_progress" })), "kind.tracking_requires_waiting");
    expectRule(create(tracking({ waiting_on: null })), "kind.tracking_requires_waiting");
  });
  it("tracking defaults to status waiting when status is omitted", () => {
    const { status: _s, ...rest } = tracking();
    expect(validateCreateInput(rest, TZ).status).toBe("waiting");
  });
  it("status.waiting_requires_waiting_on (any kind)", () => {
    expect(ruleOf(create(todo({ status: "waiting", waiting_on: "Sam" })))).toBeNull();
    expectRule(create(todo({ status: "waiting" })), "status.waiting_requires_waiting_on");
  });
  it("event_end_at.events_only", () => {
    expectRule(create(todo({ due_at: "2026-12-05T10:00", event_end_at: "2026-12-05T11:00" })), "event_end_at.events_only");
  });
});

describe("enums", () => {
  it.each([
    [{ kind: "chore" }, "kind.invalid"],
    [{ status: "blocked" }, "status.invalid"],
    [{ status: "done" }, "status.closed_not_allowed"],
    [{ area: "garden" }, "area.invalid"],
    [{ account: "school" }, "account.invalid"],
    [{ priority: "urgent" }, "priority.invalid"],
    [{ source: ["fax"] }, "source.invalid"],
    [{ needs_attention: "yes" }, "needs_attention.invalid_type"],
  ] as const)("%o -> %s", (patch, rule) => {
    expectRule(create(todo(patch as unknown as Partial<CreateTaskInput>)), rule);
  });
  it("valid enum values pass and source is de-duplicated", () => {
    const f = validateCreateInput(
      todo({ area: "learning", account: "work", priority: "low", source: ["manual", "manual", "things"] }),
      TZ,
    );
    expect(f.source).toEqual(["manual", "things"]);
    expect(f.account).toBe("work");
  });
  it("defaults: personal account, not_started, empty source and notes", () => {
    const f = validateCreateInput({ title: "Tidy the desk", kind: "todo" }, TZ);
    expect(f).toMatchObject({ account: "personal", status: "not_started", source: [], notes: "", area: null });
  });
});

describe("source_ref", () => {
  it.each(["cal:abc123", "gmail:thr-9", "duet:t1", "notion:page-1", "bill:acme-power:2026-12"])("accepts %s", (ref) => {
    expect(validateCreateInput(todo({ source_ref: ref }), TZ).source_ref).toBe(ref);
  });
  it.each(["cal:", "cal:has space", "phone:123", "bill:acme:2026-13", "bill:acme:12-2026", "bill::2026-12", "plain"])(
    "rejects %s",
    (ref) => {
      expectRule(create(todo({ source_ref: ref })), "source_ref.invalid_format");
    },
  );
  it("source_ref.max_length", () => {
    expectRule(create(todo({ source_ref: `cal:${"x".repeat(197)}` })), "source_ref.max_length");
    expect(ruleOf(create(todo({ source_ref: `cal:${"x".repeat(196)}` })))).toBeNull();
  });
});

describe("dates", () => {
  it("accepts date-only and date-time with offset; sets has_time flags", () => {
    const f = validateCreateInput(todo({ due_at: "2026-12-10", do_at: "2026-12-09T14:30:00Z" }), TZ);
    expect(f).toMatchObject({ due_at: "2026-12-10", due_has_time: false, do_at: "2026-12-09T08:30:00-06:00", do_has_time: true });
  });
  it.each([
    ["due_at", "due_at.invalid_date"],
    ["do_at", "do_at.invalid_date"],
  ] as const)("%s rejects unparseable values", (field, rule) => {
    expectRule(create(todo({ [field]: "next friday" })), rule);
    expectRule(create(todo({ [field]: "2026-02-30" })), rule);
  });
  it("event_end_at.invalid_date", () => {
    expectRule(create(event({ event_end_at: "soon" })), "event_end_at.invalid_date");
  });
});

describe("requested_by_sparsh", () => {
  it("request_reason.required", () => {
    expect(ruleOf(() => validateRequest(true, ""))).toBe("request_reason.required");
    expect(ruleOf(() => validateRequest(true, undefined))).toBe("request_reason.required");
  });
  it("request_reason.max_length", () => {
    expect(ruleOf(() => validateRequest(true, "r".repeat(201)))).toBe("request_reason.max_length");
    expect(validateRequest(true, " asked in chat ")).toBe("asked in chat");
  });
  it("no flag, no reason needed", () => {
    expect(validateRequest(undefined, undefined)).toBeNull();
  });
});

describe("validateUpdate applies rules to the merged task", () => {
  const base: Task = {
    id: "01JF3Z8K6W2Q9N4R7T1V5X8Y0B",
    seq: 1,
    title: "Water the office ferns",
    kind: "todo",
    status: "not_started",
    area: "home",
    account: "personal",
    priority: null,
    due_at: null,
    due_has_time: false,
    do_at: null,
    do_has_time: false,
    event_end_at: null,
    waiting_on: null,
    needs_attention: false,
    notes: "",
    source: [],
    source_ref: null,
    added_by: "claude",
    user_locked: false,
    completed_at: null,
    created_at: "2026-12-01T09:00:00-06:00",
    updated_at: "2026-12-01T09:00:00-06:00",
    version: 1,
  };
  it("changing kind to event without times fails", () => {
    expect(ruleOf(() => validateUpdate(base, { kind: "event" }, TZ))).toBe("kind.event_requires_times");
  });
  it("changing kind to event with times passes", () => {
    const m = validateUpdate(base, { kind: "event", due_at: "2026-12-05T10:00", event_end_at: "2026-12-05T11:00" }, TZ);
    expect(m.kind).toBe("event");
  });
  it("setting status waiting needs waiting_on on the merged task", () => {
    expect(ruleOf(() => validateUpdate(base, { status: "waiting" }, TZ))).toBe("status.waiting_requires_waiting_on");
    expect(validateUpdate({ ...base, waiting_on: "Kim" }, { status: "waiting" }, TZ).status).toBe("waiting");
  });
  it("clearing due_at on a bill fails", () => {
    const b: Task = { ...base, kind: "bill", due_at: "2026-12-10" };
    expect(ruleOf(() => validateUpdate(b, { due_at: null }, TZ))).toBe("kind.bill_requires_due");
  });
  it("unknown fields and closed statuses are rejected", () => {
    expect(ruleOf(() => validateUpdate(base, { seq: 4 } as never, TZ))).toBe("changes.unknown_field");
    expect(ruleOf(() => validateUpdate(base, { status: "done" } as never, TZ))).toBe("status.closed_not_allowed");
  });
  it("a closed tracking task can still be edited", () => {
    const t: Task = { ...base, kind: "tracking", status: "done", waiting_on: null };
    expect(validateUpdate(t, { needs_attention: true }, TZ).needs_attention).toBe(true);
  });
});
