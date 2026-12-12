import { MAX_REQUEST_BODY_BYTES } from "../config";
import { errorResponse } from "../errors";

export type BodyResult = { ok: true; value: unknown } | { ok: false; response: Response };

const LIMIT_DETAIL = `Request body must be valid JSON of at most ${MAX_REQUEST_BODY_BYTES} bytes.`;

function tooLarge(maxBytes: number): BodyResult {
  return { ok: false, response: errorResponse("bad_request", `Request body exceeds the ${maxBytes}-byte limit.`) };
}

function malformed(): BodyResult {
  return { ok: false, response: errorResponse("bad_request", LIMIT_DETAIL) };
}

export type BytesResult = { ok: true; bytes: Uint8Array } | { ok: false; reason: "too_large" | "malformed" };

/**
 * Read a request body with a hard byte cap. The cap is enforced twice: up front from
 * `Content-Length` when the header is present, and while streaming, by counting the bytes actually
 * read, stopping as soon as the cap is passed. A chunked body (no `Content-Length`) or a header that
 * understates the size cannot get past it, and an oversized body is never buffered in full.
 * Shared by `/v1/complete` and `/mcp`.
 */
export async function readLimitedBytes(request: Request, maxBytes = MAX_REQUEST_BODY_BYTES): Promise<BytesResult> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null) {
    if (!/^\d{1,15}$/.test(declared.trim())) return { ok: false, reason: "malformed" };
    if (Number(declared.trim()) > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "too_large" };
    }
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, reason: "too_large" };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, reason: "malformed" };
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, bytes };
}

/** Read and parse a JSON request body with the byte cap (section 8.11). Errors never echo the body. */
export async function readJsonBody(request: Request, maxBytes = MAX_REQUEST_BODY_BYTES): Promise<BodyResult> {
  const read = await readLimitedBytes(request, maxBytes);
  if (!read.ok) return read.reason === "too_large" ? tooLarge(maxBytes) : malformed();

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(read.bytes);
  } catch {
    return malformed();
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return malformed();
  }
}
