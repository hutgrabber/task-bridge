/** Public entry points of the mapping layer: task → Things payload for GET /v1/pull (section 8). */
import type { Kind, Task } from "../db/schema";
import { toZonedIso, zonedDate, parseDateTime } from "../time";
import { mapArea } from "./area";
import { closedAt, closedSince, isClosedInWindow, isIncluded, type MappingOptions } from "./include";
import { buildThingsNotes, notesPart } from "./notes";
import { computeRev } from "./rev";
import { computeTags, tagsFor } from "./tags";
import { computeWhen } from "./when";

export { closedSince, isClosedInWindow, isIncluded, type MappingOptions };

export interface ThingsItem {
  id: string;
  seq: number;
  rev: string;
  title: string;
  notes: string;
  when: string;
  when_label: string;
  deadline: string | null;
  tags: string[];
  area: string | null;
  kind: Kind;
}

export interface ClosedEntry {
  id: string;
  status: "done" | "canceled";
  /** Local (Chicago) date YYYY-MM-DD. */
  completed_at: string;
}

export interface PullPayload {
  ok: true;
  generated_at: string;
  items: ThingsItem[];
  closed: ClosedEntry[];
  counts: { items: number; closed: number };
}

/** Map one task to its Things item at `now`. Does not check isIncluded. */
export async function mapTask(task: Task, now: Date, opts: MappingOptions): Promise<ThingsItem> {
  const tz = opts.timeZone;
  const when = computeWhen(task, now, tz);
  const area = mapArea(task);
  const part = notesPart(task);
  // The revision hashes the real tag set, Urgent included (decision D9), so a task that turns
  // urgent gets one rev change and the Shortcut edits the Things item to add the tag.
  const tags = computeTags(task, now, tz);
  const rev = await computeRev({
    title: task.title,
    notes: part,
    when: when.baseWhen,
    deadline: when.deadline,
    tags,
    area,
    status: task.status,
  });
  return {
    id: task.id,
    seq: task.seq,
    rev,
    title: task.title,
    notes: buildThingsNotes(part, task.id, rev),
    when: when.when,
    when_label: when.when_label,
    deadline: when.deadline,
    tags,
    area,
    kind: task.kind,
  };
}

function toClosedEntry(task: Task, timeZone: string): ClosedEntry | null {
  if (task.status !== "done" && task.status !== "canceled") return null;
  const at = parseDateTime(closedAt(task), timeZone);
  if (!at) return null;
  return { id: task.id, status: task.status, completed_at: zonedDate(at, timeZone) };
}

/**
 * Build the GET /v1/pull body. Filters both lists itself (callers may pass supersets), sorts
 * items by seq and closed entries by id, so the output is deterministic for a given `now`.
 */
export async function buildPullPayload(
  open: Task[],
  closed: Task[],
  now: Date,
  opts: MappingOptions,
): Promise<PullPayload> {
  const included = open.filter((t) => isIncluded(t, opts)).sort((a, b) => a.seq - b.seq);
  const items = await Promise.all(included.map((t) => mapTask(t, now, opts)));
  const closedEntries = closed
    .filter((t) => isClosedInWindow(t, now, opts))
    .map((t) => toClosedEntry(t, opts.timeZone))
    .filter((e): e is ClosedEntry => e !== null)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    ok: true,
    generated_at: toZonedIso(now, opts.timeZone),
    items,
    closed: closedEntries,
    counts: { items: items.length, closed: closedEntries.length },
  };
}
