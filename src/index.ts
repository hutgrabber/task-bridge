import { OAuthProvider, type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import { oauthGate } from "./auth/budget";
import { clientRegistrationPolicy, handleOAuthRoute } from "./auth/oauth";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  MCP_RESOURCE,
  PUBLIC_ORIGIN,
  REFRESH_TOKEN_TTL_SECONDS,
  type Env,
} from "./config";
import { errorResponse } from "./errors";
import { createMcpApiHandler } from "./mcp/server";
import { handleRest } from "./rest/router";
import { systemClock, type Clock } from "./time";

/**
 * Router. OAuthProvider wraps the whole Worker:
 * - `/mcp` (apiRoute): only with a valid access token issued here for MCP_RESOURCE; otherwise
 *   the provider answers 401 with `resource_metadata`. Goes to the MCP handler.
 * - The provider serves discovery (`/.well-known/...`), `/oauth/token` and `/oauth/register`.
 * - Everything else reaches the default handler: `/v1/*` (REST, static bearer token only),
 *   `/authorize` and `/callback` (GitHub sign-in), and `not_found` for the rest.
 *
 * `resolveExternalToken` is never set, so no non-provider token is accepted on `/mcp`.
 */

function logUnhandled(err: unknown): void {
  // Log only the error class, never the message or request content.
  const name = err instanceof Error ? err.name : "unknown";
  console.log(JSON.stringify({ event: "unhandled", name }));
}

function defaultHandlerFor(clock: Clock): ExportedHandler<Env> {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      try {
        const path = new URL(request.url).pathname;
        if (path.startsWith("/v1/")) return await handleRest(request, env, clock);
        const oauth = await handleOAuthRoute(request, env);
        if (oauth) return oauth;
        return errorResponse("not_found", "No such route.");
      } catch (err) {
        logUnhandled(err);
        return errorResponse("internal", "Unexpected server error.");
      }
    },
  } as ExportedHandler<Env>;
}

export function oauthOptions(clock: Clock = systemClock): OAuthProviderOptions<Env> {
  return {
    apiRoute: "/mcp",
    apiHandler: createMcpApiHandler(clock) as never,
    defaultHandler: defaultHandlerFor(clock) as never,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientRegistrationCallback: clientRegistrationPolicy,
    accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTTL: REFRESH_TOKEN_TTL_SECONDS,
    resourceMetadata: {
      resource: MCP_RESOURCE,
      authorization_servers: [PUBLIC_ORIGIN],
      resource_name: "tasks-bridge",
    },
    // The library's default logs the error description; log the status and code only.
    onError: ({ status, code }) => {
      console.log(JSON.stringify({ event: "oauth_error_response", status, code }));
    },
  };
}

/** Builds the Worker. Tests pass a fixed clock; production uses the system clock. */
export function createWorker(clock: Clock = systemClock): ExportedHandler<Env> {
  const provider = new OAuthProvider<Env>(oauthOptions(clock));
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      try {
        const gated = await oauthGate(request, env, clock);
        if (gated) return gated;
        return await provider.fetch(request as never, env, ctx);
      } catch (err) {
        logUnhandled(err);
        return errorResponse("internal", "Unexpected server error.");
      }
    },
  } as ExportedHandler<Env>;
}

export default createWorker();
