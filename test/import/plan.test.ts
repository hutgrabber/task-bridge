import { describe, expect, it } from "vitest";
import { planImport } from "../../scripts/lib/plan.ts";
import { FIXTURE_PAGES, ID, minimal } from "../fixtures/notion/pages.ts";

const NOW = new Date("2026-12-12T16:00:00.000Z");

describe("planImport on the fixture set", () => {
  const plan = planImport(FIXTURE_PAGES, [], { now: NOW });

  it("produces the expected counts", () => {
    expect(plan.counts).toEqual({
      total_pages: 8,
      skipped_trashed: 1,
      mapped: 6,
      to_insert: 6,
      already_imported: 0,
      seq_reassigned: 0,
      seq_missing_assigned: 1,
      skipped_errors: 1,
      dropped_links: 1,
      dropped_old_page_source: 1,
      completed_at_fallbacks: 1,
      completed_on_date_only: 1,
      missing_kind_defaulted: 1,
      dropped_due_end_non_event: 1,
      cleanup: {
        title_over_8_words: 1,
        title_emoji: 1,
        title_digit_run: 1,
        notes_url: 1,
        notes_digit_run: 1,
        notes_currency: 1,
        event_without_times: 1,
        bill_without_due: 1,
        tracking_not_waiting: 0,
        tracking_without_waiting_on: 1,
        waiting_without_waiting_on: 1,
      },
    });
  });

  it("reports errors by page id and code only", () => {
    expect(plan.errors).toEqual([{ pageId: ID.badArea, code: "unknown_option:Area" }]);
  });

  it("keeps Todo IDs, orders by seq, assigns a number to rows without one", () => {
    expect(plan.inserts.map((i) => i.task.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(plan.inserts[5]?.task.source_ref).toBe(`notion:${ID.bare}`);
  });

  it("one create event per insert, at the import moment", () => {
    for (const i of plan.inserts) {
      expect(i.event.task_id).toBe(i.task.id);
      expect(i.event.at).toBe("2026-12-12T10:00:00-06:00");
      expect(JSON.parse(i.event.changes).seq).toEqual([null, i.task.seq]);
    }
  });

  it("ids are unique", () => {
    expect(new Set(plan.inserts.map((i) => i.task.id)).size).toBe(plan.inserts.length);
  });
});

describe("planImport against existing rows", () => {
  it("skips pages already imported (source_ref present)", () => {
    const plan = planImport(FIXTURE_PAGES, [{ seq: 1, source_ref: `notion:${ID.full}` }], { now: NOW });
    expect(plan.counts.already_imported).toBe(1);
    expect(plan.counts.to_insert).toBe(5);
    expect(plan.counts.seq_reassigned).toBe(0);
    expect(plan.inserts.some((i) => i.task.source_ref === `notion:${ID.full}`)).toBe(false);
    // Cleanup and drop counts still describe all mapped pages.
    expect(plan.counts.dropped_links).toBe(1);
  });

  it("reassigns seq collisions with non-Notion rows to max+1", () => {
    const plan = planImport(
      FIXTURE_PAGES,
      [
        { seq: 2, source_ref: "cal:fictional-event" },
        { seq: 10, source_ref: null },
      ],
      { now: NOW },
    );
    expect(plan.counts.seq_reassigned).toBe(1);
    const event = plan.inserts.find((i) => i.task.source_ref === `notion:${ID.event}`);
    expect(event?.task.seq).toBe(11);
    const bare = plan.inserts.find((i) => i.task.source_ref === `notion:${ID.bare}`);
    expect(bare?.task.seq).toBe(12);
    expect(new Set(plan.inserts.map((i) => i.task.seq)).size).toBe(plan.inserts.length);
  });

  it("a reassigned number never takes one a later Notion page needs", () => {
    const pages = [minimal("aaaa-1", 1), minimal("aaaa-2", 2), minimal("aaaa-3", 3)];
    const plan = planImport(pages, [{ seq: 1, source_ref: "gmail:x" }], { now: NOW });
    expect(plan.inserts.map((i) => [i.task.source_ref, i.task.seq])).toEqual([
      ["notion:aaaa-1", 4],
      ["notion:aaaa-2", 2],
      ["notion:aaaa-3", 3],
    ]);
  });

  it("duplicate Todo IDs inside Notion: the second one is reassigned", () => {
    const plan = planImport([minimal("d-1", 5), minimal("d-2", 5)], [], { now: NOW });
    expect(plan.inserts.map((i) => i.task.seq)).toEqual([5, 6]);
    expect(plan.counts.seq_reassigned).toBe(1);
  });

  it("the same page twice in the input is an error, not a second insert", () => {
    const plan = planImport([minimal("same", 1), minimal("same", 1)], [], { now: NOW });
    expect(plan.counts.to_insert).toBe(1);
    expect(plan.errors).toEqual([{ pageId: "same", code: "duplicate_page" }]);
  });

  it("empty input", () => {
    const plan = planImport([], [], { now: NOW });
    expect(plan.counts.total_pages).toBe(0);
    expect(plan.inserts).toEqual([]);
  });
});
