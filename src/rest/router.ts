import { isBearerAuthorized } from "../auth/bearer";
import type { Env } from "../config";
import { errorResponse } from "../errors";
import type { Clock } from "../time";
import { health, methodNotAllowed } from "./health";

/**
 * Handles every `/v1/*` request (the REST API for the iPhone Shortcut).
 * `/v1/health` is unauthenticated; everything else requires the static bearer token.
 * The OAuth provider never sees these routes, and OAuth tokens are not accepted here.
 */
export async function handleRest(request: Request, env: Env, clock: Clock): Promise<Response> {
  void clock; // used by /v1/pull and /v1/complete (phase 4)
  const path = new URL(request.url).pathname;

  if (path === "/v1/health") {
    return request.method === "GET" ? health(env) : methodNotAllowed();
  }

  if (!(await isBearerAuthorized(request, env.BRIDGE_TOKEN))) {
    return errorResponse("unauthorized");
  }

  return errorResponse("not_found", "Endpoint not implemented yet.");
}
