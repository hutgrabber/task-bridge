import { describe, expect, it } from "vitest";
import {
  ULID_RE,
  buildCreateEvent,
  cleanupFindings,
  mapPage,
  ulid,
  type MapResult,
  type MappedRow,
  type NotionPage,
} from "../../scripts/lib/notion-map.ts";
import type { TaskRow } from "../../src/db/schema.ts";
import { FIXTURE_PAGES, ID, minimal, p, page } from "../fixtures/notion/pages.ts";

const fixedRandom = (n: number): Uint8Array => new Uint8Array(n).fill(0xab);

function ok(r: MapResult): MappedRow {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r;
}

function byId(id: string): NotionPage {
  const found = FIXTURE_PAGES.find((x) => x.id === id);
  if (!found) throw new Error("fixture missing");
  return found;
}

describe("mapPage: full to-do", () => {
  const r = ok(mapPage(byId(ID.full), { random: fixedRandom }));

  it("maps identity, title and seq", () => {
    expect(r.pageId).toBe(ID.full);
    expect(r.task.source_ref).toBe(`notion:${ID.full}`);
    expect(r.task.title).toBe("Renew the library card"); // rich_text segments concatenated
    expect(r.task.seq).toBe(1);
    expect(r.task.version).toBe(1);
  });

  it("maps selects and status", () => {
    expect(r.task).toMatchObject({
      kind: "todo",
      status: "in_progress",
      area: "personal",
      account: "personal",
      priority: "medium",
      needs_attention: 1,
    });
  });

  it("You -> sparsh with user_locked", () => {
    expect(r.task.added_by).toBe("sparsh");
    expect(r.task.user_locked).toBe(1);
  });

  it("normalizes date-only and timed dates with has_time flags", () => {
    expect(r.task.due_at).toBe("2026-12-04");
    expect(r.task.due_has_time).toBe(0);
    expect(r.task.do_at).toBe("2026-12-03T09:00:00-06:00");
    expect(r.task.do_has_time).toBe(1);
    expect(r.task.event_end_at).toBeNull();
    expect(r.task.completed_at).toBeNull();
  });

  it("created_at / updated_at come from page timestamps in Chicago-offset format", () => {
    expect(r.task.created_at).toBe("2026-11-02T09:04:00-06:00");
    expect(r.task.updated_at).toBe("2026-11-20T12:30:00-06:00");
  });

  it("maps, deduplicates and extends sources; drops Old page", () => {
    expect(JSON.parse(r.task.source)).toEqual(["personal_gmail", "manual", "notion_import"]);
    expect(r.flags.hadOldPageSource).toBe(true);
  });

  it("concatenates notes; empty Waiting on becomes null; flags the dropped link", () => {
    expect(r.task.notes).toBe("The branch said bring a utility bill.");
    expect(r.task.waiting_on).toBeNull();
    expect(r.flags.hadLink).toBe(true);
    expect(r.flags.cleanup).toEqual([]);
  });

  it("generates a ULID whose time part encodes created_time", () => {
    expect(r.task.id).toMatch(ULID_RE);
    expect(r.task.id.slice(0, 10)).toBe(ulid(Date.parse("2026-11-02T15:04:00.000Z")).slice(0, 10));
  });
});

describe("mapPage: dates", () => {
  it("event: due range end -> event_end_at, UTC normalized to Chicago", () => {
    const r = ok(mapPage(byId(ID.event)));
    expect(r.task.kind).toBe("event");
    expect(r.task.due_at).toBe("2026-12-08T09:00:00-06:00");
    expect(r.task.due_has_time).toBe(1);
    expect(r.task.event_end_at).toBe("2026-12-08T10:00:00-06:00");
    expect(r.flags.droppedDueEnd).toBe(false);
    expect(r.flags.cleanup).not.toContain("event_without_times");
    expect(r.task.added_by).toBe("claude");
    expect(r.task.user_locked).toBe(0);
  });

  it("non-event: due range end is dropped and flagged; time_zone is honoured", () => {
    const r = ok(mapPage(byId(ID.tracking)));
    expect(r.task.due_at).toBe("2026-12-10T08:00:00-06:00"); // 09:00 New York
    expect(r.task.event_end_at).toBeNull();
    expect(r.flags.droppedDueEnd).toBe(true);
  });

  it("daylight saving time: a July timestamp gets the -05:00 offset", () => {
    const r = ok(mapPage(page("aa", { Task: p.title("Summer task"), "Do date": p.date("2026-07-04T14:00:00.000Z") })));
    expect(r.task.do_at).toBe("2026-07-04T09:00:00-05:00");
  });

  it("invalid date -> error naming the property only", () => {
    const r = mapPage(page("bad-date", { Task: p.title("X"), "Due date": p.date("2026-02-30") }));
    expect(r).toEqual({ ok: false, pageId: "bad-date", code: "invalid_date:Due date" });
  });

  it("invalid time_zone -> error", () => {
    const r = mapPage(page("bad-tz", { Task: p.title("X"), "Due date": p.date("2026-12-01T09:00:00.000", null, "Not/AZone") }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("invalid_time_zone:Due date");
  });
});

describe("mapPage: completed_at", () => {
  it("Done without Completed on -> last_edited_time, flagged as fallback", () => {
    const r = ok(mapPage(byId(ID.doneNoDate)));
    expect(r.task.status).toBe("done");
    expect(r.task.completed_at).toBe("2026-07-01T07:00:00-05:00");
    expect(r.task.completed_at).toBe(r.task.updated_at);
    expect(r.flags.completedAtFallback).toBe(true);
  });

  it("date-only Completed on -> noon Chicago, flagged", () => {
    const r = ok(mapPage(byId(ID.messy)));
    expect(r.task.completed_at).toBe("2026-11-30T12:00:00-06:00");
    expect(r.flags.completedAtFallback).toBe(false);
    expect(r.flags.completedOnDateOnly).toBe(true);
  });

  it("timed Completed on is kept", () => {
    const r = ok(
      mapPage(page("c", { Task: p.title("X"), Status: p.status("Done"), "Completed on": p.date("2026-12-01T20:15:00.000Z") })),
    );
    expect(r.task.completed_at).toBe("2026-12-01T14:15:00-06:00");
  });

  it("Completed on is kept even if not Done (historical data)", () => {
    const r = ok(mapPage(page("c2", { Task: p.title("X"), "Completed on": p.date("2026-12-01") })));
    expect(r.task.status).toBe("not_started");
    expect(r.task.completed_at).toBe("2026-12-01T12:00:00-06:00");
  });
});

describe("mapPage: defaults and errors", () => {
  it("missing Kind -> todo, flagged; missing Added by -> claude; missing Todo ID -> seq null", () => {
    const r = ok(mapPage(byId(ID.bare)));
    expect(r.task.seq).toBeNull();
    expect(r.flags.missingSeq).toBe(true);
    expect(r.task.added_by).toBe("claude");
    expect(r.task.user_locked).toBe(0);
    expect(r.task.status).toBe("not_started");
    expect(r.task.account).toBe("personal");
    expect(r.task.area).toBeNull();
    expect(r.task.priority).toBeNull();
    expect(r.task.notes).toBe("");
    expect(JSON.parse(r.task.source)).toEqual(["notion_import"]);

    const m = ok(mapPage(byId(ID.messy)));
    expect(m.task.kind).toBe("todo");
    expect(m.flags.missingKind).toBe(true);
  });

  it("property absent entirely behaves like empty", () => {
    const r = ok(mapPage(minimal("m1", 9)));
    expect(r.task).toMatchObject({ kind: "todo", seq: 9, added_by: "claude", needs_attention: 0 });
    expect(r.flags.missingKind).toBe(true);
  });

  it.each([
    ["Kind", p.select("Errand")],
    ["Status", p.status("Canceled")],
    ["Account", p.select("Side gig")],
    ["Priority", p.select("Urgent")],
    ["Added by", p.select("Robot")],
    ["Source", p.multiSelect("Calendar", "Fax")],
  ])("unknown option in %s -> error with the property name only", (name, value) => {
    const r = mapPage(page("u1", { Task: p.title("X"), [name]: value }));
    expect(r).toEqual({ ok: false, pageId: "u1", code: `unknown_option:${name}` });
  });

  it("unknown Area from the fixture set", () => {
    expect(mapPage(byId(ID.badArea))).toEqual({ ok: false, pageId: ID.badArea, code: "unknown_option:Area" });
  });

  it("empty title -> error", () => {
    expect(mapPage(minimal("e1", 1, "   "))).toEqual({ ok: false, pageId: "e1", code: "empty_title" });
  });

  it("wrong property type -> error", () => {
    const r = mapPage(page("w1", { Task: p.title("X"), Kind: p.multiSelect("To do") }));
    expect(r).toEqual({ ok: false, pageId: "w1", code: "wrong_type:Kind" });
  });

  it("invalid Todo ID -> error", () => {
    const r = mapPage(page("w2", { Task: p.title("X"), "Todo ID": p.uniqueId(-3) }));
    expect(r).toEqual({ ok: false, pageId: "w2", code: "wrong_type:Todo ID" });
  });

  it("error codes never contain the offending value", () => {
    const r = mapPage(page("w3", { Task: p.title("X"), Area: p.select("Secret clinic name") }));
    expect(JSON.stringify(r)).not.toContain("Secret clinic");
  });

  it("strips NUL bytes from text", () => {
    const r = ok(mapPage(page("n1", { Task: p.title("A\u0000B"), Notes: p.richText("x\u0000y") })));
    expect(r.task.title).toBe("AB");
    expect(r.task.notes).toBe("xy");
  });

  it("checkbox false and Waiting on text", () => {
    const r = ok(
      mapPage(page("cw", { Task: p.title("X"), "Needs attention": p.checkbox(false), "Waiting on": p.richText("A ", "neighbour") })),
    );
    expect(r.task.needs_attention).toBe(0);
    expect(r.task.waiting_on).toBe("A neighbour");
  });
});

describe("cleanup findings (reported, not enforced)", () => {
  it("messy page hits title and notes rules", () => {
    const r = ok(mapPage(byId(ID.messy)));
    expect(r.flags.cleanup.sort()).toEqual(
      ["notes_currency", "notes_digit_run", "notes_url", "title_digit_run", "title_emoji", "title_over_8_words"].sort(),
    );
  });

  it("bill without due, event without times, tracking/waiting without waiting_on", () => {
    expect(ok(mapPage(byId(ID.doneNoDate))).flags.cleanup).toEqual(["bill_without_due"]);
    expect(ok(mapPage(byId(ID.bare))).flags.cleanup).toEqual(["event_without_times"]);
    expect(ok(mapPage(byId(ID.tracking))).flags.cleanup).toEqual(["tracking_without_waiting_on", "waiting_without_waiting_on"]);
  });

  it("tracking that is not waiting", () => {
    const r = ok(
      mapPage(page("t1", { Task: p.title("Parcel"), Kind: p.select("Tracking"), "Waiting on": p.richText("Courier") })),
    );
    expect(r.flags.cleanup).toEqual(["tracking_not_waiting"]);
  });

  it("event with timed start but no end fails; exactly 8 words passes", () => {
    const base = ok(mapPage(byId(ID.event))).task;
    expect(cleanupFindings({ ...base, event_end_at: null })).toEqual(["event_without_times"]);
    expect(cleanupFindings({ ...base, title: "one two three four five six seven eight" })).toEqual([]);
    expect(cleanupFindings({ ...base, notes: "Visit www.example.com soon" })).toEqual(["notes_url"]);
    expect(cleanupFindings({ ...base, notes: "Owes 12345 dollars" })).toEqual([]);
  });
});

describe("ulid", () => {
  it("is 26 Crockford base32 chars and sortable by time", () => {
    const a = ulid(1_700_000_000_000);
    const b = ulid(1_700_000_000_001);
    expect(a).toMatch(ULID_RE);
    expect(b).toMatch(ULID_RE);
    expect(a.slice(0, 10) < b.slice(0, 10)).toBe(true);
  });

  it("encodes known values", () => {
    expect(ulid(0, (n) => new Uint8Array(n))).toBe("00000000000000000000000000");
    expect(ulid(0xffffffffffff, (n) => new Uint8Array(n).fill(0xff))).toBe("7ZZZZZZZZZZZZZZZZZZZZZZZZZ");
    expect(ulid(1469918176385, (n) => new Uint8Array(n)).slice(0, 10)).toBe("01ARYZ6S41");
  });

  it("random part differs between calls", () => {
    expect(ulid(5)).not.toBe(ulid(5));
  });

  it("rejects out-of-range times", () => {
    expect(() => ulid(-1)).toThrow();
    expect(() => ulid(2 ** 48)).toThrow();
  });
});

describe("buildCreateEvent", () => {
  it("records every set field as [null, value]; skips nulls and empty strings", () => {
    const r = ok(mapPage(byId(ID.full)));
    const task: TaskRow = { ...r.task, seq: 1 };
    const e = buildCreateEvent(task, "2026-12-12T10:00:00-06:00");
    expect(e).toMatchObject({ task_id: task.id, at: "2026-12-12T10:00:00-06:00", actor: "import", action: "create" });
    const changes = JSON.parse(e.changes) as Record<string, [unknown, unknown]>;
    expect(changes.title).toEqual([null, "Renew the library card"]);
    expect(changes.source).toEqual([null, ["personal_gmail", "manual", "notion_import"]]);
    expect(changes.user_locked).toEqual([null, 1]);
    expect(changes.needs_attention).toEqual([null, 1]);
    expect(changes.source_ref).toEqual([null, `notion:${ID.full}`]);
    expect(changes).not.toHaveProperty("completed_at");
    expect(changes).not.toHaveProperty("waiting_on");
    expect(changes).not.toHaveProperty("id");
    for (const v of Object.values(changes)) expect(v[0]).toBeNull();
  });
});
