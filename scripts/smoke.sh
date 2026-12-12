#!/usr/bin/env bash
# Smoke test for a deployed tasks-bridge Worker.
# Inputs (environment only, never arguments):
#   BRIDGE_URL    e.g. https://tasks.hutlab.dev
#   BRIDGE_TOKEN  the REST bearer token
# Prints status codes and counts only. Never prints task content or the token.
set -euo pipefail

: "${BRIDGE_URL:?set BRIDGE_URL}"
: "${BRIDGE_TOKEN:?set BRIDGE_TOKEN}"

base="${BRIDGE_URL%/}"

# 1. Health: unauthenticated, must be 200 with db reachable.
health_body="$(curl -sS --max-time 15 -w '\n%{http_code}' "$base/v1/health")"
health_code="$(printf '%s' "$health_body" | tail -n1)"
health_json="$(printf '%s' "$health_body" | sed '$d')"
if [[ "$health_code" != "200" ]] || [[ "$(printf '%s' "$health_json" | jq -r '.db // empty')" != "reachable" ]]; then
  echo "FAIL health: status=$health_code"
  exit 1
fi
echo "PASS health: status=200 db=reachable"

# 2. Auth: no token must be 401.
noauth_code="$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' "$base/v1/pull")"
if [[ "$noauth_code" != "401" ]]; then
  echo "FAIL unauthenticated pull: status=$noauth_code (expected 401)"
  exit 1
fi
echo "PASS unauthenticated request rejected: status=401"

# Authenticated requests: the header goes through a bash-internal printf into curl's config
# reader (process substitution), so the token never appears in a process argument list.
auth_config() {
  printf 'header = "Authorization: Bearer %s"\n' "$BRIDGE_TOKEN"
}

# 3. Pull: must be 200 with ok=true. Prints counts only.
pull_body="$(curl -sS --max-time 15 -w '\n%{http_code}' -K <(auth_config) "$base/v1/pull")"
pull_code="$(printf '%s' "$pull_body" | tail -n1)"
pull_json="$(printf '%s' "$pull_body" | sed '$d')"
if [[ "$pull_code" == "401" ]]; then
  echo "FAIL authenticated pull rejected: status=401 (check BRIDGE_TOKEN)"
  exit 1
fi
if [[ "$pull_code" != "200" ]] || [[ "$(printf '%s' "$pull_json" | jq -r '.ok' 2>/dev/null || echo invalid)" != "true" ]]; then
  echo "FAIL pull: status=$pull_code"
  exit 1
fi
pull_items="$(printf '%s' "$pull_json" | jq -r '.counts.items // "missing"' 2>/dev/null || echo invalid)"
pull_closed="$(printf '%s' "$pull_json" | jq -r '.counts.closed // "missing"' 2>/dev/null || echo invalid)"
echo "PASS pull: status=200 items=$pull_items closed=$pull_closed"

# 4. Complete with an empty batch: must be 200, ok=true, every count zero. Writes nothing.
complete_body="$(curl -sS --max-time 15 -w '\n%{http_code}' -K <(auth_config) \
  -X POST -H 'Content-Type: application/json' --data '{"items":[]}' "$base/v1/complete")"
complete_code="$(printf '%s' "$complete_body" | tail -n1)"
complete_json="$(printf '%s' "$complete_body" | sed '$d')"
complete_ok="$(printf '%s' "$complete_json" | jq -r '.ok' 2>/dev/null || echo invalid)"
complete_sum="$(printf '%s' "$complete_json" | jq -r '(.counts // {}) | [.[]] | add // "missing"' 2>/dev/null || echo invalid)"
if [[ "$complete_code" != "200" ]] || [[ "$complete_ok" != "true" ]] || [[ "$complete_sum" != "0" ]]; then
  echo "FAIL empty complete: status=$complete_code ok=$complete_ok count_sum=$complete_sum"
  exit 1
fi
echo "PASS empty complete: status=200 all counts zero"
