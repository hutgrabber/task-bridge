/** Typed environment for the Worker. Secrets are declared here but never logged. */
export interface Env {
  DB: D1Database;
  /** Worker secret: REST bearer token for /v1/* (section 5.1). */
  BRIDGE_TOKEN: string;
  /** Worker variable: IANA zone for all local-time logic. */
  TIMEZONE: string;
  /** Optional build identifier, set by the deploy workflow. */
  GIT_SHA?: string;
}

export const DEFAULT_TIMEZONE = "America/Chicago";
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
