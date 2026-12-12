import { describe, expect, it } from "vitest";
import type { Task } from "../../src/db/schema";
import { mapTask } from "../../src/mapping/index";
import { canonicalJson, computeRev } from "../../src/mapping/rev";
import { at, makeTask, TZ } from "./fixtures";

const OPTS = { timeZone: TZ };
const NOW = at("2026-11-25T08:00:00-06:00");
const rev = async (t: Task, now: Date = NOW): Promise<string> => (await mapTask(t, now, OPTS)).rev;

const base = makeTask({
  title: "Send the signed lease form",
  notes: "Landlord asked on Friday.",
  priority: "medium",
  area: "home",
  due_at: "2026-12-04",
});

describe("canonicalJson", () => {
  it("sorts keys at every level", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});

describe("revision hash (section 8.6)", () => {
  it("is 12 lowercase hex characters", async () => {
    expect(await rev(base)).toMatch(/^[0-9a-f]{12}$/);
  });

  it("tag order does not matter in computeRev, but Urgent does (decision D6)", async () => {
    const input = { title: "t", notes: "", when: "anytime", deadline: null, area: null, status: "not_started" };
    const a = await computeRev({ ...input, tags: ["Bridge", "!!"] });
    expect(await computeRev({ ...input, tags: ["!!", "Bridge"] })).toBe(a);
    expect(await computeRev({ ...input, tags: ["Bridge", "Urgent", "!!"] })).not.toBe(a);
  });

  it("is stable across runs at different times, including overdue adjustment", async () => {
    const early = await mapTask(base, NOW, OPTS);
    const late = await mapTask(base, at("2026-12-10T14:20:00-06:00"), OPTS);
    expect(early.when).toBe("2026-12-04@09:00");
    expect(late.when).toBe("2026-12-10@15:00");
    expect(late.rev).toBe(early.rev);
  });

  it("changes once when a high task enters the urgent window, then stays stable", async () => {
    const t = makeTask({ priority: "high", due_at: "2026-12-04T17:00:00-06:00", due_has_time: true });
    const far = await mapTask(t, NOW, OPTS);
    const near = await mapTask(t, at("2026-12-04T09:00:00-06:00"), OPTS);
    const nearer = await mapTask(t, at("2026-12-04T13:00:00-06:00"), OPTS);
    expect(far.tags).toEqual(["Bridge", "!!"]);
    expect(near.tags).toEqual(["Bridge", "Urgent", "!!"]);
    expect(near.rev).not.toBe(far.rev); // the Shortcut edits the item and adds the tag
    expect(nearer.rev).toBe(near.rev); // no churn while it stays urgent
  });

  it("changes once when a medium task turns urgent by overdue + needs_attention", async () => {
    const t = { ...base, needs_attention: true };
    const before = await mapTask(t, NOW, OPTS);
    const after = await mapTask(t, at("2026-12-06T09:00:00-06:00"), OPTS);
    const later = await mapTask(t, at("2026-12-07T09:00:00-06:00"), OPTS);
    expect(before.tags).toEqual(["Bridge", "!"]);
    expect(after.tags).toEqual(["Bridge", "Urgent", "!!"]);
    expect(after.rev).not.toBe(before.rev);
    expect(later.rev).toBe(after.rev);
  });

  it.each<[string, Partial<Task>]>([
    ["title", { title: "Send the lease form today" }],
    ["notes", { notes: "Landlord asked on Thursday." }],
    ["when (do_at)", { do_at: "2026-12-01", do_has_time: false }],
    ["deadline", { due_at: "2026-12-05" }],
    ["tags (priority)", { priority: "high" }],
    ["area", { area: "personal" }],
    ["status", { status: "in_progress" }],
    ["waiting line", { status: "waiting", waiting_on: "Sam" }],
  ])("changes when %s changes", async (_field, change) => {
    expect(await rev({ ...base, ...change })).not.toBe(await rev(base));
  });

  it("ignores fields outside the hash (version, updated_at, needs_attention, URL-only notes edits)", async () => {
    const r = await rev(base);
    expect(await rev({ ...base, version: 7, updated_at: "2026-11-24T10:00:00-06:00", needs_attention: true })).toBe(r);
    expect(await rev({ ...base, notes: "Landlord asked on Friday. https://example.test/x" })).toBe(r);
  });
});
