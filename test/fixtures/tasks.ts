/** Fictional fixtures only. */
import { env } from "cloudflare:test";
import type { Actor } from "../../src/db/schema";
import type { WriteContext } from "../../src/db/tasks";
import type { CreateTaskInput } from "../../src/domain/validate";

export const TZ = "America/Chicago";

/** 2026-12-02 09:00 Chicago (Wednesday). */
export const NOW = new Date("2026-12-02T15:00:00Z");

export function ctxFor(actor: Actor = "connector:claude", now: Date = NOW): WriteContext {
  return { actor, clock: () => now, timeZone: TZ };
}

export const CONNECTOR = ctxFor("connector:claude");
export const SHORTCUT = ctxFor("shortcut");
export const SYSTEM = ctxFor("system");

export function todo(overrides: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return { title: "Water the office ferns", kind: "todo", area: "home", ...overrides };
}

export function bill(overrides: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return { title: "Pay the imaginary utility", kind: "bill", due_at: "2026-12-10", area: "bills", ...overrides };
}

export function event(overrides: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    title: "Dinner with the book club",
    kind: "event",
    due_at: "2026-12-05T18:00:00",
    event_end_at: "2026-12-05T20:00:00",
    ...overrides,
  };
}

export function tracking(overrides: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return { title: "Library card renewal", kind: "tracking", status: "waiting", waiting_on: "Town library", ...overrides };
}

export async function eventCount(): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM task_events").first<{ n: number }>();
  return row?.n ?? 0;
}

export async function taskCount(): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first<{ n: number }>();
  return row?.n ?? 0;
}
