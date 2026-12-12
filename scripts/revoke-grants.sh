#!/usr/bin/env bash
# Revoke every connector OAuth grant and token (decision D11).
#
# Deletes from the OAUTH_KV namespace, using the key prefixes of
# @cloudflare/workers-oauth-provider 1.4.x (checked in its dist/oauth-provider.js):
#   grant:<userId>:<grantId>             grants (refresh tokens live inside them)
#   token:<userId>:<grantId>:<tokenId>   access tokens
#   transaction:<hash>                   sign-ins in progress (so none completes afterwards)
# Registered clients (client:...) are kept; Claude simply signs in again.
#
# Dry run by default: prints counts only. Never prints key names or values.
#
#   scripts/revoke-grants.sh                 dry run against the deployed (remote) namespace
#   scripts/revoke-grants.sh --apply         delete for real (remote)
#   scripts/revoke-grants.sh --local         dry run against local dev storage
#   scripts/revoke-grants.sh --local --apply
#
# Needs: npx (wrangler from this repo), jq. Run from the repository root.
set -euo pipefail
export WRANGLER_HIDE_BANNER=true

mode="--remote"
apply=0
for arg in "$@"; do
  case "$arg" in
    --apply) apply=1 ;;
    --remote) mode="--remote" ;;
    --local) mode="--local" ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

command -v jq >/dev/null || { echo "jq is required" >&2; exit 2; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

total=0
for prefix in grant: token: transaction:; do
  # Key names only (JSON array of strings); values are never fetched.
  npx --no-install wrangler kv key list --binding OAUTH_KV "$mode" --prefix "$prefix" 2>/dev/null \
    | jq '[.[].name]' > "$tmp/${prefix%:}.json"
  n="$(jq 'length' "$tmp/${prefix%:}.json")"
  printf '%-12s %s\n' "$prefix" "$n"
  total=$((total + n))
done
echo "total        $total"

if [[ "$apply" -ne 1 ]]; then
  echo "dry run ($mode): nothing deleted. Re-run with --apply to delete."
  exit 0
fi

for prefix in grant token transaction; do
  if [[ "$(jq 'length' "$tmp/$prefix.json")" -gt 0 ]]; then
    npx --no-install wrangler kv bulk delete "$tmp/$prefix.json" --binding OAUTH_KV "$mode" --force >/dev/null
  fi
done
echo "deleted $total keys ($mode). Every connector session must sign in again."
echo "Access tokens already cached by clients stop working at once: /mcp checks KV on every request."
