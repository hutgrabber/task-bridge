import { describe, expect, it } from "vitest";
import { buildPullPayload, mapTask } from "../../src/mapping/index";
import { at, makeTask, TZ } from "./fixtures";

const OPTS = { timeZone: TZ };
const NOW = at("2026-12-02T07:31:04-06:00");

const example = makeTask({
  id: "01JF3Z8K6W2Q9N4R7T1V5X8Y0B",
  seq: 50,
  title: "Refer a mentee to an open role",
  notes: "They sent their resume and you sent the roles list.",
  area: "mentoring",
  priority: "medium",
  do_at: "2026-12-02",
});

const doneTask = makeTask({
  id: "01JF2A1B3C4D5E6F7G8H9J0K1M",
  seq: 49,
  status: "done",
  completed_at: "2026-12-01T21:30:00-06:00",
});

describe("buildPullPayload (section 8.7)", () => {
  it("matches the 8.7 example key-for-key", async () => {
    const p = await buildPullPayload([example], [doneTask], NOW, OPTS);
    expect(Object.keys(p)).toEqual(["ok", "generated_at", "items", "closed", "counts"]);
    expect(p.ok).toBe(true);
    expect(p.generated_at).toBe("2026-12-02T07:31:04-06:00");
    expect(p.counts).toEqual({ items: 1, closed: 1 });
    expect(p.closed).toEqual([{ id: "01JF2A1B3C4D5E6F7G8H9J0K1M", status: "done", completed_at: "2026-12-01" }]);

    const item = p.items[0];
    expect(item).toBeDefined();
    if (!item) return;
    expect(Object.keys(item)).toEqual(["id", "seq", "rev", "title", "notes", "when", "when_label", "deadline", "tags", "area", "kind"]);
    expect(item).toEqual({
      id: "01JF3Z8K6W2Q9N4R7T1V5X8Y0B",
      seq: 50,
      rev: expect.stringMatching(/^[0-9a-f]{12}$/),
      title: "Refer a mentee to an open role",
      notes: `They sent their resume and you sent the roles list.\n—\ntb:01JF3Z8K6W2Q9N4R7T1V5X8Y0B\nrev:${item.rev}`,
      when: "2026-12-02@12:00",
      when_label: "Wed Dec 2, 12:00 PM",
      deadline: null,
      tags: ["Bridge", "!"],
      area: "Mentoring",
      kind: "todo",
    });
    // JSON round-trip keeps the shape (no undefined values, no Dates).
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
  });

  it("filters supersets, sorts items by seq, sorts closed by id", async () => {
    const open = [
      makeTask({ id: "01JF00000000000000000000C3", seq: 12 }),
      makeTask({ id: "01JF00000000000000000000A1", seq: 3 }),
      makeTask({ id: "01JF00000000000000000000E5", seq: 7, kind: "event", due_at: "2026-12-03T10:00:00-06:00", due_has_time: true }),
      makeTask({ id: "01JF00000000000000000000D4", seq: 5, status: "done", completed_at: "2026-12-01T09:00:00-06:00" }),
    ];
    const closed = [
      makeTask({ id: "01JF00000000000000000000Z9", status: "canceled", completed_at: null, updated_at: "2026-11-30T09:00:00-06:00" }),
      makeTask({ id: "01JF00000000000000000000B2", status: "done", completed_at: "2026-11-29T09:00:00-06:00" }),
      makeTask({ id: "01JF00000000000000000000Y8", status: "done", completed_at: "2026-10-01T09:00:00-05:00" }),
      makeTask({ id: "01JF00000000000000000000X7", seq: 8 }),
    ];
    const p = await buildPullPayload(open, closed, NOW, OPTS);
    expect(p.items.map((i) => i.seq)).toEqual([3, 12]);
    expect(p.closed).toEqual([
      { id: "01JF00000000000000000000B2", status: "done", completed_at: "2026-11-29" },
      { id: "01JF00000000000000000000Z9", status: "canceled", completed_at: "2026-11-30" },
    ]);
    expect(p.counts).toEqual({ items: 2, closed: 2 });

    const withEvents = await buildPullPayload(open, [], NOW, { ...OPTS, includeEvents: true });
    expect(withEvents.items.map((i) => i.seq)).toEqual([3, 7, 12]);
    expect(withEvents.items[1]?.when).toBe("2026-12-03@09:30");
  });

  it("empty input", async () => {
    const p = await buildPullPayload([], [], NOW, OPTS);
    expect(p).toEqual({ ok: true, generated_at: "2026-12-02T07:31:04-06:00", items: [], closed: [], counts: { items: 0, closed: 0 } });
  });

  it("closed completed_at is the Chicago date, not the UTC date", async () => {
    const t = makeTask({ status: "done", completed_at: "2026-12-01T23:30:00-06:00" }); // 05:30 UTC Dec 2
    const p = await buildPullPayload([], [t], NOW, OPTS);
    expect(p.closed[0]?.completed_at).toBe("2026-12-01");
  });

  it("mapTask is deterministic", async () => {
    expect(await mapTask(example, NOW, OPTS)).toEqual(await mapTask(example, NOW, OPTS));
  });
});
