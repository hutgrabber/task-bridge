import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BASE, TOKEN, authHeaders, json } from "../fixtures/rest";
import { taskCount } from "../fixtures/tasks";

const ENDPOINTS: { path: string; method: string }[] = [
  { path: "/v1/pull", method: "GET" },
  { path: "/v1/complete", method: "POST" },
];

describe("REST authentication (through the Worker)", () => {
  for (const { path, method } of ENDPOINTS) {
    it(`${method} ${path} without a token is 401 with the exact body`, async () => {
      const res = await SELF.fetch(`${BASE}${path}`, {
        method,
        ...(method === "POST" ? { body: '{"items":[]}' } : {}),
      });
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('{"ok":false,"error":"unauthorized"}');
    });

    it(`${method} ${path} with a wrong token is 401 with the exact body`, async () => {
      const res = await SELF.fetch(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}x` },
        ...(method === "POST" ? { body: '{"items":[]}' } : {}),
      });
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('{"ok":false,"error":"unauthorized"}');
    });
  }

  it("rejects a non-Bearer scheme", async () => {
    const res = await SELF.fetch(`${BASE}/v1/pull`, { headers: { Authorization: `Basic ${TOKEN}` } });
    expect(res.status).toBe(401);
  });

  it("does not write anything for an unauthenticated complete", async () => {
    await SELF.fetch(`${BASE}/v1/complete`, {
      method: "POST",
      body: JSON.stringify({ items: [{ id: "01ZZZZZZZZZZZZZZZZZZZZZZZZ" }] }),
    });
    expect(await taskCount()).toBe(0);
  });

  it("answers unknown /v1 paths with 401 before authentication, 404 after", async () => {
    const anon = await SELF.fetch(`${BASE}/v1/tasks`);
    expect(anon.status).toBe(401);
    const authed = await SELF.fetch(`${BASE}/v1/tasks`, { headers: authHeaders() });
    expect(authed.status).toBe(404);
    expect(await json(authed)).toMatchObject({ ok: false, error: "not_found" });
  });
});

describe("REST methods", () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    it(`${method} /v1/pull is 405`, async () => {
      const res = await SELF.fetch(`${BASE}/v1/pull`, { method, headers: authHeaders() });
      expect(res.status).toBe(405);
      expect(await json(res)).toMatchObject({ ok: false, error: "method_not_allowed" });
    });
  }

  for (const method of ["GET", "PUT", "DELETE"]) {
    it(`${method} /v1/complete is 405`, async () => {
      const res = await SELF.fetch(`${BASE}/v1/complete`, { method, headers: authHeaders() });
      expect(res.status).toBe(405);
      expect(await json(res)).toMatchObject({ ok: false, error: "method_not_allowed" });
    });
  }

  it("/v1/health stays unauthenticated and GET-only", async () => {
    const ok = await SELF.fetch(`${BASE}/v1/health`);
    expect(ok.status).toBe(200);
    const post = await SELF.fetch(`${BASE}/v1/health`, { method: "POST" });
    expect(post.status).toBe(405);
  });
});
