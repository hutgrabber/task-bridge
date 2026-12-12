import { DEFAULT_TIMEZONE, OAUTH_DAILY_BUDGET, type Env } from "../config";
import { errorResponse } from "../errors";
import { zonedDate, type Clock } from "../time";

export type BudgetBucket = keyof typeof OAUTH_DAILY_BUDGET;

/**
 * Counts one use of `bucket` for today (Chicago date) and reports whether it is within the limit.
 * The counter lives in D1, whose free tier allows far more writes per day than Workers KV, so an
 * attacker hitting the OAuth endpoints exhausts this small budget instead of the KV write quota
 * that sign-in and token refresh depend on.
 */
export async function consumeDailyBudget(
  db: D1Database,
  bucket: BudgetBucket,
  now: Date,
  timeZone: string,
): Promise<boolean> {
  const day = zonedDate(now, timeZone);
  const row = await db
    .prepare(
      "INSERT INTO oauth_budget (bucket, day, count) VALUES (?, ?, 1) " +
        "ON CONFLICT (bucket, day) DO UPDATE SET count = count + 1 RETURNING count",
    )
    .bind(bucket, day)
    .first<{ count: number }>();
  return row !== null && row.count <= OAUTH_DAILY_BUDGET[bucket];
}

/** Which budget, if any, a request draws from. Only unauthenticated endpoints that write to KV. */
export function budgetBucketFor(request: Request): BudgetBucket | null {
  const path = new URL(request.url).pathname;
  if (path === "/oauth/register" && request.method === "POST") return "register";
  if (path === "/authorize" && request.method === "GET") return "authorize";
  return null;
}

/**
 * Gate run before the OAuth provider. Returns a response to send instead, or null to continue.
 * - Registration can be switched off once Claude has registered (`ALLOW_CLIENT_REGISTRATION = "false"`).
 * - Both buckets have a hard daily cap; over it the endpoint answers 429 until the next Chicago day.
 */
export async function oauthGate(request: Request, env: Env, clock: Clock): Promise<Response | null> {
  const bucket = budgetBucketFor(request);
  if (bucket === null) return null;
  if (bucket === "register" && env.ALLOW_CLIENT_REGISTRATION === "false") {
    return errorResponse("forbidden", "Client registration is turned off.");
  }
  const ok = await consumeDailyBudget(env.DB, bucket, clock(), env.TIMEZONE || DEFAULT_TIMEZONE);
  if (ok) return null;
  console.log(JSON.stringify({ event: "oauth_budget_exhausted", bucket }));
  return errorResponse("rate_limited", "Daily limit for this endpoint reached. Try again tomorrow.");
}
