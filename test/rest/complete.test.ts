import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_REQUEST_BODY_BYTES } from "../../src/config";
import type { Task } from "../../src/db/schema";
import { completeTask, createTask, getTask } from "../../src/db/tasks";
import { DomainError } from "../../src/errors";
import { applyCompletions, type CompleteResponse } from "../../src/rest/complete";
import { handleRest } from "../../src/rest/router";
import {
  BASE,
  FIXED_CLOCK,
  MISSING_ID,
  authHeaders,
  callRest,
  eventsFor,
  json,
  postComplete,
} from "../fixtures/rest";
import { CONNECTOR, SHORTCUT, SYSTEM, eventCount, todo } from "../fixtures/tasks";

const ZERO = { completed: 0, canceled: 0, already_closed: 0, not_found: 0, error: 0 };

async function make(overrides: Parameters<typeof todo>[0] = {}): Promise<Task> {
  return (await createTask(env.DB, todo(overrides), CONNECTOR)).task;
}

async function complete(body: unknown): Promise<{ res: Response; body: CompleteResponse }> {
  const res = await postComplete(body);
  return { res, body: await json<CompleteResponse>(res) };
}

describe("POST /v1/complete: single items", () => {
  it("completes an open task: status done, completed_at, user_locked, one shortcut event", async () => {
    const t = await make();
    expect(t.user_locked).toBe(false);
    const { res, body } = await complete({
      items: [{ id: t.id, completed_at: "2026-12-02T08:14:00-06:00", canceled: false }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(body).toEqual({
      ok: true,
      results: [{ id: t.id, result: "completed" }],
      counts: { ...ZERO, completed: 1 },
    });
    const after = await getTask(env.DB, t.id);
    expect(after).toMatchObject({ status: "done", completed_at: "2026-12-02T08:14:00-06:00", user_locked: true });
    const events = await eventsFor(t.id);
    expect(events.map((e) => [e.actor, e.action])).toEqual([
      ["connector:claude", "create"],
      ["shortcut", "complete"],
    ]);
  });

  it("defaults completed_at to now and accepts a date-only value (noon local)", async () => {
    const a = await make();
    const b = await make({ title: "Oil the squeaky gate" });
    await complete({ items: [{ id: a.id }, { id: b.id, completed_at: "2026-12-01" }] });
    expect((await getTask(env.DB, a.id))?.completed_at).toBe("2026-12-02T09:00:00-06:00");
    expect((await getTask(env.DB, b.id))?.completed_at).toBe("2026-12-01T12:00:00-06:00");
  });

  it("is idempotent: a second identical call reports already_closed and writes no events", async () => {
    const t = await make();
    const payload = { items: [{ id: t.id, completed_at: "2026-12-02T08:14:00-06:00" }] };
    await complete(payload);
    const before = await eventCount();
    const versionBefore = (await getTask(env.DB, t.id))?.version;
    const { body } = await complete(payload);
    expect(body.results).toEqual([{ id: t.id, result: "already_closed" }]);
    expect(body.counts).toEqual({ ...ZERO, already_closed: 1 });
    expect(await eventCount()).toBe(before);
    expect((await getTask(env.DB, t.id))?.version).toBe(versionBefore);
  });

  it("canceled: appends the exact Things line, sets canceled, locks, one shortcut cancel event", async () => {
    const t = await make({ notes: "Kim asked on Monday." });
    const { body } = await complete({
      items: [{ id: t.id, completed_at: "2026-12-02T08:00:00-06:00", canceled: true }],
    });
    expect(body.results).toEqual([{ id: t.id, result: "canceled" }]);
    expect(body.counts).toEqual({ ...ZERO, canceled: 1 });
    const after = await getTask(env.DB, t.id);
    expect(after).toMatchObject({
      status: "canceled",
      notes: "Kim asked on Monday.\nCanceled in Things on Dec 2.",
      completed_at: "2026-12-02T08:00:00-06:00",
      user_locked: true,
    });
    const events = await eventsFor(t.id);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ actor: "shortcut", action: "cancel" });
  });

  it("canceled on a task with empty notes writes only the line", async () => {
    const t = await make();
    await complete({ items: [{ id: t.id, canceled: true }] });
    expect((await getTask(env.DB, t.id))?.notes).toBe("Canceled in Things on Dec 2.");
  });

  it("never reopens: canceled:false on a canceled task and canceled:true on a done task are already_closed", async () => {
    const a = await make();
    const b = await make({ title: "Oil the squeaky gate" });
    await complete({ items: [{ id: a.id, canceled: true }, { id: b.id }] });
    const before = await eventCount();
    const { body } = await complete({ items: [{ id: a.id, canceled: false }, { id: b.id, canceled: true }] });
    expect(body.results.map((r) => r.result)).toEqual(["already_closed", "already_closed"]);
    expect(await eventCount()).toBe(before);
    expect((await getTask(env.DB, a.id))?.status).toBe("canceled");
    expect((await getTask(env.DB, b.id))?.status).toBe("done");
  });

  it("closes a user-locked task (the Shortcut may always close)", async () => {
    const t = (await createTask(env.DB, todo(), SHORTCUT)).task;
    expect(t.user_locked).toBe(true);
    const { body } = await complete({ items: [{ id: t.id }] });
    expect(body.results).toEqual([{ id: t.id, result: "completed" }]);
  });
});

describe("POST /v1/complete: mixed batch", () => {
  it("reports every result type in request order and keeps going after bad items", async () => {
    const open1 = await make();
    const open2 = await make({ title: "Oil the squeaky gate" });
    const closed = await make({ title: "Return the borrowed ladder" });
    await completeTask(env.DB, { id: closed.id }, SYSTEM);
    const before = await eventCount();

    const longId = "x".repeat(65);
    const { res, body } = await complete({
      items: [
        { id: open1.id, completed_at: "2026-12-02T08:00:00-06:00" },
        { id: MISSING_ID },
        { id: open2.id, canceled: true },
        { id: closed.id },
        { id: "not-a-ulid" },
        { id: longId },
        { id: 12345 },
        {},
        { id: open1.id },
        { id: MISSING_ID, completed_at: "yesterday-ish" },
        { id: MISSING_ID, completed_at: 1733148000 },
        { id: MISSING_ID, canceled: "yes" },
        { id: "01jf3z8k6w2q9n4r7t1v5x8y0b" },
      ],
    });
    expect(res.status).toBe(200);
    expect(body.results).toEqual([
      { id: open1.id, result: "completed" },
      { id: MISSING_ID, result: "not_found" },
      { id: open2.id, result: "canceled" },
      { id: closed.id, result: "already_closed" },
      { id: "not-a-ulid", result: "error", detail: "invalid_id" },
      { id: null, result: "error", detail: "invalid_id" },
      { id: null, result: "error", detail: "invalid_id" },
      { id: null, result: "error", detail: "invalid_id" },
      { id: open1.id, result: "already_closed" },
      { id: MISSING_ID, result: "error", detail: "invalid_completed_at" },
      { id: MISSING_ID, result: "error", detail: "invalid_completed_at" },
      { id: MISSING_ID, result: "error", detail: "invalid_canceled" },
      { id: "01jf3z8k6w2q9n4r7t1v5x8y0b", result: "error", detail: "invalid_id" },
    ]);
    expect(body.counts).toEqual({ completed: 1, canceled: 1, already_closed: 2, not_found: 1, error: 8 });
    expect(await eventCount()).toBe(before + 2);
    expect(JSON.stringify(body)).not.toContain(longId);
  });

  it("duplicate ids in one batch: the second occurrence is already_closed with one event", async () => {
    const t = await make();
    const { body } = await complete({ items: [{ id: t.id }, { id: t.id, canceled: true }] });
    expect(body.results).toEqual([
      { id: t.id, result: "completed" },
      { id: t.id, result: "already_closed" },
    ]);
    expect((await getTask(env.DB, t.id))?.status).toBe("done");
    expect((await eventsFor(t.id)).filter((e) => e.actor === "shortcut")).toHaveLength(1);
  });

  it("an unexpected exception on one item becomes error/internal and the batch continues", async () => {
    const a = await make();
    const b = await make({ title: "Oil the squeaky gate" });
    let calls = 0;
    const flaky = {
      prepare: (q: string) => env.DB.prepare(q),
      batch: async (s: D1PreparedStatement[]) => {
        calls++;
        if (calls === 1) throw new Error("simulated storage failure");
        if (calls === 2) throw new DomainError("version_conflict", "simulated");
        return env.DB.batch(s);
      },
    } as unknown as D1Database;
    const c = await make({ title: "Return the borrowed ladder" });
    const out = await applyCompletions(flaky, { items: [{ id: a.id }, { id: b.id }, { id: c.id }] }, SHORTCUT);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.body.results).toEqual([
      { id: a.id, result: "error", detail: "internal" },
      { id: b.id, result: "error", detail: "version_conflict" },
      { id: c.id, result: "completed" },
    ]);
    expect((await getTask(env.DB, a.id))?.status).toBe("not_started");
  });
});

describe("POST /v1/complete: batch-level errors", () => {
  it("accepts an empty items array with zero counts and no writes", async () => {
    const before = await eventCount();
    const { res, body } = await complete({ items: [] });
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, results: [], counts: ZERO });
    expect(await eventCount()).toBe(before);
  });

  it("rejects more than 100 items with too_many_items and writes nothing", async () => {
    const t = await make();
    const items = Array.from({ length: 101 }, () => ({ id: t.id }));
    const res = await postComplete({ items });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ ok: false, error: "too_many_items" });
    expect((await getTask(env.DB, t.id))?.status).toBe("not_started");
  });

  it("accepts exactly 100 items", async () => {
    const items = Array.from({ length: 100 }, () => ({ id: MISSING_ID }));
    const { res, body } = await complete({ items });
    expect(res.status).toBe(200);
    expect(body.counts.not_found).toBe(100);
  });

  const badBodies: [string, string][] = [
    ["malformed JSON", '{"items": [ {"id": '],
    ["empty body", ""],
    ["JSON null", "null"],
    ["a top-level array", "[]"],
    ["missing items", '{"things": []}'],
    ["items not an array", '{"items": {"id": "01ZZZZZZZZZZZZZZZZZZZZZZZZ"}}'],
    ["items with a non-object entry", '{"items": ["01ZZZZZZZZZZZZZZZZZZZZZZZZ"]}'],
    ["items with a null entry", '{"items": [null]}'],
  ];
  for (const [name, raw] of badBodies) {
    it(`rejects ${name} with bad_request`, async () => {
      const res = await callRest("/v1/complete", { method: "POST", headers: authHeaders(), body: raw });
      expect(res.status).toBe(400);
      const body = await json(res);
      expect(body).toMatchObject({ ok: false, error: "bad_request" });
      expect(typeof body.detail).toBe("string");
    });
  }

  it("rejects invalid UTF-8 with bad_request", async () => {
    const bytes = new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    const res = await callRest("/v1/complete", { method: "POST", headers: authHeaders(), body: bytes });
    expect(res.status).toBe(400);
  });
});

describe("POST /v1/complete: 64 KB body cap", () => {
  const LIMIT = MAX_REQUEST_BODY_BYTES;

  /** Valid JSON `{"items":[],"pad":"xxx..."}` of exactly `size` bytes. */
  function paddedBody(size: number): string {
    const prefix = '{"items":[],"pad":"';
    const suffix = '"}';
    return prefix + "x".repeat(size - prefix.length - suffix.length) + suffix;
  }

  function streamOf(text: string, chunk = 4096): ReadableStream<Uint8Array> {
    const bytes = new TextEncoder().encode(text);
    let offset = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + chunk));
        offset += chunk;
      },
    });
  }

  it("accepts a body of exactly 64 KB", async () => {
    const res = await callRest("/v1/complete", { method: "POST", headers: authHeaders(), body: paddedBody(LIMIT) });
    expect(res.status).toBe(200);
  });

  it("rejects an oversize body announced by Content-Length", async () => {
    const raw = paddedBody(LIMIT + 1);
    const res = await callRest("/v1/complete", {
      method: "POST",
      headers: authHeaders({ "Content-Length": String(raw.length) }),
      body: raw,
    });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body).toMatchObject({ ok: false, error: "bad_request" });
    expect(body.detail).toContain(String(LIMIT));
    expect(JSON.stringify(body)).not.toContain("xxxx");
  });

  it("rejects an oversize chunked body without Content-Length by counting bytes", async () => {
    const req = new Request(`${BASE}/v1/complete`, {
      method: "POST",
      headers: authHeaders(),
      body: streamOf(paddedBody(LIMIT * 2)),
    });
    expect(req.headers.get("Content-Length")).toBeNull();
    const res = await handleRest(req, env, FIXED_CLOCK);
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ ok: false, error: "bad_request" });
  });

  it("rejects an oversize body whose Content-Length understates its size", async () => {
    const raw = paddedBody(LIMIT + 10);
    const req = new Request(`${BASE}/v1/complete`, {
      method: "POST",
      headers: authHeaders({ "Content-Length": "20" }),
      body: streamOf(raw),
    });
    const res = await handleRest(req, env, FIXED_CLOCK);
    expect(res.status).toBe(400);
  });

  it("rejects a malformed Content-Length", async () => {
    const res = await callRest("/v1/complete", {
      method: "POST",
      headers: authHeaders({ "Content-Length": "-5" }),
      body: "{}",
    });
    expect(res.status).toBe(400);
  });

  it("rejects an oversize body through the Worker", async () => {
    const res = await SELF.fetch(`${BASE}/v1/complete`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: paddedBody(LIMIT + 1),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ ok: false, error: "bad_request" });
  });
});

describe("POST /v1/complete through the Worker", () => {
  it("completes with the system clock and the fixture token", async () => {
    const t = await make();
    const res = await SELF.fetch(`${BASE}/v1/complete`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ items: [{ id: t.id }] }),
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      ok: true,
      results: [{ id: t.id, result: "completed" }],
      counts: { ...ZERO, completed: 1 },
    });
    expect((await getTask(env.DB, t.id))?.user_locked).toBe(true);
  });
});
