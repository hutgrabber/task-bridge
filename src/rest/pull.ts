import { DEFAULT_TIMEZONE, type Env } from "../config";
import { listForSync } from "../db/tasks";
import { jsonResponse } from "../errors";
import { buildPullPayload, closedSince, type MappingOptions, type PullPayload } from "../mapping/index";
import type { Clock } from "../time";

/** Build the GET /v1/pull payload (section 8.7) at `clock()`. */
export async function pullPayload(env: Env, clock: Clock): Promise<PullPayload> {
  const opts: MappingOptions = { timeZone: env.TIMEZONE || DEFAULT_TIMEZONE };
  const now = clock();
  const { open, closed } = await listForSync(env.DB, { closedSince: closedSince(now, opts) }, opts.timeZone);
  return buildPullPayload(open, closed, now, opts);
}

/** GET /v1/pull. Logs one line with counts and duration only, never content. */
export async function handlePull(env: Env, clock: Clock): Promise<Response> {
  const started = performance.now();
  const payload = await pullPayload(env, clock);
  console.log(
    JSON.stringify({
      event: "pull",
      items: payload.counts.items,
      closed: payload.counts.closed,
      ms: Math.round(performance.now() - started),
    }),
  );
  return jsonResponse(payload);
}
