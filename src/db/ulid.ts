import type { Clock } from "../time";

/** Crockford base32 alphabet (no I, L, O, U). */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * ULID: 48-bit millisecond timestamp (10 chars) + 80 random bits (16 chars).
 * Sortable by creation time at millisecond resolution; within one millisecond the order
 * is random (no monotonic counter: seq is the reliable creation order).
 */
export function ulid(clock: Clock): string {
  let time = clock().getTime();
  if (!Number.isFinite(time) || time < 0 || time > 2 ** 48 - 1) {
    throw new Error("ulid: timestamp out of range");
  }
  const timeChars: string[] = new Array<string>(10);
  for (let i = 9; i >= 0; i--) {
    const mod = time % 32;
    timeChars[i] = ALPHABET[mod] as string;
    time = (time - mod) / 32;
  }

  // 80 random bits = 10 bytes, emitted as 16 groups of 5 bits.
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let random = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      random += ALPHABET[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return timeChars.join("") + random;
}

export function isUlid(value: string): boolean {
  return ULID_RE.test(value);
}
