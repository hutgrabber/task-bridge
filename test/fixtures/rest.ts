/** Fictional fixtures for REST tests. */
import { env } from "cloudflare:test";
import { handleRest } from "../../src/rest/router";
import type { Clock } from "../../src/time";
import { NOW } from "./tasks";

export const TOKEN = "test-fixture-token-0000"; // matches vitest.config.ts
export const BASE = "https://tasks.example.test";
export const FIXED_CLOCK: Clock = () => NOW;

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TOKEN}`, ...extra };
}

/** Call the REST router directly with an injected clock (no network, no Content-Length added). */
export function callRest(path: string, init: RequestInit = {}, clock: Clock = FIXED_CLOCK): Promise<Response> {
  return handleRest(new Request(`${BASE}${path}`, init), env, clock);
}

export function postComplete(body: unknown, clock: Clock = FIXED_CLOCK): Promise<Response> {
  return callRest(
    "/v1/complete",
    { method: "POST", headers: authHeaders({ "Content-Type": "application/json" }), body: JSON.stringify(body) },
    clock,
  );
}

export async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** A syntactically valid ULID that no task has. */
export const MISSING_ID = "01ZZZZZZZZZZZZZZZZZZZZZZZZ";

/**
 * Insert `n` open todo tasks directly (bypassing the domain layer) in batches, for load tests.
 * Ids are deterministic ULID-alphabet strings; titles are fictional.
 */
export async function seedOpenTodos(n: number): Promise<void> {
  const now = "2026-11-20T08:00:00-06:00";
  const stmt = env.DB.prepare(
    `INSERT INTO tasks (id, seq, title, kind, status, area, account, priority, due_at, due_has_time,
       notes, source, added_by, user_locked, created_at, updated_at, version)
     VALUES (?, ?, ?, 'todo', 'not_started', ?, 'personal', ?, ?, 0, ?, '["manual"]', 'claude', 0, ?, ?, 1)`,
  );
  const areas = ["home", "shopping", "learning", "blog"];
  const priorities = [null, "low", "medium", "high"];
  const batchSize = 50;
  for (let start = 0; start < n; start += batchSize) {
    const batch: D1PreparedStatement[] = [];
    for (let i = start; i < Math.min(n, start + batchSize); i++) {
      const id = `01HQ${String(i).padStart(22, "0")}`;
      const day = String((i % 28) + 1).padStart(2, "0");
      batch.push(
        stmt.bind(
          id,
          i + 1,
          `Sort the spare drawer ${i}`,
          areas[i % areas.length],
          priorities[i % priorities.length],
          i % 3 === 0 ? `2026-12-${day}` : null,
          "A fictional chore for the load test.",
          now,
          now,
        ),
      );
    }
    await env.DB.batch(batch);
  }
}

export async function eventsFor(taskId: string): Promise<{ actor: string; action: string; changes: string }[]> {
  const res = await env.DB.prepare("SELECT actor, action, changes FROM task_events WHERE task_id = ? ORDER BY id")
    .bind(taskId)
    .all<{ actor: string; action: string; changes: string }>();
  return res.results;
}
