#!/usr/bin/env bash
# Deploy preflight for actions/cloudflare-deploy and actions/cloudflare-preview:
# fail fast, before wrangler runs, when the job's own Cloudflare token cannot
# deploy. Uses only that token, and needs no permission beyond its own.
#
#   1. Verify the token as itself: GET /accounts/<id>/tokens/verify for an
#      account-owned token (voidflow mints those), or /user/tokens/verify for
#      a user-owned cfut_ token when no account id is given. That endpoint
#      requires no permission. Anything but status "active" fails the job; an
#      expiry inside the 14-day rotation window warns.
#   2. Probe what it can do: verify proves the token is valid, not that it is
#      scoped to the right Worker. With WORKER set, read that Worker's
#      settings, and fail when the token cannot. Without it, list the
#      account's Workers and only warn when the token sees none.
#
# Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (optional), WORKER
# (optional), RUNNER_TEMP. The API base is fixed: the token only ever goes to
# api.cloudflare.com (tests stub curl instead of redirecting the base).
set -euo pipefail

api="https://api.cloudflare.com/client/v4"
token="${CLOUDFLARE_API_TOKEN:-}"
account="${CLOUDFLARE_ACCOUNT_ID:-}"
worker="${WORKER:-}"
renew_days=14

if [ -z "$token" ]; then
  echo "::error title=Cloudflare token preflight::cloudflare-api-token is empty. Check that the job sets its environment and that CLOUDFLARE_API_TOKEN exists there; 'voidflow apply tokens' mints the token and sets that secret." >&2
  exit 1
fi
if [ -n "$account" ] && ! [[ "$account" =~ ^[0-9a-f]{32}$ ]]; then
  echo "::error title=Cloudflare token preflight::cloudflare-account-id is not a Cloudflare account id (32 hex characters)." >&2
  exit 1
fi
if [ -n "$worker" ] && ! [[ "$worker" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo "::error title=Cloudflare token preflight::worker must be a Worker name ([A-Za-z0-9_-])." >&2
  exit 1
fi

# The probe needs the account. Asked for, it must run, so fail closed rather
# than let a migration or deploy run with an unprobed token.
if [ -n "$worker" ] && [ -z "$account" ]; then
  echo "::error title=Cloudflare token preflight::worker is set but cloudflare-account-id is empty; the capability probe needs the account id. Pass cloudflare-account-id, or drop worker." >&2
  exit 1
fi

tmp=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/cf-preflight.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
# The token goes to curl from a 0600 file, never on its command line.
(umask 077; printf 'Authorization: Bearer %s\n' "$token" > "$tmp/auth")

# GET a path; the body lands in $tmp/body, the HTTP status is printed.
get() {
  curl -sS --max-time 20 -o "$tmp/body" -w '%{http_code}' -H "@$tmp/auth" "$api$1"
}
errors() {
  jq -r '[(.errors // [])[] | "\(.code) \(.message)"] | join("; ")' "$tmp/body" 2>/dev/null || echo "response was not JSON"
}
ok() {
  [ "$(jq -r '.success // false' "$tmp/body" 2>/dev/null)" = true ]
}

if [ -n "$account" ]; then
  verify="/accounts/$account/tokens/verify"
elif [[ "$token" == cfut_* ]]; then
  verify="/user/tokens/verify"
else
  echo "::notice title=Cloudflare token preflight::No cloudflare-account-id, so the token was not verified (account-owned tokens verify under their account). Pass cloudflare-account-id to check it before deploying."
  exit 0
fi

if ! status=$(get "$verify"); then
  echo "::error title=Cloudflare token preflight::could not reach the Cloudflare API to verify the token." >&2
  exit 1
fi
if ! ok; then
  echo "::error title=Cloudflare token preflight::Cloudflare does not accept this token (GET $verify: HTTP $status, $(errors)). It is wrong, deleted, or belongs to another account; run 'voidflow plan tokens' and rotate it with 'voidflow apply tokens'." >&2
  exit 1
fi

state=$(jq -r '.result.status // "unknown"' "$tmp/body")
expires=$(jq -r '.result.expires_on // empty' "$tmp/body")
if [ "$state" != active ]; then
  echo "::error title=Cloudflare token preflight::the Cloudflare token is $state${expires:+ (expires_on $expires)}, not active; rotate it with 'voidflow apply tokens'." >&2
  exit 1
fi
if [ -n "$expires" ]; then
  # jq does the date math, so it is the same on GNU and BSD.
  left=$(jq -nr --arg e "$expires" '($e | sub("\\.[0-9]+"; "") | fromdateiso8601) - now | . / 86400 | floor' 2>/dev/null || echo "")
  if [ -n "$left" ] && [ "$left" -lt "$renew_days" ]; then
    echo "::warning title=Cloudflare token preflight::the Cloudflare token expires in ${left}d ($expires); rotate it with 'voidflow apply tokens'."
  fi
fi
echo "Cloudflare token active${expires:+, expires $expires}"

if [ -z "$account" ]; then
  echo "No cloudflare-account-id: skipping the capability probe."
  exit 0
fi
if [ -n "$worker" ]; then
  path="/accounts/$account/workers/scripts/$worker/settings"
  status=$(get "$path") || {
    echo "::error title=Cloudflare token preflight::could not reach the Cloudflare API to probe the token." >&2
    exit 1
  }
  if ! ok; then
    echo "::error title=Cloudflare token preflight::the token is active but cannot read Worker $worker (GET $path: HTTP $status, $(errors)). It is likely scoped to another Worker, or the Worker does not exist; check 'voidflow plan tokens'." >&2
    exit 1
  fi
  echo "Token can read Worker $worker"
else
  path="/accounts/$account/workers/scripts"
  status=$(get "$path") || status=000
  count=$(jq -r 'if .success then (.result | length) else -1 end' "$tmp/body" 2>/dev/null || echo -1)
  if [ "$count" -lt 1 ]; then
    echo "::warning title=Cloudflare token preflight::the token is active but sees no Worker in account $account (HTTP $status); the deploy may fail on scope. Pass the worker input to make this a hard check."
  fi
fi
