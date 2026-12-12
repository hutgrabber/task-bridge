import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DomainError } from "../src/errors";
import type { Task } from "../src/db/schema";
import { ULID_RE } from "../src/db/ulid";
import { diffTasks, insertEventStatement, listEvents } from "../src/db/events";
import {
  appendNote,
  cancelTask,
  completeTask,
  createTask,
  findTaskBySourceRef,
  getTask,
  getTaskWithEvents,
  listForSync,
  listTasks,
  reopenTask,
  thingsCanceledNoteLine,
  updateTask,
} from "../src/db/tasks";
import {
  CONNECTOR,
  SHORTCUT,
  SYSTEM,
  bill,
  ctxFor,
  event,
  eventCount,
  taskCount,
  todo,
  tracking,
} from "./fixtures/tasks";

const db = () => env.DB;

async function errorOf(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DomainError) return err;
    throw err;
  }
  throw new Error("expected a DomainError");
}

/** Run `fn` and assert how many task_events rows it wrote. */
async function writes<T>(expected: number, fn: () => Promise<T>): Promise<T> {
  const before = await eventCount();
  let result: T;
  try {
    result = await fn();
  } finally {
    expect((await eventCount()) - before).toBe(expected);
  }
  return result;
}

async function make(input = todo(), ctx = CONNECTOR): Promise<Task> {
  return (await createTask(db(), input, ctx)).task;
}

async function lockedTask(): Promise<Task> {
  return make(todo({ requested_by_sparsh: true, request_reason: "asked in chat" }));
}

describe("createTask", () => {
  it("creates with defaults, a ULID, timed timestamps, version 1, and one create event", async () => {
    const { task, duplicate } = await writes(1, () => createTask(db(), todo({ notes: "Kim asked on Monday." }), CONNECTOR));
    expect(duplicate).toBe(false);
    expect(task.id).toMatch(ULID_RE);
    expect(task).toMatchObject({
      seq: 1,
      title: "Water the office ferns",
      status: "not_started",
      account: "personal",
      source: [],
      added_by: "claude",
      user_locked: false,
      version: 1,
      created_at: "2026-12-02T09:00:00-06:00",
      updated_at: "2026-12-02T09:00:00-06:00",
      completed_at: null,
    });
    const events = await listEvents(db(), task.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: "connector:claude", action: "create", at: "2026-12-02T09:00:00-06:00" });
    expect(events[0]?.changes).toMatchObject({
      title: [null, "Water the office ferns"],
      kind: [null, "todo"],
      area: [null, "home"],
      notes: [null, "Kim asked on Monday."],
      added_by: [null, "claude"],
    });
    expect(events[0]?.changes).not.toHaveProperty("priority");
  });

  it("assigns seq 1, 2, 3 in order", async () => {
    const a = await make(todo({ title: "First fictional task" }));
    const b = await make(todo({ title: "Second fictional task" }));
    const c = await make(todo({ title: "Third fictional task" }));
    expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 3]);
  });

  it("requested_by_sparsh sets added_by sparsh, user_locked, and records the reason", async () => {
    const task = await lockedTask();
    expect(task).toMatchObject({ added_by: "sparsh", user_locked: true });
    const [ev] = await listEvents(db(), task.id);
    expect(ev?.changes._request_reason).toEqual([null, "asked in chat"]);
  });

  it("requested_by_sparsh without a reason is rejected and writes nothing", async () => {
    const err = await writes(0, () => errorOf(createTask(db(), todo({ requested_by_sparsh: true }), CONNECTOR)));
    expect(err.detail).toBe("request_reason.required");
    expect(await taskCount()).toBe(0);
  });

  it("shortcut actor creates locked sparsh tasks", async () => {
    const task = await make(todo(), SHORTCUT);
    expect(task).toMatchObject({ added_by: "sparsh", user_locked: true });
  });

  it("validation failure writes nothing", async () => {
    await writes(0, () => errorOf(createTask(db(), todo({ title: "x 🌷" }), CONNECTOR)));
    expect(await taskCount()).toBe(0);
  });
});

describe("dedupe on source_ref", () => {
  it("a second create with the same source_ref returns the existing task and writes no event", async () => {
    const first = await createTask(db(), bill({ source_ref: "bill:acme-power:2026-12" }), CONNECTOR);
    const second = await writes(0, () =>
      createTask(db(), bill({ title: "Pay a different name", source_ref: "bill:acme-power:2026-12" }), CONNECTOR),
    );
    expect(second.duplicate).toBe(true);
    expect(second.task).toEqual(first.task);
    expect(await taskCount()).toBe(1);
  });

  it("concurrent creates with the same source_ref yield one task and one event", async () => {
    const input = todo({ source_ref: "gmail:thread-race" });
    const results = await Promise.all([createTask(db(), input, CONNECTOR), createTask(db(), input, CONNECTOR)]);
    expect(results.filter((r) => r.duplicate)).toHaveLength(1);
    expect(results[0]?.task.id).toBe(results[1]?.task.id);
    expect(await taskCount()).toBe(1);
    expect(await eventCount()).toBe(1);
  });

  it("findTaskBySourceRef", async () => {
    const t = await make(todo({ source_ref: "cal:evt-1" }));
    expect((await findTaskBySourceRef(db(), "cal:evt-1"))?.id).toBe(t.id);
    expect(await findTaskBySourceRef(db(), "cal:missing")).toBeNull();
  });
});

describe("getTask / getTaskWithEvents", () => {
  it("looks up by id, numeric seq, or seq string", async () => {
    const t = await make();
    expect((await getTask(db(), t.id))?.id).toBe(t.id);
    expect((await getTask(db(), 1))?.id).toBe(t.id);
    expect((await getTask(db(), "1"))?.id).toBe(t.id);
    expect(await getTask(db(), 99)).toBeNull();
    expect(await getTask(db(), "01JF3Z8K6W2Q9N4R7T1V5X8Y0B")).toBeNull();
  });

  it("returns events newest first, limited", async () => {
    const t = await make();
    let v = t.version;
    for (const p of ["high", "low", "medium"] as const) {
      v = (await updateTask(db(), { id: t.id, expected_version: v, changes: { priority: p } }, CONNECTOR)).version;
    }
    const res = await getTaskWithEvents(db(), t.id, 2);
    expect(res?.events.map((e) => e.action)).toEqual(["update", "update"]);
    expect(res?.events[0]?.changes.priority).toEqual(["low", "medium"]);
    expect((await getTaskWithEvents(db(), t.id))?.events).toHaveLength(4);
    expect(await getTaskWithEvents(db(), "nope")).toBeNull();
  });
});

describe("updateTask", () => {
  it("applies changes, bumps version, records only changed fields", async () => {
    const t = await make();
    const later = ctxFor("connector:claude", new Date("2026-12-02T16:00:00Z"));
    const u = await writes(1, () =>
      updateTask(db(), { id: t.id, expected_version: 1, changes: { priority: "high", area: "home", due_at: "2026-12-04" } }, later),
    );
    expect(u).toMatchObject({ priority: "high", due_at: "2026-12-04", due_has_time: false, version: 2 });
    expect(u.updated_at).toBe("2026-12-02T10:00:00-06:00");
    const [ev] = await listEvents(db(), t.id, 1);
    expect(ev?.changes).toEqual({ priority: [null, "high"], due_at: [null, "2026-12-04"] });
  });

  it("stale expected_version is a version_conflict and writes nothing", async () => {
    const t = await make();
    await updateTask(db(), { id: t.id, expected_version: 1, changes: { priority: "low" } }, CONNECTOR);
    const err = await writes(0, () =>
      errorOf(updateTask(db(), { id: t.id, expected_version: 1, changes: { priority: "high" } }, CONNECTOR)),
    );
    expect(err.code).toBe("version_conflict");
    expect((await getTask(db(), t.id))?.priority).toBe("low");
  });

  it("not_found for unknown ids", async () => {
    const err = await errorOf(updateTask(db(), { id: "missing", expected_version: 1, changes: {} }, CONNECTOR));
    expect(err.code).toBe("not_found");
  });

  it("a no-op update returns the task unchanged and writes nothing", async () => {
    const t = await make();
    const same = await writes(0, () =>
      updateTask(db(), { id: t.id, expected_version: 1, changes: { title: " Water the office ferns ", area: "home" } }, CONNECTOR),
    );
    expect(same).toEqual(t);
  });

  it("validation runs on the merged task", async () => {
    const t = await make();
    const err = await writes(0, () =>
      errorOf(updateTask(db(), { id: t.id, expected_version: 1, changes: { kind: "event" } }, CONNECTOR)),
    );
    expect(err).toMatchObject({ code: "validation_failed", detail: "kind.event_requires_times" });
  });

  it("changing source_ref to one already used fails cleanly", async () => {
    await make(todo({ source_ref: "cal:taken" }));
    const t = await make(todo({ title: "Another fictional task" }));
    const err = await writes(0, () =>
      errorOf(updateTask(db(), { id: t.id, expected_version: 1, changes: { source_ref: "cal:taken" } }, CONNECTOR)),
    );
    expect(err.detail).toBe("source_ref.taken");
  });

  it("cannot change the status of a closed task (reopen is the only way)", async () => {
    const t = await make();
    const done = (await completeTask(db(), { id: t.id }, CONNECTOR)).task;
    const err = await errorOf(
      updateTask(db(), { id: t.id, expected_version: done.version, changes: { status: "not_started" } }, CONNECTOR),
    );
    expect(err.code).toBe("forbidden");
  });

  it("shortcut writes lock the task", async () => {
    const t = await make();
    const u = await updateTask(db(), { id: t.id, expected_version: 1, changes: { priority: "low" } }, SHORTCUT);
    expect(u.user_locked).toBe(true);
    const [ev] = await listEvents(db(), t.id, 1);
    expect(ev?.changes.user_locked).toEqual([false, true]);
    expect(ev?.actor).toBe("shortcut");
  });
});

describe("user_locked", () => {
  it("connector rewrite of a locked task is rejected", async () => {
    const t = await lockedTask();
    const err = await writes(0, () =>
      errorOf(updateTask(db(), { id: t.id, expected_version: 1, changes: { title: "Renamed by Claude" } }, CONNECTOR)),
    );
    expect(err.code).toBe("locked_by_user");
  });

  it("needs_attention-only change is allowed", async () => {
    const t = await lockedTask();
    const u = await writes(1, () =>
      updateTask(db(), { id: t.id, expected_version: 1, changes: { needs_attention: true } }, CONNECTOR),
    );
    expect(u).toMatchObject({ needs_attention: true, user_locked: true, version: 2 });
  });

  it("needs_attention plus another field is rejected", async () => {
    const t = await lockedTask();
    const err = await errorOf(
      updateTask(db(), { id: t.id, expected_version: 1, changes: { needs_attention: true, priority: "high" } }, CONNECTOR),
    );
    expect(err.code).toBe("locked_by_user");
  });

  it("append_note is allowed and keeps the lock", async () => {
    const t = await lockedTask();
    const u = await writes(1, () => appendNote(db(), { id: t.id, line: "Calendar moved to Friday." }, CONNECTOR));
    expect(u).toMatchObject({ notes: "Dec 2: Calendar moved to Friday.", user_locked: true, version: 2 });
  });

  it("requested_by_sparsh allows the rewrite and records the reason", async () => {
    const t = await lockedTask();
    const u = await writes(1, () =>
      updateTask(
        db(),
        { id: t.id, expected_version: 1, changes: { title: "Water the hallway ferns" }, requested_by_sparsh: true, request_reason: "asked to rename" },
        CONNECTOR,
      ),
    );
    expect(u).toMatchObject({ title: "Water the hallway ferns", user_locked: true });
    const [ev] = await listEvents(db(), t.id, 1);
    expect(ev?.changes).toEqual({
      title: ["Water the office ferns", "Water the hallway ferns"],
      _request_reason: [null, "asked to rename"],
    });
  });

  it("requested_by_sparsh locks an unlocked task", async () => {
    const t = await make();
    const u = await updateTask(
      db(),
      { id: t.id, expected_version: 1, changes: { priority: "low" }, requested_by_sparsh: true, request_reason: "asked" },
      CONNECTOR,
    );
    expect(u.user_locked).toBe(true);
  });

  it("non-connector actors (system, import) are not blocked by the lock", async () => {
    const t = await lockedTask();
    const u = await updateTask(db(), { id: t.id, expected_version: 1, changes: { priority: "low" } }, SYSTEM);
    expect(u.priority).toBe("low");
  });
});

describe("appendNote", () => {
  it("adds dated lines on new lines", async () => {
    const t = await make(todo({ notes: "Kim asked on Monday." }));
    await appendNote(db(), { id: t.id, line: "First update." }, CONNECTOR);
    const u = await appendNote(db(), { id: t.id, line: "Second update." }, ctxFor("connector:claude", new Date("2027-01-05T15:00:00Z")));
    expect(u.notes).toBe("Kim asked on Monday.\nDec 2: First update.\nJan 5: Second update.");
    expect(u.version).toBe(3);
    const [ev] = await listEvents(db(), t.id, 1);
    expect(ev?.action).toBe("update");
  });

  it("validates the line and the merged length", async () => {
    const t = await make(todo({ notes: "a".repeat(1990) }));
    expect((await errorOf(appendNote(db(), { id: t.id, line: "see example.com" }, CONNECTOR))).detail).toBe("notes.no_urls");
    expect((await errorOf(appendNote(db(), { id: t.id, line: "long enough line" }, CONNECTOR))).detail).toBe("notes.max_length");
    expect(await eventCount()).toBe(1);
  });

  it("not_found", async () => {
    expect((await errorOf(appendNote(db(), { id: "nope", line: "hello there" }, CONNECTOR))).code).toBe("not_found");
  });
});

describe("completeTask", () => {
  it("completes with now by default; second call is a no-op", async () => {
    const t = await make();
    const first = await writes(1, () => completeTask(db(), { id: t.id }, CONNECTOR));
    expect(first.changed).toBe(true);
    expect(first.task).toMatchObject({ status: "done", completed_at: "2026-12-02T09:00:00-06:00", version: 2 });
    const second = await writes(0, () => completeTask(db(), { id: t.id }, CONNECTOR));
    expect(second).toEqual({ task: first.task, changed: false });
    const [ev] = await listEvents(db(), t.id, 1);
    expect(ev?.action).toBe("complete");
  });

  it("normalizes completed_at: offset input, date-only (noon), future clamped to now", async () => {
    const a = await make(todo({ title: "Fictional task A" }));
    const b = await make(todo({ title: "Fictional task B" }));
    const c = await make(todo({ title: "Fictional task C" }));
    expect((await completeTask(db(), { id: a.id, completed_at: "2026-12-01T20:00:00Z" }, CONNECTOR)).task.completed_at).toBe(
      "2026-12-01T14:00:00-06:00",
    );
    expect((await completeTask(db(), { id: b.id, completed_at: "2026-11-30" }, CONNECTOR)).task.completed_at).toBe(
      "2026-11-30T12:00:00-06:00",
    );
    expect((await completeTask(db(), { id: c.id, completed_at: "2026-12-09T09:00:00" }, CONNECTOR)).task.completed_at).toBe(
      "2026-12-02T09:00:00-06:00",
    );
  });

  it("rejects a bad completed_at", async () => {
    const t = await make();
    const err = await writes(0, () => errorOf(completeTask(db(), { id: t.id, completed_at: "yesterday" }, CONNECTOR)));
    expect(err.detail).toBe("completed_at.invalid_date");
  });

  it("connector cannot complete a locked task without requested_by_sparsh", async () => {
    const t = await lockedTask();
    const err = await writes(0, () => errorOf(completeTask(db(), { id: t.id }, CONNECTOR)));
    expect(err.code).toBe("locked_by_user");
  });

  it("connector can complete a locked task when requested; reason recorded", async () => {
    const t = await lockedTask();
    const res = await completeTask(db(), { id: t.id, requested_by_sparsh: true, request_reason: "said it is done" }, CONNECTOR);
    expect(res.changed).toBe(true);
    const [ev] = await listEvents(db(), t.id, 1);
    expect(ev?.changes._request_reason).toEqual([null, "said it is done"]);
  });

  it("connector can complete a locked event that has passed, but not one still ahead", async () => {
    const past = await make(
      event({ title: "Past fictional event", due_at: "2026-12-01T18:00", event_end_at: "2026-12-01T19:00", requested_by_sparsh: true, request_reason: "added it" }),
    );
    const ahead = await make(event({ title: "Future fictional event", requested_by_sparsh: true, request_reason: "added it" }));
    expect((await completeTask(db(), { id: past.id }, CONNECTOR)).changed).toBe(true);
    expect((await errorOf(completeTask(db(), { id: ahead.id }, CONNECTOR))).code).toBe("locked_by_user");
  });

  it("shortcut always completes and locks", async () => {
    const t = await make();
    const res = await completeTask(db(), { id: t.id, completed_at: "2026-12-02T08:14:00-06:00" }, SHORTCUT);
    expect(res.task).toMatchObject({ status: "done", user_locked: true, completed_at: "2026-12-02T08:14:00-06:00" });
    const [ev] = await listEvents(db(), t.id, 1);
    expect(ev?.actor).toBe("shortcut");
  });

  it("not_found", async () => {
    expect((await errorOf(completeTask(db(), { id: "nope" }, CONNECTOR))).code).toBe("not_found");
  });
});

describe("cancelTask", () => {
  it("cancels with a dated reason line and sets completed_at; second call is a no-op", async () => {
    const t = await make(todo({ notes: "Kim asked on Monday." }));
    const first = await writes(1, () => cancelTask(db(), { id: t.id, reason: "No longer needed." }, CONNECTOR));
    expect(first.task).toMatchObject({
      status: "canceled",
      completed_at: "2026-12-02T09:00:00-06:00",
      notes: "Kim asked on Monday.\nDec 2: Canceled: No longer needed.",
    });
    const second = await writes(0, () => cancelTask(db(), { id: t.id, reason: "Again." }, CONNECTOR));
    expect(second.changed).toBe(false);
    const [ev] = await listEvents(db(), t.id, 1);
    expect(ev?.action).toBe("cancel");
  });

  it("cancel after complete is a no-op", async () => {
    const t = await make();
    await completeTask(db(), { id: t.id }, CONNECTOR);
    const res = await writes(0, () => cancelTask(db(), { id: t.id, reason: "late" }, CONNECTOR));
    expect(res.task.status).toBe("done");
  });

  it("validates the reason", async () => {
    const t = await make();
    expect((await errorOf(cancelTask(db(), { id: t.id, reason: "" }, CONNECTOR))).detail).toBe("reason.required");
    expect((await errorOf(cancelTask(db(), { id: t.id, reason: "refund $20" }, CONNECTOR))).detail).toBe("notes.no_currency");
    expect(await eventCount()).toBe(1);
  });

  it("shortcut path appends exactly the Things line", async () => {
    const t = await make(todo({ notes: "Kim asked on Monday." }));
    const res = await cancelTask(db(), { id: t.id, reason: "", rawNoteLine: thingsCanceledNoteLine(SHORTCUT) }, SHORTCUT);
    expect(res.task.notes).toBe("Kim asked on Monday.\nCanceled in Things on Dec 2.");
    expect(res.task.user_locked).toBe(true);
  });

  it("rawNoteLine is refused for connector actors", async () => {
    const t = await make();
    expect((await errorOf(cancelTask(db(), { id: t.id, reason: "x", rawNoteLine: "Anything" }, CONNECTOR))).code).toBe("bad_request");
  });

  it("connector cannot cancel a locked task without requested_by_sparsh", async () => {
    const t = await lockedTask();
    expect((await errorOf(cancelTask(db(), { id: t.id, reason: "Not needed." }, CONNECTOR))).code).toBe("locked_by_user");
    const ok = await cancelTask(
      db(),
      { id: t.id, reason: "Not needed.", requested_by_sparsh: true, request_reason: "asked to drop it" },
      CONNECTOR,
    );
    expect(ok.changed).toBe(true);
  });
});

describe("reopenTask", () => {
  it("requires requested_by_sparsh and a reason (forbidden otherwise), writing nothing", async () => {
    const t = await make();
    await completeTask(db(), { id: t.id }, CONNECTOR);
    await writes(0, async () => {
      expect((await errorOf(reopenTask(db(), { id: t.id, reason: "Needed again.", requested_by_sparsh: false }, CONNECTOR))).code).toBe("forbidden");
      expect((await errorOf(reopenTask(db(), { id: t.id, reason: " ", requested_by_sparsh: true }, CONNECTOR))).code).toBe("forbidden");
    });
  });

  it("reopens: not_started, completed_at cleared, line appended, locked, action reopen", async () => {
    const t = await make();
    await completeTask(db(), { id: t.id }, CONNECTOR);
    const r = await writes(1, () => reopenTask(db(), { id: t.id, reason: "Needed again.", requested_by_sparsh: true }, CONNECTOR));
    expect(r).toMatchObject({ status: "not_started", completed_at: null, notes: "Dec 2: Reopened: Needed again.", user_locked: true, version: 3 });
    const [ev] = await listEvents(db(), t.id, 1);
    expect(ev?.action).toBe("reopen");
    expect(ev?.changes.status).toEqual(["done", "not_started"]);
  });

  it("reopened tracking tasks go back to waiting", async () => {
    const t = await make(tracking());
    await completeTask(db(), { id: t.id }, CONNECTOR);
    const r = await reopenTask(db(), { id: t.id, reason: "Still waiting.", requested_by_sparsh: true }, CONNECTOR);
    expect(r.status).toBe("waiting");
  });

  it("already open: no write", async () => {
    const t = await make();
    const r = await writes(0, () => reopenTask(db(), { id: t.id, reason: "Why not.", requested_by_sparsh: true }, CONNECTOR));
    expect(r).toEqual(t);
  });
});

describe("listTasks", () => {
  async function seed(): Promise<Record<string, Task>> {
    const out: Record<string, Task> = {};
    out.a = await make(todo({ title: "Plan the picnic menu", area: "home", due_at: "2026-12-03" }));
    out.b = await make(bill({ title: "Pay the pretend water bill", due_at: "2026-12-05" }));
    out.c = await make(event({ title: "Picnic at the park" }));
    out.d = await make(todo({ title: "Read a chapter", area: "learning", needs_attention: true, due_at: "2026-12-03T10:00" }));
    out.e = await make(tracking({ title: "Passport photo prints", area: "travel" }));
    out.f = await make(todo({ title: "Old closed chore" }));
    await completeTask(db(), { id: out.f.id }, CONNECTOR);
    return out;
  }
  const titles = (r: { tasks: Task[] }) => r.tasks.map((t) => t.title);

  it("defaults to open tasks ordered by seq", async () => {
    await seed();
    expect(titles(await listTasks(db(), {}))).toEqual([
      "Plan the picnic menu",
      "Pay the pretend water bill",
      "Picnic at the park",
      "Read a chapter",
      "Passport photo prints",
    ]);
  });

  it("filters by status, kind, area, needs_attention", async () => {
    await seed();
    expect(titles(await listTasks(db(), { statuses: ["done"] }))).toEqual(["Old closed chore"]);
    expect(titles(await listTasks(db(), { kinds: ["bill", "tracking"] }))).toEqual(["Pay the pretend water bill", "Passport photo prints"]);
    expect(titles(await listTasks(db(), { areas: ["learning"] }))).toEqual(["Read a chapter"]);
    expect(titles(await listTasks(db(), { needs_attention: true }))).toEqual(["Read a chapter"]);
  });

  it("due bounds: date-only bounds are inclusive whole days; date-only tasks count as end of day", async () => {
    await seed();
    expect(titles(await listTasks(db(), { due_before: "2026-12-03" }))).toEqual(["Plan the picnic menu", "Read a chapter"]);
    expect(titles(await listTasks(db(), { due_after: "2026-12-05" }))).toEqual(["Pay the pretend water bill", "Picnic at the park"]);
    // Timed bound at noon Dec 3: the timed 10:00 task is before it; the date-only Dec 3 task (23:59:59) is not.
    expect(titles(await listTasks(db(), { due_before: "2026-12-03T12:00:00-06:00" }))).toEqual(["Read a chapter"]);
    expect(titles(await listTasks(db(), { due_after: "2026-12-03T12:00" }))).toEqual([
      "Plan the picnic menu",
      "Pay the pretend water bill",
      "Picnic at the park",
    ]);
    // Offset input is converted to Chicago before comparing: 16:00Z is 10:00 Chicago.
    expect(titles(await listTasks(db(), { due_after: "2026-12-03T16:00:00Z", due_before: "2026-12-03T16:00:00Z" }))).toEqual([
      "Read a chapter",
    ]);
    expect((await errorOf(listTasks(db(), { due_before: "soon" }))).code).toBe("bad_request");
  });

  it("text search is case-insensitive and treats % and _ literally", async () => {
    await seed();
    await make(todo({ title: "Split costs 50% each" }));
    await make(todo({ title: "Rename file_name" }));
    expect(titles(await listTasks(db(), { text: "PICNIC" }))).toEqual(["Plan the picnic menu", "Picnic at the park"]);
    expect(titles(await listTasks(db(), { text: "%" }))).toEqual(["Split costs 50% each"]);
    expect(titles(await listTasks(db(), { text: "_" }))).toEqual(["Rename file_name"]);
    expect(titles(await listTasks(db(), { text: "e_n" }))).toEqual(["Rename file_name"]);
  });

  it("paginates with an opaque cursor", async () => {
    for (let i = 1; i <= 5; i++) await make(todo({ title: `Fictional page task ${i}` }));
    const p1 = await listTasks(db(), { limit: 2 });
    expect(titles(p1)).toEqual(["Fictional page task 1", "Fictional page task 2"]);
    expect(p1.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const p2 = await listTasks(db(), { limit: 2, cursor: p1.next_cursor });
    expect(titles(p2)).toEqual(["Fictional page task 3", "Fictional page task 4"]);
    const p3 = await listTasks(db(), { limit: 2, cursor: p2.next_cursor });
    expect(titles(p3)).toEqual(["Fictional page task 5"]);
    expect(p3.next_cursor).toBeNull();
  });

  it("caps limit at 100 and rejects bad limits, enums and cursors", async () => {
    for (let i = 0; i < 101; i++) await make(todo({ title: `Bulk task ${i}` }));
    const big = await listTasks(db(), { limit: 500 });
    expect(big.tasks).toHaveLength(100);
    expect(big.next_cursor).not.toBeNull();
    expect((await listTasks(db(), {})).tasks).toHaveLength(50);
    for (const bad of [{ limit: 0 }, { limit: 1.5 }, { statuses: ["closed"] }, { kinds: [] }, { cursor: "!!" }, { cursor: btoa("x:1") }]) {
      expect((await errorOf(listTasks(db(), bad as never))).code).toBe("bad_request");
    }
  });
});

describe("listForSync", () => {
  it("returns all open tasks and recently closed tasks only", async () => {
    const open = await make(todo({ title: "Still open fictional task" }));
    const oldDone = await make(todo({ title: "Done long ago" }));
    const newDone = await make(todo({ title: "Done recently" }));
    const oldCanceled = await make(todo({ title: "Canceled long ago" }));
    const newCanceled = await make(todo({ title: "Canceled recently" }));
    await completeTask(db(), { id: oldDone.id, completed_at: "2026-11-01T10:00" }, CONNECTOR);
    await completeTask(db(), { id: newDone.id, completed_at: "2026-11-25T10:00" }, CONNECTOR);
    await cancelTask(db(), { id: oldCanceled.id, reason: "Dropped." }, ctxFor("connector:claude", new Date("2026-11-02T15:00:00Z")));
    await cancelTask(db(), { id: newCanceled.id, reason: "Dropped." }, CONNECTOR);

    const res = await listForSync(db(), { closedSince: "2026-11-18T09:00:00-06:00" });
    expect(res.open.map((t) => t.id)).toEqual([open.id]);
    expect(res.closed.map((t) => t.id)).toEqual([newDone.id, newCanceled.id]);
    // The boundary is inclusive.
    const edge = await listForSync(db(), { closedSince: "2026-11-25T10:00:00-06:00" });
    expect(edge.closed.map((t) => t.id)).toContain(newDone.id);
  });

  it("rejects a date-only or malformed closedSince", async () => {
    expect((await errorOf(listForSync(db(), { closedSince: "2026-11-18" }))).code).toBe("bad_request");
    expect((await errorOf(listForSync(db(), { closedSince: "last week" }))).code).toBe("bad_request");
  });
});

describe("audit invariant", () => {
  it("every write adds exactly one event; every no-op adds none", async () => {
    const t = await writes(1, () => make());
    await writes(1, () => updateTask(db(), { id: t.id, expected_version: 1, changes: { priority: "high" } }, CONNECTOR));
    await writes(0, () => updateTask(db(), { id: t.id, expected_version: 2, changes: { priority: "high" } }, CONNECTOR));
    await writes(1, () => appendNote(db(), { id: t.id, line: "Checked again." }, CONNECTOR));
    await writes(1, () => completeTask(db(), { id: t.id }, CONNECTOR));
    await writes(0, () => completeTask(db(), { id: t.id }, CONNECTOR));
    await writes(0, () => cancelTask(db(), { id: t.id, reason: "x" }, CONNECTOR));
    await writes(1, () => reopenTask(db(), { id: t.id, reason: "Back on.", requested_by_sparsh: true }, CONNECTOR));
    await writes(0, () => reopenTask(db(), { id: t.id, reason: "Back on.", requested_by_sparsh: true }, CONNECTOR));
    await writes(1, () => cancelTask(db(), { id: t.id, reason: "Dropped." }, SYSTEM));
    const final = await getTask(db(), t.id);
    const events = await listEvents(db(), t.id, 100);
    expect(final?.version).toBe(events.length);
    expect(events.map((e) => e.action).reverse()).toEqual(["create", "update", "update", "complete", "reopen", "cancel"]);
  });

  it("the conditional event insert is skipped when the version moved (lost race)", async () => {
    const t = await make();
    // Another writer bumps the version between our read (version 1) and our batch.
    await env.DB.prepare("UPDATE tasks SET version = version + 1 WHERE id = ?").bind(t.id).run();
    const ev = insertEventStatement(db(), { taskId: t.id, at: "2026-12-02T09:00:00-06:00", actor: "system", action: "update", changes: {} }, 1);
    const upd = env.DB.prepare("UPDATE tasks SET priority = 'low', version = version + 1 WHERE id = ? AND version = ?").bind(t.id, 1);
    const results = await writes(0, () => env.DB.batch([ev, upd]));
    expect(results[1]?.meta.changes).toBe(0);
    expect((await getTask(db(), t.id))?.priority).toBeNull();
    // With the current version both apply.
    const ev2 = insertEventStatement(db(), { taskId: t.id, at: "2026-12-02T09:00:00-06:00", actor: "system", action: "update", changes: {} }, 2);
    const upd2 = env.DB.prepare("UPDATE tasks SET priority = 'low', version = version + 1 WHERE id = ? AND version = ?").bind(t.id, 2);
    await writes(1, () => env.DB.batch([ev2, upd2]));
  });
});

describe("diffTasks", () => {
  it("reports only changed fields, comparing arrays by value", () => {
    const base = { title: "A", source: ["manual"] } as unknown as Task;
    expect(diffTasks(base, { ...base, source: ["manual"] } as Task)).toEqual({});
    expect(diffTasks(base, { ...base, title: "B", source: ["things"] } as Task)).toEqual({
      title: ["A", "B"],
      source: [["manual"], ["things"]],
    });
  });
});

