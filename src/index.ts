import { isBearerAuthorized } from "./auth/bearer";
import type { Env } from "./config";
import { errorResponse } from "./errors";
import { health, methodNotAllowed } from "./rest/health";

/**
 * Router. Phase 1 wires health, bearer auth, and the error format.
 * /v1/pull, /v1/complete (phase 4) and /mcp (phase 5) currently return
 * not_found after auth; they are placeholders, not working endpoints.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      // Log only the error class, never the message or request content.
      const name = err instanceof Error ? err.name : "unknown";
      console.log(JSON.stringify({ event: "unhandled", name }));
      return errorResponse("internal", "Unexpected server error.");
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/v1/health") {
    return request.method === "GET" ? health(env) : methodNotAllowed();
  }

  if (path.startsWith("/v1/")) {
    if (!(await isBearerAuthorized(request, env.BRIDGE_TOKEN))) {
      return errorResponse("unauthorized");
    }
    return errorResponse("not_found", "Endpoint not implemented yet.");
  }

  return errorResponse("not_found", "No such route.");
}
