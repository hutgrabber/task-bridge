/** Error codes from CLAUDE.md section 8.10. Every body carries `ok`. */
export type ErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "method_not_allowed"
  | "bad_request"
  | "validation_failed"
  | "version_conflict"
  | "locked_by_user"
  | "too_many_items"
  | "rate_limited"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  bad_request: 400,
  validation_failed: 422,
  version_conflict: 409,
  locked_by_user: 409,
  too_many_items: 400,
  rate_limited: 429,
  internal: 500,
};

/**
 * `detail` must never contain task content or secrets. 401 omits it on
 * purpose so a caller cannot tell which part of the credential failed.
 */
export function errorResponse(code: ErrorCode, detail?: string): Response {
  const body: { ok: false; error: ErrorCode; detail?: string } = { ok: false, error: code };
  if (detail !== undefined && code !== "unauthorized") body.detail = detail;
  return jsonResponse(body, STATUS[code]);
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/**
 * Thrown by db/ and domain/ code. REST and connector layers translate it into their
 * own response format. `detail` follows the same rule as errorResponse: no task content,
 * no secrets. It may name a field or a rule.
 */
export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly detail: string;

  constructor(code: ErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "DomainError";
    this.code = code;
    this.detail = detail;
  }
}

export function domainErrorResponse(err: DomainError): Response {
  return errorResponse(err.code, err.detail);
}
