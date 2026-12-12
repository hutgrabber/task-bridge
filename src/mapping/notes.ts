/** Section 8.5: notes text for Things, ending with the tb:/rev: trailer (section 7.4). */
import { NOTES_CAP } from "../config";
import type { Task } from "../db/schema";

/** Separator line before the trailer: exactly U+2014 EM DASH. */
export const TRAILER_SEPARATOR = "—";

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)\]}'"]+$/;

/** Remove http(s):// and www. URLs, keeping sentence punctuation that followed them. */
export function stripUrls(text: string): string {
  let stripped = false;
  const out = text.replace(URL_RE, (match) => {
    stripped = true;
    const trailing = TRAILING_PUNCT_RE.exec(match);
    return trailing ? trailing[0] : "";
  });
  if (!stripped) return text;
  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+([.,;:!?])/g, "$1").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

/** Cap to `NOTES_CAP` characters (code points, so a surrogate pair is never split). */
export function capNotes(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= NOTES_CAP) return text;
  return chars.slice(0, NOTES_CAP).join("").trimEnd();
}

/**
 * Defuse join markers that reached stored notes some other way (for example the Notion import,
 * which does not apply the entry rules): `tb:X` becomes `tb X`, so no Shortcut lookup can match
 * it. The connector already rejects them (rule notes.no_bridge_marker).
 */
export function defuseMarkers(text: string): string {
  return text.replace(/\b(tb2?|rev)\s*:/gi, "$1 ");
}

/**
 * The part of the Things notes before the trailer: cleaned task notes, then
 * `Waiting on: <name>` for tracking or waiting tasks. Empty lines are omitted.
 */
export function notesPart(task: Pick<Task, "notes" | "kind" | "status" | "waiting_on">): string {
  const lines: string[] = [];
  const body = capNotes(defuseMarkers(stripUrls(task.notes)).trim());
  if (body !== "") lines.push(body);
  const waitingOn = defuseMarkers(task.waiting_on ?? "").trim();
  if ((task.kind === "tracking" || task.status === "waiting") && waitingOn !== "") {
    lines.push(`Waiting on: ${waitingOn}`);
  }
  return lines.join("\n");
}

/** Full Things notes: notes part, then `—`, `tb:<id>`, `rev:<rev>` on their own lines. */
export function buildThingsNotes(part: string, id: string, rev: string): string {
  const trailer = `${TRAILER_SEPARATOR}\ntb:${id}\nrev:${rev}`;
  return part === "" ? trailer : `${part}\n${trailer}`;
}
