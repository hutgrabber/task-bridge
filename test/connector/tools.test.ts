import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createTask, completeTask } from "../../src/db/tasks";
import { TOOL_NAMES } from "../../src/mcp/tools";
import { SHORTCUT, bill, event, todo, tracking } from "../fixtures/tasks";
import { callTool, mintToken, rpc } from "./helpers";

let token: string;
let clientId: string;

beforeEach(async () => {
  ({ token, clientId } = await mintToken());
});

async function events(taskId: string) {
  const res = await env.DB.prepare("SELECT actor, action FROM task_events WHERE task_id = ? ORDER BY id")
    .bind(taskId)
    .all<{ actor: string; action: string }>();
  return res.results;
}

async function create(args: object) {
  const r = await callTool(token, "create_task", args as Record<string, unknown>);
  expect(r.isError).toBeFalsy();
  return r.structuredContent.task as { id: string; seq: number; version: number; user_locked: boolean };
}

/** A task Sparsh created by hand (user_locked), written directly through the domain. */
async function lockedTask() {
  const { task } = await createTask(env.DB, todo(), SHORTCUT);
  expect(task.user_locked).toBe(true);
  return task;
}

describe("tools/list", () => {
  it("returns exactly the nine tools with annotations and no delete", async () => {
    const body = await rpc(token, "tools/list");
    const tools = body.result.tools as { name: string; annotations: Record<string, boolean>; description: string }[];
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(tools).toHaveLength(9);
    for (const t of tools) {
      expect(t.annotations.destructiveHint).toBe(false);
      expect(t.description.length).toBeGreaterThan(20);
    }
    const ro = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name).sort();
    expect(ro).toEqual(["find_task_by_source", "get_task", "list_tasks"]);
  });
});

describe("happy paths through tools/call", () => {
  it("create_task, then get_task by id and by seq with events", async () => {
    const r = await callTool(token, "create_task", { ...todo(), priority: "medium", source_ref: "gmail:fixture-thread-1" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.duplicate).toBe(false);
    const task = r.structuredContent.task;
    expect(task).toMatchObject({ title: "Water the office ferns", kind: "todo", added_by: "claude", user_locked: false, version: 1 });
    expect(JSON.parse(r.content[0].text)).toEqual(r.structuredContent);

    const byId = await callTool(token, "get_task", { id: task.id });
    expect(byId.structuredContent.task.id).toBe(task.id);
    expect(byId.structuredContent.events).toHaveLength(1);
    expect(byId.structuredContent.events[0]).toMatchObject({ action: "create", actor: `connector:${clientId}` });

    const bySeq = await callTool(token, "get_task", { seq: task.seq });
    expect(bySeq.structuredContent.task.id).toBe(task.id);
  });

  it("get_task needs exactly one of id or seq; unknown id is not_found", async () => {
    const both = await callTool(token, "get_task", { id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", seq: 1 });
    expect(both.isError).toBe(true);
    expect(both.structuredContent.error).toBe("bad_request");
    const none = await callTool(token, "get_task", {});
    expect(none.structuredContent.error).toBe("bad_request");
    const missing = await callTool(token, "get_task", { id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" });
    expect(missing.structuredContent).toEqual({ error: "not_found", detail: "task" });
  });

  it("list_tasks returns the 6.1 subset, filters, and paginates", async () => {
    await create(todo({ title: "Water the office ferns" }));
    await create(bill());
    await create(tracking());
    const all = await callTool(token, "list_tasks", {});
    expect(all.structuredContent.tasks).toHaveLength(3);
    expect(Object.keys(all.structuredContent.tasks[0]).sort()).toEqual(
      ["id", "seq", "title", "kind", "status", "area", "priority", "due_at", "do_at", "waiting_on", "needs_attention", "user_locked", "version"].sort(),
    );
    const bills = await callTool(token, "list_tasks", { kinds: ["bill"] });
    expect(bills.structuredContent.tasks.map((t: { kind: string }) => t.kind)).toEqual(["bill"]);
    const text = await callTool(token, "list_tasks", { text: "ferns" });
    expect(text.structuredContent.tasks).toHaveLength(1);
    const page1 = await callTool(token, "list_tasks", { limit: 2 });
    expect(page1.structuredContent.tasks).toHaveLength(2);
    expect(page1.structuredContent.next_cursor).toBeTruthy();
    const page2 = await callTool(token, "list_tasks", { limit: 2, cursor: page1.structuredContent.next_cursor });
    expect(page2.structuredContent.tasks).toHaveLength(1);
    expect(page2.structuredContent.next_cursor).toBeNull();
  });

  it("find_task_by_source finds by source_ref and returns null when absent", async () => {
    const t = await create(todo({ source_ref: "cal:fixture-event-9" }));
    const hit = await callTool(token, "find_task_by_source", { source_ref: "cal:fixture-event-9" });
    expect(hit.structuredContent.task.id).toBe(t.id);
    const miss = await callTool(token, "find_task_by_source", { source_ref: "cal:nothing-here" });
    expect(miss.isError).toBeFalsy();
    expect(miss.structuredContent.task).toBeNull();
  });

  it("update_task changes fields and bumps the version", async () => {
    const t = await create(todo());
    const r = await callTool(token, "update_task", { id: t.id, expected_version: 1, changes: { priority: "high", area: null } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.task).toMatchObject({ priority: "high", area: null, version: 2 });
  });

  it("append_note adds a dated line", async () => {
    const t = await create(todo({ notes: "Ferns look dry." }));
    const r = await callTool(token, "append_note", { id: t.id, line: "Neighbor offered to help." });
    expect(r.structuredContent.task.notes).toBe("Ferns look dry.\nDec 2: Neighbor offered to help.");
  });

  it("complete_task is idempotent", async () => {
    const t = await create(todo());
    const first = await callTool(token, "complete_task", { id: t.id });
    expect(first.structuredContent).toMatchObject({ changed: true, task: { status: "done" } });
    const again = await callTool(token, "complete_task", { id: t.id });
    expect(again.structuredContent.changed).toBe(false);
    expect(await events(t.id)).toHaveLength(2);
  });

  it("cancel_task appends the reason and is idempotent", async () => {
    const t = await create(todo());
    const r = await callTool(token, "cancel_task", { id: t.id, reason: "Ferns were replaced with cacti." });
    expect(r.structuredContent.task.status).toBe("canceled");
    expect(r.structuredContent.task.notes).toContain("Dec 2: Canceled: Ferns were replaced with cacti.");
    const again = await callTool(token, "cancel_task", { id: t.id, reason: "Again." });
    expect(again.structuredContent.changed).toBe(false);
  });

  it("reopen_task with requested_by_sparsh reopens and locks", async () => {
    const t = await create(todo());
    await callTool(token, "complete_task", { id: t.id });
    const r = await callTool(token, "reopen_task", { id: t.id, reason: "Sparsh asked to reopen it", requested_by_sparsh: true });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.task).toMatchObject({ status: "not_started", user_locked: true, completed_at: null });
  });
});

describe("errors", () => {
  it("validation errors surface the rule name", async () => {
    const long = await callTool(token, "create_task", { title: "one two three four five six seven eight nine", kind: "todo" });
    expect(long.isError).toBe(true);
    expect(long.structuredContent).toEqual({ error: "validation_failed", detail: "title.max_words" });

    const url = await callTool(token, "create_task", { ...todo(), notes: "See https://example.com for details." });
    expect(url.structuredContent).toEqual({ error: "validation_failed", detail: "notes.no_urls" });

    const billNoDue = await callTool(token, "create_task", { title: "Pay the fixture bill", kind: "bill" });
    expect(billNoDue.structuredContent.detail).toBe("kind.bill_requires_due");
  });

  it("errors never echo the caller's content", async () => {
    const secret = "Call 5551234567 about the cats";
    const r = await callTool(token, "create_task", { ...todo(), notes: secret });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain("5551234567");
  });

  it("schema violations are rejected before the domain runs", async () => {
    const r = await rpc(token, "tools/call", { name: "create_task", arguments: { title: "Water ferns", kind: "chore" } });
    const failed = r.error !== undefined || r.result?.isError === true;
    expect(failed).toBe(true);
    const n = await env.DB.prepare("SELECT count(*) AS n FROM tasks").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("update_task with a stale version -> version_conflict", async () => {
    const t = await create(todo());
    await callTool(token, "update_task", { id: t.id, expected_version: 1, changes: { priority: "low" } });
    const stale = await callTool(token, "update_task", { id: t.id, expected_version: 1, changes: { priority: "high" } });
    expect(stale.isError).toBe(true);
    expect(stale.structuredContent.error).toBe("version_conflict");
  });

  it("unknown fields in changes are rejected", async () => {
    const t = await create(todo());
    const r = await rpc(token, "tools/call", {
      name: "update_task",
      arguments: { id: t.id, expected_version: 1, changes: { user_locked: false } },
    });
    expect(r.error !== undefined || r.result?.isError === true).toBe(true);
  });

  it("reopen_task without the flag is rejected", async () => {
    const t = await create(todo());
    await callTool(token, "complete_task", { id: t.id });
    const r = await callTool(token, "reopen_task", { id: t.id, reason: "Looks unfinished", requested_by_sparsh: false });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.error).toBe("forbidden");
    const omitted = await rpc(token, "tools/call", { name: "reopen_task", arguments: { id: t.id, reason: "x" } });
    expect(omitted.error !== undefined || omitted.result?.isError === true).toBe(true);
    const still = await callTool(token, "get_task", { id: t.id });
    expect(still.structuredContent.task.status).toBe("done");
  });
});

describe("user_locked", () => {
  it("rewrite of a locked task -> locked_by_user", async () => {
    const t = await lockedTask();
    const r = await callTool(token, "update_task", { id: t.id, expected_version: t.version, changes: { title: "Water the lobby ferns" } });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.error).toBe("locked_by_user");
  });

  it("needs_attention-only change and append_note are allowed", async () => {
    const t = await lockedTask();
    const r = await callTool(token, "update_task", { id: t.id, expected_version: t.version, changes: { needs_attention: true } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.task).toMatchObject({ needs_attention: true, user_locked: true });
    const a = await callTool(token, "append_note", { id: t.id, line: "Source changed; please check." });
    expect(a.isError).toBeFalsy();
  });

  it("requested_by_sparsh allows a rewrite, recorded with its reason", async () => {
    const t = await lockedTask();
    const r = await callTool(token, "update_task", {
      id: t.id,
      expected_version: t.version,
      changes: { title: "Water the lobby ferns" },
      requested_by_sparsh: true,
      request_reason: "Sparsh asked to rename it",
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.task).toMatchObject({ title: "Water the lobby ferns", user_locked: true });
    const got = await callTool(token, "get_task", { id: t.id });
    const last = got.structuredContent.events[0]; // newest first
    expect(last.changes._request_reason).toEqual([null, "Sparsh asked to rename it"]);
  });

  it("closing a locked task needs the flag; a passed event does not", async () => {
    const t = await lockedTask();
    const denied = await callTool(token, "complete_task", { id: t.id });
    expect(denied.structuredContent.error).toBe("locked_by_user");
    const ok = await callTool(token, "complete_task", { id: t.id, requested_by_sparsh: true, request_reason: "He said it is done" });
    expect(ok.structuredContent.changed).toBe(true);

    const { task: ev } = await createTask(
      env.DB,
      event({ due_at: "2026-11-20T18:00:00", event_end_at: "2026-11-20T19:00:00" }),
      SHORTCUT,
    );
    const passed = await callTool(token, "complete_task", { id: ev.id });
    expect(passed.structuredContent.changed).toBe(true);
  });

  it("create_task with requested_by_sparsh is added by sparsh and locked", async () => {
    const r = await callTool(token, "create_task", { ...todo(), requested_by_sparsh: true, request_reason: "He asked for it" });
    expect(r.structuredContent.task).toMatchObject({ added_by: "sparsh", user_locked: true });
  });
});

describe("deduplication and audit", () => {
  it("create_task with an existing source_ref returns duplicate: true and writes nothing", async () => {
    const first = await create(todo({ source_ref: "duet:fixture-42" }));
    const again = await callTool(token, "create_task", { ...todo({ title: "Different title here" }), source_ref: "duet:fixture-42" });
    expect(again.isError).toBeFalsy();
    expect(again.structuredContent.duplicate).toBe(true);
    expect(again.structuredContent.task.id).toBe(first.id);
    expect(again.structuredContent.task.title).toBe("Water the office ferns");
    expect(await events(first.id)).toHaveLength(1);
  });

  it("one task_events row per write, with actor connector:<client id>", async () => {
    const t = await create(todo());
    await callTool(token, "update_task", { id: t.id, expected_version: 1, changes: { priority: "low" } });
    await callTool(token, "append_note", { id: t.id, line: "Checked the soil." });
    await callTool(token, "complete_task", { id: t.id });
    await callTool(token, "reopen_task", { id: t.id, reason: "Sparsh asked", requested_by_sparsh: true });
    await callTool(token, "cancel_task", { id: t.id, reason: "No longer needed.", requested_by_sparsh: true, request_reason: "Sparsh asked" });
    // A rejected write adds nothing.
    await callTool(token, "update_task", { id: t.id, expected_version: 1, changes: { priority: "high" } });
    const rows = await events(t.id);
    expect(rows.map((r) => r.action)).toEqual(["create", "update", "update", "complete", "reopen", "cancel"]);
    for (const r of rows) expect(r.actor).toBe(`connector:${clientId}`);
  });

  it("a task closed by the Shortcut stays closed for a connector without the flag", async () => {
    const t = await create(todo());
    await completeTask(env.DB, { id: t.id }, SHORTCUT);
    const r = await callTool(token, "reopen_task", { id: t.id, reason: "x", requested_by_sparsh: false });
    expect(r.structuredContent.error).toBe("forbidden");
  });
});

describe("request limits", () => {
  it("rejects an /mcp body over 64 KB before parsing", async () => {
    const { call, MCP_HEADERS } = await import("./helpers");
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(70 * 1024) } });
    const res = await call("/mcp", { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` }, body: big });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: "bad_request" });
  });
});
