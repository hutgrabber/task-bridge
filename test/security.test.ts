import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { appendNote, createTask, getTask, updateTask } from "../src/db/tasks";
import { validateRequest } from "../src/domain/validate";
import { mapTask } from "../src/mapping";
import { DomainError } from "../src/errors";
import { CONNECTOR, NOW, TZ, todo, tracking } from "./fixtures/tasks";

// Regression tests for the security review findings (docs/DECISIONS.md D20).

const VICTIM = "01JF2A1B3C4D5E6F7G8H9J0K1M";
const SHORTCUT_TB = /tb:([0-9A-HJKMNP-TV-Z]{26})/; // first match, as a Shortcut "Match Text" takes it

async function rule(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e.detail;
    throw e;
  }
  return "no error";
}

describe("join markers cannot be planted in free text (finding 1)", () => {
  it("create_task rejects tb:, tb2: and rev: in notes, in any case and spacing", async () => {
    for (const notes of [`See tb:${VICTIM} soon.`, "tb2:x", "Rev: abc", "see TB : x"]) {
      expect(await rule(createTask(env.DB, todo({ notes }), CONNECTOR))).toContain("notes.no_bridge_marker");
    }
  });

  it("does not reject ordinary words containing the letters", async () => {
    const { task } = await createTask(env.DB, todo({ notes: "Revised the plan; the bulb: replaced." }), CONNECTOR);
    expect(task.notes).toContain("Revised");
  });

  it("append_note rejects a marker, even on a user-locked task", async () => {
    const { task } = await createTask(
      env.DB,
      todo({ requested_by_sparsh: true, request_reason: "He asked to add it" }),
      CONNECTOR,
    );
    expect(task.user_locked).toBe(true);
    expect(await rule(appendNote(env.DB, { id: task.id, line: `tb:${VICTIM}` }, CONNECTOR))).toContain(
      "notes.no_bridge_marker",
    );
  });

  it("waiting_on rejects a marker (create and update)", async () => {
    expect(await rule(createTask(env.DB, tracking({ waiting_on: `Dana tb:${VICTIM}` }), CONNECTOR))).toContain(
      "waiting_on.no_bridge_marker",
    );
    const { task } = await createTask(env.DB, tracking(), CONNECTOR);
    expect(
      await rule(
        updateTask(env.DB, { id: task.id, expected_version: task.version, changes: { waiting_on: "rev:x" } }, CONNECTOR),
      ),
    ).toContain("waiting_on.no_bridge_marker");
    expect((await getTask(env.DB, task.id))?.version).toBe(task.version);
  });

  it("a marker that reached stored notes another way (import) is defused in the pull payload", async () => {
    const { task } = await createTask(env.DB, todo(), CONNECTOR);
    // Simulate imported data that never went through validation.
    await env.DB.prepare("UPDATE tasks SET notes = ?, waiting_on = ? WHERE id = ?")
      .bind(`Old note tb:${VICTIM} rev:abcdef123456`, `tb:${VICTIM}`, task.id)
      .run();
    const stored = (await getTask(env.DB, task.id))!;
    const item = await mapTask({ ...stored, status: "waiting" }, NOW, { timeZone: TZ });
    expect(item.notes.match(SHORTCUT_TB)?.[1]).toBe(task.id);
    expect(item.notes.match(/tb:/g)).toHaveLength(1);
    expect(item.notes.match(/rev:/g)).toHaveLength(1);
  });
});

describe("request_reason follows the notes content rules (minor finding)", () => {
  it.each([
    ["https://example.com", "request_reason.no_urls"],
    ["order 12345678", "request_reason.no_long_digit_runs"],
    ["pay $40", "request_reason.no_currency"],
    [`tb:${VICTIM}`, "request_reason.no_bridge_marker"],
  ])("rejects %s", (reason, expected) => {
    expect(() => validateRequest(true, reason)).toThrow(expected);
  });

  it("accepts a plain reason", () => {
    expect(validateRequest(true, " He asked to move it to Friday ")).toBe("He asked to move it to Friday");
  });
});
