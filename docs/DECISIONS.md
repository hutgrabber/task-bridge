# Build decisions and conventions

Decisions made while building, on top of CLAUDE.md. Each one records why. Anything here that
contradicts CLAUDE.md is flagged as a deviation and needs Sparsh's review.

## Conventions every module follows

- **Row shape:** `src/db/schema.ts` is the only definition of the task shape. Import from it.
- **Time:** all local-time logic goes through `src/time.ts`. Never call `new Date()` for "now";
  take a `Clock` (`() => Date`) so tests can inject instants. The time zone comes from
  `env.TIMEZONE` (default `America/Chicago`, `DEFAULT_TIMEZONE` in `src/config.ts`).
- **Storage formats:** timed values are ISO 8601 in Chicago local time with offset
  (`2026-12-02T09:00:00-06:00`, produced by `toZonedIso`). Date-only values are `YYYY-MM-DD`.
  Inputs without an offset are read as Chicago wall time (`parseDateTime`). `created_at`,
  `updated_at`, `completed_at` and `task_events.at` use the timed format.
- **Errors:** db/ and domain/ throw `DomainError(code, detail)` from `src/errors.ts`. REST and
  the connector translate it. `detail` may name a field or a rule, never task content.
- **Logging:** never log titles, notes, waiting_on, source_ref values, request bodies, or error
  messages that could echo them. Log counts, task ids, durations, error codes.
- **Audit log:** every write to `tasks` writes exactly one `task_events` row in the same
  `db.batch`. Conditional updates use the conditional-insert pattern so the event row is only
  written if the update applied (see `src/db/tasks.ts`).
- **Tests:** fictional fixtures only. Tests run in the Workers runtime via `@cloudflare/vitest-plugin`.

## Decisions

### D1. Test plugin is `@cloudflare/vitest-plugin`, not `@cloudflare/vitest-pool-workers`
CLAUDE.md section 3 names the old package. It was renamed and the old name is deprecated.
Vitest is pinned to 4.x because the plugin's peer range and npm 10.9's peer resolver
crashes without `legacy-peer-deps=true` (set in `.npmrc`).

### D2. Date-only values are stored as `YYYY-MM-DD` (deviation: minor)
Section 4.1 comments `due_at` as "ISO 8601 with offset, or NULL" and adds `due_has_time`.
Storing a date-only deadline with a fake midnight time and offset invites off-by-one-day bugs
around daylight saving time. `YYYY-MM-DD` is still ISO 8601. Timed values are normalized to the
Chicago offset so lexicographic order on `due_at` matches chronological order within the zone.

### D3. `requested_by_sparsh` on connector writes (deviation: closes a contradiction)
CLAUDE.md says tasks Sparsh created or touched are `user_locked`, and Claude may not rewrite
them. It also says (section 14, risk 1) that Sparsh changes tasks *by asking Claude*. Taken
together, Claude could never edit Sparsh's own tasks even when he asks. Fix, following the
`reopen_task` pattern:
- `create_task` and `update_task` accept `requested_by_sparsh: true` plus a required
  `request_reason` (short, no task content needed).
- `create_task` with it sets `added_by = 'sparsh'` and `user_locked = 1`.
- `update_task` with it may change a user-locked task; the task stays locked.
- The audit row's `changes` includes `"_request_reason": [null, "<reason>"]`, so every such
  write is attributable.
- Without the flag, the CLAUDE.md rules apply unchanged.
The risk: Claude could set the flag without being asked. The audit log records every use, and
the server instructions forbid it. This is the same trust model CLAUDE.md already accepts for
`reopen_task`.

### D4. Sequence numbers
`seq` is assigned inside the INSERT statement (`(SELECT COALESCE(MAX(seq), 0) + 1 FROM tasks)`)
so it is atomic without a separate counter table.

### D5. Closing a user-locked task
A connector actor may complete or cancel a user-locked task only with `requested_by_sparsh`
(plus `request_reason`, recorded in the audit row as in D3). Exception: a kind `event` task
whose `event_end_at` (or `due_at` if there is no end) has passed may be completed or canceled
without it, because the updater job marks passed events done (section 9.5). The Shortcut actor
may always close a task and sets `user_locked = 1` (Sparsh acted). Non-connector internal actors
(`system`, `import`) are not subject to the lock. `reopen_task` always needs
`requested_by_sparsh` and a reason, whoever calls it, and leaves the task user-locked.

### D6. Canceled tasks also set `completed_at`
Section 8.8 says the Shortcut cancels "with `completed_at`"; section 8.1 uses `updated_at` for
canceled tasks in the closed window. Both hold: `cancelTask` sets `completed_at` to the cancel
moment (so every closed row records when it closed), and `listForSync` still selects canceled
rows by `updated_at` as 8.1 says. Reopen clears `completed_at`.
Closing moments: date-only `completed_at`/`canceled_at` input becomes 12:00 local on that date
(noon exists on every daylight-saving change day); moments in the future are clamped to now.

### D7. Conditional event insert runs BEFORE the conditional update
The audit pattern puts `INSERT INTO task_events ... SELECT ... WHERE EXISTS (SELECT 1 FROM tasks
WHERE id = ? AND version = <old>)` before `UPDATE tasks ... WHERE id = ? AND version = <old>` in
the same `db.batch`. Checking the NEW version after the update would be wrong when another writer
already moved the row to that version: our update would not apply but the event would. Inside
the batch's transaction both statements see the same row, so the event exists iff the update
applied. The update uses `RETURNING *`; no returned row means a lost race (`version_conflict`
for `updateTask`; append/complete/cancel/reopen re-read and retry up to 3 times, since the
caller supplied no version).

### D8. List due-date filters and other domain details
- `due_before` / `due_after` are inclusive. Each task's due moment is compared as local wall time
  (`YYYY-MM-DDTHH:MM:SS`): timed values use their first 19 characters; date-only values count as
  `T23:59:59` that day (same rule as `effectiveDueInstant`). A date-only bound covers its whole day.
  Offset inputs are converted to Chicago first. Caveat: during the repeated fall-back hour
  (01:00-01:59 on the November change day) wall-time order can differ from instant order.
  The same caveat applies to `listForSync` comparing stored timestamps as strings.
- `text` search uses `LIKE ... ESCAPE '\'` with `%`, `_`, `\` escaped; case-insensitive for ASCII
  only (SQLite's LIKE).
- `limit` above 100 is capped at 100; non-integers or values below 1 are `bad_request`.
- Create accepts open statuses only; kind `tracking` defaults to status `waiting`.
- On update, field rules (title, notes, waiting_on, enums, dates, source_ref) run on the fields
  being changed, cross-field rules (kind, status, event times) on the merged task, so legacy
  imported values do not block unrelated edits. The status of a closed task changes only through
  `reopenTask` (`forbidden` otherwise). The tracking rule applies only while the task is open.
- Reopening a `tracking` task sets status `waiting` (its only allowed open status), not `not_started`.
- `cancelTask` takes an optional `rawNoteLine` for internal callers (the Shortcut path uses
  `thingsCanceledNoteLine(ctx)` = `Canceled in Things on <Mon D>.`); connector actors get
  `bad_request`. Generated cancel and reopen lines are exempt from the 2,000-character notes cap
  so a task with long notes can always be closed; `appendNote` enforces the cap.
- URL detection for bare domains uses a fixed list of common top-level domains to avoid false
  positives such as "Node.js"; an uncommon top-level domain can slip through.

### D9. The revision hash includes the `Urgent` tag (deviation from section 8.6)
Section 8.6 excludes `Urgent` from the revision hash because it depends on time. But the
Shortcut only edits a Things item when the revision changes, so with that exclusion a task that
becomes urgent after it was first synced never gets the `Urgent` tag (or the medium-to-`!!`
bump). The hash now covers the real tag set. Urgency flips at most a few times per task
(enters the window, later completed or no longer urgent), so the revision changes exactly when
Things needs an edit and stays stable between runs otherwise. Found by the mapping subagent.

### D10. OAuth state lives in Workers KV, not D1 (deviation from section 1.3)
Cloudflare's OAuth provider library hard-codes a KV binding (`OAUTH_KV`) and has no D1 option.
Section 5.2 already allows KV ("KV is also free; justify the choice"); the justification is that
the required library supports nothing else. Task data stays in D1.

### D11. Connector stack and hardening
- Libraries: `@cloudflare/workers-oauth-provider` + `@modelcontextprotocol/server` (stateless
  `createMcpHandler`, no Durable Object) + `zod`. Not `agents` (see docs/research/connector-findings.md).
- Dynamic client registration stays on (Claude needs it, or a manually entered client id), but
  `clientRegistrationCallback` rejects any registration whose redirect URIs are not Claude's
  callback (`https://claude.ai/api/mcp/auth_callback`) or a loopback address (Claude Code). The
  Cloudflare rate limiting rule in docs/SETUP.md also covers the OAuth endpoints, because each
  registration costs a KV write and the free tier allows about 1,000 writes per day.
- Revoking all grants is a local script (`scripts/revoke-grants.sh`, Wrangler KV commands), not
  an HTTP endpoint, so no web credential can cut off the connector.
- Access tokens 1 hour, refresh tokens 30 days (library defaults, rotating refresh tokens).

### D12. Notion import: Notion Todos one-time import (phase 3)
`scripts/import-notion.ts` (pure parts in `scripts/lib/`). Run with
`node --experimental-strip-types scripts/import-notion.ts [--apply] [--local|--remote] [--database tasks-bridge]`
(Node 22.6+, `NOTION_TOKEN` in the environment).
- **Dry run by default**; `--apply` writes. **Local database by default**; `--remote` is required to
  touch the real one, so a mistake lands in the local dev database. Output is counts and Notion page
  ids only.
- **Idempotent:** `source_ref = notion:<page id>`; each task INSERT is skipped if the source_ref exists,
  and its `task_events` row (actor `import`, action `create`, `{field: [null, value]}`) is only
  inserted if that exact task row exists. A second run inserts nothing.
- **Sequence numbers:** Notion "Todo ID" becomes `seq`. Collisions with existing rows, duplicates, and
  pages without a Todo ID get numbers above every existing and wanted value (counted).
- **Dropped:** the "Link" property (no column), the "Old page" source option (no equivalent), and the
  "Due date" range end on anything that is not an event. Each is counted. Archived or trashed pages
  are skipped. Pages with an unknown option value, invalid date or empty title are skipped and listed
  by page id and error code.
- **Defaults:** missing Kind becomes `todo` (counted); missing Added by becomes `claude`; You maps to
  `sparsh` with `user_locked = 1`.
- **Done without "Completed on":** `completed_at` = page `last_edited_time` (counted as a fallback; it
  is the best available approximation and can be later than the real completion). A date-only
  "Completed on" is stored as 12:00 Chicago time that day, because `completed_at` uses the timed format.
- **`task_events.at`** is the import moment; the task's `created_at`/`updated_at` keep Notion's
  `created_time`/`last_edited_time`.
- **No entry-rule enforcement on import.** Historical rows break rules (8-word titles, links in notes,
  events without times). The import reports per-rule cleanup counts instead. Consequence: an imported
  row that breaks a rule will fail validation when Claude later edits it through the connector (for
  example an imported event without times cannot be updated until its times are fixed). The cleanup
  counts tell Sparsh how many rows need fixing.
- **Unverified:** the Notion endpoint (`POST /v1/data_sources/{id}/query`) and `Notion-Version:
  2025-09-03` were written from memory; the build environment cannot reach api.notion.com. Verify on
  the first dry run.
- **Type checking:** Node types apply only to the scripts, via `tsconfig.scripts.json` (changed at
  merge; `npm run typecheck` runs both configs). The main `tsconfig.json` stays Workers-only so `src/`
  cannot reference Node globals. `allowImportingTsExtensions` is on because Node's type stripping
  needs `.ts` in import paths.

### D13. REST: authentication before routing; per-item validation in `/v1/complete`
- Every `/v1/*` path except `/v1/health` checks the bearer token before routing, so an
  unauthenticated caller gets 401 for unknown paths too and cannot map the API. After
  authentication: unknown path 404, wrong method 405.
- `/v1/complete` validates the envelope (object with an `items` array of objects, at most 100)
  as a whole; anything wrong there rejects the batch with `bad_request` / `too_many_items` and
  writes nothing. Field problems inside one item (`invalid_id`, `invalid_completed_at`,
  `invalid_canceled`) are that item's `error` result, so one bad item never fails the batch
  (section 8.8). `completed_at: null` and `canceled: null` are treated as absent.
- Ids must match the ULID alphabet exactly (upper case). Lower-case ids are `invalid_id` rather
  than silently upper-cased, because the Shortcut copies ids verbatim from the `tb:` line.
- An invalid id is echoed back only if it is a string of at most 64 characters, else `null`.
- Items are processed sequentially in request order (not in parallel), so duplicate ids in one
  batch are deterministic (second occurrence `already_closed`) and D1 sees at most one write at a
  time. 100 items is at most about 300 queries, well within limits.
- A `DomainError` with code `not_found` on an item (task vanished between lookup and write;
  cannot happen today since nothing deletes) maps to result `not_found`, not `error`.

### D14. REST: 64 KB body cap counts bytes actually read
`MAX_REQUEST_BODY_BYTES` is enforced from `Content-Length` when present (a malformed header is
`bad_request`) and again while streaming the body, so a chunked body or an understated
`Content-Length` cannot bypass it. The body must also be valid UTF-8 (`TextDecoder` with
`fatal: true`). Error details name the limit but never echo the body.

### D15. Connector: rejected sign-ins redirect with `access_denied`
A GitHub account that is not `ALLOWED_GITHUB_USER_ID` (or any account while the variable is
empty) is sent back to the client's redirect URI with `error=access_denied`, not shown a 403 page.
Claude then reports a failed connection instead of leaving a dead browser tab. The check runs
before `completeAuthorization`, so no code and no grant exist for that account.

### D16. Connector: upstream `state` is the library's transaction handle
The GitHub `state` comes from the provider's `beginUpstream`/`finishUpstream` helpers: a random
256-bit handle whose SHA-256 keys an AES-GCM-encrypted record in KV (`transaction:<hash>`,
10-minute TTL), bound to a per-transaction browser cookie and deleted on first use. No
`COOKIE_ENCRYPTION_KEY` is needed, so that secret from CLAUDE.md 5.3 is not used.

### D17. Connector: audit actor is `connector:<OAuth client id>`
Client names are chosen by whoever registers, so the actor uses the server-generated client id.
`list_tasks` returns `user_locked` in addition to the 6.1 field subset so Claude can see which
tasks it may only flag or append to.

### D18. Connector: request body cap and consent page hardening
`/mcp` rejects bodies over 64 KB (CLAUDE.md 8.11) with `bad_request` before the SDK parses them.
The consent page sends `X-Frame-Options: DENY` and a restrictive Content-Security-Policy.

### D19. Connector: `get_task` events are newest first
The domain's `listEvents` orders by id descending; the tool returns that order and says so.

### D20. Security review fixes (independent review, 2026-12-12)
A read-only review of the full change found no critical or high issues; these were fixed with
regression tests (`test/security.test.ts`, `test/connector/budget.test.ts`):
1. **Medium: join-marker injection.** Text such as `tb:<other id>` in notes could make the
   Shortcut's first-match lookup complete or edit a different task (bypassing `user_locked` via the
   shortcut actor). Now: `tb:`/`tb2:`/`rev:` are rejected in notes, note lines, waiting_on and
   request_reason (`*.no_bridge_marker`); markers already in stored data (imports) are defused when
   the Things payload is built; the Shortcut regular expressions are anchored to the trailer.
2. **Low: KV write quota.** Each `/oauth/register` and `GET /authorize` costs a Workers KV write;
   exhausting the free daily quota would block sign-in and token refresh for the day. Now: hard
   daily caps counted in D1 (`oauth_budget`, migration 0002: register 10, authorize 50 per Chicago
   day → 429), and `ALLOW_CLIENT_REGISTRATION = "false"` turns registration off once Claude has
   registered. The dashboard rate limiting rule stays as a second layer.
3. **Low: CI token exposure.** The Cloudflare token was in job-level env during `npm ci` and tests.
   Now it is set only on the Wrangler steps, and all workflows install with `--ignore-scripts`
   (verified: clean install, typecheck, tests and bundle all work without install scripts).
4. **Low: `/mcp` buffered oversized bodies.** Now uses the same streaming reader as
   `/v1/complete`, which stops at 64 KB.
- Minor: `request_reason` now follows the notes content rules; the health workflow only touches
  issues created by `github-actions`.
- Accepted, not changed: `requested_by_sparsh` is self-asserted by the model (D3).
