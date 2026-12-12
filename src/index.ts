import type { Env } from "./config";
import { errorResponse } from "./errors";
import { handleRest } from "./rest/router";
import { systemClock } from "./time";

/**
 * Router. `/v1/*` goes to the REST API (src/rest/router.ts).
 * `/mcp` and the OAuth routes are added in phase 5; until then `/mcp` is not_found.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/")) return await handleRest(request, env, systemClock);
      return errorResponse("not_found", "No such route.");
    } catch (err) {
      // Log only the error class, never the message or request content.
      const name = err instanceof Error ? err.name : "unknown";
      console.log(JSON.stringify({ event: "unhandled", name }));
      return errorResponse("internal", "Unexpected server error.");
    }
  },
} satisfies ExportedHandler<Env>;
