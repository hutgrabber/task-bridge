import type { Task } from "../../src/db/schema";

export const TZ = "America/Chicago";

/** Fictional task with neutral defaults; override what a test cares about. */
export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "01JF3Z8K6W2Q9N4R7T1V5X8Y0B",
    seq: 50,
    title: "Refer a mentee to an open role",
    kind: "todo",
    status: "not_started",
    area: null,
    account: "personal",
    priority: null,
    due_at: null,
    due_has_time: false,
    do_at: null,
    do_has_time: false,
    event_end_at: null,
    waiting_on: null,
    needs_attention: false,
    notes: "",
    source: ["manual"],
    source_ref: null,
    added_by: "claude",
    user_locked: false,
    completed_at: null,
    created_at: "2026-11-20T08:00:00-06:00",
    updated_at: "2026-11-20T08:00:00-06:00",
    version: 1,
    ...overrides,
  };
}

/** Instant from a Chicago-offset ISO string. */
export const at = (iso: string): Date => new Date(iso);
