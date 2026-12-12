/**
 * Connector authorization (CLAUDE.md 5.2, decisions D10 and D11).
 *
 * The Worker is the OAuth authorization server for /mcp (Cloudflare's OAuth provider library does
 * the protocol work: discovery, registration, tokens). Sign-in itself is delegated to GitHub, and
 * exactly one GitHub account, identified by numeric user id, may complete it.
 *
 * Flow:
 *   GET  /authorize  validate the client's request, show a consent page (bound to this browser)
 *   POST /authorize  approve: save the request as an upstream transaction, redirect to GitHub
 *   GET  /callback   GitHub returns here: consume the transaction (single use), exchange the
 *                    code, fetch GET /user, check the allowlist, and only then complete
 *                    authorization (which creates the grant).
 *
 * `state` sent to GitHub is the library's upstream transaction handle: a random 256-bit value
 * whose hash keys an encrypted record in KV (10-minute TTL), bound to a cookie in the browser
 * that started it, and deleted on first use. A replayed or foreign `state` fails before any call
 * to GitHub.
 *
 * Never log the GitHub token, the GitHub login, or client-supplied text.
 */
import {
  AuthorizationError,
  authorizationErrorRedirect,
  type AuthRequest,
  type ClientRegistrationCallbackOptions,
  type ClientRegistrationCallbackResult,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { ALLOWED_REDIRECT_URI_PATTERNS, GITHUB_USER_AGENT, PUBLIC_ORIGIN, type Env } from "../config";
import { errorResponse } from "../errors";

/** What completeAuthorization() stores in the grant; arrives decrypted as ctx.props on /mcp. */
export interface Props {
  githubUserId: string;
  githubLogin: string;
}

export const CALLBACK_PATH = "/callback";
const CALLBACK_URL = `${PUBLIC_ORIGIN}${CALLBACK_PATH}`;

function log(event: string, fields: Record<string, string | number | boolean> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

/* ------------------------------------------------------------------ */
/* Dynamic client registration policy (decision D11)                   */
/* ------------------------------------------------------------------ */

/** True if `uri` is Claude's callback or a loopback address with a port (Claude Code). */
export function isAllowedRedirectUri(uri: unknown): boolean {
  if (typeof uri !== "string" || uri.length > 512) return false;
  if (!ALLOWED_REDIRECT_URI_PATTERNS.some((re) => re.test(uri))) return false;
  try {
    const u = new URL(uri);
    // Defence in depth against parser tricks: the parsed host must be what the pattern meant.
    return (
      u.username === "" &&
      u.password === "" &&
      ((u.protocol === "https:" && u.host === "claude.ai") ||
        (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1") && u.port !== ""))
    );
  } catch {
    return false;
  }
}

/** Rejects any registration with a redirect URI outside ALLOWED_REDIRECT_URI_PATTERNS. */
export function clientRegistrationPolicy(
  options: ClientRegistrationCallbackOptions,
): ClientRegistrationCallbackResult | void {
  const uris = options.clientMetadata.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || !uris.every(isAllowedRedirectUri)) {
    log("oauth_registration_rejected", { reason: "redirect_uri" });
    return {
      code: "invalid_redirect_uri",
      description: "Only Claude's callback and loopback redirect URIs may register with this server.",
      status: 400,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Pages                                                               */
/* ------------------------------------------------------------------ */

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Headers for every HTML page: no framing (clickjacking on the consent button), no caching. */
function pageHeaders(base?: Headers): Headers {
  const h = base ?? new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set("Cache-Control", "no-store");
  h.set("X-Frame-Options", "DENY");
  h.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com; frame-ancestors 'none'");
  h.set("Referrer-Policy", "no-referrer");
  return h;
}

function oauthHelpers(env: Env): OAuthHelpers {
  if (!env.OAUTH_PROVIDER) throw new Error("OAUTH_PROVIDER missing");
  return env.OAUTH_PROVIDER;
}

/* ------------------------------------------------------------------ */
/* PKCE towards GitHub                                                 */
/* ------------------------------------------------------------------ */

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function s256(verifier: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(d));
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

async function authorizeGet(request: Request, env: Env): Promise<Response> {
  const oauth = oauthHelpers(env);
  const authReq = await oauth.parseAuthRequest(request);
  // describeConsent before beginConsent: a failed client lookup writes nothing to KV.
  const details = await oauth.describeConsent(authReq);
  const consent = await oauth.beginConsent(authReq);
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>tasks-bridge: authorize</title>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">
<h1>Allow ${esc(details.clientName)} to read and change your tasks?</h1>
<p>Access will be sent to <strong>${esc(details.redirectHost)}</strong>.${
    details.redirectIsLoopback ? " <strong>This is an app on your own computer.</strong>" : ""
  }</p>
<p>You will sign in with GitHub next. Only the one allowed GitHub account can finish.</p>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(consent.handle)}">
<button name="decision" value="approve">Continue with GitHub</button>
<button name="decision" value="deny">Deny</button></form></body></html>`;
  return new Response(html, { status: 200, headers: pageHeaders(consent.headers) });
}

async function authorizePost(request: Request, env: Env): Promise<Response> {
  const oauth = oauthHelpers(env);
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    log("oauth_consent_denied");
    return new Response(null, { status: 302, headers: denied.headers });
  }
  if (!env.GITHUB_CLIENT_ID) {
    log("oauth_misconfigured", { missing: "GITHUB_CLIENT_ID" });
    return errorResponse("internal", "Sign-in is not configured.");
  }
  const approved = await oauth.approveConsent(request, handle);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const { state, headers } = await oauth.beginUpstream(approved.request, {
    data: { verifier },
    headers: approved.headers,
  });
  const gh = new URL("https://github.com/login/oauth/authorize");
  gh.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  gh.searchParams.set("redirect_uri", CALLBACK_URL);
  gh.searchParams.set("state", state);
  gh.searchParams.set("code_challenge", await s256(verifier));
  gh.searchParams.set("code_challenge_method", "S256");
  gh.searchParams.set("allow_signup", "false");
  // No `scope`: GET /user works with an unscoped token (public profile, includes the numeric id).
  headers.set("Location", gh.href);
  return new Response(null, { status: 302, headers });
}

interface GitHubUser {
  id?: unknown;
  login?: unknown;
}

/** Fail closed: an empty or missing allowlist rejects everyone. */
export function isAllowedGitHubUser(userId: unknown, allowed: string | undefined): boolean {
  const want = (allowed ?? "").trim();
  if (!/^\d+$/.test(want)) return false;
  return typeof userId === "number" && Number.isSafeInteger(userId) && String(userId) === want;
}

async function callback(request: Request, env: Env): Promise<Response> {
  const oauth = oauthHelpers(env);
  const url = new URL(request.url);
  // Consumes the transaction: a second use of the same state fails here, before GitHub is called.
  const upstream = await oauth.finishUpstream<{ verifier: string }>(request);
  const original: AuthRequest = upstream.request;
  const headers = upstream.headers;
  const deny = (reason: string, description: string): Response => {
    log("oauth_denied", { reason });
    headers.set("Location", authorizationErrorRedirect(original, "access_denied", description));
    return new Response(null, { status: 302, headers });
  };

  const code = url.searchParams.get("code");
  if (url.searchParams.get("error") || !code) return deny("github_not_completed", "GitHub sign-in was not completed.");

  const tokRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": GITHUB_USER_AGENT,
    },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: CALLBACK_URL,
      code_verifier: upstream.data.verifier,
    }),
  });
  const tok = (await tokRes.json().catch(() => ({}))) as { access_token?: unknown };
  if (!tokRes.ok || typeof tok.access_token !== "string" || tok.access_token.length === 0) {
    return deny("github_token_exchange", "GitHub sign-in failed.");
  }

  const userRes = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tok.access_token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": GITHUB_USER_AGENT,
    },
  });
  // The GitHub token is not needed after this request; it is dropped here, never stored.
  if (!userRes.ok) return deny("github_user_lookup", "GitHub sign-in failed.");
  const user = (await userRes.json().catch(() => ({}))) as GitHubUser;

  // The allowlist check happens BEFORE completeAuthorization, so a rejected account gets no grant.
  if (!isAllowedGitHubUser(user.id, env.ALLOWED_GITHUB_USER_ID)) {
    return deny("not_allowlisted", "This GitHub account is not allowed to use this server.");
  }

  const githubUserId = String(user.id);
  const props: Props = { githubUserId, githubLogin: typeof user.login === "string" ? user.login : "" };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: githubUserId,
    metadata: {},
    scope: original.scope,
    props,
  });
  log("oauth_granted");
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

/**
 * Routes `/authorize` and `/callback`. Returns null for any other path so the caller can route it.
 * Library AuthorizationErrors become a redirect back to the client when the library allows it,
 * otherwise a 400 in our error format (the description is library text, never request content).
 */
export async function handleOAuthRoute(request: Request, env: Env): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== "/authorize" && path !== CALLBACK_PATH) return null;
  try {
    if (path === "/authorize") {
      if (request.method === "GET") return await authorizeGet(request, env);
      if (request.method === "POST") return await authorizePost(request, env);
      return errorResponse("method_not_allowed", "Use GET or POST.");
    }
    if (request.method === "GET") return await callback(request, env);
    return errorResponse("method_not_allowed", "Use GET.");
  } catch (err) {
    if (err instanceof AuthorizationError) {
      log("oauth_error", { code: err.code });
      if (err.redirectTo) return new Response(null, { status: 302, headers: { Location: err.redirectTo, "Cache-Control": "no-store" } });
      return errorResponse("bad_request", err.description ?? "Authorization failed; start again from Claude.");
    }
    throw err;
  }
}
