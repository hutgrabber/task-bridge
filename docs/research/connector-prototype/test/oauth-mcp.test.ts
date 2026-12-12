import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { oauthOptions, type Env } from "../src/index";

const ORIGIN = "https://tasks.hutlab.dev"; // must match MCP_RESOURCE's origin
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const BRIDGE = "test-fixture-token-0000";

// Call the Worker's default export in the test isolate, so vi.spyOn(globalThis, "fetch")
// also intercepts the Worker's outbound calls to GitHub.
async function call(input: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(new URL(input, ORIGIN), init) as never, env as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

function cookiesFrom(res: Response): string {
  // workers-types v4 lacks getSetCookie() in its typings; the runtime has it.
  const h = res.headers as Headers & { getSetCookie(): string[] };
  return h.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

/** Mock GitHub: token exchange + /user returning the given numeric id. */
function mockGitHub(userId: number) {
  const real = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new Request(input as RequestInfo, init).url;
    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: "gho_fake", token_type: "bearer", scope: "" });
    }
    if (url === "https://api.github.com/user") {
      return Response.json({ id: userId, login: `user${userId}` });
    }
    return real(input as RequestInfo, init);
  });
}

/** Full browser-style flow: DCR -> /authorize -> consent POST -> (mocked) GitHub -> /callback. */
async function runFlow(githubUserId: number) {
  const reg = await call("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };

  const { verifier, challenge } = await pkce();
  const authz = new URL("/authorize", ORIGIN);
  Object.entries({
    response_type: "code", client_id, redirect_uri: CLAUDE_CB, state: "st-123",
    code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`,
  }).forEach(([k, v]) => authz.searchParams.set(k, v));

  const page = await call(authz.href);
  expect(page.status).toBe(200);
  const handle = /name="handle" value="([^"]+)"/.exec(await page.text())![1]!;

  const post = await call("/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookiesFrom(page) },
    body: new URLSearchParams({ handle, decision: "approve" }),
    redirect: "manual",
  });
  expect(post.status).toBe(302);
  const gh = new URL(post.headers.get("Location")!);
  expect(gh.origin + gh.pathname).toBe("https://github.com/login/oauth/authorize");
  expect(gh.searchParams.get("code_challenge_method")).toBe("S256");

  const spy = mockGitHub(githubUserId);
  const cb = await call(`/callback?code=ghcode&state=${encodeURIComponent(gh.searchParams.get("state")!)}`, {
    headers: { Cookie: cookiesFrom(post) },
    redirect: "manual",
  });
  spy.mockRestore();
  expect(cb.status).toBe(302);
  return { client_id, verifier, back: new URL(cb.headers.get("Location")!) };
}

async function exchange(client_id: string, code: string, verifier: string) {
  const res = await call("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id, code_verifier: verifier }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

function rpcBody(res: string): any {
  // Response may be JSON or a one-event SSE stream.
  const m = /^data: (.*)$/m.exec(res);
  return JSON.parse(m ? m[1]! : res);
}

const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

afterEach(() => vi.restoreAllMocks());

describe("discovery", () => {
  it("serves RFC 8414 metadata", async () => {
    const res = await call("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const md = (await res.json()) as Record<string, unknown>;
    expect(md.issuer).toBe(ORIGIN);
    expect(md.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(md.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(md.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("serves RFC 9728 protected resource metadata", async () => {
    const res = await call("/.well-known/oauth-protected-resource/mcp");
    expect(res.status).toBe(200);
    const md = (await res.json()) as Record<string, unknown>;
    expect(md.resource).toBe(`${ORIGIN}/mcp`);
    expect(md.authorization_servers).toEqual([ORIGIN]);
  });
});

describe("credential separation", () => {
  it("unauthenticated POST /mcp -> 401 with resource_metadata", async () => {
    const res = await call("/mcp", { method: "POST", headers: MCP_HEADERS, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("static bearer on /mcp -> 401 invalid_token", async () => {
    const res = await call("/mcp", { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${BRIDGE}` }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("static bearer on /v1/health -> 200, none -> 401", async () => {
    expect((await call("/v1/health", { headers: { Authorization: `Bearer ${BRIDGE}` } })).status).toBe(200);
    expect((await call("/v1/health")).status).toBe(401);
  });
});

describe("GitHub sign-in", () => {
  it("allowlisted user gets a token that works on /mcp and NOT on /v1", async () => {
    const { client_id, verifier, back } = await runFlow(1000001);
    expect(back.origin + back.pathname).toBe(CLAUDE_CB);
    expect(back.searchParams.get("state")).toBe("st-123");
    const tok = await exchange(client_id, back.searchParams.get("code")!, verifier);
    expect(tok.expires_in).toBe(3600);
    expect(tok.refresh_token).toBeTruthy();
    const auth = { Authorization: `Bearer ${tok.access_token}` };

    const init = await call("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, ...auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    });
    expect(init.status).toBe(200);
    expect(rpcBody(await init.text()).result.serverInfo.name).toBe("tasks-bridge");

    const callRes = await call("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, ...auth, "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    expect(callRes.status).toBe(200);
    const out = JSON.parse(rpcBody(await callRes.text()).result.content[0].text);
    expect(out).toMatchObject({ user: "user1000001", id: "1000001" });

    expect((await call("/v1/health", { headers: auth })).status).toBe(401);
  });

  it("non-allowlisted user is rejected: access_denied, no code", async () => {
    const { back } = await runFlow(424242);
    expect(back.origin + back.pathname).toBe(CLAUDE_CB);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("revoke-all endpoint kills issued tokens", async () => {
    const { client_id, verifier, back } = await runFlow(1000001);
    const tok = await exchange(client_id, back.searchParams.get("code")!, verifier);
    const r = await call("/v1/admin/revoke-grants", { method: "POST", headers: { Authorization: `Bearer ${BRIDGE}` } });
    expect(((await r.json()) as { revoked: number }).revoked).toBeGreaterThanOrEqual(1);
    const res = await call("/mcp", { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${tok.access_token}` }, body: "{}" });
    expect(res.status).toBe(401);
  });
});

describe("shortcut: mint a token without the browser flow", () => {
  it("getOAuthApi + completeAuthorization + token endpoint", async () => {
    const oauth = getOAuthApi(oauthOptions, env as unknown as Env);
    const client = await oauth.createClient({ redirectUris: [CLAUDE_CB], tokenEndpointAuthMethod: "none", clientName: "test" });
    const { verifier, challenge } = await pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: client.clientId, redirect_uri: CLAUDE_CB, state: "s", code_challenge: challenge, code_challenge_method: "S256" });
    const authReq = await oauth.parseAuthRequest(new Request(`${ORIGIN}/authorize?${q}`));
    const { redirectTo } = await oauth.completeAuthorization({
      request: authReq, userId: "1000001", metadata: {}, scope: [], props: { githubUserId: "1000001", githubLogin: "fixture" },
    });
    const tok = await exchange(client.clientId, new URL(redirectTo).searchParams.get("code")!, verifier);
    const res = await call("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${tok.access_token}`, "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(rpcBody(await res.text()).result.content[0].text).user).toBe("fixture");
  });
});
