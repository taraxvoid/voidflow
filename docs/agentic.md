# Agentic workflows

Experimental ([`STABILITY.md`](../STABILITY.md#experimental)).

A [gh-aw](https://github.github.com/gh-aw/) package in [`agentic/`](../agentic/).
Each workflow is Markdown you install into your repo and compile there, so it
runs with your repo's permissions, secrets and (for private repos) private logs.
deps-review runs on Claude with keyless Anthropic auth (see
[Credentials](#credentials)).

```sh
gh extension install github/gh-aw --pin v1.2.2
gh aw add taraxvoid/voidflow/agentic@vX.Y.Z   # pin a release, like the workflows
gh aw compile && git add .github/workflows && git commit -m "ci: add voidflow agentic workflows"
```

`gh aw update` brings later releases in and refuses a major without `--major`.
Keep the locks honest with the reusable check, which recompiles with a pinned
gh-aw and fails when a committed `.lock.yml` is stale or missing:

```yaml
  agentic-locks:
    uses: taraxvoid/voidflow/.github/workflows/agentic-locks.yml@<sha> # vX.Y.Z
```

## deps-review

> **Deprecated.** deps-review, its gate workflow, the `deps-signals` bin and the
> `deps-review-automerge` Renovate preset keep working for the rest of 1.x and
> are removed in the next major. Don't start using them.

### Moving off deps-review

voidflow ships no replacement check. The base Renovate preset still holds
updates back for its release-age delay, and the
[Socket scanner](workflows.md) can check installs; review and merge dependency
PRs yourself, or put a third-party dependency review tool in the required
checks.

Go in this order, so nothing merges unreviewed and no PR waits for a check that
never comes:

1. Remove `github>taraxvoid/voidflow:deps-review-automerge` from `extends` in
   your Renovate config, and turn off auto-merge on open dependency PRs that
   already have it.
2. Remove `deps-review` from the required checks: `rulesets.checks` in
   `voidflow.config.ts`, then `voidflow apply rulesets`.
3. Delete the `deps-review-gate` job, `.github/workflows/deps-review.md` and its
   `.lock.yml`. Keep the `agentic-locks` job if you have other gh-aw workflows.
4. Delete the `ANTHROPIC_*` Actions variables and the federation rule if nothing
   else uses them.

`init --enable-agentic` still installs deps-review; `--skip agentic` leaves it
out, along with `agentic.yml`.

### What it does

Reviews Renovate and Dependabot PRs beyond "CI passed". Two parts, so a
compromised package can't talk its way to a merge:

- **The agent** reads the release notes between the two versions, checks them
  against what your code actually uses, and leaves a comment with the evidence
  and a `low-risk` or `needs-you` label. It treats every upstream
  string as untrusted and proposes a verdict; it never approves, merges,
  pushes or posts the check.
- **The gate job** (deterministic, runs after the agent) recomputes the hard
  signals with the `deps-signals` bin, which reads no free text: update type
  (patch or minor on 1.0+ only), a publisher who didn't publish or maintain the
  previous version, added install scripts, dropped provenance, new
  dependencies, action pins that don't match their tag, lockfile-only changes,
  any file outside `package.json`, lockfiles and workflows, and a workflow
  change beyond its `uses:` pins and `# renovate:` annotated versions. It
  posts the `deps-review` check on the exact commit the agent reviewed: green
  only when the agent said low risk **and** `deps-signals` is clean. Anything
  it can't verify is red. It runs `deps-signals` from outside the PR checkout,
  so the PR's `bunfig.toml` or `.npmrc` can't run code in a job that can post
  checks.

Human PRs never start it.

### Credentials

No secrets. The agent runs Claude through Anthropic Workload Identity
Federation: the job mints a GitHub OIDC token (`id-token: write`, which grants
nothing on the repo) and exchanges it for a short-lived Anthropic one.

1. In the Anthropic Console, create a service account and a federation rule
   for GitHub Actions. The rule must match every OIDC subject deps-review
   runs under: `pull_request` runs (the bots' PRs) and the refs you start
   manual `workflow_dispatch` runs from, not only `refs/heads/main`.
   Write the subject the way your repo's tokens spell it. A repo on GitHub's
   immutable subject format puts the owner and repo ids in it
   (`repo:<owner>@<owner id>/<repo>@<repo id>:pull_request`), so a rule
   written for `repo:<owner>/<repo>:pull_request` never matches, and the
   agent fails with "Anthropic OIDC token unavailable; retry shortly" (503).
   `voidflow init --enable-agentic` prints the exact subjects, and so does a
   successful `voidflow apply settings` with `settings.enable: ['agentic']` in
   `voidflow.config.ts`. With a custom subject template, or when the lookup
   fails, they print generic wording instead. The repo's
   `actions/oidc/customization/sub` REST endpoint reports the prefix as
   `sub_claim_prefix`.
2. Add its ids as Actions **variables** (not secrets; they are identifiers):
   `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`,
   `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID`.

Runs are capped at 50 AI credits each and 200 a day (`max-ai-credits`,
`max-daily-ai-credits`; 1 credit is $0.01).

For another engine, replace the installed workflow's `engine:` block after
`gh aw add`: remove Claude's `auth:` block, set that engine's options (for
Copilot, `copilot-sdk: true`, which `web-fetch` needs) and its credentials
(for Copilot, `COPILOT_GITHUB_TOKEN` as an Actions secret and again as a
Dependabot secret). Also remove `id-token: write`. `--engine` alone isn't
enough: it leaves the Anthropic `auth:` block behind. That copy then differs
from the package, so `gh aw update` has to merge your edit on every release.

Roll it out in stages:

1. **Shadow.** Install it and read its verdicts for a few weeks. Nothing merges.
2. **Gate.** Make `deps-review` a required check, post it on everyone else's
   PRs with the gate workflow, and let Renovate automerge low-risk updates:

   ```yaml
     deps-review-gate:
       uses: taraxvoid/voidflow/.github/workflows/deps-review-gate.yml@<sha> # vX.Y.Z
       permissions:
         checks: write
         contents: read
         pull-requests: read
   ```

   The gate passes a PR that changes no lockfile, no package manager config
   (`.npmrc`, `.yarnrc.yml`, `pnpm-workspace.yaml`, `bunfig.toml`,
   `.pnpmfile.cjs`, anything under `.yarn/`) and no dependency field of any
   `package.json`; a file renamed away from one of those names counts. One
   that does (an agent's or a contributor's) fails as
   "Needs you" with the files listed, since nothing reviewed those
   dependencies: review them, then merge with an admin bypass. It fails
   closed: a `package.json` it cannot read or parse is listed too, a PR near
   GitHub's 3000-file listing limit fails, and if the file list itself cannot
   be fetched the step errors and posts no check, so the required check stays
   unmet.

   ```json
   { "extends": ["github>taraxvoid/voidflow", "github>taraxvoid/voidflow:deps-review-automerge"] }
   ```

   The opt-in preset automerges patch, minor, digest and pin updates on 1.0+
   versions through GitHub auto-merge, which
   waits for every required check on the current head; a Renovate rebase is
   re-reviewed before it can merge. Enable "Allow auto-merge" in the repo.
   Dependabot can't automerge itself: run `gh pr merge --auto --squash` on its
   PRs from a workflow, and the required check still gates the merge.
3. **Wider.** Add update classes (0.x minors, grouped monorepos) only with
   evidence from stage 2. Majors stay human.
