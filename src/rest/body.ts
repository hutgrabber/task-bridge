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

/**
 * Read and parse a JSON request body with a hard byte cap (section 8.11).
 * The cap is enforced twice: up front from `Content-Length` when the header is present, and
 * while streaming, by counting the bytes actually read. A chunked body (no `Content-Length`) or
 * a header that understates the size cannot get past it. Error details never echo the body.
 */
export async function readJsonBody(request: Request, maxBytes = MAX_REQUEST_BODY_BYTES): Promise<BodyResult> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null) {
    if (!/^\d{1,15}$/.test(declared.trim())) return malformed();
    if (Number(declared.trim()) > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      return tooLarge(maxBytes);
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
          return tooLarge(maxBytes);
        }
        chunks.push(value);
      }
    } catch {
      return malformed();
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return malformed();
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return malformed();
  }
}
