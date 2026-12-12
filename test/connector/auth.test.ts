import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAllowedGitHubUser, isAllowedRedirectUri } from "../../src/auth/oauth";
import {
  ALLOWED_ID,
  BRIDGE,
  CLAUDE_CB,
  MCP_HEADERS,
  ORIGIN,
  call,
  exchange,
  finishFlow,
  mintToken,
  mockGitHub,
  register,
  rpcBody,
  startFlow,
} from "./helpers";

afterEach(() => vi.restoreAllMocks());

async function grantKeys(userId: number): Promise<number> {
  const list = await (env as unknown as { OAUTH_KV: KVNamespace }).OAUTH_KV.list({ prefix: `grant:${userId}:` });
  return list.keys.length;
}

describe("discovery", () => {
  it("serves authorization server metadata", async () => {
    const res = await call("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const md = (await res.json()) as Record<string, unknown>;
    expect(md.issuer).toBe(ORIGIN);
    expect(md.authorization_endpoint).toBe(`${ORIGIN}/authorize`);
    expect(md.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(md.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(md.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("serves protected resource metadata for /mcp", async () => {
    const res = await call("/.well-known/oauth-protected-resource/mcp");
    expect(res.status).toBe(200);
    const md = (await res.json()) as Record<string, unknown>;
    expect(md.resource).toBe(`${ORIGIN}/mcp`);
    expect(md.authorization_servers).toEqual([ORIGIN]);
  });
});

describe("credential separation", () => {
  it("unauthenticated /mcp -> 401 with resource_metadata", async () => {
    const res = await call("/mcp", { method: "POST", headers: MCP_HEADERS, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("the static REST bearer token on /mcp -> 401", async () => {
    const res = await call("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${BRIDGE}` },
      body: "{}",
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("an OAuth access token on /v1/pull -> 401 in our error format", async () => {
    const { token } = await mintToken();
    const res = await call("/v1/pull", { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "unauthorized" });
  });

  it("unknown paths -> not_found in our error format", async () => {
    const res = await call("/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: "not_found" });
  });
});

describe("dynamic client registration (decision D11)", () => {
  it("accepts Claude's callback", async () => {
    expect((await register([CLAUDE_CB])).status).toBe(201);
  });

  it("accepts loopback redirect URIs with a port (Claude Code)", async () => {
    expect((await register(["http://localhost:53682/callback"])).status).toBe(201);
    expect((await register(["http://127.0.0.1:8976/oauth/callback"])).status).toBe(201);
  });

  it("rejects any other redirect URI, and a mixed list", async () => {
    for (const uris of [
      ["https://evil.example/callback"],
      ["https://claude.ai.evil.example/api/mcp/auth_callback"],
      ["https://claude.ai/other"],
      [CLAUDE_CB, "https://evil.example/cb"],
    ]) {
      const res = await register(uris);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    }
  });

  it("redirect URI policy unit cases", () => {
    expect(isAllowedRedirectUri(CLAUDE_CB)).toBe(true);
    expect(isAllowedRedirectUri("http://localhost/callback")).toBe(false); // no port
    expect(isAllowedRedirectUri("http://localhost:1234@evil.example/")).toBe(false);
    expect(isAllowedRedirectUri("http://claude.ai/api/mcp/auth_callback")).toBe(false);
    expect(isAllowedRedirectUri("https://localhost:1234/cb")).toBe(false);
    expect(isAllowedRedirectUri(42)).toBe(false);
  });
});

describe("GitHub sign-in", () => {
  it("allowlisted account: token works on /mcp, has the right lifetimes", async () => {
    const start = await startFlow();
    const gh = new URL(start.toGitHub.headers.get("Location")!);
    expect(gh.searchParams.get("code_challenge_method")).toBe("S256");
    expect(gh.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
    expect(gh.searchParams.has("scope")).toBe(false);

    const mock = mockGitHub(ALLOWED_ID);
    const cb = await finishFlow(start);
    expect(cb.status).toBe(302);
    // GitHub call shapes: JSON token exchange, User-Agent on every call.
    expect(mock.requests.map((r) => r.url)).toEqual([
      "https://github.com/login/oauth/access_token",
      "https://api.github.com/user",
    ]);
    expect(mock.requests[0]!.headers.get("Accept")).toBe("application/json");
    for (const r of mock.requests) expect(r.headers.get("User-Agent")).toBeTruthy();
    mock.spy.mockRestore();

    const back = new URL(cb.headers.get("Location")!);
    expect(back.origin + back.pathname).toBe(CLAUDE_CB);
    expect(back.searchParams.get("state")).toBe("client-state-123");
    const tok = await exchange(start.client_id, back.searchParams.get("code")!, start.verifier);
    expect(tok.expires_in).toBe(3600);
    expect(tok.refresh_token).toBeTruthy();

    const init = await call("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tok.access_token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    expect(init.status).toBe(200);
    const result = rpcBody(await init.text()).result;
    expect(result.serverInfo.name).toBe("tasks-bridge");
    expect(result.instructions).toContain("requested_by_sparsh");
  });

  it("refresh tokens are issued with a 30-day grant", async () => {
    const start = await startFlow();
    mockGitHub(ALLOWED_ID);
    const cb = await finishFlow(start);
    vi.restoreAllMocks();
    const back = new URL(cb.headers.get("Location")!);
    const tok = await exchange(start.client_id, back.searchParams.get("code")!, start.verifier);
    const kv = (env as unknown as { OAUTH_KV: KVNamespace }).OAUTH_KV;
    const keys = await kv.list({ prefix: `grant:${ALLOWED_ID}:` });
    const expirations = keys.keys.map((k) => k.expiration ?? 0);
    const max = Math.max(...expirations);
    const days = (max - Date.now() / 1000) / 86400;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThanOrEqual(30.01);
    const refreshed = await call("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: start.client_id }),
    });
    expect(refreshed.status).toBe(200);
  });

  it("non-allowlisted account: access_denied, no code, no grant", async () => {
    const other = 424242;
    const start = await startFlow();
    mockGitHub(other);
    const cb = await finishFlow(start);
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get("Location")!);
    expect(back.origin + back.pathname).toBe(CLAUDE_CB);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
    expect(await grantKeys(other)).toBe(0);
  });

  it("empty ALLOWED_GITHUB_USER_ID rejects everyone, including the usual account", async () => {
    const before = await grantKeys(ALLOWED_ID);
    const start = await startFlow({ ALLOWED_GITHUB_USER_ID: "" });
    mockGitHub(ALLOWED_ID);
    const cb = await finishFlow(start, { ALLOWED_GITHUB_USER_ID: "" });
    const back = new URL(cb.headers.get("Location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
    expect(await grantKeys(ALLOWED_ID)).toBe(before);
  });

  it("allowlist check unit cases (fail closed)", () => {
    expect(isAllowedGitHubUser(1000001, "1000001")).toBe(true);
    expect(isAllowedGitHubUser(1000001, " 1000001 ")).toBe(true);
    expect(isAllowedGitHubUser(1000001, "")).toBe(false);
    expect(isAllowedGitHubUser(1000001, undefined)).toBe(false);
    expect(isAllowedGitHubUser("1000001", "1000001")).toBe(false);
    expect(isAllowedGitHubUser(undefined, "undefined")).toBe(false);
    expect(isAllowedGitHubUser(10000010, "1000001")).toBe(false);
  });

  it("state is single use: replaying the callback is rejected before GitHub is called", async () => {
    const start = await startFlow();
    const first = mockGitHub(ALLOWED_ID);
    expect((await finishFlow(start)).status).toBe(302);
    expect(first.requests).toHaveLength(2);
    vi.restoreAllMocks();

    const second = mockGitHub(ALLOWED_ID);
    const replay = await finishFlow(start);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ ok: false, error: "bad_request" });
    expect(second.requests).toHaveLength(0);
  });

  it("a state without the browser's binding cookie is rejected", async () => {
    const start = await startFlow();
    const mock = mockGitHub(ALLOWED_ID);
    const res = await call(`/callback?code=x&state=${encodeURIComponent(start.state)}`, { redirect: "manual" });
    expect(res.status).toBe(400);
    expect(mock.requests).toHaveLength(0);
  });

  it("a GitHub error on the callback returns access_denied without calling GitHub", async () => {
    const start = await startFlow();
    const mock = mockGitHub(ALLOWED_ID);
    const res = await call(`/callback?error=access_denied&state=${encodeURIComponent(start.state)}`, {
      headers: { Cookie: (await import("./helpers")).cookiesFrom(start.toGitHub) },
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("Location")!).searchParams.get("error")).toBe("access_denied");
    expect(mock.requests).toHaveLength(0);
  });
});
