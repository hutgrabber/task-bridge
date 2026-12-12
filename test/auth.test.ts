import { describe, expect, it } from "vitest";
import { isBearerAuthorized } from "../src/auth/bearer";

const TOKEN = "unit-test-fixture-token";

function req(authorization?: string): Request {
  const headers: Record<string, string> = {};
  if (authorization !== undefined) headers["Authorization"] = authorization;
  return new Request("https://tasks.example.test/v1/pull", { headers });
}

describe("isBearerAuthorized", () => {
  it("accepts the exact token", async () => {
    expect(await isBearerAuthorized(req(`Bearer ${TOKEN}`), TOKEN)).toBe(true);
  });

  it("rejects a missing header", async () => {
    expect(await isBearerAuthorized(req(), TOKEN)).toBe(false);
  });

  it("rejects a different token of the same length", async () => {
    const wrong = "x".repeat(TOKEN.length);
    expect(await isBearerAuthorized(req(`Bearer ${wrong}`), TOKEN)).toBe(false);
  });

  it("rejects a prefix of the token", async () => {
    expect(await isBearerAuthorized(req(`Bearer ${TOKEN.slice(0, -1)}`), TOKEN)).toBe(false);
  });

  it("rejects a non-Bearer scheme carrying the right value", async () => {
    expect(await isBearerAuthorized(req(`Basic ${TOKEN}`), TOKEN)).toBe(false);
  });

  it("fails closed when the Worker has no token configured", async () => {
    expect(await isBearerAuthorized(req("Bearer "), "")).toBe(false);
  });
});
