# tasks-bridge

A Cloudflare Worker that holds Sparsh's tasks in a D1 (SQLite) database and exposes them two
ways: a REST API that an iPhone Shortcut uses to sync the Things3 app, and a Model Context
Protocol connector (OAuth sign-in through GitHub, one allowed account) that Claude uses to read
and write tasks. D1 is the single source of truth; Things is a view plus a place to check things
off. All logic lives in the Worker; the Shortcut only copies precomputed values. Full brief:
[CLAUDE.md](CLAUDE.md). Build decisions and deviations: [docs/DECISIONS.md](docs/DECISIONS.md).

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
  │  D1 (SQLite): tasks, task_events, sync state                  │
  │  Workers KV: OAuth grants and tokens (decision D10)           │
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

## Known risks

1. **Only completions flow back from Things.** Adding a to-do in Things, or changing its title,
   date or tags there, never reaches the database in version 1, and a later change to the task
   overwrites your edit. Add and change tasks by asking Claude; only check things off in Things.
   This is the biggest usability gap.
2. **Deleting in Things recreates the item.** Deleting sends no signal, so the next pull adds the
   to-do again. Complete or cancel instead.
3. **The 7-day completion window.** The Shortcut sends only items completed in Things in the last
   7 days. A completion older than that (phone off, automations not running) is never sent and
   the task stays open on the server. Run the Shortcut by hand after time away, and ask Claude to
   complete anything older.
4. **Single point of failure.** If the Worker or D1 is down, Claude cannot write and the phone
   cannot sync. Things keeps working offline with what it has. Mitigations: the daily health
   check (opens a GitHub issue), nightly encrypted backups, D1 point-in-time restore.
5. **The connector is a write path to your task list from any Claude surface.** Controls: OAuth
   with a one-account allowlist, entry-rule validation, `user_locked`, the audit log
   (`task_events`), and no delete tool. Claude can set `requested_by_sparsh` without being asked
   (decision D3); every use is recorded in the audit log with its reason.
6. **Shortcuts reliability.** Automations need the phone on; some Things actions may need it
   unlocked; background time is limited.
7. **Unverified Things Shortcuts capabilities.** Whether Find Items filters by notes and
   completion date, and whether Edit Items can complete items and change dates, tags and areas,
   is not confirmed. The checklist in [docs/SHORTCUTS.md](docs/SHORTCUTS.md) finds out.
8. **Notion's views and history are gone.** The audit log replaces history; `list_tasks`
   replaces views.
9. **Connector sign-in can be blocked for a day.** Client registration is unauthenticated and
   costs a KV write; the KV free tier allows about 1,000 writes a day. The rate limiting rule
   limits this. It affects availability, not access.

## Quick start

Follow [docs/SETUP.md](docs/SETUP.md) in order. Then [docs/SHORTCUTS.md](docs/SHORTCUTS.md) and
[docs/UPDATER.md](docs/UPDATER.md).

## Documentation

| File | What |
|---|---|
| [docs/SETUP.md](docs/SETUP.md) | One-time manual setup checklist |
| [docs/SHORTCUTS.md](docs/SHORTCUTS.md) | Building the iPhone Shortcut and automations; on-device checklist |
| [docs/UPDATER.md](docs/UPDATER.md) | Prompt for the scheduled Claude job that adds tasks from mail and calendars |
| [docs/API.md](docs/API.md) | REST endpoints with examples |
| [docs/CONNECTOR.md](docs/CONNECTOR.md) | Connector tools, adding it in Claude, how authorization works |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Build decisions and deviations from CLAUDE.md |
| [docs/PROGRESS.md](docs/PROGRESS.md) | Build status |
| [docs/notion-schema.md](docs/notion-schema.md) | The old Notion Todos schema (import input) |
| [docs/research/connector-findings.md](docs/research/connector-findings.md) | Connector library research |

## Repository layout

```
CLAUDE.md                 the brief
wrangler.toml             Worker config: D1 and KV bindings, custom domain, variables
migrations/               D1 SQL migrations, numbered; never edit an applied one
src/
  index.ts                router
  config.ts               typed environment, tunables, tag titles, open-decision constants
  time.ts                 America/Chicago helpers, injectable clock
  errors.ts               error codes and response format
  auth/bearer.ts          REST bearer token check (constant time)
  auth/oauth.ts           connector authorization (being added with the connector)
  db/                     row types, task queries, audit log, ids
  domain/                 entry-rule validation, priority rules
  mapping/                task → Things payload (include, when, tags, area, notes, rev)
  rest/                   /v1/health, /v1/pull, /v1/complete
  mcp/                    connector server, tools, instructions (being added)
scripts/
  smoke.sh                checks the deployed REST API; counts only
  import-notion.ts        one-time Notion import (run with Node 22.6+)
  lib/                    import helpers
  revoke-grants.sh        revokes all connector grants (being written by another agent)
test/                     Vitest tests in the Workers runtime; fictional fixtures only
docs/                     see the table above
.github/workflows/        ci, deploy, health, backup
```

## Development

```sh
npm ci                    # .npmrc sets legacy-peer-deps=true (decision D1); do not remove it
npm run typecheck         # Worker and scripts
npm test                  # Vitest in the Workers runtime with a local D1
```

Local Worker:

```sh
nvim .dev.vars            # local secrets; .gitignore excludes it
chmod 600 .dev.vars
npx wrangler d1 migrations apply tasks-bridge --local
npx wrangler dev
```

`.dev.vars` holds `NAME=value` lines for the Worker secrets: `BRIDGE_TOKEN`, `GITHUB_CLIENT_ID`,
`GITHUB_CLIENT_SECRET` (and `COOKIE_ENCRYPTION_KEY` if the connector uses it). Use a dev-only
token and a separate GitHub OAuth App with callback `http://localhost:8787/callback`, never the
production values. Variables (`TIMEZONE`, `ALLOWED_GITHUB_USER_ID`) come from `wrangler.toml`.

The import script runs against the local database by default, so you can rehearse it there.

## Deploy

`deploy.yml` runs on every push to `main` (and by hand with `gh workflow run deploy.yml`):

1. `npm ci`, typecheck, tests.
2. If `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ACCOUNT_ID` is missing, it stops with a notice and
   reports success. Nothing deploys until the secrets from SETUP.md step 9 exist.
3. `wrangler d1 migrations apply tasks-bridge --remote`.
4. `wrangler deploy` with `GIT_SHA` set to the commit.
5. Polls `https://tasks.hutlab.dev/v1/health` until it reports this commit, or fails.

Other workflows: `ci.yml` (typecheck and tests on pull requests), `health.yml` (daily; opens or
updates the issue "tasks-bridge health check failing", closes it on recovery), `backup.yml`
(nightly encrypted export; refuses to run without `BACKUP_AGE_RECIPIENT`). Actions are pinned by
full commit hash.

Worker secrets are not set by the workflow; they live in Cloudflare (`wrangler secret put`).

## Free-tier limits

**From memory as of mid-2026. Verify on Cloudflare's pricing pages** (Workers, D1, KV) before
relying on them.

| Service | Limit (free) | This project, estimated per day | Margin |
|---|---|---|---|
| Workers | 100,000 requests per day | ~8 Shortcut requests (4 runs × 2) + ~100–300 connector requests (3 updater runs plus chat) + 2 health checks | over 300× |
| Workers | 10 ms CPU per request | mapping a few hundred tasks is the heaviest request; untested at scale | **check** `wrangler tail` CPU times after launch |
| Workers | 3 MB compressed bundle | ~276 KiB compressed (connector research) | ~10× |
| D1 | 5 million rows read per day | each pull reads up to all task rows (~500); updater list calls ~50 × 500 = 25,000 worst case; total under 30,000 | over 150× |
| D1 | 100,000 rows written per day | ~20–50 task writes, each one task row plus one audit row plus index updates; under 500 | over 200× |
| D1 | 5 GB storage total (500 MB per database) | a few hundred tasks plus audit rows: well under 10 MB | huge |
| D1 | Time Travel (point-in-time restore) | 7 days on free, from memory | verify |
| KV | 100,000 reads per day | a few per connector request (token lookup) | large |
| KV | 1,000 writes per day | token refreshes and sign-ins: tens per day | ~20×, but see risk 9 |
| KV | 1 GB storage | kilobytes | huge |

The tight spots are CPU per request (not measured yet) and KV writes under abuse.

## Rotation

Same pattern for each: generate → `wrangler secret put` (or `gh secret set`) → update the
consumer → `scripts/smoke.sh`. Generated values are piped from a shell variable so they never
appear in shell history or a process argument list.

Smoke test after any rotation:

```sh
export BRIDGE_URL=https://tasks.hutlab.dev
read -rs BRIDGE_TOKEN && export BRIDGE_TOKEN    # paste the current token, press Enter
./scripts/smoke.sh
unset BRIDGE_TOKEN
```

| Name | Kind | How to rotate |
|---|---|---|
| `BRIDGE_TOKEN` | Worker secret | `T="$(openssl rand -base64 48)"; printf '%s' "$T" \| npx wrangler secret put BRIDGE_TOKEN; printf '%s' "$T" \| pbcopy; unset T`. Save it in the password manager, `pbcopy < /dev/null`. Replace the Text action in the `TB Sync` Shortcut. Shortcut runs between the two steps fail with 401 and heal on the next run. Smoke test. |
| `GITHUB_CLIENT_SECRET` | Worker secret | GitHub → Settings → Developer settings → OAuth Apps → `tasks-bridge` → Generate a new client secret. `npx wrangler secret put GITHUB_CLIENT_SECRET` (paste at the prompt). Delete the old secret in GitHub. Test: disconnect and reconnect the connector in Claude. Existing connector tokens are the Worker's own and keep working. |
| `GITHUB_CLIENT_ID` | Worker secret | Changes only with a new OAuth App: put both id and secret, then reconnect the connector. |
| `COOKIE_ENCRYPTION_KEY` | Worker secret | Only if used (confirm against docs/CONNECTOR.md). `K="$(openssl rand -hex 32)"; printf '%s' "$K" \| npx wrangler secret put COOKIE_ENCRYPTION_KEY; unset K`. A sign-in in progress fails once. |
| `ALLOWED_GITHUB_USER_ID` | Worker variable | Not secret. Changes only if the GitHub account changes: `nvim wrangler.toml`, commit, deploy, then revoke all grants (below). |
| `TIMEZONE` | Worker variable | Not secret. `America/Chicago`; edit in `wrangler.toml`. |
| `CLOUDFLARE_API_TOKEN` | GitHub Actions secret | Create a new token with the same permissions (SETUP.md step 9). `gh secret set CLOUDFLARE_API_TOKEN --repo hutgrabber/task-bridge` (paste at the prompt). Delete the old token in Cloudflare. Test: `gh workflow run deploy.yml` and `gh workflow run backup.yml`, then `gh run list`. |
| `CLOUDFLARE_ACCOUNT_ID` | GitHub Actions variable | Not secret; does not rotate. |
| `BACKUP_AGE_RECIPIENT` | GitHub Actions variable | New key pair (SETUP.md step 10), `gh variable set BACKUP_AGE_RECIPIENT ...`, `gh workflow run backup.yml`. **Keep the old private key for 30 days**: artifacts made before the change still need it. |
| `NOTION_TOKEN` | Local only | Used once for the import. Delete the Notion integration afterwards; nothing to rotate. |

**Revoke all connector grants** (lost device, suspected leak, or after changing the allowed
account): run `scripts/revoke-grants.sh` (being written by another agent; usage
(confirm against docs/CONNECTOR.md)). It uses Wrangler KV commands locally; there is
deliberately no HTTP endpoint for it (decision D11). Then reconnect the connector in Claude
(SETUP.md step 17). To also block new sign-ins until you are ready, rotate
`GITHUB_CLIENT_SECRET`.

## Restore from backup

Backups are nightly `wrangler d1 export` files encrypted with `age`, kept as workflow artifacts
for 30 days. Decrypted files contain all task content: keep them in a private directory and
delete them afterwards.

**Never restore over the live database blind.** Restore into a new database, check it, then
switch.

```sh
umask 077
mkdir -p ~/restore && cd ~/restore

# 1. Pick a backup run and download its artifact.
gh run list --repo hutgrabber/task-bridge --workflow backup.yml --limit 10
gh run download <run-id> --repo hutgrabber/task-bridge --dir ~/restore

# 2. Decrypt. Put the private key from the password manager into a temporary file first.
nvim ~/restore/backup.key
age -d -i ~/restore/backup.key -o ~/restore/restore.sql ~/restore/tasks-bridge-backup-*/tasks-bridge-*.sql.age
rm ~/restore/backup.key

# 3. Inspect without printing content.
grep -c '^INSERT INTO' ~/restore/restore.sql
grep -E '^CREATE (TABLE|INDEX)' ~/restore/restore.sql | cut -c1-80

# 4. Restore into a NEW database.
npx wrangler d1 create tasks-bridge-restore
npx wrangler d1 execute tasks-bridge-restore --remote --file ~/restore/restore.sql
npx wrangler d1 execute tasks-bridge-restore --remote \
  --command "SELECT status, COUNT(*) AS n FROM tasks GROUP BY status"
```

Compare the counts with the live database (same `SELECT` against `tasks-bridge`). Then switch:

1. `nvim wrangler.toml`: set `database_name` and `database_id` in `[[d1_databases]]` to the new
   database (keep `binding = "DB"`).
2. The workflows refer to the database by name: change `tasks-bridge` to the new name in
   `.github/workflows/deploy.yml` and `.github/workflows/backup.yml`.
3. Commit, deploy, run `scripts/smoke.sh`.
4. Keep the old database until you are sure; then delete it with
   `npx wrangler d1 delete tasks-bridge` only if you no longer need it.
5. `rm -r ~/restore`.

**D1 Time Travel (point-in-time restore).** D1 keeps its own history. The free-plan window is
7 days from memory; verify it in Cloudflare's D1 documentation.

```sh
npx wrangler d1 time-travel info tasks-bridge --timestamp "2026-12-10T08:00:00-06:00"
npx wrangler d1 time-travel restore tasks-bridge --timestamp "2026-12-10T08:00:00-06:00"
```

`restore` overwrites the live database in place. It prints a bookmark for the state before the
restore; save it, because restoring to that bookmark is the undo. Prefer the backup path above
unless you need a moment between two nightly backups.

## Open decisions

Not decided yet. Each lives in one place.

| # | Decision | Current default | Where |
|---|---|---|---|
| 1 | iPhone automation run times | 7:30 AM, 12:30 PM, 6:30 PM, 9 PM (originally asked: 6 AM, 10 AM, 2 PM, 8 PM) | iPhone automations ([docs/SHORTCUTS.md](docs/SHORTCUTS.md#2-automations)); no code |
| 2 | Include events in Things | No | `INCLUDE_EVENTS` in `src/config.ts` |
| 3 | Closed tasks complete in Things | Yes, via `closed[]`, 14-day window | `closed[]` built in `src/mapping/index.ts`; `CLOSED_LOOKBACK_DAYS` in `src/config.ts`; Shortcut step 15 |
| 4 | Urgent rule | High and due within 24 hours, or overdue with needs_attention | `isUrgent` in `src/mapping/tags.ts`; `URGENT_WINDOW_HOURS` in `src/config.ts` |
| 5 | Default times for date-only items | 09:00 Mon/Fri, 12:00 Tue–Thu, 10:00 weekends | `DEFAULT_TIME_BY_WEEKDAY` in `src/config.ts` |
| 6 | Bill reminder lead time | 2 days | `BILL_LEAD_DAYS` in `src/config.ts` |
| 7 | Priority tag titles | `!!`, `!` (fallback `P1`, `P2`) | `TAG_HIGH`, `TAG_MEDIUM` in `src/config.ts` |
| 8 | Tasks added by hand in Things | Not synced in version 1 (ignored without `tb:`) | not implemented; later `POST /v1/ingest` |
| 9 | Edits made in Things | Not synced; overwritten when the task changes | not implemented; revision check in `src/mapping/rev.ts` |
| 10 | When to retire Notion Todos | After import verified and two weeks of parallel running | your decision; no code |
| 11 | Backup target | Encrypted workflow artifact, 30 days | `retention-days` in `.github/workflows/backup.yml` |
