import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { cancelTask, completeTask, createTask } from "../../src/db/tasks";
import type { PullPayload } from "../../src/mapping/index";
import { pullPayload } from "../../src/rest/pull";
import { BASE, FIXED_CLOCK, authHeaders, callRest, json, seedOpenTodos } from "../fixtures/rest";
import { CONNECTOR, NOW, SYSTEM, bill, event, todo, tracking } from "../fixtures/tasks";

const TB_RE = /(?:^|\n)—\ntb:([0-9A-HJKMNP-TV-Z]{26})\nrev:([0-9a-f]{12})$/;

async function pull(): Promise<{ res: Response; body: PullPayload }> {
  const res = await callRest("/v1/pull", { headers: authHeaders() });
  return { res, body: await json<PullPayload>(res) };
}

describe("GET /v1/pull", () => {
  it("returns the 8.7 shape with no-store caching", async () => {
    const t = (await createTask(env.DB, todo({ priority: "medium", do_at: "2026-12-03" }), CONNECTOR)).task;
    const { res, body } = await pull();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(Object.keys(body)).toEqual(["ok", "generated_at", "items", "closed", "counts"]);
    expect(body.ok).toBe(true);
    expect(body.generated_at).toBe("2026-12-02T09:00:00-06:00");
    expect(body.counts).toEqual({ items: 1, closed: 0 });
    const item = body.items[0];
    expect(item && Object.keys(item)).toEqual([
      "id",
      "seq",
      "rev",
      "title",
      "notes",
      "when",
      "when_label",
      "deadline",
      "tags",
      "area",
      "kind",
    ]);
    expect(item).toMatchObject({
      id: t.id,
      seq: 1,
      title: "Water the office ferns",
      when: "2026-12-03@12:00",
      when_label: "Thu Dec 3, 12:00 PM",
      deadline: null,
      tags: ["Bridge", "!"],
      area: "Home",
      kind: "todo",
    });
  });

  it("ends every item's notes with the tb:/rev: trailer matching the item", async () => {
    await createTask(env.DB, todo({ notes: "Kim asked on Monday." }), CONNECTOR);
    await createTask(env.DB, bill(), CONNECTOR);
    await createTask(env.DB, tracking(), CONNECTOR);
    const { body } = await pull();
    expect(body.items).toHaveLength(3);
    for (const item of body.items) {
      const m = TB_RE.exec(item.notes);
      expect(m?.[1]).toBe(item.id);
      expect(m?.[2]).toBe(item.rev);
      expect(new RegExp("tb:([0-9A-HJKMNP-TV-Z]{26})").exec(item.notes)?.[1]).toBe(item.id);
    }
  });

  it("excludes events and closed tasks from items; reports closed tasks inside the window", async () => {
    const open = (await createTask(env.DB, todo(), CONNECTOR)).task;
    await createTask(env.DB, event(), CONNECTOR);
    const recentDone = (await createTask(env.DB, todo({ title: "Return the borrowed ladder" }), CONNECTOR)).task;
    await completeTask(env.DB, { id: recentDone.id, completed_at: "2026-11-30T10:00:00-06:00" }, SYSTEM);
    const oldDone = (await createTask(env.DB, todo({ title: "Return the library book" }), CONNECTOR)).task;
    await completeTask(env.DB, { id: oldDone.id, completed_at: "2026-11-10T10:00:00-06:00" }, SYSTEM);
    const canceled = (await createTask(env.DB, todo({ title: "Book the duck pond tour" }), CONNECTOR)).task;
    await cancelTask(env.DB, { id: canceled.id, reason: "Tour no longer running" }, SYSTEM);

    const { body } = await pull();
    expect(body.items.map((i) => i.id)).toEqual([open.id]);
    const expectedClosed = [
      { id: recentDone.id, status: "done", completed_at: "2026-11-30" },
      { id: canceled.id, status: "canceled", completed_at: "2026-12-02" },
    ].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(body.closed).toEqual(expectedClosed);
    expect(body.counts).toEqual({ items: 1, closed: 2 });
  });

  it("uses the injected clock for the closed window edge (14 days)", async () => {
    const t = (await createTask(env.DB, todo(), CONNECTOR)).task;
    await completeTask(env.DB, { id: t.id, completed_at: "2026-11-18T09:00:00-06:00" }, SYSTEM);
    expect((await pullPayload(env, FIXED_CLOCK)).counts.closed).toBe(1);
    const oneMinuteLater = () => new Date(NOW.getTime() + 60_000);
    expect((await pullPayload(env, oneMinuteLater)).counts.closed).toBe(0);
  });

  it("returns empty lists when there are no tasks", async () => {
    const { body } = await pull();
    expect(body).toMatchObject({ ok: true, items: [], closed: [], counts: { items: 0, closed: 0 } });
  });

  it("works through the Worker with the system clock", async () => {
    await createTask(env.DB, todo(), CONNECTOR);
    const res = await SELF.fetch(`${BASE}/v1/pull`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ ok: true, counts: { items: 1, closed: 0 } });
  });

  it("returns all 500 open tasks quickly", async () => {
    await seedOpenTodos(500);
    const started = performance.now();
    const { res, body } = await pull();
    const ms = performance.now() - started;
    expect(res.status).toBe(200);
    expect(body.items).toHaveLength(500);
    expect(body.counts.items).toBe(500);
    expect(new Set(body.items.map((i) => i.id)).size).toBe(500);
    // Generous bound for a local test run; the production target is under 3 seconds.
    expect(ms).toBeLessThan(3000);
  });
});
