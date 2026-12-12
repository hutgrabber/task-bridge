import type { Env } from "../config";
import { errorResponse, jsonResponse } from "../errors";

/** Unauthenticated liveness check. Returns no task content (section 8.9). */
export async function health(env: Env): Promise<Response> {
  try {
    await env.DB.prepare("SELECT 1").first();
    return jsonResponse({ ok: true, version: env.GIT_SHA ?? "dev", db: "reachable" });
  } catch {
    // Do not log the error object: it may echo SQL or parameters.
    console.log(JSON.stringify({ event: "health", db: "unreachable" }));
    return jsonResponse({ ok: false, error: "internal", db: "unreachable" }, 500);
  }
}

export function methodNotAllowed(): Response {
  return errorResponse("method_not_allowed", "Only GET is allowed here.");
}
