import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

/** Typed environment for the Worker. Secrets are declared here but never logged. */
export interface Env {
  DB: D1Database;
  /** Worker secret: REST bearer token for /v1/* (section 5.1). */
  BRIDGE_TOKEN: string;
  /** Worker variable: IANA zone for all local-time logic. */
  TIMEZONE: string;
  /** Optional build identifier, set by the deploy workflow. */
  GIT_SHA?: string;
  /** KV namespace for OAuth clients, grants, tokens and pending sign-ins (decision D10). */
  OAUTH_KV: KVNamespace;
  /** Worker secret: client id of the GitHub OAuth App used for connector sign-in (section 5.2). */
  GITHUB_CLIENT_ID: string;
  /** Worker secret: client secret of that GitHub OAuth App. */
  GITHUB_CLIENT_SECRET: string;
  /**
   * Worker variable: the only GitHub account (numeric user id, as a string) allowed to sign in.
   * Empty or missing rejects everyone (fail closed).
   */
  ALLOWED_GITHUB_USER_ID?: string;
  /** Worker variable. \"false\" turns off dynamic client registration once Claude has registered. */
  ALLOW_CLIENT_REGISTRATION?: string;
  /** Injected by OAuthProvider into the default handler's env; absent elsewhere. */
  OAUTH_PROVIDER?: OAuthHelpers;
}

/* ------------------------------------------------------------------ */
/* Connector (phase 5)                                                 */
/* ------------------------------------------------------------------ */

/** The Worker's one public origin. The OAuth issuer and every endpoint URL derive from it. */
export const PUBLIC_ORIGIN = "https://tasks.hutlab.dev";
/**
 * The protected resource. Must equal the URL entered in Claude exactly: every access token is
 * bound to it, and a token issued for any other resource is rejected on /mcp.
 */
export const MCP_RESOURCE = `${PUBLIC_ORIGIN}/mcp`;
/** Section 5.2 / decision D11: access tokens live 1 hour, refresh tokens 30 days. */
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
/** GitHub rejects API requests without a User-Agent. */
export const GITHUB_USER_AGENT = "tasks-bridge";
/**
 * Decision D11: the only redirect URIs a dynamically registered client may use. Claude's web
 * callback exactly, plus loopback addresses with an explicit port (Claude Code). Every entry of
 * a registration must match one of these; one bad entry rejects the whole registration.
 */
export const ALLOWED_REDIRECT_URI_PATTERNS: readonly RegExp[] = [
  /^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/,
  /^http:\/\/localhost:\d{1,5}\/[^\s#]*$/,
  /^http:\/\/127\.0\.0\.1:\d{1,5}\/[^\s#]*$/,
];

export const DEFAULT_TIMEZONE = "America/Chicago";
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;

/* ------------------------------------------------------------------ */
/* Mapping tunables (CLAUDE.md section 8 and open decisions in 13).   */
/* Each open decision lives in exactly one constant so it is easy to  */
/* change.                                                            */
/* ------------------------------------------------------------------ */

/** Open decision 13.2: send `event` tasks to Things. */
export const INCLUDE_EVENTS = false;
/** Section 8.1: how far back closed tasks are reported in `closed[]`. */
export const CLOSED_LOOKBACK_DAYS = 14;
/** Open decision 13.4: a high-priority task due within this many hours is urgent. */
export const URGENT_WINDOW_HOURS = 24;
/** Open decision 13.6: bill reminders fire this many days before the due date. */
export const BILL_LEAD_DAYS = 2;
/** Section 8.4: event reminders fire this many minutes before the start. */
export const EVENT_LEAD_MINUTES = 30;
/** Section 8.5: maximum characters of task notes copied to Things. */
export const NOTES_CAP = 2000;

export interface WallClockTime {
  hour: number;
  minute: number;
}

/**
 * Open decision 13.5: default reminder time for date-only items, by weekday of the target date
 * (index 0 = Sunday ... 6 = Saturday). Monday and Friday are work-from-home days (09:00),
 * Tuesday to Thursday are office days (12:00), weekends 10:00.
 */
export const DEFAULT_TIME_BY_WEEKDAY: readonly WallClockTime[] = [
  { hour: 10, minute: 0 }, // Sun
  { hour: 9, minute: 0 }, // Mon
  { hour: 12, minute: 0 }, // Tue
  { hour: 12, minute: 0 }, // Wed
  { hour: 12, minute: 0 }, // Thu
  { hour: 9, minute: 0 }, // Fri
  { hour: 10, minute: 0 }, // Sat
];

/** Section 8.4 overdue rule: a rescheduled reminder is never earlier than this hour today... */
export const OVERDUE_EARLIEST_HOUR = 7;
/** ...and never later than this hour (past it, the reminder moves to tomorrow's default time). */
export const OVERDUE_LATEST_HOUR = 21;

/** Things tag titles (section 7.1). Open decision 13.7: `!!`/`!` may fall back to `P1`/`P2`. */
export const TAG_BRIDGE = "Bridge";
export const TAG_WAITING = "Waiting";
export const TAG_URGENT = "Urgent";
export const TAG_HIGH = "!!";
export const TAG_MEDIUM = "!";

/**
 * Hard daily caps for unauthenticated OAuth endpoints that write to Workers KV (decision D20).
 * Real use is a handful per month; the caps exist so nobody can burn the KV free write quota.
 */
export const OAUTH_DAILY_BUDGET = {
  register: 10,
  authorize: 50,
} as const;
