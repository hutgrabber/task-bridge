import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const TOKEN = "test-fixture-token-0000"; // matches vitest.config.ts

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

describe("GET /v1/health", () => {
  it("is reachable without a token and reports the database", async () => {
    const res = await SELF.fetch("https://tasks.example.test/v1/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(await json(res)).toEqual({ ok: true, version: "dev", db: "reachable" });
  });

  it("never echoes the bearer token", async () => {
    const res = await SELF.fetch("https://tasks.example.test/v1/health", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(await res.text()).not.toContain(TOKEN);
  });

  it("rejects non-GET with the error format", async () => {
    const res = await SELF.fetch("https://tasks.example.test/v1/health", { method: "POST" });
    expect(res.status).toBe(405);
    expect(await json(res)).toMatchObject({ ok: false, error: "method_not_allowed" });
  });
});

describe("/v1/* authentication", () => {
  it("returns 401 with exactly the documented body when no token is sent", async () => {
    const res = await SELF.fetch("https://tasks.example.test/v1/pull");
    expect(res.status).toBe(401);
    expect(await json(res)).toEqual({ ok: false, error: "unauthorized" });
  });

  it("returns the same 401 body for a wrong token (no detail leak)", async () => {
    const res = await SELF.fetch("https://tasks.example.test/v1/pull", {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(res.status).toBe(401);
    expect(await json(res)).toEqual({ ok: false, error: "unauthorized" });
  });

  it("passes the auth check with the right token and then reports not_found for an unknown path", async () => {
    const res = await SELF.fetch("https://tasks.example.test/v1/nope", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({ ok: false, error: "not_found" });
  });
});

describe("routing", () => {
  it("returns 404 with the error format for unknown paths", async () => {
    const res = await SELF.fetch("https://tasks.example.test/nope");
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({ ok: false, error: "not_found" });
  });

  it("does not expose /mcp without authentication", async () => {
    // Phase 5: /mcp sits behind the OAuth provider (test/connector/ covers it in depth).
    const res = await SELF.fetch("https://tasks.example.test/mcp", { method: "POST" });
    expect(res.status).toBe(401);
  });
});
