# One-time setup

Everything here is done by hand, in this order. Each step says whether it is **one-time** or
**repeat on rotation** (rotation is in [README.md](../README.md#rotation)).

Risks to keep in mind while doing this:

- **Step 13 (first deploy) is the only step that touches DNS.** It must create `tasks.hutlab.dev`
  and nothing else. The apex `hutlab.dev` and its GitHub Pages records must not change. You list
  the records before and after and compare.
- **Secrets never go on a command line, in a file in the repository, or in a chat.** Every value
  is typed at a prompt or piped from a shell variable, as shown.
- Several screens below (Cloudflare dashboard, Claude settings, Things) are described from
  documentation and memory. Names may differ slightly; the intent of each step is stated so you
  can find the equivalent.

Commands assume the repository root as the working directory (`cd ~/path/to/task-bridge`) and
the GitHub repository `hutgrabber/task-bridge`. Adjust `--repo` if the name differs.

---

## 1. Install prerequisites on macOS — one-time

```sh
brew install node@22 jq age gh
node --version          # must be 22.6 or newer (the import script needs type stripping)
npm ci                  # installs Wrangler locally; .npmrc sets legacy-peer-deps
npx wrangler --version
gh auth login           # if gh is not signed in yet
```

Wrangler is always run through `npx` so the version pinned in `package-lock.json` is used.

## 2. Sign in to Cloudflare — one-time

```sh
npx wrangler login
npx wrangler whoami     # note the account id; you need it in step 9
```

## 3. Create the D1 database — one-time

```sh
npx wrangler d1 create tasks-bridge
```

Copy the `database_id` it prints. Open the config:

```sh
nvim wrangler.toml
```

Replace the placeholder `database_id = "00000000-0000-0000-0000-000000000000"` in the
`[[d1_databases]]` block with the real id. Keep `database_name = "tasks-bridge"`: the deploy and
backup workflows refer to that name.

## 4. Create the KV namespace for OAuth — one-time

The connector's OAuth library stores grants and tokens in Workers KV (decision D10 in
[DECISIONS.md](DECISIONS.md)). Task data stays in D1.

```sh
npx wrangler kv namespace create OAUTH_KV
```

It prints a block with `binding = "OAUTH_KV"` and an `id`. In `nvim wrangler.toml`, put that id
into the `[[kv_namespaces]]` block with `binding = "OAUTH_KV"` (add the block if it is not there
yet; the connector branch is expected to add it with a placeholder) (confirm against
docs/CONNECTOR.md).

```toml
[[kv_namespaces]]
binding = "OAUTH_KV"
id = "<id from the command>"
```

## 5. Apply the database migrations — one-time (later migrations run in the deploy workflow)

```sh
npx wrangler d1 migrations apply tasks-bridge --remote
npx wrangler d1 execute tasks-bridge --remote --command "SELECT name FROM sqlite_master WHERE type='table'"
```

You should see `tasks` and `task_events` (plus Cloudflare's own tables).

## 6. Set the allowed GitHub account — one-time

The connector lets exactly one GitHub account through, by numeric id (usernames can change).

```sh
curl -s https://api.github.com/users/hutgrabber | jq .id
```

In `nvim wrangler.toml`, add it under `[vars]` as a string:

```toml
[vars]
TIMEZONE = "America/Chicago"
ALLOWED_GITHUB_USER_ID = "<the number>"
```

This is not a secret. It is a variable so it shows in the config and the diff.

## 7. Create the GitHub OAuth App — one-time (client secret: repeat on rotation)

GitHub → Settings → Developer settings → OAuth Apps → New OAuth App:

| Field | Value |
|---|---|
| Application name | `tasks-bridge` |
| Homepage URL | `https://tasks.hutlab.dev` |
| Authorization callback URL | `https://tasks.hutlab.dev/callback` |
| Enable Device Flow | off |

After creating it, note the **Client ID** and click **Generate a new client secret**. Leave the
page open; the secret is shown once. You type both into Wrangler in the next step.

## 8. Enter the Worker secrets — one-time (repeat on rotation)

Wrangler prompts for each value; type or paste it at the prompt. If Wrangler asks whether to
create the Worker `tasks-bridge` because it does not exist yet, answer yes.

**`BRIDGE_TOKEN`** (the Shortcut's bearer token). Generate it into a shell variable and pipe it,
so the value is never typed on a command line, never in shell history, and never in a process
argument list (`printf` is a shell builtin):

```sh
BRIDGE_TOKEN_NEW="$(openssl rand -base64 48)"
printf '%s' "$BRIDGE_TOKEN_NEW" | npx wrangler secret put BRIDGE_TOKEN
printf '%s' "$BRIDGE_TOKEN_NEW" | pbcopy    # paste it into your password manager now
```

Save it in your password manager as "tasks-bridge BRIDGE_TOKEN". The iPhone Shortcut needs it
([SHORTCUTS.md](SHORTCUTS.md)), and you need it for `scripts/smoke.sh`. Then clear the clipboard
and the variable:

```sh
pbcopy < /dev/null
unset BRIDGE_TOKEN_NEW
```

**GitHub OAuth App values** (type at the prompt):

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

**`COOKIE_ENCRYPTION_KEY`**, only if the connector uses it (the prototype did not)
(confirm against docs/CONNECTOR.md):

```sh
KEY_NEW="$(openssl rand -hex 32)"
printf '%s' "$KEY_NEW" | npx wrangler secret put COOKIE_ENCRYPTION_KEY
unset KEY_NEW
```

Check what is set (names only, never values):

```sh
npx wrangler secret list
```

## 9. Cloudflare API token for GitHub Actions — one-time (repeat on rotation)

Cloudflare dashboard → My Profile → API Tokens → Create Token. Start from the **Edit Cloudflare
Workers** template and cut it down to the minimum:

| Scope | Permission | Why |
|---|---|---|
| Account | Workers Scripts: Edit | `wrangler deploy` |
| Account | D1: Edit | migrations in `deploy.yml`, export in `backup.yml` |
| Account | Workers KV Storage: Edit | only if deploy fails without it (binding the namespace) |
| Account | Account Settings: Read | Wrangler reads account details on some commands |
| Zone `hutlab.dev` | Workers Routes: Edit | the custom domain `tasks.hutlab.dev` |

- Account resources: only your account. Zone resources: only `hutlab.dev`.
- Remove anything else the template adds (R2, Pages, tail, memberships) unless a deploy fails
  without it.
- **Check the exact permission names in the dashboard**; Cloudflare renames them. If the first
  deploy fails on the custom domain with a permission error, the missing one is probably
  Zone → DNS: Edit. Adding it lets the token edit every record in `hutlab.dev`, apex included,
  so add it only if needed.
- Set an expiry date you will notice (for example one year) and put it in your calendar.

Store it in GitHub. `gh secret set` prompts for the value; paste it there:

```sh
gh secret set CLOUDFLARE_API_TOKEN --repo hutgrabber/task-bridge
gh variable set CLOUDFLARE_ACCOUNT_ID --repo hutgrabber/task-bridge --body "<account id from step 2>"
```

The account id is not a secret, so it is a variable (the workflows accept either).

## 10. Backup encryption key pair — one-time (repeat on rotation)

The nightly backup is encrypted with `age` to a public key. Only you hold the private key.

```sh
umask 077
age-keygen -o ~/tasks-bridge-backup.key
```

It prints `Public key: age1...`. Then:

1. Put the whole contents of `~/tasks-bridge-backup.key` into your password manager as a secure
   note ("tasks-bridge backup age key"). Optionally also on an offline USB drive.
2. Set the public key as a repository variable:

   ```sh
   gh variable set BACKUP_AGE_RECIPIENT --repo hutgrabber/task-bridge --body "$(age-keygen -y ~/tasks-bridge-backup.key)"
   ```

3. Delete the key file from the laptop (`rm ~/tasks-bridge-backup.key`). You restore it from
   the password manager only when you need to decrypt a backup.

The backup workflow refuses to run without this variable, so it never uploads a plaintext export.

## 11. Commit the config changes — one-time

`wrangler.toml` now has the D1 id, the KV id and `ALLOWED_GITHUB_USER_ID`. None of these are
secrets.

```sh
git diff wrangler.toml
git add wrangler.toml && git commit -m "Set D1, KV and allowlist ids"
```

## 12. List DNS records before the first deploy — one-time

Cloudflare dashboard → `hutlab.dev` → DNS → Records → Import and Export → **Export**. Save as
`~/dns-before.txt`. Also from the terminal:

```sh
dig +short hutlab.dev A     > ~/dig-before.txt
dig +short www.hutlab.dev  >> ~/dig-before.txt
dig +short tasks.hutlab.dev
```

The apex should show GitHub Pages addresses (185.199.108.153 to 185.199.111.153).
`tasks.hutlab.dev` should be empty.

## 13. First deploy — one-time

Either merge the reviewed branch into `main` (the `deploy` workflow tests, applies migrations,
deploys, and checks `/v1/health`), or deploy from the laptop:

```sh
npm run typecheck && npm test
npx wrangler deploy
```

Then compare DNS:

```sh
dig +short hutlab.dev A     > ~/dig-after.txt
dig +short www.hutlab.dev  >> ~/dig-after.txt
diff ~/dig-before.txt ~/dig-after.txt && echo "apex unchanged"
dig +short tasks.hutlab.dev
```

Export the DNS records again to `~/dns-after.txt` and run
`diff ~/dns-before.txt ~/dns-after.txt`. The only acceptable difference is a record for
`tasks.hutlab.dev` (custom domain records may not appear in the export at all; that is also
fine). **If anything for `hutlab.dev`, `www`, or a GitHub Pages record changed, stop:** remove
the custom domain under Workers & Pages → `tasks-bridge` → Settings → Domains & Routes, restore
the record from `~/dns-before.txt`, and investigate before deploying again.

`wrangler.toml` sets `workers_dev = false` and `preview_urls = false`, so the Worker has no
`*.workers.dev` address.

## 14. Run the smoke test — repeat after every rotation and deploy

```sh
export BRIDGE_URL=https://tasks.hutlab.dev
read -rs BRIDGE_TOKEN && export BRIDGE_TOKEN    # paste from the password manager, press Enter
./scripts/smoke.sh
unset BRIDGE_TOKEN
```

Expected: `PASS health`, `PASS unauthenticated request rejected`, `PASS authenticated request
accepted`. It prints status codes and counts only.

## 15. Cloudflare rate limiting rule — one-time

Dashboard → `hutlab.dev` → Security → WAF → Rate limiting rules → Create rule.

- **Check first:** how many rate limiting rules the free plan allows (from memory: one) and which
  period and block-duration options it offers (from memory: 10 seconds only). Fit the rule to
  what is offered.
- Name: `tasks-bridge`.
- Expression (Edit expression):

  ```
  (http.host eq "tasks.hutlab.dev" and (
     starts_with(http.request.uri.path, "/v1/")
     or http.request.uri.path eq "/mcp"
     or http.request.uri.path eq "/authorize"
     or starts_with(http.request.uri.path, "/oauth/")))
  ```

- Counting characteristic: IP address.
- Threshold: about 30 requests per 10 seconds. A Shortcut run makes 2 requests; a Claude session
  makes a few dozen at most.
- Action: Block, for the shortest duration offered.

Why the OAuth paths: client registration at `/oauth/register` is unauthenticated, and each
registration costs a KV write. The KV free tier allows about 1,000 writes a day, so a flood could
block connector sign-in for the rest of the day (decision D11).

## 16. Create the Things areas and tags — one-time

On the iPhone, in Things. Titles must match exactly, including case: tags and areas that do not
exist are silently not applied.

**Areas** (Lists → New List → New Area): `Work`, `Mentoring`, `Bills`, `Home`, `Shopping`,
`Travel`, `Blog`, `Learning`, `Personal`.

**Tags** (open any to-do → Tags → Manage Tags → New Tag): `!`, `!!`, `Urgent`, `Waiting`,
`Bridge`.

**Test `!` and `!!`.** In Safari on the phone, open:

```
things:///add?title=Tag%20test&tags=Bridge,!,!!
```

Things opens and creates "Tag test". Check that all three tags are on it, then delete the test
to-do (it has no `tb:` line, so deleting it is safe). Also record the result in the checklist in
[SHORTCUTS.md](SHORTCUTS.md#3-on-device-verification-checklist).

If `!` or `!!` did not apply, use `P1` and `P2` instead (open decision 7):

1. Create tags `P1` and `P2` in Things.
2. `nvim src/config.ts`: set `TAG_HIGH = "P1"` and `TAG_MEDIUM = "P2"`.
3. Run tests, commit, deploy. Every revision hash changes, so the next Shortcut run edits every
   item once.

## 17. Add the connector in Claude — one-time (repeat after revoking grants)

Claude → Settings → Connectors → Add custom connector (confirm against docs/CONNECTOR.md):

- Name: `tasks-bridge`
- URL: `https://tasks.hutlab.dev/mcp` (exactly this; tokens are bound to it)
- Leave any client id and secret fields empty (Claude registers itself).

Click Connect. You are sent to `tasks.hutlab.dev`, then GitHub. Sign in as `hutgrabber` and
approve. Any other GitHub account is refused after sign-in.

Test in a new chat: "Using tasks-bridge, list my open tasks." Expect an empty list before the
import.

## 18. Run the Notion import — one-time

Create a Notion internal integration (notion.so → Settings → Connections → Develop or manage
integrations → New integration) with **Read content** only. Open the Todos database → `...` →
Connections → add the integration.

```sh
read -rs NOTION_TOKEN && export NOTION_TOKEN        # paste, press Enter
node --experimental-strip-types scripts/import-notion.ts --remote           # dry run
```

The output is counts and Notion page ids only. Check:

- `total pages` roughly matches the Todos database.
- `skipped with errors` and the error list. Each line is a page id and an error code (unknown
  option value, invalid date, empty title). Fix those pages in Notion or accept losing them.
- The **cleanup** counts: imported rows that break a connector entry rule (title over 8 words,
  emoji, digit runs, links or amounts in notes, events without times, bills without a due date,
  tracking rows without `waiting_on`). They import as-is, but Claude cannot edit such a row
  through the connector until the broken field is fixed (decision D12). Expect to ask Claude to
  clean them up, or accept them on old closed rows.
- `completed_at fallbacks`: done rows without "Completed on" get the page's last edited time.

If the first run fails with 400 or 404 from Notion, the endpoint or version header written from
memory is wrong; see the comment at the top of `scripts/import-notion.ts`.

When the counts look right:

```sh
node --experimental-strip-types scripts/import-notion.ts --apply --remote
node --experimental-strip-types scripts/import-notion.ts --remote           # should show to_insert 0
unset NOTION_TOKEN
```

Then delete the Notion integration (it is no longer needed). The import never writes to Notion.
Retiring Notion Todos is your call (open decision 10: after two weeks of parallel running).

## 19. Build the Shortcuts — one-time

Follow [SHORTCUTS.md](SHORTCUTS.md), including its on-device verification checklist. Tell Claude
the checklist results; the Worker is adjusted to what the device supports.

## 20. Install the updater prompt — one-time

Follow [UPDATER.md](UPDATER.md). Disable the old Notion updater the same day, so two jobs do not
write tasks at once.

---

## Final checklist

| # | Check | Done |
|---|---|---|
| 1 | `node --version` is 22.6 or newer; `jq`, `age`, `gh` installed | |
| 2 | `wrangler.toml` has the real D1 id, KV id, `ALLOWED_GITHUB_USER_ID` | |
| 3 | Remote migrations applied (`tasks`, `task_events` exist) | |
| 4 | `npx wrangler secret list` shows `BRIDGE_TOKEN`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` (and `COOKIE_ENCRYPTION_KEY` if used) | |
| 5 | `BRIDGE_TOKEN` and the age private key are in the password manager; key file deleted from disk | |
| 6 | GitHub has secret `CLOUDFLARE_API_TOKEN`, variables `CLOUDFLARE_ACCOUNT_ID` and `BACKUP_AGE_RECIPIENT` (`gh secret list`, `gh variable list`) | |
| 7 | Deployed; `dig` shows the apex unchanged; `tasks.hutlab.dev` resolves | |
| 8 | `scripts/smoke.sh` passes | |
| 9 | Rate limiting rule active | |
| 10 | Things areas and tags exist; `!`/`!!` tested | |
| 11 | Connector added in Claude and signed in; test list works | |
| 12 | Notion import applied; second dry run shows nothing to insert | |
| 13 | Shortcuts built; verification checklist filled in | |
| 14 | Updater installed; old Notion updater disabled | |
| 15 | Manually run `backup` once (`gh workflow run backup.yml --repo hutgrabber/task-bridge`) and check an artifact appears (`gh run list --workflow backup.yml`) | |
| 16 | Manually run `health` once (`gh workflow run health.yml --repo hutgrabber/task-bridge`) | |

## What repeats on rotation

`BRIDGE_TOKEN` (step 8 plus the Shortcut), the GitHub client secret (steps 7 and 8), the
Cloudflare API token (step 9), the backup key pair (step 10), and connector sign-in after
revoking grants (step 17). Details in [README.md](../README.md#rotation).
