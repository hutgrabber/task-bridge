/**
 * REST bearer check (section 5.1). Both values are hashed with SHA-256 and the
 * digests are compared without an early exit, so timing does not reveal how
 * much of the token matched.
 */
export async function isBearerAuthorized(request: Request, expected: string): Promise<boolean> {
  if (expected.length === 0) return false; // misconfigured Worker: fail closed

  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer ([^\s]+)$/.exec(header);
  const presented = match?.[1] ?? "";

  const encoder = new TextEncoder();
  const [presentedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);

  const a = new Uint8Array(presentedDigest);
  const b = new Uint8Array(expectedDigest);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);

  return match !== null && diff === 0;
}
