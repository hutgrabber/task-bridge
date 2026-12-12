# Building the iPhone Shortcuts

You build these by hand on the iPhone. Claude cannot.

Read this first:

- **Things' Shortcuts action names and parameters below come from Cultured Code's documentation
  and memory, not from a device.** They must be confirmed on the phone. Each step says what it
  is for, so if an action or field is named slightly differently (for example "Get Details of
  Things Items" versus a property picker on the variable), use the equivalent. Fill in the
  [verification checklist](#3-on-device-verification-checklist) as you go and send Claude the
  results; the Worker is adjusted to what the device supports.
- **Only completions and cancellations flow back from Things.** Adding a to-do in Things, or
  editing a title or date there, never reaches the database in version 1, and a later change to
  the task overwrites your edit. Add and change tasks by asking Claude.
- **Never delete a Bridge item in Things.** Deleting sends no signal, so the next run recreates
  it. Complete or cancel it instead.
- **Completions older than 7 days are never sent.** If the phone was off or the automation did
  not run for more than a week, run `TB Sync` by hand as soon as you are back (see
  [Troubleshooting](#4-troubleshooting)).

The request and response formats are documented in [API.md](API.md). The values below come
from the code (`src/mapping/`, `src/rest/`).

---

## What the server sends and expects

`GET https://tasks.hutlab.dev/v1/pull` returns:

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

Field values you will see:

| Field | Values |
|---|---|
| `when` | `anytime`, or `yyyy-mm-dd@HH:MM` (24-hour, Central time; never in the past). The date-time form is what makes Things set a reminder. |
| `deadline` | `yyyy-mm-dd` or `null` |
| `tags` | always `Bridge`, plus at most: `Waiting`; or `Urgent` and `!!`; or `!!`; or `!` |
| `area` | one of `Work`, `Mentoring`, `Bills`, `Home`, `Shopping`, `Travel`, `Blog`, `Learning`, `Personal`, or `null` |
| `notes` | ends with three lines: `—` (an em dash, U+2014), `tb:<26-character id>`, `rev:<12 hex characters>` |
| `closed[].status` | `done` or `canceled` |

`POST https://tasks.hutlab.dev/v1/complete` takes:

```json
{ "items": [ { "id": "01JF3Z8K6W2Q9N4R7T1V5X8Y0B", "completed_at": "2026-12-02T09:14:00-06:00", "canceled": false } ] }
```

- `completed_at` may be a full date-time with offset or a plain `yyyy-mm-dd`. A future moment
  is clamped to now.
- At most 100 items per request.
- Response: `{"ok": true, "results": [{"id": "...", "result": "completed"}], "counts": {...}}`.
  `result` is one of `completed`, `canceled`, `already_closed`, `not_found`, `error` (an `error`
  result also carries a `detail` code such as `invalid_id`; verified end to end).

Both endpoints need the headers `Authorization: Bearer <token>`; the POST also needs
`Content-Type: application/json`. Every response body has `ok`.

---

## 1. Shortcut `TB Sync`

One Shortcut does both halves, in this order: **send completions first, then pull.** That order
means a to-do you just checked off is closed in the database before the pull, so the pull does
not send it back as open.

Create a new Shortcut named `TB Sync`. Variable names below (`Token`, `Base`, `Payload` and so
on) are suggestions; use **Set Variable** after an action to name its output.

### Setup

1. **Text** — paste the `BRIDGE_TOKEN` from your password manager. Then **Set Variable**
   `Token`.
2. **Text** — `https://tasks.hutlab.dev`. **Set Variable** `Base`.

**Where the token lives.** Keeping it in a Text action is the simplest option. The trade-off:
anyone who can open your Shortcuts app (unlocked phone, or a shared Shortcut link) can read it,
and with it read your open tasks and close tasks. Never share this Shortcut. Rotation means
replacing the text in this one action. (A token stored in a file in iCloud Drive is no safer and
adds a failure point.)

### Part A — completions up

3. **Find Items** (Things). Purpose: Bridge to-dos completed in the last 7 days.
   - Type: To-Dos
   - Filter: Tags contains `Bridge`
   - Filter: Status is Completed
   - Filter: Completion Date is in the last 7 days
   - Limit: off (or the highest value allowed)
   - **Set Variable** `DoneItems`.
4. **Find Items** (Things). Same as step 3 but Status is **Canceled**. **Set Variable**
   `CanceledItems`.
5. **Repeat with Each** item in `DoneItems`:
   1. **Get Details of Things Items** → Notes of `Repeat Item` (or tap the variable and choose
      Notes).
   2. **Match Text** — Pattern `\ntb:([0-9A-HJKMNP-TV-Z]{26})\nrev:[0-9a-f]{12}$` (anchored to the
      trailer at the very end of the notes, so text elsewhere in the notes can never match), Text: the Notes from the previous
      step. Case sensitive: on.
   3. **If** Matches *has any value*:
      1. **Get Group at Index** `1` in the matched text. **Set Variable** `TaskId`.
      2. **Format Date** — Date: Completion Date of `Repeat Item`; Format: ISO 8601; Include
         Time: on. **Set Variable** `ClosedAt`.
      3. **Dictionary** with three keys:
         - `id` (Text) = `TaskId`
         - `completed_at` (Text) = `ClosedAt`
         - `canceled` (Boolean) = false
      4. **Add to Variable** `Payload`.
   4. **End If**
6. **End Repeat**
7. **Repeat with Each** item in `CanceledItems`: the same as step 5, with `canceled` (Boolean) =
   **true**. If Things has no Completion Date for canceled items, use the item's modification
   date, or leave `completed_at` out of the dictionary (the server then uses now).
8. **End Repeat**
9. **If** `Payload` *has any value*:
   1. **Get Contents of URL**
      - URL: `Base` + `/v1/complete` (type `Base`, then the text `/v1/complete`)
      - Method: POST
      - Headers:
        - `Authorization` = `Bearer ` + `Token` (the word Bearer, one space, then the variable)
        - `Content-Type` = `application/json`
      - Request Body: JSON
        - Add field `items`, type **Array**, value: the `Payload` variable.
      - If the JSON field cannot take a variable as the whole array: build the body instead with
        **Dictionary** (empty) → **Set Dictionary Value** key `items`, value `Payload` → choose
        Request Body **File** and pass that dictionary. Shortcuts encodes a dictionary as JSON.
   2. **Get Dictionary Value** `ok` from Contents of URL.
   3. **If** Dictionary Value *is not* `1` (Shortcuts shows JSON `true` as 1 or Yes; check on
      the device which comparison works):
      - **Show Notification** `TB Sync: completions failed`. Do not put the response in the
        notification. Continue to Part B; a completion that did not upload is retried next run,
        and the pull leaves already-completed Things items alone.
   4. **End If**
10. **End If**

Note: more than 100 completions in 7 days would be rejected with `too_many_items`. Unlikely; if
it happens, run the Shortcut once a day for a few days, or tell Claude to add batching.

### Part B — pull down

11. **Get Contents of URL**
    - URL: `Base` + `/v1/pull`
    - Method: GET
    - Headers: `Authorization` = `Bearer ` + `Token`
    - **Set Variable** `Pull`.
12. **Get Dictionary Value** `ok` from `Pull`. **If** it *is not* `1`:
    **Show Notification** `TB Sync: pull failed`, then **Stop This Shortcut**. **End If**.
13. **Get Dictionary Value** `items` from `Pull`. **Repeat with Each**:
    1. **Get Dictionary Value** from `Repeat Item` for each key, each followed by **Set
       Variable**: `id` → `ItemId`, `rev` → `ItemRev`, `title` → `ItemTitle`, `notes` →
       `ItemNotes`, `when` → `ItemWhen`, `deadline` → `ItemDeadline`, `tags` → `ItemTags`,
       `area` → `ItemArea`.
    2. **Find Items** (Things). Purpose: the Things to-do already linked to this task, whatever
       its status.
       - Type: To-Dos
       - Filter: Notes contains `tb:` + `ItemId`
       - Status: any (include completed and canceled, including the Logbook)
       - Limit: 1
       - **Set Variable** `Found`.
    3. **If** `Found` *does not have any value* — **create it**:
       - **Add To-Do** (Things)
         - Title: `ItemTitle`
         - Notes: `ItemNotes`
         - When: `ItemWhen`
         - Deadline: `ItemDeadline`
         - Tags: `ItemTags`
         - List: `ItemArea`
       - `deadline` and `area` can be `null`. If Add To-Do fails on an empty Deadline or List,
         split it: Add To-Do with Title, Notes, When, Tags; then **If** `ItemDeadline` *has any
         value* → **Edit Items** (the added to-do) set Deadline; same for `ItemArea` → List.
    4. **Otherwise** — it exists:
       1. **Get Details of Things Items** → Status of `Found`.
       2. **If** Status is Open (not Completed, not Canceled):
          1. **Get Details of Things Items** → Notes of `Found`.
          2. **Match Text** `\nrev:([0-9a-f]{12})$` in those notes (anchored to the end) → **Get Group at Index** `1`.
             **Set Variable** `ThingsRev`.
          3. **If** `ThingsRev` *is not* `ItemRev` — **update it**:
             - **Edit Items** (Things), item `Found`: set Title `ItemTitle`, Notes `ItemNotes`
               (replace, not append), When `ItemWhen`, Deadline `ItemDeadline`, Tags `ItemTags`
               (replace, not add), List `ItemArea`.
             - If Edit Items cannot set a field, see the fallbacks in the checklist.
          4. **End If** (same revision → nothing to do)
       3. **End If** (completed or canceled in Things → nothing; Part A sends it up)
    5. **End If**
14. **End Repeat**
15. **Get Dictionary Value** `closed` from `Pull`. **Repeat with Each**:
    1. **Get Dictionary Value** `id` → `ClosedId`; `status` → `ClosedStatus`.
    2. **Find Items** (Things): Notes contains `tb:` + `ClosedId`, Status is Open, Limit 1.
       **Set Variable** `OpenMatch`.
    3. **If** `OpenMatch` *has any value*:
       - **If** `ClosedStatus` is `done` → **Edit Items** `OpenMatch`: Status Completed.
       - **Otherwise** → **Edit Items** `OpenMatch`: Status Canceled.
       - **End If**
    4. **End If** (no open match → already closed in Things, or never synced; nothing to do)
16. **End Repeat**

No notification on success. Run it once by hand from the Shortcuts app and check Things.

Things you will notice:

- **Edits you make in Things to a Bridge item are overwritten** the next time that task changes
  on the server (open decision 9). That includes extra tags you add.
- **Items with `area: null`** have no list and may land in the Inbox.
- **A to-do you complete in Things more than 7 days before the Shortcut next runs** stays open
  on the server forever (it is never sent, and the pull leaves completed Things items alone).
  Ask Claude to complete it.
- **Removing the `Bridge` tag** from an item stops its completion from being sent.
- **Speed.** Part B runs one Find Items per open task. With a few hundred tasks a run may take a
  while, and automations get limited background time. If runs time out, tell Claude; the fix is
  on the server side (send fewer items), not a more complicated Shortcut.

---

## 2. Automations

For each run time: Shortcuts → Automation → **+** → Personal Automation → **Time of Day**:

- Time: the run time; Repeat: Daily
- **Run Immediately** (not "Run After Confirmation")
- **Notify When Run**: off
- Action: Run Shortcut → `TB Sync`

Run times are **not decided yet** (open decision 1). Current proposal, after each updater run:

| Automation | Time |
|---|---|
| Morning | 7:30 AM |
| Midday | 12:30 PM |
| Evening | 6:30 PM |
| Night | 9:00 PM |

You originally asked for 6 AM, 10 AM, 2 PM and 8 PM. The proposal runs 30 minutes after the
updater (7 AM, 12 PM, 6 PM) so new tasks reach the phone the same morning, midday and evening.
Changing them only means editing these automations; nothing in the Worker depends on them.

---

## 3. On-device verification checklist

Fill this in and send the results to Claude (answers only, no task content).

| # | Question | Yes / No | If no, the fallback |
|---|---|---|---|
| 1 | Can **Find Items** filter by **notes contains** text? | | Build an index once per run: Find Items with Tags contains `Bridge` (any status), then for each item Match Text `\ntb:([0-9A-HJKMNP-TV-Z]{26})\nrev:[0-9a-f]{12}$` on its notes and keep a Dictionary of `tb id → item`. Look items up in that dictionary instead of calling Find Items per task. |
| 2 | Can **Find Items** filter by **completion date** ("in the last 7 days")? | | Find Items with Tags `Bridge` and Status Completed, then use the Shortcuts **Filter** action or an **If** on Completion Date inside the repeat. If completion date is not readable at all, send no `completed_at` (the server uses now). |
| 3 | Can **Find Items** filter by **tag**? | | Filter by notes containing `tb:` instead; every Bridge item has it. |
| 4 | Can **Find Items** return completed and canceled items (Logbook), not only open ones? | | Without it, step 13.2 cannot tell "completed in Things" from "missing" and would re-add completed items. Tell Claude before running the automation; do not enable it. |
| 5 | Can **Edit Items** mark an item **Completed**? | | `things:///update?id=<Things item id>&auth-token=<Things token>&completed=true` via **Open URLs**. Needs the Things URL authorization token (Things → Settings → General → Enable Things URLs → Manage) stored in a second Text action, and the item's Things id. **Open URLs brings Things to the foreground, so the phone must be unlocked**; it will not work in a locked automation. |
| 6 | Can **Edit Items** mark an item **Canceled**? | | Same as 5 with `canceled=true`. |
| 7 | Can **Edit Items** change **When**? | | URL scheme `things:///update?...&when=<when>` (unlocked only). Or, per CLAUDE.md 8.7: add a new to-do titled `Changed: <title>` with every field and leave the old one for you to close. |
| 8 | Can **Edit Items** change **Deadline**? | | As 7, with `deadline=<yyyy-mm-dd>`. |
| 9 | Can **Edit Items** replace **Tags**? | | As 7, with `tags=<comma-separated>`. |
| 10 | Can **Edit Items** change the **List / area**? | | As 7, with `list=<area title>`. |
| 11 | Does **Add To-Do** accept the `when` text `yyyy-mm-dd@HH:MM` **and create a reminder** (bell icon, alert fires)? | | Use **Open URLs** with `things:///add?title=...&notes=...&when=<when>&deadline=...&tags=...&list=...` (no token needed for adding; unlocked only). Tell Claude: the server can add separate date and time fields if Add To-Do takes a date picker. |
| 12 | Does **Add To-Do** accept `anytime` as When? | | Leave When empty for `anytime` (Shortcuts **If** `ItemWhen` is `anytime`). |
| 13 | Do the tags `!` and `!!` apply (also tested in SETUP.md step 16)? | | Switch to `P1` / `P2` (SETUP.md step 16). |
| 14 | Does an empty (`null`) Deadline or List break Add To-Do or Edit Items? | | Use the If-split described in step 13.3. |
| 15 | Does the automation run while the phone is **locked**? | | Things actions that need the app in the foreground fail while locked. Move run times to when you usually use the phone, and run `TB Sync` by hand after time away. |
| 16 | Does a full run finish without being cut off? (Run it from an automation with many open tasks.) | | Tell Claude the item count and roughly where it stopped. |
| 17 | Does the JSON `ok` value compare as `1`, `Yes` or `true` in an If? | | Use whichever works in steps 9 and 12. |

---

## 4. Troubleshooting

**`TB Sync: pull failed` or `completions failed`.** Run the Shortcut by hand with a **Quick
Look** action after Get Contents of URL to see the body. Bodies contain error codes, not task
content, on failure.

| Body | Meaning | Fix |
|---|---|---|
| `{"ok": false, "error": "unauthorized"}` (HTTP 401) | Token missing or wrong | Check the Text action holds the current `BRIDGE_TOKEN` and the header reads `Bearer ` + token with exactly one space. After a rotation, update the Text action. |
| `{"ok": false, "error": "bad_request", "detail": "..."}` | Body is not valid JSON, not an object with `items`, or over 64 KB | Check step 9's request body is JSON with an `items` array. |
| `{"ok": false, "error": "too_many_items"}` | More than 100 completions in one request | See the note after step 10. |
| `{"ok": false, "error": "rate_limited"}` or a Cloudflare block page (HTTP 429) | Too many requests from your address | Wait a minute. If it repeats, loosen the rate limiting rule (SETUP.md step 15). |
| `{"ok": false, "error": "internal"}` (HTTP 500) | Server or database failure | Check `https://tasks.hutlab.dev/v1/health` in Safari and the `health` workflow on GitHub. |
| A `results` entry with `"result": "not_found"` | The `tb:` id is not in the database | The Things item was created by something else or edited by hand. Cancel it in Things. |
| A `results` entry with `"result": "error"` and `detail` `invalid_id` or `invalid_completed_at` | The regular expression or date format step is wrong | Check steps 5.2 and 5.3.2. |

Exact error bodies and every error code: docs/API.md, Errors.

**A completed to-do came back.** Either it was deleted (deleting is never sent; complete or
cancel instead), or Part A did not find it (tag `Bridge` removed, or completed more than 7 days
before the run). Ask Claude to complete the task.

**Back after more than a week away.** The 7-day window means older completions are never sent.
Run `TB Sync` by hand right away. Anything completed earlier than 7 days ago: ask Claude to
complete those tasks.

**Check the server from the Mac:**

```sh
export BRIDGE_URL=https://tasks.hutlab.dev
read -rs BRIDGE_TOKEN && export BRIDGE_TOKEN    # paste, press Enter
./scripts/smoke.sh
unset BRIDGE_TOKEN
```

It prints status codes and counts only. If it passes and the phone still fails, the problem is in
the Shortcut (usually the token text or the header).
