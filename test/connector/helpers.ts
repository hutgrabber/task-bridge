/** Connector test helpers. Fictional fixtures only; GitHub is always mocked. */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { expect, vi } from "vitest";
import type { Env } from "../../src/config";
import { createWorker, oauthOptions } from "../../src/index";
import { NOW } from "../fixtures/tasks";

/** Tokens are bound to https://tasks.hutlab.dev/mcp, so every request uses this origin. */
export const ORIGIN = "https://tasks.hutlab.dev";
export const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
export const BRIDGE = "test-fixture-token-0000"; // vitest.config.ts
export const ALLOWED_ID = 1000001; // vitest.config.ts ALLOWED_GITHUB_USER_ID
export const clock = (): Date => NOW;

const worker = createWorker(clock);

export function testEnv(overrides: Partial<Env> = {}): Env {
  return { ...(env as unknown as Env), ...overrides };
}

/** Invoke the Worker in this isolate, so vi.spyOn(globalThis, "fetch") sees its calls to GitHub. */
export async function call(path: string, init?: RequestInit, envOverride?: Partial<Env>): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch!(new Request(new URL(path, ORIGIN), init) as never, testEnv(envOverride), ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export function cookiesFrom(res: Response): string {
  const h = res.headers as Headers & { getSetCookie(): string[] };
  return h.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

export interface GitHubMock {
  spy: ReturnType<typeof vi.spyOn>;
  /** Requests the Worker sent to GitHub, in order. */
  requests: Request[];
}

/** Mock GitHub: token exchange plus GET /user returning `userId`. */
export function mockGitHub(userId: number): GitHubMock {
  const real = globalThis.fetch;
  const requests: Request[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    if (req.url === "https://github.com/login/oauth/access_token") {
      requests.push(req);
      return Response.json({ access_token: "gho_fixture_not_real", token_type: "bearer", scope: "" });
    }
    if (req.url === "https://api.github.com/user") {
      requests.push(req);
      return Response.json({ id: userId, login: `fixture-user-${userId}` });
    }
    return real(input as RequestInfo, init);
  });
  return { spy, requests };
}

export async function register(redirectUris: string[], clientName = "Claude"): Promise<Response> {
  return call("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: redirectUris, token_endpoint_auth_method: "none" }),
  });
}

export interface FlowStart {
  client_id: string;
  verifier: string;
  /** The 302 to GitHub, with the binding cookie. */
  toGitHub: Response;
  state: string;
}

/** Registration -> GET /authorize -> consent POST, up to the redirect to GitHub. */
export async function startFlow(envOverride?: Partial<Env>): Promise<FlowStart> {
  const reg = await register([CLAUDE_CB]);
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };

  const { verifier, challenge } = await pkce();
  const authz = new URL("/authorize", ORIGIN);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id,
    redirect_uri: CLAUDE_CB,
    state: "client-state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  })) {
    authz.searchParams.set(k, v);
  }
  const page = await call(authz.href, undefined, envOverride);
  expect(page.status).toBe(200);
  expect(page.headers.get("X-Frame-Options")).toBe("DENY");
  const handle = /name="handle" value="([^"]+)"/.exec(await page.text())![1]!;

  const toGitHub = await call(
    "/authorize",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookiesFrom(page) },
      body: new URLSearchParams({ handle, decision: "approve" }),
      redirect: "manual",
    },
    envOverride,
  );
  expect(toGitHub.status).toBe(302);
  const gh = new URL(toGitHub.headers.get("Location")!);
  expect(gh.origin + gh.pathname).toBe("https://github.com/login/oauth/authorize");
  return { client_id, verifier, toGitHub, state: gh.searchParams.get("state")! };
}

/** GitHub sends the browser back to /callback. */
export async function finishFlow(start: FlowStart, envOverride?: Partial<Env>): Promise<Response> {
  return call(
    `/callback?code=fixture-gh-code&state=${encodeURIComponent(start.state)}`,
    { headers: { Cookie: cookiesFrom(start.toGitHub) }, redirect: "manual" },
    envOverride,
  );
}

export async function exchange(client_id: string, code: string, verifier: string) {
  const res = await call("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id, code_verifier: verifier }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

/** Mint an access token without the browser flow (the provider's own helper API). */
export async function mintToken(clientName = "test-client"): Promise<{ token: string; clientId: string }> {
  const oauth = getOAuthApi(oauthOptions(clock), testEnv());
  const client = await oauth.createClient({ redirectUris: [CLAUDE_CB], tokenEndpointAuthMethod: "none", clientName });
  const { verifier, challenge } = await pkce();
  const q = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: CLAUDE_CB,
    state: "s",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });
  const authReq = await oauth.parseAuthRequest(new Request(`${ORIGIN}/authorize?${q}`));
  const { redirectTo } = await oauth.completeAuthorization({
    request: authReq,
    userId: String(ALLOWED_ID),
    metadata: {},
    scope: [],
    props: { githubUserId: String(ALLOWED_ID), githubLogin: "fixture-login" },
  });
  const tok = await exchange(client.clientId, new URL(redirectTo).searchParams.get("code")!, verifier);
  return { token: tok.access_token, clientId: client.clientId };
}

export const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": "2025-06-18",
};

export function rpcBody(text: string): any {
  const m = /^data: (.*)$/m.exec(text);
  return JSON.parse(m ? m[1]! : text);
}

let rpcId = 0;
export async function rpc(token: string, method: string, params: unknown = {}): Promise<any> {
  const res = await call("/mcp", {
    method: "POST",
    headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  expect(res.status).toBe(200);
  return rpcBody(await res.text());
}

/** tools/call; returns the CallToolResult. */
export async function callTool(token: string, name: string, args: object): Promise<any> {
  const body = await rpc(token, "tools/call", { name, arguments: args });
  if (body.error) throw new Error(`JSON-RPC error ${body.error.code}`);
  return body.result;
}
