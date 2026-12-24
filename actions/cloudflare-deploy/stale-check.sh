#!/usr/bin/env bash
# Stale check for actions/cloudflare-deploy (input skip-stale): writes
# stale=true when the run's branch has moved past the commit being deployed.
# Env: REPO, REF, SHA, GH_TOKEN, GITHUB_OUTPUT.
set -euo pipefail

if [[ "$REF" != refs/heads/* ]]; then
  echo "::notice title=Stale check::$REF is not a branch, so there is no newer commit to compare with; deploying."
  echo "stale=false" >> "$GITHUB_OUTPUT"
  exit 0
fi

branch="${REF#refs/heads/}"
if ! head=$(gh api "repos/$REPO/git/ref/$(jq -rn --arg r "heads/$branch" '$r | split("/") | map(@uri) | join("/")')" --jq .object.sha) || [ -z "$head" ]; then
  echo "::error title=Stale check::Could not read the head of $branch. skip-stale needs contents: read."
  exit 1
fi

if [ "$head" = "$SHA" ]; then
  echo "stale=false" >> "$GITHUB_OUTPUT"
else
  echo "::notice title=Stale deploy skipped::$branch is at $head, not $SHA."
  echo "stale=true" >> "$GITHUB_OUTPUT"
fi
