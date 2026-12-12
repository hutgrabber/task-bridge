# Connector (`/mcp`)

The connector is a remote Model Context Protocol server at `https://tasks.hutlab.dev/mcp`. Claude
(chat, Claude Duet, scheduled tasks, Claude Code) adds it as a custom connector and uses its nine
tools to read and write tasks in D1. It is the only write path for Claude. It is protected by
OAuth: the Worker is the authorization server, sign-in is delegated to GitHub, and exactly one
GitHub account (by numeric id) can finish signing in.

Biggest risk first: anything that holds a valid connector token can change every task Claude is
allowed to change, from any Claude surface. The controls are the one-account allowlist, short
access tokens, entry-rule validation, `user_locked`, the audit log (`task_events`), and the
absence of any delete or bulk tool. `requested_by_sparsh` (below) is a deliberate hole in
`user_locked` that relies on Claude being honest.

## Tools

All date-times are ISO 8601. Without an offset they are read as America/Chicago wall time.
Date-only values are `YYYY-MM-DD`. Errors come back as a tool error (`isError: true`) with
`{ "error": "<code>", "detail": "<rule or reason>" }`; codes are those in CLAUDE.md 8.10 and the
detail never repeats task content. Every write records one `task_events` row with actor
`connector:<OAuth client id>`.

| Tool | Inputs | Output |
|---|---|---|
| `list_tasks` | `statuses[]` (default open), `kinds[]`, `areas[]`, `due_before`, `due_after` (inclusive; a date covers its whole day), `needs_attention`, `text` (title substring), `limit` (1-100, default 50), `cursor` | `{ tasks: [{ id, seq, title, kind, status, area, priority, due_at, do_at, waiting_on, needs_attention, user_locked, version }], next_cursor }` |
| `get_task` | exactly one of `id`, `seq` | `{ task, events }`: full task, last 10 events newest first (`at, actor, action, changes`) |
| `find_task_by_source` | `source_ref` | `{ task }` (null if none) |
| `create_task` | `title`, `kind`, optional `status` (open only), `area`, `account`, `priority`, `due_at`, `do_at`, `event_end_at`, `waiting_on`, `needs_attention`, `notes`, `source[]`, `source_ref`, `requested_by_sparsh` + `request_reason` | `{ task, duplicate }`; an existing `source_ref` returns that task with `duplicate: true` and writes nothing |
| `update_task` | `id`, `expected_version` (required), `changes` (only the fields to change; `null` clears; unknown fields rejected), `requested_by_sparsh` + `request_reason` | `{ task }`; stale version → `version_conflict`; locked task → `locked_by_user` unless the only change is `needs_attention` or the flag is set |
| `append_note` | `id`, `line` | `{ task }`; stored as `<Mon D>: <line>`; allowed on locked tasks |
| `complete_task` | `id`, `completed_at`, `requested_by_sparsh` + `request_reason` | `{ task, changed }`; idempotent |
| `cancel_task` | `id`, `reason`, `canceled_at`, `requested_by_sparsh` + `request_reason` | `{ task, changed }`; appends `<Mon D>: Canceled: <reason>`; idempotent |
| `reopen_task` | `id`, `reason`, `requested_by_sparsh` (must be `true`) | `{ task }`; without the flag → `forbidden`; the task becomes locked |

`source_ref` formats: `cal:<calendar event id>`, `gmail:<thread id>`, `duet:<task id>`,
`notion:<page id>`, `bill:<issuer>:<YYYY-MM>`.

Closing a locked task needs `requested_by_sparsh`, except an `event` whose end has passed
(decision D5). Read tools carry `readOnlyHint`; every tool has `destructiveHint: false`;
`complete_task`, `cancel_task` and `reopen_task` are marked idempotent.

The server instructions (`src/mcp/instructions.ts`, under 600 words) restate the entry rules for
Claude. Validation in `src/domain/validate.ts` is the enforcement.

## How authorization works

1. **Discovery.** Claude calls `/mcp` without a token and gets `401` with
   `WWW-Authenticate: Bearer resource_metadata="https://tasks.hutlab.dev/.well-known/oauth-protected-resource/mcp"`.
   That document names `https://tasks.hutlab.dev` as the authorization server, whose metadata is
   at `/.well-known/oauth-authorization-server`.
2. **Dynamic client registration** at `/oauth/register`, restricted (decision D11): every
   redirect URI must be `https://claude.ai/api/mcp/auth_callback` or a loopback address with a
   port (`http://localhost:<port>/...`, `http://127.0.0.1:<port>/...`, for Claude Code). Anything
   else gets `400 invalid_redirect_uri` and nothing is stored. The list lives in one constant,
   `ALLOWED_REDIRECT_URI_PATTERNS` in `src/config.ts`.
3. **Consent page** at `/authorize` (PKCE S256 required), bound to the browser by a cookie,
   showing which host receives the access. It cannot be framed.
4. **GitHub sign-in.** "Continue with GitHub" redirects to GitHub with no scopes (an unscoped
   token can read `GET /user`, which includes the numeric id) and PKCE. The `state` sent to GitHub
   is a single-use handle for an encrypted record in KV with a 10-minute lifetime, tied to the
   browser's cookie; a replayed or foreign `state` fails before GitHub is called.
5. **Allowlist.** `/callback` exchanges the code (`Accept: application/json`), calls
   `GET https://api.github.com/user`, and compares `String(user.id)` to `ALLOWED_GITHUB_USER_ID`.
   Only on a match does it create the grant. Empty or missing `ALLOWED_GITHUB_USER_ID` rejects
   everyone. A rejected account is sent back to Claude with `error=access_denied` (chosen over a
   403 page so Claude shows a clean failure); no code and no grant are created. The GitHub token
   is dropped after that one call; the grant stores only the GitHub numeric id and login.
6. **Tokens.** Access tokens live 1 hour; refresh tokens 30 days and rotate on use. They are
   bound to the resource `https://tasks.hutlab.dev/mcp`. The REST bearer token is rejected on
   `/mcp`, and connector tokens are rejected on `/v1/*`.

OAuth state (clients, grants, tokens, pending sign-ins) is in the `OAUTH_KV` namespace, because
the library supports nothing else (decision D10). Task data stays in D1.

**Why OAuth and not the static header option.** Claude's custom connectors now also accept a
static credential header. It would be simpler, but it puts a long-lived secret into Claude's
settings, where it never expires and cannot be scoped to one GitHub account. With OAuth, Claude
holds a 1-hour token plus a refresh token that `scripts/revoke-grants.sh` can kill, and every
new sign-in must pass the GitHub allowlist.

## Setting it up

### 1. GitHub OAuth App (Sparsh, by hand)

GitHub → Settings → Developer settings → OAuth Apps → New OAuth App:

- Homepage URL: `https://tasks.hutlab.dev`
- Authorization callback URL: `https://tasks.hutlab.dev/callback`
- Device flow: off

Generate a client secret, then enter both values as Worker secrets (type them at the prompt):

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

### 2. Allowlist and KV

```sh
curl -s https://api.github.com/users/hutgrabber | jq .id
npx wrangler kv namespace create OAUTH_KV
```

Put the numeric id into `ALLOWED_GITHUB_USER_ID` and the namespace id into the `OAUTH_KV`
binding in `wrangler.toml` (open it with `nvim wrangler.toml`), then deploy. Until the id is set,
every sign-in is rejected.

### 3. Add the connector in Claude (Sparsh, by hand)

Settings → Connectors → Add custom connector, URL `https://tasks.hutlab.dev/mcp`, leave the
OAuth client fields empty (Claude registers itself), then Connect and sign in with GitHub. The
menu names come from Claude's documentation at the time of writing and may shift. For Claude
Code: `claude mcp add --transport http tasks-bridge https://tasks.hutlab.dev/mcp`, then `/mcp`
inside Claude Code to sign in.

## Revoking everything

```sh
scripts/revoke-grants.sh            # dry run: counts of grants, tokens, pending sign-ins
scripts/revoke-grants.sh --apply    # delete them (remote); add --local for dev storage
```

This deletes every grant, access token and pending sign-in in `OAUTH_KV`. Access stops at once
(every `/mcp` request checks KV). Registered clients are kept; Claude must sign in again. It is a
local script on purpose (decision D11): no web credential can cut off, or reach, the connector.
To lock out GitHub sign-in entirely, also set `ALLOWED_GITHUB_USER_ID` to `""` and deploy, or
delete the GitHub OAuth App.

## `requested_by_sparsh`

`user_locked` tasks (anything Sparsh created or touched) cannot be rewritten, closed or reopened
by Claude. Because Sparsh changes tasks by asking Claude, `create_task`, `update_task`,
`complete_task` and `cancel_task` accept `requested_by_sparsh: true` with a `request_reason`, and
`reopen_task` always needs it (decisions D3, D5). With it, the write is allowed, the task stays
(or becomes) locked, and the audit row records `_request_reason`.

The risk: the server cannot verify that Sparsh asked. A Claude session misled by a prompt
injection in an email, or one that decides on its own, can set the flag. The tool descriptions
and instructions forbid it except when Sparsh asked in the current conversation, and every use is
attributable in `task_events` (`changes._request_reason`, actor `connector:<client id>`). Check
with:

```sh
npx wrangler d1 execute tasks-bridge --remote --command \
  "SELECT task_id, at, actor, action FROM task_events WHERE changes LIKE '%_request_reason%' ORDER BY id DESC LIMIT 20"
```

## Logging

Logs carry tool names, error codes, result counts, durations, and OAuth outcomes (`oauth_granted`,
`oauth_denied` with a reason code). Never task content, tokens, the GitHub login, or client names.
