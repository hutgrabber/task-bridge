/** Section 8.6: revision hash, so the Shortcut can tell that a task changed. */
import { TAG_URGENT } from "../config";

export interface RevInput {
  title: string;
  /** Notes text before the trailer. */
  notes: string;
  /** `when` before the overdue adjustment. */
  when: string;
  deadline: string | null;
  /** Tags; `Urgent` is removed and the rest sorted here. */
  tags: readonly string[];
  area: string | null;
  status: string;
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** JSON with object keys sorted at every level, no whitespace. */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k] as Json)}`).join(",")}}`;
}

/** First 12 lowercase hex characters of SHA-256 over the canonical JSON of the input. */
export async function computeRev(input: RevInput): Promise<string> {
  const doc: Json = {
    title: input.title,
    notes: input.notes,
    when: input.when,
    deadline: input.deadline,
    tags: input.tags.filter((t) => t !== TAG_URGENT).sort(),
    area: input.area,
    status: input.status,
  };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(doc)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12);
}
