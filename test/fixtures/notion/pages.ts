/**
 * Fictional Notion pages in the public API shape (data source query results).
 * Nothing here is real task data.
 */

import type { NotionPage, NotionProperty } from "../../../scripts/lib/notion-map.ts";

function rich(text: string): Record<string, unknown>[] {
  if (text === "") return [];
  return [
    {
      type: "text",
      text: { content: text, link: null },
      annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" },
      plain_text: text,
      href: null,
    },
  ];
}

export const p = {
  title: (text: string): NotionProperty => ({ id: "title", type: "title", title: rich(text) }),
  /** Several rich_text segments, to check concatenation. */
  titleParts: (...parts: string[]): NotionProperty => ({ id: "title", type: "title", title: parts.flatMap(rich) }),
  richText: (...parts: string[]): NotionProperty => ({ id: "rt", type: "rich_text", rich_text: parts.flatMap(rich) }),
  select: (name: string | null): NotionProperty => ({
    id: "sel",
    type: "select",
    select: name === null ? null : { id: "opt", name, color: "default" },
  }),
  status: (name: string | null): NotionProperty => ({
    id: "st",
    type: "status",
    status: name === null ? null : { id: "opt", name, color: "default" },
  }),
  multiSelect: (...names: string[]): NotionProperty => ({
    id: "ms",
    type: "multi_select",
    multi_select: names.map((name) => ({ id: "opt", name, color: "default" })),
  }),
  date: (start: string | null, end: string | null = null, timeZone: string | null = null): NotionProperty => ({
    id: "dt",
    type: "date",
    date: start === null ? null : { start, end, time_zone: timeZone },
  }),
  checkbox: (v: boolean): NotionProperty => ({ id: "cb", type: "checkbox", checkbox: v }),
  uniqueId: (n: number | null): NotionProperty => ({ id: "uid", type: "unique_id", unique_id: { prefix: null, number: n } }),
  url: (u: string | null): NotionProperty => ({ id: "url", type: "url", url: u }),
  createdTime: (t: string): NotionProperty => ({ id: "ct", type: "created_time", created_time: t }),
  formula: (): NotionProperty => ({ id: "f", type: "formula", formula: { type: "boolean", boolean: false } }),
};

export function page(
  id: string,
  properties: Record<string, NotionProperty>,
  extra: Partial<Pick<NotionPage, "created_time" | "last_edited_time" | "archived" | "in_trash">> = {},
): NotionPage {
  const created = extra.created_time ?? "2026-11-02T15:04:00.000Z";
  return {
    object: "page",
    id,
    created_time: created,
    last_edited_time: extra.last_edited_time ?? "2026-11-20T18:30:00.000Z",
    created_by: { object: "user", id: "00000000-0000-4000-8000-000000000001" },
    last_edited_by: { object: "user", id: "00000000-0000-4000-8000-000000000001" },
    cover: null,
    icon: null,
    parent: { type: "data_source_id", data_source_id: "41bce82f-6ee7-81f9-ba9d-000b2f1f0be5" },
    archived: extra.archived ?? false,
    in_trash: extra.in_trash ?? false,
    url: `https://www.notion.so/fictional-${id.replace(/-/g, "")}`,
    public_url: null,
    properties: { "Added on": p.createdTime(created), Overdue: p.formula(), ...properties },
  };
}

/** Minimal valid page: a to-do with only a title and a Todo ID. */
export function minimal(id: string, seq: number | null, title = "Water the office plants"): NotionPage {
  return page(id, { Task: p.title(title), "Todo ID": p.uniqueId(seq) });
}

export const ID = {
  full: "1a2b3c4d-0001-4000-8000-00000000a001",
  event: "1a2b3c4d-0002-4000-8000-00000000a002",
  doneNoDate: "1a2b3c4d-0003-4000-8000-00000000a003",
  messy: "1a2b3c4d-0004-4000-8000-00000000a004",
  tracking: "1a2b3c4d-0005-4000-8000-00000000a005",
  badArea: "1a2b3c4d-0006-4000-8000-00000000a006",
  trashed: "1a2b3c4d-0007-4000-8000-00000000a007",
  bare: "1a2b3c4d-0008-4000-8000-00000000a008",
} as const;

/** One page per interesting case. Expected counts are asserted in test/import/plan.test.ts. */
export const FIXTURE_PAGES: NotionPage[] = [
  page(ID.full, {
    Task: p.titleParts("Renew the ", "library card"),
    "Todo ID": p.uniqueId(1),
    Kind: p.select("To do"),
    Status: p.status("In progress"),
    Area: p.select("Personal"),
    Account: p.select("Personal"),
    Priority: p.select("Medium"),
    "Due date": p.date("2026-12-04"),
    "Do date": p.date("2026-12-03T09:00:00.000-06:00"),
    "Completed on": p.date(null),
    "Waiting on": p.richText(""),
    "Needs attention": p.checkbox(true),
    Notes: p.richText("The branch said ", "bring a utility bill."),
    Source: p.multiSelect("Personal Gmail", "Old page", "Manual", "Personal Gmail"),
    "Added by": p.select("You"),
    Link: p.url("https://example.test/fictional"),
  }),
  page(ID.event, {
    Task: p.title("Dentist checkup"),
    "Todo ID": p.uniqueId(2),
    Kind: p.select("Event"),
    Status: p.status("Not started"),
    Area: p.select("Personal"),
    Account: p.select("Personal"),
    Priority: p.select("Low"),
    "Due date": p.date("2026-12-08T15:00:00.000Z", "2026-12-08T16:00:00.000Z"),
    Source: p.multiSelect("Calendar"),
    "Added by": p.select("Claude"),
    Link: p.url(null),
  }),
  page(
    ID.doneNoDate,
    {
      Task: p.title("Pay the water bill"),
      "Todo ID": p.uniqueId(3),
      Kind: p.select("Bill"),
      Status: p.status("Done"),
      Area: p.select("Bills"),
      Account: p.select("Personal"),
      Priority: p.select("High"),
      "Due date": p.date(null),
      "Completed on": p.date(null),
      Source: p.multiSelect("Personal Gmail"),
      "Added by": p.select("Claude"),
    },
    { last_edited_time: "2026-07-01T12:00:00.000Z" },
  ),
  page(ID.messy, {
    Task: p.title("Call the very nice person about order 1234567 today 🎉"),
    "Todo ID": p.uniqueId(4),
    Kind: p.select(null),
    Status: p.status("Done"),
    Area: p.select("Work"),
    Account: p.select("Work"),
    "Completed on": p.date("2026-11-30"),
    Notes: p.richText("See https://example.test/x and pay $12.34, ref 9876543."),
    Source: p.multiSelect("Work Gmail", "Claude task"),
    "Added by": p.select("Claude"),
  }),
  page(ID.tracking, {
    Task: p.title("Replacement badge"),
    "Todo ID": p.uniqueId(5),
    Kind: p.select("Tracking"),
    Status: p.status("Waiting"),
    Area: p.select("Work"),
    Account: p.select("Work"),
    "Due date": p.date("2026-12-10T09:00:00.000", "2026-12-11T09:00:00.000", "America/New_York"),
    "Waiting on": p.richText(""),
    Source: p.multiSelect(),
    "Added by": p.select("Claude"),
  }),
  page(ID.badArea, {
    Task: p.title("Plant the bulbs"),
    "Todo ID": p.uniqueId(6),
    Kind: p.select("To do"),
    Area: p.select("Gardening"),
  }),
  page(ID.trashed, { Task: p.title("Old thing"), "Todo ID": p.uniqueId(7) }, { in_trash: true }),
  page(ID.bare, {
    Task: p.title("Team lunch"),
    "Todo ID": p.uniqueId(null),
    Kind: p.select("Event"),
    "Due date": p.date("2026-12-12"),
  }),
];

/** Strings that would break naive SQL quoting. */
export const HOSTILE = [
  "O'Brien's",
  "''",
  "'; DROP TABLE tasks; --",
  "a;b;c",
  "line one\nline two\r\nline three",
  "-- not a comment",
  "/* not a comment */",
  "back\\slash \\' still fine",
  'double "quotes"',
  "naïve café ☕ 日本語 👩‍👩‍👧",
  "tab\there",
  "",
];
