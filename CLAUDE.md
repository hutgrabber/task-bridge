# CLAUDE.md — tasks-bridge

This file is the complete brief for this repository. Read all of it before writing any code. It was written at the end of a long design conversation in the Claude app, so it records decisions that were already argued through. Do not re-open a decided point unless you find a concrete technical reason it cannot work; if you do, say so plainly and propose the smallest change.

**Version note:** an earlier draft of this file used Notion as the source of truth. That design is dead. Notion is being retired as Sparsh's to-do app. The source of truth is now a Cloudflare D1 (SQLite) database owned by this Worker. Notion appears in this file only for the one-time import (phase 3).

---

## 0. Who you are working with

- **Owner:** Sparsh ("hutgrabber" on GitHub). Security analyst with a penetration testing and system administration background. Fluent in Python, Bash, C/C++, PowerShell; learning Rust and Go.
- **How he wants to be worked with:**
  - Tell him the truth, not what he wants to hear. Lead with the biggest flaw or risk.
  - Short and direct. No compliments, no reassurance, no filler.
  - Plain language. Spell out terms instead of using acronyms in prose (code identifiers are fine).
  - Command-line first. GUI only as a fallback.
  - Editor: NeoVim only. Never suggest nano or any other terminal editor.
  - When he asks for output inside a code block, reproduce it verbatim.
- **Daily driver:** MacBook Pro 14-inch (M1 Max) for development. iPhone and iPad run Things3. Assume he does not own Things for Mac.
- **No spare computer or server.** Everything runs on free hosted tiers. Cloudflare Workers Free plus D1 free tier. No other vendors.

---

## 1. The problem we are solving

### 1.1 Background

- Until now Sparsh kept his to-dos in a Notion database called "Todos". A separate Claude scheduled job (outside this repo) filled it three times a day (7 AM, 12 PM, 6 PM Central) by reading his personal and work inboxes and calendars, following a rules page called "Todos entry rules" (carried over into section 6.3).
- He wants to look at and check off tasks in **Things3** on iPhone and iPad.
- Things3 has **no cloud interface anything can write to**, no webhooks, and no "item completed" trigger. Every write must happen on an Apple device.

### 1.2 Approaches already rejected (do not propose again)

| Rejected | Why |
|---|---|
| Apple Reminders as the target | No cloud interface; tags not settable from scripting interfaces; Sparsh chose Things |
| Mail to Things | Title and notes only: no dates, times, tags, areas, or alerts; no read-back so duplicates |
| A daily `things:///json` link he taps | Manual tap is too much friction; cannot know if he tapped |
| Todoist or any third-party connector | He does not want third-party connectors. A **self-built** connector on his own domain is acceptable and is part of this design |
| Self-hosted service on a homelab | No spare machine |
| Supabase or Firebase | Extra vendor, credential, and failure point for nothing D1 does not do natively |
| Notion as the store with the Worker in front | Superseded: Notion is being retired as the to-do app |
| AI calls inside the Worker | Mapping is deterministic; the Anthropic API is not free; adds failure modes |

### 1.3 The chosen design

```
  Claude (chat, Claude Duet, scheduled tasks)
        │  Model Context Protocol over HTTPS ("custom connector"),
        │  OAuth-protected, at https://tasks.hutlab.dev/mcp
        ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  Cloudflare Worker  (THIS REPO)   https://tasks.hutlab.dev    │
  │                                                              │
  │  /mcp            connector: tools to create, update, list,    │
  │                  complete, cancel tasks (for Claude)          │
  │  /v1/pull        GET  open tasks, pre-mapped for Things       │
  │  /v1/complete    POST completions from Things                 │
  │  /v1/health      GET  liveness, no content                    │
  │                                                              │
  │  D1 (SQLite): tasks, task_events, sync state, oauth state     │
  └──────────────────────────────────────────────────────────────┘
        ▲  HTTPS "Get Contents of URL", bearer token
        │
  iPhone Shortcuts (BUILT MANUALLY BY SPARSH, NOT BY CLAUDE)
  time-of-day automations, Run Immediately:
   1. find recently completed Things items → POST /v1/complete
   2. GET /v1/pull → create / update / complete Things to-dos
        │
        ▼
     Things3 app
```

**One Worker, two interfaces, both required. Never merge them, and never drop either:**

| Interface | Path | Caller | Why it must exist | Authentication |
|---|---|---|---|---|
| **Connector (Model Context Protocol server)** | `/mcp` (plus the OAuth discovery and sign-in routes it needs) | Claude Duet, Claude chat, Claude scheduled tasks | Claude Duet can only reach outside systems through connectors. A custom connector speaks the Model Context Protocol, so `/mcp` is the only way Claude can read and write tasks. | OAuth, GitHub sign-in, one allowlisted account (5.2) |
| **REST API** | `/v1/pull`, `/v1/complete`, `/v1/health` | iPhone Shortcuts ("Get Contents of URL") | Shortcuts can make plain HTTPS GET and POST requests with headers and JSON, but cannot speak the Model Context Protocol or complete an OAuth sign-in. | Static bearer token (5.1) |

Both interfaces call the same internal modules (`db/`, `domain/`, `mapping/`), so the rules, validation and audit log are identical whichever door a request comes through. Neither interface's credential works on the other: a bearer token sent to `/mcp` is rejected, and an OAuth token sent to `/v1/*` is rejected. Test both directions.

**Principles:**
1. **D1 is the single source of truth for tasks.** Things is a view plus a place to check things off.
2. **All logic lives in the Worker.** The Shortcut stays a dumb loop: every value it needs (title, notes, when, deadline, tags, area, identifiers, revision) arrives precomputed. The Shortcut never parses dates, decides priority, or maps categories.
3. **Writers go through the connector.** Claude (any surface) creates and edits tasks only through the connector's tools. The tools enforce the entry rules (section 6.3) with validation, not just instructions.
4. **The phone is stateless; the Worker is idempotent.** Missed runs heal on the next run.

---

## 2. Division of labor — READ THIS CAREFULLY

### 2.1 Claude builds (your job in this repo)

1. The Cloudflare Worker in TypeScript: routing, both authentication schemes, the connector (Model Context Protocol server), the REST endpoints for the Shortcut, the D1 schema and migrations, mapping logic, error format.
2. Unit and integration tests.
3. Wrangler configuration including the D1 binding and the custom domain `tasks.hutlab.dev`.
4. GitHub Actions: test on pull request, deploy on push to `main` (including D1 migrations), daily health check, nightly backup export.
5. The one-time Notion import script (phase 3).
6. Documentation:
   - `README.md` — what this is, deploy, rotate tokens, restore from backup.
   - `docs/SETUP.md` — manual one-time setup checklist, in order (section 2.2).
   - `docs/SHORTCUTS.md` — **exact step-by-step instructions for Sparsh to build the Shortcuts by hand**, every action and field, matching the real response format.
   - `docs/API.md` — REST endpoints with full examples.
   - `docs/CONNECTOR.md` — connector tools, their inputs and outputs, how to add the connector in Claude, how authorization works.
   - `docs/UPDATER.md` — the new prompt for the scheduled Claude job that used to write Notion, rewritten to use the connector (section 9). Sparsh or Claude in chat installs it; this repo only provides the text.
7. `scripts/smoke.sh` — exercises the deployed REST endpoints with `curl` and `jq`, token from the environment, prints counts only.

### 2.2 Sparsh does manually (never attempt these; write instructions instead)

- **Building the Shortcuts and the time-of-day automations on his iPhone.** Claude cannot do this and must not pretend to.
- Creating the areas and tags in Things3 (section 7.1).
- Creating the GitHub OAuth app used for connector sign-in (section 5.2) and entering its client secret.
- Creating the Cloudflare API token for deployments and adding it as a GitHub Actions secret.
- Entering every secret value. Claude may run `wrangler secret put NAME` so the prompt appears, but **Sparsh types the value**. Never ask him to paste a secret into the chat. Never write a secret into any file, commit, log, fixture, or command line argument.
- Adding the custom connector in Claude's settings and approving its sign-in.
- Providing a Notion integration token for the one-time import (phase 3), entered as a local environment variable, not committed.
- Deciding when Notion Todos is retired (archived, made read-only, or deleted). This repo never deletes or edits Notion data.

### 2.3 Hard limits

- No AI service calls in the Worker.
- **No unauthenticated access to task data or writes.** The connector must not be "authless". The REST endpoints require the bearer token.
- Do not touch the apex `hutlab.dev` or its existing DNS records (the blog is on GitHub Pages there). Only the `tasks` subdomain belongs to this project. `hutgrabber.com` is out of scope.
- Do not log task titles, notes, or any task content. Logs may contain counts, task identifiers, durations, error codes. Task content includes medical appointments, money, and other people's names.
- No paid Cloudflare features. No other vendors besides GitHub (for code, CI, and OAuth sign-in).
- Never hard-delete tasks through any interface. Cancel or complete only. (Section 4.3 covers retention.)
- Calendar rule inherited from Sparsh: his **CrowdStrike calendar is private and must never be read by any AI agent**. This repo never reads calendars, but `docs/UPDATER.md` must state this rule explicitly for the updater job.

---

## 3. Repository layout (target)

```
tasks-bridge/
├── CLAUDE.md
├── README.md
├── package.json
├── tsconfig.json
├── wrangler.toml                  (or wrangler.jsonc; pick one)
├── vitest.config.ts
├── migrations/                    D1 SQL migrations, numbered
│   └── 0001_init.sql
├── src/
│   ├── index.ts                   router: /mcp, /v1/*, oauth routes
│   ├── config.ts                  typed env, constants, tunables
│   ├── time.ts                    America/Chicago helpers; injectable clock
│   ├── errors.ts
│   ├── auth/
│   │   ├── bearer.ts              REST bearer token, constant-time compare
│   │   └── oauth.ts               connector authorization (section 5.2)
│   ├── db/
│   │   ├── schema.ts              row types matching migrations
│   │   ├── tasks.ts               queries: create, update, list, complete, cancel
│   │   └── events.ts              audit log writes
│   ├── domain/
│   │   ├── validate.ts            entry rules enforced as validation (6.3)
│   │   └── priority.ts            priority computation rules
│   ├── mapping/                   task → Things payload
│   │   ├── include.ts
│   │   ├── when.ts
│   │   ├── tags.ts
│   │   ├── area.ts
│   │   ├── notes.ts
│   │   └── rev.ts
│   ├── mcp/
│   │   ├── server.ts              Model Context Protocol server wiring
│   │   ├── tools.ts               tool definitions and handlers
│   │   └── instructions.ts        server instructions text (the entry rules)
│   └── rest/
│       ├── pull.ts
│       ├── complete.ts
│       └── health.ts
├── scripts/
│   ├── smoke.sh
│   └── import-notion.ts           one-time import (phase 3)
├── test/
│   ├── fixtures/                  fictional data only
│   └── *.test.ts
├── docs/
│   ├── API.md
│   ├── CONNECTOR.md
│   ├── SETUP.md
│   ├── SHORTCUTS.md
│   └── UPDATER.md
└── .github/workflows/
    ├── ci.yml
    ├── deploy.yml
    ├── health.yml
    └── backup.yml
```

TypeScript strict mode. Cloudflare Workers modules syntax. Vitest, ideally with Cloudflare's Workers test pool so tests run in the real runtime with a local D1. Minimal dependencies; prefer platform features (`fetch`, `crypto.subtle`, `Intl.DateTimeFormat`). Expected dependencies, each to be justified: the official Model Context Protocol TypeScript software development kit, Cloudflare's agents/MCP helpers if they simplify the remote server, and Cloudflare's OAuth provider library for Workers. Verify current package names and APIs against their docs before using them.

---

## 4. Data model (D1 / SQLite)

### 4.1 `tasks`

```sql
CREATE TABLE tasks (
  id              TEXT PRIMARY KEY,            -- ULID (sortable, 26 chars)
  seq             INTEGER NOT NULL UNIQUE,     -- human-readable number, like the old "Todo ID"
  title           TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('todo','event','bill','tracking')),
  status          TEXT NOT NULL CHECK (status IN ('not_started','in_progress','waiting','done','canceled'))
                  DEFAULT 'not_started',
  area            TEXT CHECK (area IN ('work','mentoring','bills','home','shopping','travel','blog','learning','personal')),
  account         TEXT NOT NULL CHECK (account IN ('personal','work')) DEFAULT 'personal',
  priority        TEXT CHECK (priority IN ('high','medium','low')),
  due_at          TEXT,          -- ISO 8601 with offset, or NULL
  due_has_time    INTEGER NOT NULL DEFAULT 0,  -- 0 = date-only
  do_at           TEXT,          -- planned work time; ISO 8601 or NULL
  do_has_time     INTEGER NOT NULL DEFAULT 0,
  event_end_at    TEXT,          -- events only
  waiting_on      TEXT,          -- tracking/waiting only
  needs_attention INTEGER NOT NULL DEFAULT 0,
  notes           TEXT NOT NULL DEFAULT '',
  source          TEXT NOT NULL DEFAULT '[]',  -- JSON array of: calendar, personal_gmail, work_gmail, claude_task, notion_import, manual, things
  source_ref      TEXT,          -- dedupe key from the source (e.g. calendar event id, mail thread id); see 6.4
  added_by        TEXT NOT NULL CHECK (added_by IN ('sparsh','claude')),
  user_locked     INTEGER NOT NULL DEFAULT 0,  -- 1 = Sparsh edited it by hand; Claude may not rewrite (6.3)
  completed_at    TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1   -- optimistic concurrency, bumped on every write
);
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_tasks_due ON tasks(due_at);
CREATE UNIQUE INDEX idx_tasks_source_ref ON tasks(source_ref) WHERE source_ref IS NOT NULL;
```

### 4.2 `task_events` (append-only audit log)

```sql
CREATE TABLE task_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,      -- 'connector:<client>', 'shortcut', 'import', 'system'
  action     TEXT NOT NULL,      -- 'create','update','complete','cancel','reopen'
  changes    TEXT NOT NULL       -- JSON: {field: [old, new], ...}
);
CREATE INDEX idx_events_task ON task_events(task_id);
```

Every write to `tasks` writes one `task_events` row in the same batch (`db.batch`). This is how Sparsh answers "who changed this and when" without Notion's history.

### 4.3 Retention and backups

- No hard deletes. `canceled` and `done` rows stay forever (the volume is tiny).
- D1 offers point-in-time restore on its own; verify the free-tier window before relying on it and document it in `README.md`.
- `backup.yml` runs nightly: `wrangler d1 export` to a SQL file, encrypt it with `age` using a public key stored as a repository variable (Sparsh holds the private key), and store it as a workflow artifact with a 30-day retention. **Do not commit plaintext exports to the repository.** If Sparsh prefers a different backup target, ask.

### 4.4 Migrations

Numbered SQL files in `migrations/`, applied with `wrangler d1 migrations apply` in `deploy.yml` before `wrangler deploy`. Never edit an applied migration; add a new one.

---

## 5. Authentication

### 5.1 REST endpoints (Shortcut)

- `Authorization: Bearer <BRIDGE_TOKEN>` on `/v1/pull` and `/v1/complete`.
- Constant-time compare: hash both values with SHA-256 via `crypto.subtle`, compare digests without early exit.
- Failure → 401 `{"ok": false, "error": "unauthorized"}`. Do not reveal which part failed.
- `/v1/health` is unauthenticated and returns no task content.

### 5.2 Connector (`/mcp`)

Claude's custom connectors authorize with OAuth (verify current requirements in Claude's documentation before building: supported auth types, required discovery endpoints, dynamic client registration). Design:

- Use Cloudflare's OAuth provider library for Workers to make the Worker an OAuth authorization server for `/mcp`.
- Delegate the actual sign-in to **GitHub OAuth** (Sparsh creates a GitHub OAuth app; client identifier and secret are Worker secrets).
- **Allowlist exactly one GitHub account:** the numeric GitHub user id for `hutgrabber` (store as `ALLOWED_GITHUB_USER_ID`; use the numeric id, not the username, because usernames can change). Any other account is rejected after GitHub sign-in.
- Store OAuth grants and tokens in D1 (or whatever storage the provider library requires; if it requires Workers KV, KV is also free; justify the choice).
- Token lifetimes: short access tokens, refresh tokens allowed. Document how to revoke all grants (one command or one endpoint).
- If Claude's connector flow turns out to support a static bearer header for custom connectors, still prefer OAuth: it avoids a long-lived secret inside Claude's settings. Report what you found.

### 5.3 Secrets and variables

| Name | Kind | Purpose |
|---|---|---|
| `BRIDGE_TOKEN` | Worker secret | Shortcut bearer token. `openssl rand -base64 48`. |
| `GITHUB_CLIENT_ID` | Worker secret | Connector sign-in |
| `GITHUB_CLIENT_SECRET` | Worker secret | Connector sign-in |
| `ALLOWED_GITHUB_USER_ID` | Worker variable | The only account allowed through |
| `COOKIE_ENCRYPTION_KEY` | Worker secret | If the OAuth flow needs signed or encrypted state |
| `TIMEZONE` | Worker variable | `America/Chicago` |
| `CLOUDFLARE_API_TOKEN` | GitHub Actions secret | Deploy and D1 export |
| `CLOUDFLARE_ACCOUNT_ID` | GitHub Actions secret or variable | |
| `BACKUP_AGE_RECIPIENT` | GitHub Actions variable | Public key for encrypting backups |
| `NOTION_TOKEN` | Local environment only | One-time import; never stored in the Worker or the repo |

`README.md` documents rotation for each: generate → `wrangler secret put` → update the consumer (Shortcut header, GitHub app) → `scripts/smoke.sh`.

---

## 6. The connector (Model Context Protocol server)

### 6.1 Tools

Every tool validates input strictly and returns structured results. Tool descriptions must be precise, because Claude reads them to decide how to call. All date-times are ISO 8601 with offset; date-only values are `YYYY-MM-DD`. All times are interpreted in `America/Chicago` unless an offset is given.

| Tool | Purpose | Notes |
|---|---|---|
| `list_tasks` | Filter by status (default: open = not_started, in_progress, waiting), kind, area, due before/after, needs_attention, text search in title | Returns id, seq, title, kind, status, area, priority, due, do, waiting_on, needs_attention, version. Paginated (cursor), max 100 per page. |
| `get_task` | Full task by id or seq | Includes the last 10 `task_events`. |
| `find_task_by_source` | Lookup by `source_ref` | For deduplication before creating (6.4). |
| `create_task` | Create one task | Enforces rules in 6.3. If `source_ref` already exists, returns the existing task with `duplicate: true` instead of creating. |
| `update_task` | Change fields | Requires `expected_version`; rejects with `version_conflict` if stale. Rejects if `user_locked` and the caller is Claude, unless the only change is setting `needs_attention` or appending to notes (6.3). |
| `append_note` | Add one line to notes with a date prefix | Allowed on user-locked tasks. |
| `complete_task` | Mark done with `completed_at` | Idempotent. |
| `cancel_task` | Mark canceled with a reason appended to notes | Idempotent. |
| `reopen_task` | Set status back to not_started | **Only allowed when the caller states Sparsh explicitly asked**; requires a `reason`. Claude must never reopen on its own (6.3). |

No delete tool. No bulk-write tool in version 1.

### 6.2 Server instructions

`src/mcp/instructions.ts` exports the instructions text the server sends to Claude. It carries the entry rules (6.3) in short, imperative sentences. Keep it under about 600 words. Validation is the enforcement; instructions are guidance.

### 6.3 Entry rules (carried over from the Notion "Todos entry rules" page; enforce what can be enforced)

**Kinds**
- `todo`: something Sparsh must do himself.
- `event`: a timed calendar event with a start and end. Never all-day. Requires `due_at` with time and `event_end_at`. (Validated.)
- `bill`: a payment Sparsh makes himself, with a due date from a statement. Autopays and renewals that are only all-day calendar entries are left out. Requires `due_at`. (Validated.)
- `tracking`: something he is waiting on from someone else. Status must be `waiting` and `waiting_on` must be set. (Validated.)

**Titles** (validate what is mechanical)
- 8 words or fewer. (Validated: reject over 8 words.)
- Start with a verb for to-dos and bills: Pay, Reply, Book, Send, Renew, Check, Cancel, and similar. (Guidance.)
- Events use the calendar's own name, cleaned up. Tracking titles name the thing, not the action. (Guidance.)
- No acronyms, no ticket or order numbers, no emoji. (Validated for emoji and long digit runs of 6 or more; guidance for acronyms.)

**Notes**
- One or two plain sentences: what it is and the one fact that matters next. Say who said what and when.
- Never: links, addresses, phone numbers, account, card, order or confirmation numbers, codes, or amounts owed. (Validated: reject URLs, digit runs of 6 or more, and currency amounts like `$12.34`. Return a clear error naming the rule.)
- When something changes, rewrite to the current state; do not stack updates. Exception: on user-locked tasks Claude may only append.

**Dates**
- `due_at` is the real deadline from the source, never guessed. No deadline in the source means NULL.
- `do_at` is when Sparsh plans to work on it. Only Sparsh sets it, or Claude when he asks.
- Times in Central.

**Priority** (Claude sets it; validation only checks the value)
- high: due within 48 hours, money at stake (a late fee or charge), or someone blocked on him.
- medium: due this week, or a reply someone is waiting for.
- low: no deadline, or nice to do. Events are low unless something needs him.

**Status**
- `waiting` requires `waiting_on`. `done` requires `completed_at`. Events become done after they pass; canceled events become `canceled` with a note.

**Area, account, source**
- Area: pick the one that fits best; leave NULL if two fit equally.
- Account: work for anything from the work inbox or work calendar; personal otherwise.
- Source: where it came from.

**Needs attention**
- Set when due within 48 hours, overdue, or something in the source changed that Sparsh should look at.

**Sparsh's tasks are his** (enforced via `user_locked`)
- Any task Sparsh created or edited by hand (`added_by = 'sparsh'`, or any write whose actor is the Shortcut or a manual path) gets `user_locked = 1`.
- Claude never deletes (impossible anyway), reopens, renames, or rewrites a user-locked task. If Claude thinks one is out of date, it sets `needs_attention` and appends a note line.

**One task per thing**
- Before creating, check for an existing task for the same event, bill, or sender (`find_task_by_source`, then `list_tasks` text search). Update instead of duplicating. A recurring bill gets a new task each cycle, with the month in the notes and a `source_ref` that includes the cycle.

**What gets added and what does not** (guidance for the updater; section 9)
- Added: bills he pays himself with a due date, replies someone is waiting on from him, deadlines, forms, trip check-ins, timed calendar events for the next 2 weeks, open tasks from Claude Duet, things he is waiting on.
- Left out: all-day calendar events (unless he names one), promotions, newsletters, receipts that need nothing, shipping notices, routine account notices, anything already handled in his sent mail.

### 6.4 Deduplication key

`source_ref` is a stable string the writer derives from the source: `cal:<calendar event id>`, `gmail:<thread id>`, `duet:<task id>`, `notion:<page id>` (import), `bill:<issuer>:<YYYY-MM>`. Unique when present. `create_task` with an existing `source_ref` returns the existing task (`duplicate: true`) and changes nothing.

---

## 7. The Things side

### 7.1 What Sparsh creates by hand in Things (put in `docs/SETUP.md`)

- **Areas:** `Work`, `Mentoring`, `Bills`, `Home`, `Shopping`, `Travel`, `Blog`, `Learning`, `Personal`. Exact titles.
- **Tags:** `!`, `!!`, `Urgent`, `Waiting`, `Bridge`.
  - `Bridge` marks every item this system creates, so the Shortcut can scope its searches.
  - Confirm `!` and `!!` work as tag titles; if not, fall back to `P1` / `P2` everywhere.

### 7.2 Things facts (from Cultured Code's documentation)

- To-dos support: title, notes (up to 10,000 characters), `when`, `deadline`, tags, checklist items, list or area, completed, canceled.
- `when` accepts `today`, `tomorrow`, `evening`, `anytime`, `someday`, `yyyy-mm-dd`, or `yyyy-mm-dd@HH:MM`. **A date-time adds a reminder (alert).** This is the only way to get an alert.
- Tags and areas that do not already exist are silently not applied.
- No priority field, no urgent flag. Expressed with tags.
- URL scheme limit: 250 items per 10 seconds. Creating needs no token; updating via URL scheme needs the Things authorization token.

### 7.3 Things' Shortcuts actions (VERIFY on device in phase 6)

Expected: **Add To-Do**, **Find Items**, **Edit Items**, getting item details. Unverified: whether Find Items filters by notes text and by completion date; whether Edit Items can complete items and change when, deadline, tags, area. `docs/SHORTCUTS.md` must include a verification checklist and fallbacks.

### 7.4 Linking a Things to-do to its task

Every Things to-do created by this system ends its notes with exactly:

```
—
tb:<task id>
rev:<revision hash>
```

- `tb:` (tasks-bridge) is the join key. Regular expression for the Shortcut: `tb:([0-9A-HJKMNP-TV-Z]{26})` (ULID alphabet).
- `rev:` detects that the task changed since the Things item was last written.
- Keep the format stable. If it must change, version it (`tb2:`) and support both during migration.

---

## 8. Mapping and REST endpoints

### 8.1 Which tasks go to Things (`include.ts`)

`items`: status in (`not_started`, `in_progress`, `waiting`) and kind in (`todo`, `bill`, `tracking`). `event` excluded by default (`INCLUDE_EVENTS=false`; open decision 13.2).

`closed`: tasks with status `done` or `canceled` whose `completed_at` (or `updated_at` for canceled) is within `CLOSED_LOOKBACK_DAYS` (default 14). The Shortcut completes or cancels the matching Things items.

### 8.2 Area (`area.ts`)

Task `area` maps to the Things area with the capitalized name. NULL area: if account is `work`, use `Work`; otherwise `null`.

### 8.3 Tags (`tags.ts`)

Sparsh wants a scale different from the stored priority: mostly low or medium, no tag for everything else, and a separate urgent marker.

| Condition (in order) | Tags |
|---|---|
| Always | `Bridge` |
| kind `tracking` or status `waiting` | `Waiting` only (no priority tag) |
| Urgent: priority `high` and effective due moment within `URGENT_WINDOW_HOURS` (24) of now, or overdue with `needs_attention` | `Urgent`, `!!` |
| priority `high` | `!!` |
| priority `medium` | `!` |
| priority `low` or NULL | none |

Urgent rule is a proposal (open decision 13.4); keep it in one function.

### 8.4 When, deadline, reminder (`when.ts`)

- **deadline** = Central calendar date of `due_at`, or NULL.
- **when**, first match wins:
  1. kind `tracking` or status `waiting` → `anytime`, no reminder.
  2. `do_at` set → that moment (`yyyy-mm-dd@HH:MM` if it has a time; else the default time rule).
  3. kind `bill` with `due_at` → `BILL_LEAD_DAYS` (2) days before due, at the default time for that day.
  4. `due_at` with time → that moment.
  5. `due_at` date-only → default time rule on that date.
  6. nothing → `anytime`, no reminder.
- **Default time rule** (proposal, open decision 13.5): Monday and Friday (work from home) `09:00`; Tuesday to Thursday (office days) `12:00`; weekends `10:00`.
- **Overdue:** if `when`'s moment is in the past, use today at the next full hour, not before 07:00 and not after 21:00 (after 21:00 → tomorrow at the default time). Never emit a past reminder.
- **Events** (if included): event start minus `EVENT_LEAD_MINUTES` (30).
- Return `when` (machine value) and `when_label` (for example `Fri Dec 4, 7:00 AM`).

Daylight saving time: use `Intl.DateTimeFormat` with `America/Chicago`. Test the March and November transition days.

### 8.5 Notes for Things (`notes.ts`)

```
<task notes, capped at 2,000 characters>
<"Waiting on: <name>" for tracking/waiting>
—
tb:<id>
rev:<rev>
```

Plain text. Strip URLs from the notes part.

### 8.6 Revision hash (`rev.ts`)

First 12 hex characters of SHA-256 over canonical JSON of: title, notes part, when (before the overdue adjustment), deadline, sorted tags (excluding `Urgent`, which is time-dependent), area, status. Must not change between runs unless the task changed.

### 8.7 `GET /v1/pull`

```json
{
  "ok": true,
  "generated_at": "2026-12-02T07:31:04-06:00",
  "items": [
    {
      "id": "01JF3Z8K6W2Q9N4R7T1V5X8Y0B",
      "seq": 50,
      "rev": "a3f9c21b7d04",
      "title": "Refer a mentee to an open role",
      "notes": "They sent their resume and you sent the roles list.\n—\ntb:01JF3Z8K6W2Q9N4R7T1V5X8Y0B\nrev:a3f9c21b7d04",
      "when": "2026-12-02@12:00",
      "when_label": "Wed Dec 2, 12:00 PM",
      "deadline": null,
      "tags": ["Bridge", "!"],
      "area": "Mentoring",
      "kind": "todo"
    }
  ],
  "closed": [
    { "id": "01JF2A1B3C4D5E6F7G8H9J0K1M", "status": "done", "completed_at": "2026-12-01" }
  ],
  "counts": { "items": 1, "closed": 1 }
}
```

Shortcut behavior (Sparsh builds; Claude documents):
1. For each `items[]`: find a Things item whose notes contain `tb:<id>`.
   - None → Add To-Do with every field.
   - Found, same `rev` → nothing.
   - Found, different `rev`, still open → Edit Items with every field (fallback if unsupported: add `Changed: <title>` and leave the old one).
   - Found but completed in Things → nothing (the completion flows up via `/v1/complete`).
2. For each `closed[]`: find the open Things item with `tb:<id>`; complete or cancel it.

Order within one run: **POST `/v1/complete` first, then GET `/v1/pull`.**

Respond in under 3 seconds for up to 500 open tasks.

### 8.8 `POST /v1/complete`

Request:

```json
{
  "items": [
    { "id": "01JF3Z8K6W2Q9N4R7T1V5X8Y0B", "completed_at": "2026-12-02T09:14:00-06:00", "canceled": false }
  ]
}
```

Per item: look up by id; if missing → `not_found`; if already `done`/`canceled` → `already_closed` (no write); else set `done` (or `canceled`, appending `Canceled in Things on <Mon D>.` to notes) with `completed_at`, set `user_locked = 1` (Sparsh acted), write a `task_events` row with actor `shortcut`. Max 100 items; never reopen; one bad item does not fail the batch.

The phone sends everything completed in Things in the last 7 days on every run; idempotency makes that safe and self-healing.

Response:

```json
{
  "ok": true,
  "results": [ { "id": "01JF3Z8K6W2Q9N4R7T1V5X8Y0B", "result": "completed" } ],
  "counts": { "completed": 1, "canceled": 0, "already_closed": 0, "not_found": 0, "error": 0 }
}
```

### 8.9 `GET /v1/health`

Unauthenticated: `{"ok": true, "version": "<git sha>", "db": "reachable"}`. A `SELECT 1` against D1. No content.

### 8.10 Errors

Shape: `{"ok": false, "error": "<code>", "detail": "<safe message>"}`. Never include task content or secrets in `detail`.

| Code | HTTP |
|---|---|
| `unauthorized` | 401 |
| `forbidden` | 403 (connector caller not allowlisted) |
| `not_found` | 404 |
| `method_not_allowed` | 405 |
| `bad_request` | 400 |
| `validation_failed` | 422 (entry rule broken; `detail` names the rule) |
| `version_conflict` | 409 |
| `locked_by_user` | 409 |
| `too_many_items` | 400 |
| `rate_limited` | 429 |
| `internal` | 500 |

Shortcuts reads status codes poorly, so every body carries `ok`.

### 8.11 Rate limiting

Free plan only: a Cloudflare dashboard rate limiting rule on `/v1/*` and `/mcp` (Sparsh configures; document in `docs/SETUP.md`), plus request body cap of 64 KB.

---

## 9. Replacing the Notion updater (`docs/UPDATER.md`)

The scheduled Claude job that filled Notion at 7 AM, 12 PM, and 6 PM Central must be rewritten to use this connector. This repo provides the new prompt text; it does not install it. The prompt must:

1. Use the `tasks-bridge` connector tools for all reads and writes. Never use Notion for to-dos.
2. Read both inboxes and his personal calendars, apply section 6.3, and deduplicate with `source_ref` (6.4).
3. **Never read, query, or connect to the CrowdStrike calendar.** It is private and deliberately kept away from all AI agents.
4. Respect `user_locked`: append notes and set `needs_attention` only.
5. Mark passed events done, canceled events canceled, and autopaid bills done with a note.
6. Write nothing to logs or summaries beyond counts.

---

## 10. Testing

- Every mapping branch in section 8 with an injected clock; daylight saving time days; overdue windows.
- Revision hash stability across runs; changes when relevant fields change.
- Entry rule validation: over-8-word title, emoji, URL in notes, 6+ digit run, currency amount, tracking without waiting_on, event without times, bill without due.
- Concurrency: stale `expected_version` → `version_conflict`.
- `user_locked`: Claude rewrite rejected, append allowed, needs_attention allowed.
- Deduplication on `source_ref`.
- Connector authorization: allowlisted GitHub user passes; any other user rejected; missing token rejected.
- `/v1/complete`: idempotency, canceled append, mixed batch, over 100 items, malformed JSON, bad token.
- Audit log: one `task_events` row per write, in the same batch.
- Fixtures are fictional. Never paste real tasks.

---

## 11. Deployment and operations

- Workers Free + D1 free tier. Verify current free limits (rows read/written per day, storage) and record them in `README.md`; Sparsh's volume is tiny but the Shortcut polls four times a day.
- Custom domain `tasks.hutlab.dev` via Wrangler. No other DNS changes.
- `ci.yml`: install, lint, typecheck, test on pull requests.
- `deploy.yml` on push to `main`: test → `wrangler d1 migrations apply --remote` → `wrangler deploy`.
- `health.yml`: daily at a jittered minute; on failure open or update an issue `tasks-bridge health check failing` using the built-in workflow token.
- `backup.yml`: nightly encrypted export (4.3).
- Pin GitHub Actions by full commit hash.

---

## 12. Build order (phases)

1. **Skeleton.** Wrangler project, TypeScript strict, router, bearer auth, health, error format, D1 binding, `0001_init.sql`, CI. Deployable; `smoke.sh` passes health.
2. **Domain core.** `db/`, `domain/validate.ts`, audit log, concurrency, `user_locked`. Full tests.
3. **Notion import (one-time).** `scripts/import-notion.ts`, run locally with `NOTION_TOKEN` from the environment. Reads the Notion Todos data source (collection id `41bce82f-6ee7-81f9-ba9d-000b2f1f0be5`; verify against Notion's public API), maps each row (Kind, Status, Area, Account, Priority, Due date, Do date, Completed on, Waiting on, Needs attention, Notes, Source, Added by) to the new schema, sets `source_ref = notion:<page id>`, `source` includes `notion_import`, preserves `completed_at`, writes `task_events` with actor `import`. Dry-run mode by default that prints counts only; `--apply` to write. Idempotent via `source_ref`. Never writes to Notion.
4. **REST for the Shortcut.** Mapping, `/v1/pull`, `/v1/complete`, `docs/API.md`.
5. **Connector.** OAuth with GitHub sign-in and allowlist, Model Context Protocol server, tools, instructions, `docs/CONNECTOR.md`. Verify against Claude's current custom connector documentation; report anything that differs from this file.
6. **Manual half docs.** `docs/SETUP.md`, `docs/SHORTCUTS.md` (with on-device verification checklist), `docs/UPDATER.md`. Sparsh builds the Shortcut and fills in the checklist; adjust the Worker to what the device supports.
7. **Operations.** Deploy workflow, custom domain, health check, backups, `README.md` with rotation and restore.

At the end of each phase: run tests, summarize in two or three sentences, list what Sparsh must do by hand next. Do not start the next phase if tests fail.

---

## 13. Open decisions (ask Sparsh; do not silently decide)

| # | Decision | Current default |
|---|---|---|
| 1 | Automation run times on the iPhone | Proposal: 7:30 AM, 12:30 PM, 6:30 PM (after the updater), plus 9 PM. He originally asked for 6 AM, 10 AM, 2 PM, 8 PM. |
| 2 | Include events in Things | No |
| 3 | Reverse direction (closed tasks complete in Things) | Yes, via `closed[]` |
| 4 | Urgent rule | High and due within 24 hours, or overdue with needs_attention |
| 5 | Default times for date-only items | 09:00 Mon/Fri, 12:00 Tue–Thu, 10:00 weekends |
| 6 | Bill reminder lead time | 2 days |
| 7 | Priority tag titles | `!`, `!!` (fallback `P1`, `P2`) |
| 8 | Tasks Sparsh adds by hand in Things | Not synced in version 1 (no `tb:` marker → ignored). Later option: `POST /v1/ingest` to create tasks from unmarked Things items tagged `Bridge` |
| 9 | Edits Sparsh makes in Things (date moves, renames) | Not synced in version 1; overwritten if the task later changes |
| 10 | When to retire Notion Todos | After import verified and two weeks of parallel running; Sparsh decides archive vs read-only |
| 11 | Backup target | Encrypted workflow artifact, 30 days |

---

## 14. Known risks (say these out loud when relevant)

1. **Things is now the only interface Sparsh sees, but only completions flow back.** Adding or editing a task in Things does not reach D1 in version 1. Until `/v1/ingest` and edit sync exist, he adds or changes tasks by asking Claude (connector) and only checks things off in Things. This is the biggest usability gap. Document it in `README.md`.
2. **The connector is a write path to his task list from any Claude surface.** OAuth with a one-account allowlist, validation, `user_locked`, the audit log, and no delete tool are the controls. Do not weaken any of them.
3. **Shortcuts reliability.** Automations need the phone on; some Things actions may need it unlocked; background time is limited. Keep the Shortcut simple and responses small.
4. **Unverified Things Shortcuts capabilities** (7.3). Phase 6 exists to find out.
5. **Deleting in Things sends no signal**, so the next pull recreates the to-do. Document: complete or cancel, never delete.
6. **Single point of failure.** If the Worker or D1 is down, Claude cannot write and the phone cannot sync. Health check plus backups are the mitigation. Things keeps working offline with what it already has.
7. **Losing Notion's views and history.** The audit log replaces history; `list_tasks` replaces views. If Sparsh misses a browsable view, a read-only HTML page behind the same GitHub sign-in is a later option, not version 1.
