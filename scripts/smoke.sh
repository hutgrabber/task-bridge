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

# 3. Auth: correct token passes the check (endpoint may still be 404 until phase 4).
#    The header goes through a bash-internal printf into curl's config reader,
#    so the token never appears in a process argument list.
auth_code="$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' \
  -K <(printf 'header = "Authorization: Bearer %s"\n' "$BRIDGE_TOKEN") \
  "$base/v1/pull")"
if [[ "$auth_code" == "401" ]]; then
  echo "FAIL authenticated request rejected: status=401 (check BRIDGE_TOKEN)"
  exit 1
fi
echo "PASS authenticated request accepted by auth layer: status=$auth_code"
