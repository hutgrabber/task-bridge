/**
 * Pure import planner: maps every Notion page, compares with what D1 already holds, assigns
 * sequence numbers and produces counts. The counts are the only thing the CLI prints.
 */

import type { TaskRow } from "../../src/db/schema.ts";
import { toZonedIso } from "../../src/time.ts";
import {
  CLEANUP_RULES,
  IMPORT_TIMEZONE,
  buildCreateEvent,
  mapPage,
  type CleanupRule,
  type MapOptions,
  type MappedRow,
  type NotionPage,
  type PlannedEvent,
} from "./notion-map.ts";

export interface ExistingRow {
  seq: number;
  source_ref: string | null;
}

export interface PlannedInsert {
  task: TaskRow;
  event: PlannedEvent;
}

export interface ImportCounts {
  total_pages: number;
  skipped_trashed: number;
  mapped: number;
  to_insert: number;
  already_imported: number;
  seq_reassigned: number;
  seq_missing_assigned: number;
  skipped_errors: number;
  dropped_links: number;
  dropped_old_page_source: number;
  completed_at_fallbacks: number;
  completed_on_date_only: number;
  missing_kind_defaulted: number;
  dropped_due_end_non_event: number;
  /** Per mechanical entry rule: mapped pages (new or already imported) that would fail it. */
  cleanup: Record<CleanupRule, number>;
}

export interface ImportPlan {
  inserts: PlannedInsert[];
  counts: ImportCounts;
  /** Page ids and error codes only. Codes name a property, never a value. */
  errors: { pageId: string; code: string }[];
}

export interface PlanOptions extends MapOptions {
  /** Import moment, used for task_events.at. */
  now: Date;
}

function emptyCleanup(): Record<CleanupRule, number> {
  const out = {} as Record<CleanupRule, number>;
  for (const r of CLEANUP_RULES) out[r] = 0;
  return out;
}

export function planImport(pages: NotionPage[], existing: ExistingRow[], options: PlanOptions): ImportPlan {
  const counts: ImportCounts = {
    total_pages: pages.length,
    skipped_trashed: 0,
    mapped: 0,
    to_insert: 0,
    already_imported: 0,
    seq_reassigned: 0,
    seq_missing_assigned: 0,
    skipped_errors: 0,
    dropped_links: 0,
    dropped_old_page_source: 0,
    completed_at_fallbacks: 0,
    completed_on_date_only: 0,
    missing_kind_defaulted: 0,
    dropped_due_end_non_event: 0,
    cleanup: emptyCleanup(),
  };
  const errors: { pageId: string; code: string }[] = [];
  const existingRefs = new Set(existing.map((r) => r.source_ref).filter((r): r is string => r !== null));
  const usedSeqs = new Set(existing.map((r) => r.seq));

  const mapped: MappedRow[] = [];
  const seenRefs = new Set<string>();
  for (const page of pages) {
    if (page && (page.in_trash === true || page.archived === true)) {
      counts.skipped_trashed++;
      continue;
    }
    const r = mapPage(page, options);
    if (!r.ok) {
      counts.skipped_errors++;
      errors.push({ pageId: r.pageId, code: r.code });
      continue;
    }
    const ref = r.task.source_ref as string;
    if (seenRefs.has(ref)) {
      counts.skipped_errors++;
      errors.push({ pageId: r.pageId, code: "duplicate_page" });
      continue;
    }
    seenRefs.add(ref);
    counts.mapped++;
    const f = r.flags;
    if (f.hadLink) counts.dropped_links++;
    if (f.hadOldPageSource) counts.dropped_old_page_source++;
    if (f.completedAtFallback) counts.completed_at_fallbacks++;
    if (f.completedOnDateOnly) counts.completed_on_date_only++;
    if (f.missingKind) counts.missing_kind_defaulted++;
    if (f.droppedDueEnd) counts.dropped_due_end_non_event++;
    for (const rule of f.cleanup) counts.cleanup[rule]++;

    if (existingRefs.has(ref)) {
      counts.already_imported++;
      continue;
    }
    mapped.push(r);
  }

  // Keep the numbers Sparsh knows: lowest Todo ID first, rows without one last (by creation).
  mapped.sort((a, b) => {
    const sa = a.task.seq ?? Number.MAX_SAFE_INTEGER;
    const sb = b.task.seq ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return a.task.created_at < b.task.created_at ? -1 : a.task.created_at > b.task.created_at ? 1 : 0;
  });

  // New numbers start above everything that exists or is wanted, so a reassigned row never
  // steals a number a later Notion row still needs.
  let next = 1;
  for (const s of usedSeqs) next = Math.max(next, s + 1);
  for (const r of mapped) if (r.task.seq !== null) next = Math.max(next, r.task.seq + 1);

  const at = toZonedIso(options.now, IMPORT_TIMEZONE);
  const inserts: PlannedInsert[] = [];
  for (const r of mapped) {
    let seq = r.task.seq;
    if (seq === null) {
      seq = next++;
      counts.seq_missing_assigned++;
    } else if (usedSeqs.has(seq)) {
      seq = next++;
      counts.seq_reassigned++;
    }
    usedSeqs.add(seq);
    const task: TaskRow = { ...r.task, seq };
    inserts.push({ task, event: buildCreateEvent(task, at) });
  }
  counts.to_insert = inserts.length;
  return { inserts, counts, errors };
}
