#!/usr/bin/env bash
# Upserts the pull request comment for one Preview: one comment per Preview,
# found by its marker, so other bots' comments are never edited. STATE is
# ready, failed or deleted. A failed or deleted Preview edits the comment in
# place, so the PR never shows a link to a build it no longer serves.
set -euo pipefail

: "${GH_REPO:?}" "${PR_NUMBER:?}" "${PREVIEW_NAME:?}" "${STATE:?}"
SHA="${SHA:-}"
server="${GITHUB_SERVER_URL:-https://github.com}"
run_url="$server/$GH_REPO/actions/runs/${GITHUB_RUN_ID:-0}"
[ -n "${GITHUB_RUN_ATTEMPT:-}" ] && run_url="$run_url/attempts/$GITHUB_RUN_ATTEMPT"
short="${SHA:0:7}"
commit="[\`$short\`]($server/$GH_REPO/pull/$PR_NUMBER/commits/$SHA)"
[ -z "$SHA" ] && commit="-"
updated=$(date -u '+%b %-d, %Y %H:%M UTC')
name="\`$PREVIEW_NAME\`"
[ -n "${INPUT_ENV:-}" ] && name="$name (env \`$INPUT_ENV\`)"

marker="<!-- voidflow-cloudflare-preview:$PREVIEW_NAME -->"
existing=$(gh api --paginate "repos/$GH_REPO/issues/$PR_NUMBER/comments" \
  --jq ".[] | select(.body | startswith(\"$marker\")) | {id, body} | @base64" | head -n1)
id=""
old_url=""
if [ -n "$existing" ]; then
  json=$(printf '%s' "$existing" | base64 -d)
  id=$(printf '%s' "$json" | jq -r .id)
  # The last good Preview URL, kept in a hidden line so a failed build can
  # still point at it.
  old_url=$(printf '%s' "$json" | jq -r .body \
    | sed -n 's/^<!-- voidflow-preview-url:\(https:\/\/[^ ]*\) -->$/\1/p' | head -n1)
fi

case "$STATE" in
  ready)
    : "${PREVIEW_URL:?}"
    url="$PREVIEW_URL"
    title="Cloudflare Preview ready"
    status="Ready"
    [ -n "${DEPLOYMENT_URL:-}" ] && status="Ready ([this deployment]($DEPLOYMENT_URL))"
    link="[$(printf '%s' "$url" | sed 's|^https://||')]($url)"
    note="The Preview URL always serves this PR's latest successful deployment. This comment updates on every push."
    ;;
  failed)
    url="$old_url"
    title="Cloudflare Preview failed"
    status="Failed ([logs]($run_url))"
    if [ -n "$url" ]; then
      link="[$(printf '%s' "$url" | sed 's|^https://||')]($url)"
      note="This push did not deploy. The Preview URL still serves the last successful deployment."
    else
      link="none yet"
      note="No Preview has deployed for this PR yet. The logs say what to fix."
    fi
    ;;
  deleted)
    # Nothing to mark as deleted if no comment was ever posted.
    [ -z "$id" ] && exit 0
    url=""
    title="Cloudflare Preview deleted"
    status="Deleted"
    link="-"
    note="The PR is closed, so its Preview was removed."
    ;;
  *)
    echo "::error::unknown STATE '$STATE'" >&2
    exit 1
    ;;
esac

body="$marker"
[ -n "$url" ] && body="$body
<!-- voidflow-preview-url:$url -->"
body="$body
### $title

| Name | Status | Preview | Commit | Updated |
| :-- | :-- | :-- | :-- | :-- |
| $name | $status | $link | $commit | $updated |

<sub>$note [Workflow run]($run_url).</sub>"

if [ -n "$id" ]; then
  gh api -X PATCH "repos/$GH_REPO/issues/comments/$id" -f body="$body" > /dev/null
else
  gh api -X POST "repos/$GH_REPO/issues/$PR_NUMBER/comments" -f body="$body" > /dev/null
fi
