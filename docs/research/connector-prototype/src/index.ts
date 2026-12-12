// Minimal probe: OAuthProvider (GitHub sign-in, one allowlisted user) + stateless MCP at /mcp
// + static-bearer REST at /v1/*. Not production code; shows the wiring.
import {
  OAuthProvider,
  AuthorizationError,
  authorizationErrorRedirect,
  type OAuthHelpers,
  type OAuthProviderOptions,
  type OAuthResourceAuth,
} from "@cloudflare/workers-oauth-provider";
import { McpServer, createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { env as workerEnv } from "cloudflare:workers";
import { z } from "zod";

export interface Env {
  OAUTH_KV: KVNamespace;
  DB: D1Database;
  BRIDGE_TOKEN: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  ALLOWED_GITHUB_USER_ID: string;
  OAUTH_PROVIDER: OAuthHelpers; // injected by OAuthProvider
}

/** What completeAuthorization() stores; arrives decrypted as ctx.props on /mcp. */
export interface Props {
  githubUserId: string;
  githubLogin: string;
}

// Must equal the URL typed into Claude, exactly. Every token is bound to it.
export const MCP_RESOURCE = "https://tasks.hutlab.dev/mcp";
const GITHUB_UA = "tasks-bridge";

// ---------------------------------------------------------------- MCP server
function buildServer(authInfo: AuthInfo | undefined): McpServer {
  const props = authInfo?.extra?.props as Props | undefined;
  const server = new McpServer({ name: "tasks-bridge", version: "0.1.0" });

  server.registerTool(
    "whoami",
    {
      description: "Return the signed-in GitHub account and a D1 row count.",
      inputSchema: z.object({ table: z.enum(["sqlite_master"]).default("sqlite_master") }),
    },
    async ({ table }) => {
      const row = await (workerEnv as unknown as Env).DB.prepare(
        `SELECT count(*) AS n FROM ${table}`,
      ).first<{ n: number }>();
      return {
        content: [
          { type: "text", text: JSON.stringify({ user: props?.githubLogin ?? null, id: props?.githubUserId ?? null, n: row?.n }) },
        ],
      };
    },
  );
  return server;
}

// One handler per isolate; the factory builds a fresh McpServer per request.
const mcp = createMcpHandler(({ authInfo }) => buildServer(authInfo));

const mcpApiHandler = {
  // Only reached with a valid OAuth access token for MCP_RESOURCE.
  fetch(request: Request, _env: Env, ctx: ExecutionContext<Props>): Promise<Response> {
    const auth = (ctx as unknown as { auth: OAuthResourceAuth }).auth;
    return mcp.fetch(request, {
      authInfo: {
        token: auth.token,
        clientId: auth.clientId ?? "",
        scopes: auth.scope,
        ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {}),
        extra: { props: ctx.props },
      },
    });
  },
};

// ---------------------------------------------------------------- REST /v1
async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

async function bearerOk(request: Request, env: Env): Promise<boolean> {
  const m = /^Bearer[\t ]+(\S+)$/i.exec(request.headers.get("Authorization") ?? "");
  const presented = m?.[1];
  return !!presented && !!env.BRIDGE_TOKEN && (await timingSafeEqualStr(presented, env.BRIDGE_TOKEN));
}

async function handleV1(request: Request, env: Env, url: URL): Promise<Response> {
  if (!(await bearerOk(request, env))) {
    return Response.json({ error: "unauthorized" }, { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="v1"' } });
  }
  if (url.pathname === "/v1/health") return Response.json({ ok: true });
  if (url.pathname === "/v1/admin/revoke-grants" && request.method === "POST") {
    return Response.json({ revoked: await revokeAllGrants(env.OAUTH_PROVIDER, env.ALLOWED_GITHUB_USER_ID) });
  }
  return Response.json({ error: "not_found" }, { status: 404 });
}

export async function revokeAllGrants(oauth: OAuthHelpers, userId: string): Promise<number> {
  let n = 0;
  let cursor: string | undefined;
  do {
    const page = await oauth.listUserGrants(userId, cursor ? { cursor } : {});
    for (const g of page.items) {
      await oauth.revokeGrant(g.id, userId);
      n++;
    }
    cursor = page.cursor;
  } while (cursor);
  return n;
}

// ---------------------------------------------------------------- OAuth UI
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function s256(verifier: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomVerifier(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function authorizeGet(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authReq = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authReq); // before beginConsent: failed lookup writes nothing
  const consent = await oauth.beginConsent(authReq);
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  const html = `<!doctype html><meta charset="utf-8"><title>Authorize</title>
<h1>Allow ${esc(details.clientName)} to use tasks-bridge?</h1>
<p>Access will be sent to <strong>${esc(details.redirectHost)}</strong>.${details.redirectIsLoopback ? " <strong>This is an app on your computer.</strong>" : ""}</p>
<form method="post"><input type="hidden" name="handle" value="${esc(consent.handle)}">
<button name="decision" value="approve">Continue with GitHub</button> <button name="decision" value="deny">Deny</button></form>`;
  return new Response(html, { headers: consent.headers });
}

async function authorizePost(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(request, handle);
  const verifier = randomVerifier();
  const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
  const gh = new URL("https://github.com/login/oauth/authorize");
  gh.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  gh.searchParams.set("redirect_uri", new URL("/callback", request.url).href);
  gh.searchParams.set("state", state);
  gh.searchParams.set("code_challenge", await s256(verifier));
  gh.searchParams.set("code_challenge_method", "S256");
  gh.searchParams.set("allow_signup", "false");
  // No scope: GET /user works with an unscoped token (public profile, includes numeric id).
  headers.set("Location", gh.href);
  return new Response(null, { status: 302, headers });
}

async function callback(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(request.url);
  const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);
  const deny = (why: string) => {
    headers.set("Location", authorizationErrorRedirect(original, "access_denied", why));
    return new Response(null, { status: 302, headers });
  };
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error") || !code) return deny("GitHub sign-in was not completed");

  const tokRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": GITHUB_UA },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: new URL("/callback", request.url).href,
      code_verifier: data.verifier,
    }),
  });
  const tok = (await tokRes.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!tokRes.ok || !tok.access_token) return deny("GitHub token exchange failed");

  const userRes = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tok.access_token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": GITHUB_UA, // GitHub rejects API requests without one
    },
  });
  if (!userRes.ok) return deny("GitHub user lookup failed");
  const user = (await userRes.json()) as { id?: number; login?: string };
  // The GitHub token is not needed after this; it is dropped, never stored.

  if (typeof user.id !== "number" || String(user.id) !== env.ALLOWED_GITHUB_USER_ID.trim()) {
    return deny("This GitHub account is not allowed");
  }
  const userId = String(user.id);
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId,
    metadata: {},
    scope: original.scope,
    props: { githubUserId: userId, githubLogin: user.login ?? "" } satisfies Props,
  });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/v1/") || url.pathname === "/v1") return await handleV1(request, env, url);
      if (url.pathname === "/authorize" && request.method === "GET") return await authorizeGet(request, env);
      if (url.pathname === "/authorize" && request.method === "POST") return await authorizePost(request, env);
      if (url.pathname === "/callback" && request.method === "GET") return await callback(request, env);
      return new Response("Not found", { status: 404 });
    } catch (e) {
      if (e instanceof AuthorizationError) {
        if (e.redirectTo) return Response.redirect(e.redirectTo, 302);
        return new Response(esc(e.description ?? "Authorization failed"), { status: 400 });
      }
      throw e;
    }
  },
};

export const oauthOptions: OAuthProviderOptions<Env> = {
  apiRoute: "/mcp",
  apiHandler: mcpApiHandler as never,
  defaultHandler: defaultHandler as never,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  accessTokenTTL: 3600,
  refreshTokenTTL: 30 * 24 * 3600,
  resourceMetadata: { resource: MCP_RESOURCE, authorization_servers: ["https://tasks.hutlab.dev"], resource_name: "tasks-bridge" },
};

export default new OAuthProvider<Env>(oauthOptions);
