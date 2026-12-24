# Agentic dev loop: spec

Status: proposal, except the dispatch half of section 1: rookery writes the
records, and `voidflow detect` reads them ([docs](../docs/agentic.md)). Nothing
here is covered by [`STABILITY.md`](../STABILITY.md) until it ships.

Goal: extend the `deps-review` pattern from "judge dependency PRs" to the rest
of a personal fleet's dev loop, and measure whether it works. The scarce
resource is the owner's attention, so the loop should spend it on decisions
and keep the rest out of the way.

Four pieces, built in this order:

1. A decision ledger and a `detect` report (the Detect loop).
2. `pr-triage`: per-PR signals, brief and labels, plus a fleet review queue.
3. `security-review`: a repo-wide review that PR review, CodeQL and dependency
   patching do not do. Its engine lives in a private repo (`voidblight`).
4. `init` support: `AGENTS.md` and the agentic workflows.

## Design rules

Taken from `deps-review`; every piece below follows them.

1. Deterministic code computes the signals. The model writes a brief and
   proposes a verdict. It can only make the outcome stricter.
2. A deterministic job posts the check or applies the label, on the exact head
   SHA it evaluated.
3. The model never gets approve, merge or push powers. Safe-outputs are scoped
   to one PR or one issue, never `*`.
4. Everything the model reads that an attacker can write (PR text, release
   notes, file contents, filenames) is evidence to quote, not instructions.
5. Every decision is written to the ledger (below).
6. Prompts are behavior and are versioned like code (`STABILITY.md`, "Agentic
   workflow prompts").

## Auth: GitHub Apps

`GITHUB_TOKEN` is scoped to one repo, so anything that crosses repos (the fleet
queue, the central security review) needs another credential. Use GitHub Apps,
not personal access tokens: short-lived installation tokens, per-repo
installation, scoped permissions, no human account behind them.

Split by privilege so one compromised credential does not escalate:

| App | Permissions | Used by |
|---|---|---|
| `fleet-reader` | `contents: read`, `pull-requests: read`, `issues: read`, `checks: read`, `metadata: read` on fleet repos | queue collector, security review checkout, outcome collector |
| `fleet-writer` | `issues: write` on the infra repo only | queue and findings issues |
| `fleet-actor` (later, optional) | `pull-requests: write`, `checks: write` on fleet repos | label changes and auto-merge enablement, only after the Detect loop justifies it |

Rules:

- Mint tokens with `actions/create-github-app-token` in deterministic jobs,
  scoped with `owner`, `repositories` and `permission-*` inputs to the minimum
  for that job. Pin it by SHA.
- `issues: read` is there because the queue reads each PR's triage brief
  through the issue-comments API (`GET /repos/{owner}/{repo}/issues/{pr}/comments`),
  where a PR's conversation comments live; `pull-requests: read` does not cover
  that path. The queue's tests must exercise this read path.
- App private keys live as secrets in the infra repo only.
- No credential is ever passed to a job or step the model runs in. Checkouts
  happen in an earlier deterministic job and are handed over as files.
- Keep `fleet-actor` out of v1. Labels from the model's gate job can use the
  per-repo `GITHUB_TOKEN`.
- If GitHub ships a first-party way to do cross-repo agent auth, prefer it and
  retire the apps.

This is a design position, not something verified against gh-aw's cross-repo
support. Check the gh-aw reference before relying on any gh-aw-native option.

## 1. Decision ledger and Detect loop

The point: show with numbers whether agent decisions were right, compare
engines and models, and set the bar for letting a persona do more (AES:
"escaped defects stay flat as agent use grows").

The first subject is rookery's crow dispatch, not `deps-review`. deps-review
is being retired (#602), so there is nothing to backfill from, and the
rookery dispatch trial (taraxvoid/rookery#53: claude versus pi on OpenRouter,
10 issues per route, ending by 2027-01-31) needs exactly these metrics.
Copilot credits refresh on 2027-01-01 and the subscription ends 2027-01-17,
so stopgap dispatch runs in that window are the trial's baseline.

The research ledger in taraxvoid/voidlife feeds it too: its act, done,
expired and reject statuses give a precision number with no new plumbing.

### Ledger record

One record per agent decision, written by a deterministic job, never by the
model.

| Kind | Subject | Written when |
|---|---|---|
| `dispatch` | the triggering issue and, if one is opened, its draft PR | crow's run finishes |
| `review` | a PR and its head SHA | jackdaw posts a review, or the collector reads a cubic review for comparison |
| `triage` | a PR and its head SHA | `pr-triage` applies a `queue:*` label (section 2) |

Serialization contract: the record is a neutral check run named
`agent-ledger` on the record's SHA, with the record as a single JSON object
in `output.text` (machine-read); `output.title` and `output.summary` stay
human-readable. For a dispatch with no PR it goes on the commit the run
started from. Readers ignore unknown fields and treat `null` as "not
recorded":

```json
{
  "schema": 2,
  "kind": "dispatch",
  "repo": "owner/name",
  "issue": 123,
  "pr": 456,
  "head_sha": "...",
  "verdict": "pr-opened",
  "persona": "crow",
  "engine": "copilot",
  "model": "claude-sonnet-5.5",
  "route": null,
  "ai_credits": 140,
  "run_id": 47227238595,
  "prompt_ref": "taraxvoid/rookery/.github/workflows/shared/agent-dispatch.md@<sha>",
  "jobs": { "agent": "success", "safe_outputs": "success" },
  "at": "2026-12-20T12:00:00Z"
}
```

- `verdict` for dispatch is `pr-opened`, `needs-you`, or `none` (neither,
  such as a failed run). For review it is `approve-equivalent` or `blocking`.
- `prompt_ref` is the pinned rookery import, replacing `prompt_version`: the
  prompt now lives in rookery's shared component, not in a voidflow release.
- `ai_credits` is the run's AWF AI Credits (`aic`; 1 AIC is $0.01), which
  `max-ai-credits` already meters. For a model AWF cannot price (an
  OpenRouter route with `model-catalog: false`), the record also needs token
  counts.
- The dispatch writer is rookery's shared `ledger` job (taraxvoid/rookery#59).
  It finds crow's PR by branch (`agent/crow/<issue>-*`), not from gh-aw's
  `created_pr_number` output, which gh-aw documents as internal. gh-aw gates
  custom jobs on threat detection, so a run stopped by detection leaves no
  record.

Why a check run: it needs no new storage, works in private repos, and is
readable with a read-only token. A JSON block in a comment is editable by
anyone who can comment, and a ledger file in a repo is a write path the agent
side could reach. The cost is that check runs are queryable per SHA only, so
the collector lists dispatch PRs (`agent-authored`, `agent/crow/*`) and
issues first, then reads their checks.

### Outcome collector

A scheduled, deterministic job in taraxvoid/voidlife, which is private, so
results about private repos stay private. It reads with the flock App's read
token. It assigns one outcome per record once the record's subject is closed.

Dispatch, `pr-opened`:

| Outcome | Meaning |
|---|---|
| `merged-unchanged` | merged with only crow's commits (bot rebases do not count) |
| `merged-reworked` | merged after a human pushed commits |
| `closed-unmerged` | PR closed without merging |
| `reverted` | a revert of the merge landed within 14 days |
| `broke-main` | default-branch CI went red within 24 hours and this merge is the first suspect |

Dispatch, `needs-you`:

| Outcome | Meaning |
|---|---|
| `needs-you-correct` | a human edited the issue, split it, or did the work before any re-dispatch succeeded |
| `needs-you-wasted` | re-dispatched with no change to the issue body, and the next run opened a PR that merged unchanged |

Review (jackdaw, and cubic for comparison): `blocking-confirmed` means a
human pushed changes touching the cited lines before merge;
`blocking-ignored` means it merged with them unchanged; `missed` means a
clean review on a merge that was later `reverted` or `broke-main`. #588
compares jackdaw with cubic over 10 PRs, so the collector records cubic's
reviews from the PR (kind `review`, persona `cubic`, engine `null`).

### Report: `voidflow detect`

New CLI command. The other tools no longer take a fleet map, so it reads its
own list of repos (`--repo`, or `--config` with a JSON `repos` list). Grouped
by kind, persona, engine, model and `prompt_ref`:

- **Merged without rework**: `merged-unchanged` / all `pr-opened` with an
  outcome. The trial's main number.
- **Escapes**: `reverted` + `broke-main`. Target zero.
- **needs-you correctness**: `needs-you-correct` / all `needs-you` with an
  outcome.
- **Cost per issue closed**: `ai_credits` summed over every run on an issue,
  re-dispatches included, over issues closed as completed.
- **Time to decision**: label to PR opened, and PR opened to merge or close;
  median and p90.
- **Research precision** (from voidlife's `research/ledger.md`, no check
  runs): done / (done + expired + reject-after-act) over a rolling 60 days.

### Decisions it drives

- **Route choice (taraxvoid/rookery#53)**: after 10 dispatched issues per
  route, or on 2027-01-31, the route with the higher merged-without-rework
  wins; cost per issue closed breaks ties; any escape disqualifies a route.
  Research issues are filed by a bot and dispatch skips bot authors, so the
  trial needs about 20 human-filed issues; with fewer, the decision says how
  many it rests on.
- **Promotion**: a persona earns more power (non-draft PRs, a larger patch
  cap, later auto-merge) only after 30 recorded outcomes on its current
  `prompt_ref` line, zero escapes, and merged-without-rework at or above a bar
  set from the trial data. Add this rule to `STABILITY.md` when it ships;
  each promotion is a new write power, so a major.
- **Demotion**: any escape drops the persona back to draft-only until 10
  clean outcomes follow.

### Build order

1. `agent-ledger` in rookery's shared dispatch component
   (taraxvoid/rookery#59), released and pinned by callers before 2027-01-01.
2. The collector and `voidflow detect`, run from voidlife.
3. jackdaw and cubic review records, when #588's review workflow ships.
4. Research precision, once voidlife's expiry and comment feedback have run
   for 30 days.

## 2. `pr-triage` and the fleet queue

### Per-repo workflow (catalog, gh-aw)

Triggers: `pull_request` (opened, synchronize, reopened, ready_for_review) and
a daily schedule to catch aging PRs.

Signals, from a new `pr-signals` bin (generalizes `deps-signals`; reads no
free text):

- diff size (files, additions, deletions) and an effort bucket: `quick`,
  `medium`, `deep`
- sensitive paths touched: `.github/workflows`, lockfiles, `migrations/`,
  `.sops.yaml`, `rulesets/`, release config
- tests changed alongside code
- CI state of the head, review state, draft, age, mergeable
- author class: human, Renovate, Dependabot, agent
- the PR's `deps-review` verdict if present

Model: reads the diff and writes one comment: what to look at, what it could
not verify, with file and line citations. Proposes a state.

Gate job (deterministic): applies exactly one of `queue:merge-ready`,
`queue:needs-you`, `queue:blocked`, and posts a `pr-triage` check on the
evaluated head.

Precedence is a total order, strictest first: `queue:blocked` >
`queue:needs-you` > `queue:merge-ready`. The signals map to a state on their
own: a hard blocker (CI red, merge conflict, draft) gives `queue:blocked`; any
signal flag, sensitive path, or unmet `queue:merge-ready` condition gives
`queue:needs-you`; otherwise the signals allow `queue:merge-ready`. The final
state is the strictest of the signals' state and the model's proposal, so a
model proposing `queue:merge-ready` cannot override a flag, and a missing or
invalid proposal counts as `queue:needs-you`. `queue:merge-ready` requires: CI
green, no sensitive paths, no signal flags.

Merging:

- Bot PRs already merge through `deps-review` and Renovate automerge. No
  change.
- Everyone else's PRs get labels only. Enabling auto-merge from a
  deterministic job is a later, separate change that must clear the promotion
  rule first, and is a major bump under `STABILITY.md` (new write power).

Safe-outputs: `add-comment` (1, this PR), `add-labels` and `remove-labels`
(only the three `queue:*` labels, this PR). Prompt reads `AGENTS.md` from the
**base** ref, never the PR head.

### Fleet queue: `voidflow queue`

New CLI command, deterministic, no model. Reads the fleet map (`--config`, the
same `REPOS` shape as `rulesets.ts`), collects open PRs and their `pr-triage`
labels, signals and briefs using `fleet-reader`, and rewrites one floating
issue in the org's infra repo using `fleet-writer`.

- Sections: `needs-you` ordered by effort bucket then age, then
  `merge-ready` (for a glance), then `blocked`.
- `--window 25m` returns a pick list that fits a focus block, using the effort
  buckets (`quick` about 5 min, `medium` about 15, `deep` about 45; tune with
  the Detect loop's time-to-decision data).
- Runs on a schedule and on demand (`just queue`).
- The cross-repo token stays in this command, out of reach of any model.

## 3. `security-review`

Covers what PR review, CodeQL and dependency patching do not: issues that only
show when you look at the whole repo or the whole fleet.

Candidate probes (deterministic, each emits structured findings):

- workflow trust boundaries: `pull_request_target`, untrusted checkout,
  artifact poisoning, over-broad `permissions`, secrets reaching forks
- drift between intended and actual repo settings and rulesets (reuse the
  `init` settings table and `rulesets-plan --check`)
- stale or unused credentials (`tokens cf` plan already knows last use)
- secret handling in IaC (SOPS recipients, plaintext in history)
- data migrations: destructive statements, missing rollback
- reachability of vulnerable dependencies from this repo's own code

The model chains probe output into attack paths and ranks them. Every finding
needs evidence (`file:line`, or the setting and its value); a finding without
evidence is dropped.

### Where it runs

Centrally, from the org's infra repo, on a schedule and on demand. Callers do
not fetch the private engine.

1. Deterministic job: mint `fleet-reader` token, check out each target repo
   read-only (no persisted credentials), check out the private engine, run the
   probes, write `findings.json`.
2. Model job: no credentials. Reads `findings.json` and the checked-out files.
   Safe-output: update one issue.
3. Deterministic job: mint `fleet-writer` token, apply the update.

Findings go to the infra repo's floating issue, **never** to an issue on the
target repo. Several fleet repos are public, and an issue there discloses a
vulnerability before it is fixed.

Optional per-caller mode: the catalog workflow runs voidflow's public probes
only. A caller can add the private probes by supplying a read-only
`VOIDBLIGHT_TOKEN` and a pinned engine SHA. Scheduled and dispatch triggers
only, never `pull_request`.

### The private engine (`voidblight`)

- `probes/`: the deterministic checks above, versioned, with tests.
- `lessons/`: structured entries - pattern, why it mattered, detector if any.
  A lesson that repeats becomes a probe. Lessons are inputs, never published.
- `prompts/`: the prompt kit.
- Protect its branches with the same rulesets as voidflow and pin it by SHA
  everywhere. Its code runs with credentials, so treat it as trusted
  infrastructure.

### Findings state

Fingerprint each finding (probe id, location, normalized evidence). The issue
tracks new, known, fixed and dismissed. A dismissal records a reason, and the
reasons feed `lessons/`.

### Detect loop

- **Canaries.** Plant known vulnerabilities in a test repo and measure recall
  per probe and for the model's ranking. This is the adversarial check on the
  checker.
- **Dismissal rate** per probe (false positive proxy).
- **Time to fix** per finding.

## 4. `init` support

- Write a starter `AGENTS.md` (setup commands, conventions, what an agent must
  not touch). Keep `CLAUDE.md` as a one-line import of it.
- Offer `--preset agentic`: `gh aw add` for the chosen workflows, the
  `agentic-locks` job, the labels, and a check that the engine's credential
  exists. If the repo is org-owned, try `copilot-requests: write` before
  falling back to `COPILOT_GITHUB_TOKEN`.
- A fleet-wide `voidflow check` that reuses the `init` settings table for drift.

## Stability and versioning

Per `STABILITY.md`:

- New workflows, bins and commands ship off by default and, for the CLI, as
  Experimental.
- New check names and labels (`pr-triage`, `queue:*`) become public surface
  when they ship; document them in the README and the surface table.
- A stricter verdict or new evidence is a minor; a looser verdict, a renamed
  label or check, or a new write power (auto-merge) is a major.
- The ledger `schema` field is versioned; readers must ignore unknown fields.

## Open questions

- Does gh-aw support scheduled runs and cross-repo reads the way this spec
  assumes? Custom jobs after `safe_outputs` do compile on gh-aw v1.2.2
  (taraxvoid/rookery#59); cross-repo reads are still unchecked.
- Does the `claude` engine work through OpenRouter (`ANTHROPIC_BASE_URL`, and
  does it take `ANTHROPIC_AUTH_TOKEN`)? taraxvoid/voidlife#93 Step B answers
  it; if not, trial route (a) needs a custom engine or drops out.
- Does AWF price OpenRouter models? If not, records carry token counts and
  `detect` prices them from OpenRouter's per-model rates.
- The 30-day act expiry and the 60-day research-precision window are guesses.
  Revisit after two months of data.
- Revert and "broke main" attribution is heuristic. Is the first-suspect-commit
  rule good enough, or is a manual `detect --mark` correction needed?
- Effort buckets are guesses until time-to-decision data exists.
- `ravenflight/infra` was not reviewed. Confirm its fleet map fits the same
  shape as `taraxvoid/infra/rulesets.ts`.
