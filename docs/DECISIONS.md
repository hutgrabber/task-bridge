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

### D6. The revision hash includes the `Urgent` tag (deviation from section 8.6)
Section 8.6 excludes `Urgent` from the revision hash because it depends on time. But the
Shortcut only edits a Things item when the revision changes, so with that exclusion a task that
becomes urgent after it was first synced never gets the `Urgent` tag (or the medium-to-`!!`
bump). The hash now covers the real tag set. Urgency flips at most a few times per task
(enters the window, later completed or no longer urgent), so the revision changes exactly when
Things needs an edit and stays stable between runs otherwise. Found by the mapping subagent.

### D7. OAuth state lives in Workers KV, not D1 (deviation from section 1.3)
Cloudflare's OAuth provider library hard-codes a KV binding (`OAUTH_KV`) and has no D1 option.
Section 5.2 already allows KV ("KV is also free; justify the choice"); the justification is that
the required library supports nothing else. Task data stays in D1.

### D8. Connector stack and hardening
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
