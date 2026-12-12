import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { mapPage, type NotionPage } from "../../scripts/lib/notion-map.ts";
import { planImport, type ExistingRow } from "../../scripts/lib/plan.ts";
import { buildStatements } from "../../scripts/lib/sql.ts";
import { FIXTURE_PAGES, HOSTILE, p, page } from "../fixtures/notion/pages.ts";

// Local view of the test bindings (vitest.config.ts provides TEST_MIGRATIONS).
const testEnv = env as unknown as { DB: D1Database; TEST_MIGRATIONS: D1Migration[] };
const db = (): D1Database => testEnv.DB;

async function existing(): Promise<ExistingRow[]> {
  const r = await db().prepare("SELECT seq, source_ref FROM tasks").all<ExistingRow>();
  return r.results;
}

/** Same steps as the CLI: read state, plan, run the generated SQL. */
async function runImport(pages: NotionPage[]): Promise<number> {
  const plan = planImport(pages, await existing(), { now: new Date("2026-12-12T16:00:00Z") });
  const stmts = buildStatements(plan.inserts);
  if (stmts.length > 0) await db().batch(stmts.map((s) => db().prepare(s)));
  return plan.counts.to_insert;
}

async function count(sql: string): Promise<number> {
  const r = await db().prepare(sql).first<{ n: number }>();
  return r?.n ?? -1;
}

const HOSTILE_PAGES: NotionPage[] = HOSTILE.filter((s) => s.trim() !== "").map((s, i) =>
  page(`hostile-${i}`, {
    Task: p.title(`T ${s}`),
    "Todo ID": p.uniqueId(100 + i),
    Notes: p.richText(s),
    "Waiting on": p.richText(s),
  }),
);

describe("generated SQL against D1", () => {
  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  it("applies once, and a second run inserts nothing", async () => {
    const pages = [...FIXTURE_PAGES, ...HOSTILE_PAGES];
    const tasksBefore = await count("SELECT COUNT(*) AS n FROM tasks");

    const firstPlanned = await runImport(pages);
    expect(firstPlanned).toBe(6 + HOSTILE_PAGES.length);
    const tasksAfterFirst = await count("SELECT COUNT(*) AS n FROM tasks");
    expect(tasksAfterFirst - tasksBefore).toBe(firstPlanned);

    const secondPlanned = await runImport(pages);
    expect(secondPlanned).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM tasks")).toBe(tasksAfterFirst);

    // Exactly one import event per imported task, none orphaned.
    expect(await count("SELECT COUNT(*) AS n FROM task_events WHERE actor = 'import'")).toBe(firstPlanned);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM tasks t WHERE t.source_ref LIKE 'notion:%' AND " +
          "(SELECT COUNT(*) FROM task_events e WHERE e.task_id = t.id AND e.actor = 'import' AND e.action = 'create') <> 1",
      ),
    ).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM task_events e WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = e.task_id)")).toBe(0);
  });

  // test/setup.ts empties the tables before every test, so each test imports its own data.

  it("forcing the stale plan again (new ULIDs, same source_refs) writes nothing", async () => {
    await runImport(FIXTURE_PAGES);
    const before = await count("SELECT COUNT(*) AS n FROM task_events");
    const plan = planImport(FIXTURE_PAGES, [], { now: new Date() }); // pretend nothing exists
    await db().batch(buildStatements(plan.inserts).map((s) => db().prepare(s)));
    expect(await count("SELECT COUNT(*) AS n FROM task_events")).toBe(before);
  });

  it("hostile strings are stored byte for byte", async () => {
    await runImport(HOSTILE_PAGES);
    for (const [i, s] of HOSTILE.filter((x) => x.trim() !== "").entries()) {
      const row = await db()
        .prepare("SELECT title, notes, waiting_on FROM tasks WHERE source_ref = ?")
        .bind(`notion:hostile-${i}`)
        .first<{ title: string; notes: string; waiting_on: string | null }>();
      expect(row?.title).toBe(`T ${s}`.trim());
      expect(row?.notes).toBe(s.trim());
      expect(row?.waiting_on).toBe(s.trim());
    }
    // The table survived the DROP TABLE attempt.
    expect(await count("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'tasks'")).toBe(1);
  });

  it("stored rows match the mapper output", async () => {
    await runImport(FIXTURE_PAGES);
    const fixture = FIXTURE_PAGES[0]!;
    const mapped = mapPage(fixture);
    if (!mapped.ok) throw new Error("fixture should map");
    const row = await db()
      .prepare("SELECT * FROM tasks WHERE source_ref = ?")
      .bind(`notion:${fixture.id}`)
      .first<Record<string, unknown>>();
    const { id: _id, ...expected } = mapped.task;
    expect(row).toMatchObject(expected);
    expect(String(row?.id)).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    const ev = await db()
      .prepare("SELECT actor, action, changes FROM task_events WHERE task_id = ?")
      .bind(row?.id)
      .first<{ actor: string; action: string; changes: string }>();
    expect(ev?.actor).toBe("import");
    expect(ev?.action).toBe("create");
    expect(JSON.parse(ev?.changes ?? "{}").title).toEqual([null, expected.title]);
  });
});
