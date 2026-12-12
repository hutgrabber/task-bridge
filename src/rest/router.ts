import { isBearerAuthorized } from "../auth/bearer";
import type { Env } from "../config";
import { errorResponse } from "../errors";
import type { Clock } from "../time";
import { handleComplete } from "./complete";
import { health, methodNotAllowed } from "./health";
import { handlePull } from "./pull";

/**
 * Handles every `/v1/*` request (the REST API for the iPhone Shortcut).
 * `/v1/health` is unauthenticated; everything else requires the static bearer token.
 * The OAuth provider never sees these routes, and OAuth tokens are not accepted here.
 */
export async function handleRest(request: Request, env: Env, clock: Clock): Promise<Response> {
  const path = new URL(request.url).pathname;

  if (path === "/v1/health") {
    return request.method === "GET" ? health(env) : methodNotAllowed();
  }

  // Authenticate before routing so unknown paths reveal nothing to unauthenticated callers.
  if (!(await isBearerAuthorized(request, env.BRIDGE_TOKEN))) {
    return errorResponse("unauthorized");
  }

  switch (path) {
    case "/v1/pull":
      return request.method === "GET" ? handlePull(env, clock) : methodNotAllowed();
    case "/v1/complete":
      return request.method === "POST"
        ? handleComplete(request, env, clock)
        : errorResponse("method_not_allowed", "Only POST is allowed here.");
    default:
      return errorResponse("not_found", "No such endpoint.");
  }
}
