import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { consumeDailyBudget } from "../../src/auth/budget";
import { OAUTH_DAILY_BUDGET } from "../../src/config";
import { CLAUDE_CB, call, register } from "./helpers";

// Security review finding 2 (decision D20): unauthenticated OAuth endpoints that write to KV
// have a hard daily cap, and registration can be switched off.

const TZ = "America/Chicago";

describe("daily OAuth budget", () => {
  it("allows registrations up to the cap, then answers 429", async () => {
    for (let i = 0; i < OAUTH_DAILY_BUDGET.register; i++) {
      expect((await register([CLAUDE_CB])).status).toBe(201);
    }
    const over = await register([CLAUDE_CB]);
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({ ok: false, error: "rate_limited" });
  });

  it("caps GET /authorize before the provider writes a transaction", async () => {
    for (let i = 0; i < OAUTH_DAILY_BUDGET.authorize; i++) {
      const res = await call("/authorize?client_id=nope&response_type=code");
      expect(res.status).not.toBe(429);
    }
    expect((await call("/authorize?client_id=nope&response_type=code")).status).toBe(429);
  });

  it("refuses registration when ALLOW_CLIENT_REGISTRATION is false, without using budget", async () => {
    const res = await call(
      "/oauth/register",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: "none" }),
      },
      { ALLOW_CLIENT_REGISTRATION: "false" },
    );
    expect(res.status).toBe(403);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_budget").first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it("resets on the next Chicago calendar day", async () => {
    const lateNight = new Date("2026-12-03T05:30:00Z"); // Dec 2, 23:30 Chicago
    const nextMorning = new Date("2026-12-03T06:30:00Z"); // Dec 3, 00:30 Chicago
    for (let i = 0; i < OAUTH_DAILY_BUDGET.register; i++) {
      expect(await consumeDailyBudget(env.DB, "register", lateNight, TZ)).toBe(true);
    }
    expect(await consumeDailyBudget(env.DB, "register", lateNight, TZ)).toBe(false);
    expect(await consumeDailyBudget(env.DB, "register", nextMorning, TZ)).toBe(true);
  });

  it("does not count other routes", async () => {
    await call("/v1/health");
    await call("/.well-known/oauth-authorization-server");
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_budget").first<{ n: number }>();
    expect(row?.n).toBe(0);
  });
});

import { MCP_HEADERS, mintToken } from "./helpers";

describe("/mcp body cap streams (finding 4)", () => {
  function stream(totalBytes: number, chunk = 4096): ReadableStream<Uint8Array> {
    let sent = 0;
    let pulls = 0;
    const s = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (sent >= totalBytes) return controller.close();
        const n = Math.min(chunk, totalBytes - sent);
        controller.enqueue(new Uint8Array(n).fill(0x20));
        sent += n;
      },
    });
    (s as unknown as { pulls: () => number }).pulls = () => pulls;
    return s;
  }

  it("rejects an oversized chunked body with a valid token, without reading it all", async () => {
    const { token } = await mintToken();
    const body = stream(10 * 1024 * 1024); // 10 MB
    const res = await call("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
      body,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: "bad_request" });
    // Stopped shortly after 64 KB (16 chunks of 4 KB), not after 2,560 chunks.
    expect((body as unknown as { pulls: () => number }).pulls()).toBeLessThan(40);
  });
});
