# REST API (for the iPhone Shortcut)

Base URL: `https://tasks.hutlab.dev`. All bodies are JSON (UTF-8). Every response body carries
`ok` (`true` or `false`), because Shortcuts reads HTTP status codes poorly. Every response has
`Cache-Control: no-store`.

All examples below are real output from the test suite with fictional data, at a fixed clock of
2026-12-02 09:00 Central.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/v1/complete` | Bearer token | Report items completed or canceled in Things |
| `GET` | `/v1/pull` | Bearer token | Open tasks pre-mapped for Things, plus recently closed tasks |
| `GET` | `/v1/health` | None | Liveness check, no task content |

## Order of calls

On every run the Shortcut calls, in this order:

1. `POST /v1/complete` with everything completed or canceled in Things in the last 7 days.
2. `GET /v1/pull`, then create, edit, complete or cancel Things to-dos to match.

Completing first means a task checked off in Things since the last run is already closed in the
database when the pull is built, so the pull does not try to edit or re-create it.

## Authentication

`/v1/pull` and `/v1/complete` require:

```
Authorization: Bearer <BRIDGE_TOKEN>
```

A missing, wrong, or non-`Bearer` header returns HTTP 401 with exactly this body (no `detail`,
so the response does not say which part failed):

```json
{"ok":false,"error":"unauthorized"}
```

Authentication is checked before routing, so any `/v1/*` path except `/v1/health` returns 401
without a valid token, even if the path does not exist.

## `POST /v1/complete`

### Request

```json
{
  "items": [
    { "id": "01M8VMA1C0EXJCVRNNS7SFQ095", "completed_at": "2026-12-02T08:14:00-06:00", "canceled": false },
    { "id": "01M8VMA1C0P66HBT31DD0Q4ZEC", "canceled": true },
    { "id": "01M8VMA1C0EQPG43512KA197WH", "completed_at": "2026-12-01" },
    { "id": "01ZZZZZZZZZZZZZZZZZZZZZZZZ" },
    { "id": "not-a-task-id" }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `items` | yes | Array of 0 to 100 objects. An empty array is valid and writes nothing. |
| `items[].id` | yes | The task id from the `tb:` line of the Things to-do. 26 characters, ULID alphabet. |
| `items[].completed_at` | no | When it was closed in Things. `YYYY-MM-DD` or ISO 8601 date-time. A date-time without an offset is read as Central time. A date-only value is stored as 12:00 Central that day. A moment in the future is stored as now. Missing or `null`: now. |
| `items[].canceled` | no | `true` if the item was canceled in Things, `false` or missing if completed. |

### Response (HTTP 200)

```json
{
  "ok": true,
  "results": [
    { "id": "01M8VMA1C0EXJCVRNNS7SFQ095", "result": "completed" },
    { "id": "01M8VMA1C0P66HBT31DD0Q4ZEC", "result": "canceled" },
    { "id": "01M8VMA1C0EQPG43512KA197WH", "result": "already_closed" },
    { "id": "01ZZZZZZZZZZZZZZZZZZZZZZZZ", "result": "not_found" },
    { "id": "not-a-task-id", "result": "error", "detail": "invalid_id" }
  ],
  "counts": { "completed": 1, "canceled": 1, "already_closed": 1, "not_found": 1, "error": 1 }
}
```

`results` has one entry per request item, in request order.

| `result` | Meaning | Writes |
|---|---|---|
| `completed` | Task was open; now `done` with `completed_at`. | Task row plus one `task_events` row (actor `shortcut`) |
| `canceled` | Task was open; now `canceled`, with the line `Canceled in Things on <Mon D>.` appended to its notes (`<Mon D>` is today in Central time, for example `Dec 2`). | Same |
| `already_closed` | Task was already `done` or `canceled`. Never reopened, whatever `canceled` says. | Nothing |
| `not_found` | No task with that id. | Nothing |
| `error` | This item was rejected; `detail` says why. The rest of the batch still runs. | Nothing |

Every completion or cancellation also sets `user_locked = 1` (Sparsh acted), so Claude can no
longer rewrite the task.

Item `detail` codes for `error`:

| `detail` | Cause |
|---|---|
| `invalid_id` | `id` missing, not a string, or not 26 characters of the ULID alphabet (`^[0-9A-HJKMNP-TV-Z]{26}$`; lower case is rejected). The `id` is echoed only if it is a string of at most 64 characters; otherwise `id` is `null`. |
| `invalid_completed_at` | `completed_at` is not a string, or not a valid date or date-time. |
| `invalid_canceled` | `canceled` is not a boolean. |
| `version_conflict`, `validation_failed`, other error codes | The storage layer rejected the write (for example, the task kept changing under concurrent writes). Safe to retry on the next run. |
| `internal` | Unexpected failure on this item. Safe to retry on the next run. |

### Idempotency

Sending the same completion twice is safe: the second time it reports `already_closed` and writes
nothing (no new `task_events` row, no version bump). This is why the Shortcut can send everything
closed in Things in the last 7 days on every run: missed runs heal on the next one. A duplicate id
inside one request behaves the same way: the first occurrence closes the task, the second reports
`already_closed`.

### Batch-level errors

These reject the whole request and write nothing.

| Condition | HTTP | Body |
|---|---|---|
| Body larger than 65,536 bytes (64 KB) | 400 | `{"ok":false,"error":"bad_request","detail":"Request body exceeds the 65536-byte limit."}` |
| Body is not valid UTF-8 JSON, or `Content-Length` is malformed | 400 | `{"ok":false,"error":"bad_request","detail":"Request body must be valid JSON of at most 65536 bytes."}` |
| Body is not an object, or `items` is missing or not an array | 400 | `{"ok":false,"error":"bad_request","detail":"Body must be an object with an items array."}` |
| An entry in `items` is not an object | 400 | `{"ok":false,"error":"bad_request","detail":"Every entry in items must be an object."}` |
| More than 100 items | 400 | `{"ok":false,"error":"too_many_items","detail":"At most 100 items per request."}` |

The 64 KB limit is enforced from `Content-Length` when present and also by counting the bytes
actually received, so a chunked upload without `Content-Length` cannot bypass it. If the phone
has more than 100 closed items, split them across several requests.

## `GET /v1/pull`

No request body.

### Response (HTTP 200)

```json
{
  "ok": true,
  "generated_at": "2026-12-02T09:00:00-06:00",
  "items": [
    {
      "id": "01M8VMA1C0EXJCVRNNS7SFQ095",
      "seq": 1,
      "rev": "640ea94f9d35",
      "title": "Refer a mentee to an open role",
      "notes": "They sent their resume and you sent the roles list.\n—\ntb:01M8VMA1C0EXJCVRNNS7SFQ095\nrev:640ea94f9d35",
      "when": "2026-12-02@12:00",
      "when_label": "Wed Dec 2, 12:00 PM",
      "deadline": null,
      "tags": ["Bridge", "!"],
      "area": "Mentoring",
      "kind": "todo"
    },
    {
      "id": "01M8VMA1C0551NXN8N4MMR9JQN",
      "seq": 2,
      "rev": "18c04bd3e486",
      "title": "Pay the imaginary water bill",
      "notes": "—\ntb:01M8VMA1C0551NXN8N4MMR9JQN\nrev:18c04bd3e486",
      "when": "2026-12-08@12:00",
      "when_label": "Tue Dec 8, 12:00 PM",
      "deadline": "2026-12-10",
      "tags": ["Bridge", "!!"],
      "area": "Bills",
      "kind": "bill"
    }
  ],
  "closed": [
    { "id": "01M8VMA1C0EQPG43512KA197WH", "status": "done", "completed_at": "2026-12-01" }
  ],
  "counts": { "items": 2, "closed": 1 }
}
```

| Field | Meaning |
|---|---|
| `generated_at` | Server time of the pull, Central time with offset. |
| `items` | Open tasks (status `not_started`, `in_progress`, `waiting`) of kind `todo`, `bill`, `tracking`, sorted by `seq`. Events are not included. |
| `items[].id` | Task id; also in the `tb:` line of `notes`. |
| `items[].seq` | Human-readable task number. |
| `items[].rev` | 12 hex characters. Changes exactly when the Things to-do needs an edit. |
| `items[].title` | To-do title. |
| `items[].notes` | Full Things notes, ending with the `tb:`/`rev:` trailer. Write it as-is. |
| `items[].when` | Things `when` value: `anytime` or `yyyy-mm-dd@HH:MM` (the time adds a reminder). |
| `items[].when_label` | Human label of `when`, or `Anytime`. Display only. |
| `items[].deadline` | `yyyy-mm-dd` or `null`. |
| `items[].tags` | Things tag titles. Always includes `Bridge`. |
| `items[].area` | Things area title or `null`. |
| `items[].kind` | `todo`, `bill` or `tracking`. |
| `closed` | Tasks closed in the last 14 days, sorted by id. The Shortcut completes (`done`) or cancels (`canceled`) the matching open Things to-do. |
| `closed[].completed_at` | Central calendar date the task closed. |
| `counts` | Lengths of `items` and `closed`. |

What the Shortcut does with each `items[]` entry: find the Things to-do whose notes contain
`tb:<id>`. None: add it with every field. Found with the same `rev`: nothing. Found with a
different `rev` and still open: edit every field. Found but completed in Things: nothing (the
completion reaches the server through `/v1/complete`).

## The `tb:` / `rev:` trailer

Every Things to-do this system creates ends its notes with exactly these three lines:

```
—
tb:<task id>
rev:<revision>
```

The first line is an em dash (U+2014). If the task has no notes, the notes start with the em dash
line. Regular expressions for the Shortcut:

| Purpose | Regular expression |
|---|---|
| Task id (join key) | `\ntb:([0-9A-HJKMNP-TV-Z]{26})\nrev:[0-9a-f]{12}$` (anchor to the end; the server also rejects and defuses `tb:`/`rev:` anywhere else in notes, decision D20) |
| Revision | `\nrev:([0-9a-f]{12})$` |

The format is stable. If it ever has to change, a new prefix (`tb2:`) will be added and both
supported during the migration.

## `GET /v1/health`

No authentication. Returns no task content.

```json
{"ok":true,"version":"dev","db":"reachable"}
```

`version` is the deployed git commit (`dev` locally). If the database is unreachable: HTTP 500
`{"ok":false,"error":"internal","db":"unreachable"}`.

## Error codes

Error bodies have the shape `{"ok": false, "error": "<code>", "detail": "<safe message>"}`.
`detail` never contains task content or secrets, and is omitted for `unauthorized`.

| Code | HTTP | REST cause |
|---|---|---|
| `unauthorized` | 401 | Missing or wrong bearer token |
| `forbidden` | 403 | Not used by the REST API (connector only) |
| `not_found` | 404 | Unknown path (after authentication) |
| `method_not_allowed` | 405 | Wrong method: `/v1/pull` and `/v1/health` are GET only, `/v1/complete` is POST only |
| `bad_request` | 400 | Body too large, malformed JSON, wrong body shape |
| `validation_failed` | 422 | Not used at batch level by the REST API |
| `version_conflict` | 409 | Not used at batch level by the REST API (can appear as an item `detail`) |
| `locked_by_user` | 409 | Not used by the REST API |
| `too_many_items` | 400 | More than 100 items in `/v1/complete` |
| `rate_limited` | 429 | Cloudflare rate limiting rule (configured in the dashboard) |
| `internal` | 500 | Unexpected server error |

## Limits

- Request body: 64 KB (65,536 bytes).
- `/v1/complete`: at most 100 items per request.
- `/v1/pull`: no paging; designed to answer in under 3 seconds for 500 open tasks.
- Rate limiting: a Cloudflare dashboard rule on `/v1/*` (see `docs/SETUP.md`).

## Logging

Each `/v1/pull` and `/v1/complete` request logs one line with counts and duration only, for
example `{"event":"complete","completed":1,"canceled":0,"already_closed":0,"not_found":0,"error":0,"ms":3}`.
No ids, titles, notes, or request bodies are logged.
