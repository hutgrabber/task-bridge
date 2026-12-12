import { describe, expect, it } from "vitest";
import { planImport } from "../../scripts/lib/plan.ts";
import { TASK_COLUMNS, buildSqlFile, buildStatements, eventInsertSql, sqlValue, taskInsertSql } from "../../scripts/lib/sql.ts";
import { FIXTURE_PAGES, HOSTILE } from "../fixtures/notion/pages.ts";


describe("sqlValue", () => {
  it("NULL, integers unquoted", () => {
    expect(sqlValue(null)).toBe("NULL");
    expect(sqlValue(0)).toBe("0");
    expect(sqlValue(42)).toBe("42");
    expect(sqlValue(-7)).toBe("-7");
  });

  it("strings are single-quoted with quotes doubled", () => {
    expect(sqlValue("abc")).toBe("'abc'");
    expect(sqlValue("O'Brien's")).toBe("'O''Brien''s'");
    expect(sqlValue("''")).toBe("''''''");
    expect(sqlValue("'; DROP TABLE tasks; --")).toBe("'''; DROP TABLE tasks; --'");
    expect(sqlValue("")).toBe("''");
  });

  it("every hostile string round-trips: strip outer quotes, undouble, get the original", () => {
    for (const s of HOSTILE) {
      const lit = sqlValue(s);
      expect(lit.startsWith("'") && lit.endsWith("'")).toBe(true);
      const inner = lit.slice(1, -1);
      expect(inner.replace(/''/g, "")).not.toContain("'"); // no lone quote can end the literal
      expect(inner.replace(/''/g, "'")).toBe(s);
    }
  });

  it("rejects non-integers, NUL bytes and other types", () => {
    expect(() => sqlValue(1.5)).toThrow();
    expect(() => sqlValue(Number.NaN)).toThrow();
    expect(() => sqlValue(2 ** 60)).toThrow();
    expect(() => sqlValue("a\u0000b")).toThrow();
    expect(() => sqlValue(true as unknown as string)).toThrow();
    expect(() => sqlValue(undefined as unknown as string)).toThrow();
  });
});

describe("statements", () => {
  const plan = planImport(FIXTURE_PAGES, [], { now: new Date("2026-12-12T16:00:00Z") });
  const row = plan.inserts[0]!;

  it("task INSERT lists every column and is guarded by source_ref", () => {
    const sql = taskInsertSql(row.task);
    expect(sql.startsWith(`INSERT INTO tasks (${TASK_COLUMNS.join(", ")}) SELECT `)).toBe(true);
    expect(sql).toContain(`WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE source_ref = '${row.task.source_ref}');`);
    expect(sql).not.toContain("VALUES");
  });

  it("event INSERT only fires if the task with this id exists", () => {
    const sql = eventInsertSql(row);
    expect(sql).toContain(`WHERE EXISTS (SELECT 1 FROM tasks WHERE id = '${row.task.id}' AND source_ref = '${row.task.source_ref}');`);
    expect(sql).toContain("'import', 'create'");
  });

  it("two statements per row, file ends with newline", () => {
    expect(buildStatements(plan.inserts)).toHaveLength(plan.inserts.length * 2);
    expect(buildSqlFile(plan.inserts).endsWith(";\n")).toBe(true);
  });

  it("refuses a task without source_ref and a mismatched event", () => {
    expect(() => taskInsertSql({ ...row.task, source_ref: null })).toThrow();
    expect(() => buildStatements([{ task: row.task, event: { ...row.event, task_id: "OTHER" } }])).toThrow();
  });
});
