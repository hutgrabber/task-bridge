/**
 * Model Context Protocol server wiring (CLAUDE.md 6). Stateless: the SDK's createMcpHandler
 * builds a fresh McpServer per request, so there is no Durable Object and no session state.
 *
 * Only reached through OAuthProvider's apiHandler, i.e. with a valid access token issued by this
 * Worker for MCP_RESOURCE. The grant's props (GitHub id and login) and the OAuth client id arrive
 * via authInfo; tools get a WriteContext whose actor is `connector:<client id>`.
 */
import type { OAuthResourceAuth } from "@cloudflare/workers-oauth-provider";
import { McpServer, createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import type { Props } from "../auth/oauth";
import { DEFAULT_TIMEZONE, MAX_REQUEST_BODY_BYTES, type Env } from "../config";
import type { WriteContext } from "../db/tasks";
import { readLimitedBytes } from "../rest/body";
import { errorResponse } from "../errors";
import type { Clock } from "../time";
import { SERVER_INSTRUCTIONS } from "./instructions";
import { registerTools } from "./tools";

export const SERVER_NAME = "tasks-bridge";
export const SERVER_VERSION = "1.0.0";

/** Per-request data handed from the API handler to the server factory. */
interface RequestExtra {
  props: Props | undefined;
  env: Env;
}

/** Audit actor for a connector write. Client ids are server-generated, so safe to record. */
export function actorFor(clientId: string): `connector:${string}` {
  const safe = clientId.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
  return `connector:${safe.length > 0 ? safe : "unknown"}`;
}

export function buildServer(authInfo: AuthInfo | undefined, clock: Clock): McpServer {
  const extra = authInfo?.extra as RequestExtra | undefined;
  if (!authInfo || !extra?.env) throw new Error("missing auth context");
  const env = extra.env;
  const ctx: WriteContext = {
    actor: actorFor(authInfo.clientId),
    clock,
    timeZone: env.TIMEZONE || DEFAULT_TIMEZONE,
  };
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
  registerTools(server, { db: env.DB, ctx });
  return server;
}

/**
 * The /mcp API handler for OAuthProvider. `clock` is injectable for tests.
 * Enforces the 64 KB request body cap (CLAUDE.md 8.11) before the SDK parses anything.
 */
export function createMcpApiHandler(clock: Clock) {
  const mcp = createMcpHandler(({ authInfo }) => buildServer(authInfo, clock));
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const auth = (ctx as unknown as { auth?: OAuthResourceAuth }).auth;
      const props = (ctx as unknown as { props?: Props }).props;
      if (!auth) return errorResponse("unauthorized");

      let forwarded = request;
      if (request.method === "POST") {
        // Streaming read that stops at the cap (security review finding 4).
        const read = await readLimitedBytes(request, MAX_REQUEST_BODY_BYTES);
        if (!read.ok) {
          return errorResponse(
            "bad_request",
            read.reason === "too_large" ? "Request body over 64 KB." : "Malformed request body.",
          );
        }
        forwarded = new Request(request.url, { method: "POST", headers: request.headers, body: read.bytes });
      }

      const extra: RequestExtra = { props, env };
      return mcp.fetch(forwarded, {
        authInfo: {
          token: auth.token,
          clientId: auth.clientId ?? "",
          scopes: auth.scope,
          ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {}),
          extra: extra as unknown as Record<string, unknown>,
        },
      });
    },
  };
}
