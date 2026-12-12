# Build progress and resume instructions

Read this first when resuming after a usage limit, a container reset, or a new session.
It is updated and pushed after every merge. Last updated: 2026-12-12, end of the overnight build.

**State: all phases built, merged into `claude/backend`, 453 tests passing, security review fixed.
Nothing is deployed. Next steps are Sparsh's manual setup (docs/SETUP.md) and review.**

## Goal
A Cloudflare Worker that is the backend for Sparsh's tasks: a REST API (`/v1/*`, static
bearer token) that the iPhone Shortcut uses to sync Things3, and a Model Context Protocol
connector (`/mcp`, OAuth via GitHub, one allowlisted account) that Claude (Claude Duet,
chat, scheduled tasks) uses to read and write tasks. Full brief: `CLAUDE.md`. Conventions
and deviations: `docs/DECISIONS.md`.

## Git layout
- `main`: phase 1 only. Nothing is merged to main without Sparsh's review.
- `claude/backend`: integration branch. Everything tested lands here first.
- All subagent branches (`wt/*`) are merged and their worktrees removed. Former subagent branches in local worktrees at
  `/home/user/wt-*`. Subagents cannot push (permission system), so their WIP is local only
  until merged; the main session merges and pushes `claude/backend` after each one finishes.
- Commit messages carry no attribution trailers (Sparsh's settings).
- Rule: run `npx tsc --noEmit` and `npx vitest run` before every push to `claude/backend`.

## Status by phase (CLAUDE.md section 12)
| Phase | State | Where |
|---|---|---|
| 1 Skeleton | Done | main, claude/backend |
| Foundation (schema.ts, time.ts, DomainError, DECISIONS) | Done | claude/backend |
| 7 Operations: deploy/health/backup workflows, custom domain | Done (untested on GitHub; needs secrets) | claude/backend |
| 2 Domain core (db/, validate, priority, audit, locking) | Done, merged | claude/backend |
| 4a Mapping (src/mapping/*, config tunables) | Done, merged; D9 fix applied | claude/backend |
| 3 Notion import script | Done, merged (live Notion API call unverified: network can't reach it) | claude/backend |
| 5 research: OAuth provider + MCP library choice | Done | docs/research/ |
| 4b REST `/v1/pull`, `/v1/complete`, docs/API.md | Done, merged | claude/backend |
| 5 Connector: OAuth + MCP tools + docs/CONNECTOR.md | Done, merged | claude/backend |
| 6 Docs: SETUP, SHORTCUTS, UPDATER | Done, merged, cross-checked against code | claude/backend |
| 7b README (rotation, restore, free limits, risks) | Done, merged | claude/backend |
| Final: local end-to-end run | REST and connector routes verified with wrangler dev (http and https) | |
| Final: security review | Done: 1 medium + 3 low found, all fixed with tests (D20) | claude/backend |

## Resume checklist
1. `cd /home/user/task-bridge` (if missing: clone `hutgrabber/task-bridge`, checkout `claude/backend`,
   `npm ci`).
2. Check `git worktree list` and each `wt/*` branch's last commit. If the container was reset,
   the worktrees are gone: restart the unfinished subagents from `claude/backend`.
3. For each `wt/*` branch whose last commit is not `WIP:` and whose tests pass: merge into
   `claude/backend`, run tests, push, update this file.
4. A `WIP:` branch means that subagent was interrupted: restart that subagent with its original
   scope (described in the commit history and DECISIONS.md), starting from its branch.
5. Then continue with the first "Not started" row whose dependencies are merged.

## Known open items for Sparsh (collected for the morning report)
- GitHub identity: commits are authored as `Claude <noreply@anthropic.com>` (container git config).
- `wrangler.toml` `database_id` is a placeholder until `wrangler d1 create tasks-bridge`.
- Deviations D2 (date-only storage), D3 (`requested_by_sparsh`), D9 (Urgent in rev), D10 (KV for OAuth), D11 (connector hardening) need review.
- No lint step in CI (CLAUDE.md 11 asks for one). Typecheck is strict; no linter configured yet.
- D5 consequence: the updater cannot close a user-locked canceled future event or autopaid bill; it
  appends a note and sets needs_attention instead (docs/UPDATER.md follows this).
- CLAUDE.md 6.3 mentions a "work calendar"; section 9 reads personal calendars only. UPDATER.md follows
  section 9. Clarify whether a non-CrowdStrike work calendar exists.
