/**
 * One-time import of the Notion "Todos" data source into D1 (CLAUDE.md phase 3).
 *
 * Usage (Node 22.6 or newer; type stripping runs the TypeScript directly):
 *
 *   export NOTION_TOKEN   # set it in your shell without echoing, e.g. `read -rs NOTION_TOKEN`
 *   node --experimental-strip-types scripts/import-notion.ts                 # dry run, local DB
 *   node --experimental-strip-types scripts/import-notion.ts --remote        # dry run, real DB
 *   node --experimental-strip-types scripts/import-notion.ts --apply         # write, local DB
 *   node --experimental-strip-types scripts/import-notion.ts --apply --remote
 *
 * Options: --apply (write; default is a dry run), --local (default) or --remote,
 * --database <name> (default tasks-bridge).
 *
 * Safety:
 * - Prints counts and Notion page ids only. Never titles, notes or other task content, so the
 *   output is safe to paste into a chat.
 * - NOTION_TOKEN is read from the environment, never printed, never passed in argv, and removed
 *   from the environment of the wrangler child process.
 * - Never writes to Notion: the only request issued is POST /v1/data_sources/{id}/query
 *   (enforced in `notionQuery`).
 * - The SQL file (it contains task content) is created with mode 0600 in a private temp
 *   directory and always deleted.
 * - Idempotent: inserts are guarded by source_ref = notion:<page id>.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import type { NotionPage } from "./lib/notion-map.ts";
import { planImport, type ExistingRow, type ImportPlan } from "./lib/plan.ts";
import { buildSqlFile } from "./lib/sql.ts";

const DATA_SOURCE_ID = "41bce82f-6ee7-81f9-ba9d-000b2f1f0be5";
/*
 * VERIFY ON FIRST RUN: the endpoint (POST /v1/data_sources/{id}/query) and the version header
 * (2025-09-03, the release that introduced data sources) are written from memory; the network
 * where this was written cannot reach api.notion.com. If the first run fails with 400/404,
 * check https://developers.notion.com/reference for the current data source query endpoint.
 * The integration also needs to be shared with the Todos database (read content only).
 */
const NOTION_API = "https://api.notion.com";
const NOTION_VERSION = "2025-09-03";
const QUERY_PATH_RE = /^\/v1\/data_sources\/[0-9a-f-]{32,36}\/query$/;
const MAX_RETRIES = 6;

class CliError extends Error {}

interface Args {
  apply: boolean;
  target: "--local" | "--remote";
  database: string;
}

function usage(): string {
  return [
    "Usage: node --experimental-strip-types scripts/import-notion.ts [--apply] [--local|--remote] [--database <name>]",
    "  default: dry run against the local database. NOTION_TOKEN must be set in the environment.",
  ].join("\n");
}

function parseArgs(argv: string[]): Args {
  const args: Args = { apply: false, target: "--local", database: "tasks-bridge" };
  let sawLocal = false;
  let sawRemote = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--local") sawLocal = true;
    else if (a === "--remote") sawRemote = true;
    else if (a === "--database") {
      const v = argv[++i];
      if (v === undefined || !/^[A-Za-z0-9_-]+$/.test(v)) throw new CliError("--database needs a name (letters, digits, - and _)");
      args.database = v;
    } else if (a === "--help" || a === "-h") {
      console.log(usage());
      process.exit(0);
    } else throw new CliError(`unknown argument (see --help)`);
  }
  if (sawLocal && sawRemote) throw new CliError("use either --local or --remote, not both");
  if (sawRemote) args.target = "--remote";
  return args;
}

/* ------------------------------------------------------------------ */
/* Notion (read only)                                                  */
/* ------------------------------------------------------------------ */

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function notionQuery(token: string, path: string, body: Record<string, unknown>): Promise<unknown> {
  // Read-only guard: the query endpoint is the only Notion call this script may make.
  if (!QUERY_PATH_RE.test(path)) throw new CliError("refusing to call a Notion endpoint other than data source query");
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(NOTION_API + path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Notion-Version": NOTION_VERSION,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      if (attempt >= MAX_RETRIES) throw new CliError("Notion API unreachable (network error)");
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      if (attempt >= MAX_RETRIES) throw new CliError(`Notion API status ${res.status} after ${MAX_RETRIES} retries`);
      const retryAfter = Number(res.headers.get("Retry-After"));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
      await res.body?.cancel();
      await sleep(Math.min(waitMs, 60_000));
      continue;
    }
    if (!res.ok) {
      // Print the status and the error code only; the body is never echoed.
      let code = "unknown";
      try {
        const j = (await res.json()) as { code?: unknown };
        if (typeof j.code === "string" && /^[a-z_]{1,64}$/.test(j.code)) code = j.code;
      } catch {
        // keep "unknown"
      }
      throw new CliError(`Notion API error: status ${res.status}, code ${code}`);
    }
    return res.json();
  }
}

async function fetchAllPages(token: string): Promise<NotionPage[]> {
  const path = `/v1/data_sources/${DATA_SOURCE_ID}/query`;
  const pages: NotionPage[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const body: Record<string, unknown> = { page_size: 100 };
    if (cursor !== undefined) body.start_cursor = cursor;
    const res = (await notionQuery(token, path, body)) as {
      results?: unknown;
      has_more?: unknown;
      next_cursor?: unknown;
    };
    if (!Array.isArray(res.results)) throw new CliError("unexpected Notion response shape (no results array)");
    for (const r of res.results) {
      if (r && typeof r === "object" && (r as { object?: unknown }).object === "page") pages.push(r as NotionPage);
    }
    if (res.has_more === true && typeof res.next_cursor === "string") cursor = res.next_cursor;
    else return pages;
  }
  throw new CliError("too many result pages from Notion (over 100,000 rows); aborting");
}

/* ------------------------------------------------------------------ */
/* D1 via wrangler                                                     */
/* ------------------------------------------------------------------ */

/** Child environment without the Notion token. */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NOTION_TOKEN;
  return env;
}

function wrangler(args: string[], { showStderr }: { showStderr: boolean }): string {
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const r = spawnSync(npx, ["wrangler", ...args], {
    env: childEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new CliError("could not start wrangler (is node_modules installed?)");
  if (r.status !== 0) {
    // stderr is only shown for read queries, which carry no task content.
    if (showStderr && r.stderr) process.stderr.write(r.stderr);
    throw new CliError(`wrangler exited with status ${r.status ?? "unknown"}`);
  }
  return r.stdout;
}

function queryJson(a: Args, sql: string): Record<string, unknown>[] {
  const out = wrangler(["d1", "execute", a.database, a.target, "--json", "--command", sql], { showStderr: true });
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new CliError("could not parse wrangler --json output");
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const results = (first as { results?: unknown } | undefined)?.results;
  if (!Array.isArray(results)) throw new CliError("unexpected wrangler --json output shape");
  return results as Record<string, unknown>[];
}

function readExisting(a: Args): ExistingRow[] {
  let rows: Record<string, unknown>[];
  try {
    rows = queryJson(a, "SELECT seq, source_ref FROM tasks");
  } catch (e) {
    console.error(
      `could not read the tasks table. If it does not exist yet, run: npx wrangler d1 migrations apply ${a.database} ${a.target}`,
    );
    throw e;
  }
  return rows.map((r) => ({
    seq: Number(r.seq),
    source_ref: typeof r.source_ref === "string" ? r.source_ref : null,
  }));
}

function countRows(a: Args): { total: number; notion: number; events: number } {
  const r = queryJson(
    a,
    "SELECT (SELECT COUNT(*) FROM tasks) AS total, " +
      "(SELECT COUNT(*) FROM tasks WHERE source_ref LIKE 'notion:%') AS notion, " +
      "(SELECT COUNT(*) FROM task_events WHERE actor = 'import') AS events",
  )[0];
  return { total: Number(r?.total), notion: Number(r?.notion), events: Number(r?.events) };
}

function applySql(a: Args, sql: string): void {
  const dir = mkdtempSync(join(tmpdir(), "tasks-bridge-import-"));
  const file = join(dir, "import.sql");
  try {
    writeFileSync(file, sql, { mode: 0o600, flag: "wx" });
    // stderr is suppressed: a failed statement could be echoed with task content in it.
    wrangler(["d1", "execute", a.database, a.target, "--file", file, "--yes"], { showStderr: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ */
/* Output (counts and page ids only)                                   */
/* ------------------------------------------------------------------ */

function report(plan: ImportPlan, a: Args): void {
  const c = plan.counts;
  const lines = [
    `target: ${a.database} ${a.target}${a.apply ? "" : " (dry run)"}`,
    `total pages:                 ${c.total_pages}`,
    `skipped (archived/trashed):  ${c.skipped_trashed}`,
    `to insert:                   ${c.to_insert}`,
    `already imported:            ${c.already_imported}`,
    `seq reassigned (collision):  ${c.seq_reassigned}`,
    `seq assigned (no Todo ID):   ${c.seq_missing_assigned}`,
    `skipped with errors:         ${c.skipped_errors}`,
    `dropped links:               ${c.dropped_links}`,
    `dropped "Old page" source:   ${c.dropped_old_page_source}`,
    `completed_at fallbacks:      ${c.completed_at_fallbacks}  (Done without "Completed on"; last edited time used)`,
    `completed on date only:      ${c.completed_on_date_only}  (stored at 12:00 Chicago)`,
    `missing Kind -> todo:        ${c.missing_kind_defaulted}`,
    `due end dropped (not event): ${c.dropped_due_end_non_event}`,
    "",
    "cleanup (mapped pages that would fail a connector entry rule; not enforced on import):",
  ];
  for (const [rule, n] of Object.entries(c.cleanup)) lines.push(`  ${rule.padEnd(28)} ${n}`);
  if (plan.errors.length > 0) {
    lines.push("", "errors (page id, code):");
    for (const e of plan.errors) lines.push(`  ${e.pageId}  ${e.code}`);
  }
  console.log(lines.join("\n"));
}

/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const token = process.env.NOTION_TOKEN;
  if (token === undefined || token.trim() === "") {
    throw new CliError("NOTION_TOKEN is not set. Set it in your shell (for example `read -rs NOTION_TOKEN; export NOTION_TOKEN`) and rerun.");
  }

  const existing = readExisting(args);
  const pages = await fetchAllPages(token.trim());
  const plan = planImport(pages, existing, { now: new Date() });
  report(plan, args);

  if (!args.apply) {
    console.log("\ndry run: nothing written. Add --apply to write.");
    return;
  }
  if (plan.inserts.length === 0) {
    console.log("\nnothing to insert.");
    return;
  }
  const before = countRows(args);
  applySql(args, buildSqlFile(plan.inserts));
  const after = countRows(args);
  console.log(
    `\napplied. tasks: ${before.total} -> ${after.total} (inserted ${after.total - before.total}); ` +
      `notion rows: ${after.notion}; import events: ${after.events}`,
  );
}

main().catch((e: unknown) => {
  if (e instanceof CliError) console.error(`error: ${e.message}`);
  else {
    const name = e instanceof Error ? e.name : typeof e;
    console.error(`error: unexpected ${name} (message withheld; it may contain task content)`);
  }
  process.exit(1);
});
