# The per-repo config (`voidflow.config.ts`)

A repo says what voidflow manages for it in a checked-in file at its root,
`voidflow.config.ts`. It holds no secrets, so it is reviewed, checked and
rolled back like any other change in the repo, and the voidflow version the
repo pins is the version that reads it.

Experimental: the file's shape and the commands that read it may change in a
minor ([`STABILITY.md`](../STABILITY.md#experimental)). Pin an exact version.

## The file

Plain data, so it loads under Bun or Node 24 without the package installed.
Use `import type` for the type; nothing is imported at run time.
voidflow loads it in a separate process that gets only `PATH`, `HOME`, the
temp and locale variables, never the Cloudflare admin token or a GitHub
token, so a branch can't read them by editing the file. Only the default
export comes back, as JSON, so it has to be plain data.
`voidflow init --kind <k>` writes it holding only `kind`; a re-run keeps an
existing one unless `--force`.

```ts
import type { VoidflowConfig } from '@taraxvoid/voidflow/config'

export default {
    kind: 'site',
    rulesets: { checks: ['validate / Validate'] },
} satisfies VoidflowConfig
```

- `kind` is required: `'site'`, `'node-tool'` or `'py-tool'`. It selects the
  defaults below. `'tool'`, the old name of `'node-tool'`, still works and
  prints a deprecation warning.
- `rulesets` is optional. It overrides the kind's defaults with any field of
  the rulesets `RepoConfig` (see [`rulesets/index.ts`](../rulesets/index.ts):
  `tiers`, `checks`, `codeowners`, `linearHistory`, `mergeQueue`, `bypass`,
  `aka`, `retire`, `environments`), or spells the rulesets out in full as
  `{ raw: Ruleset[], retire?: string[] }` for protection that does not fit
  the tiers. A snapshot of what GitHub has now (`gh api
  repos/<owner>/<repo>/rulesets/<id>`, keeping `name`, `target`,
  `enforcement`, `conditions`, `bypass_actors` and `rules`) plans with no
  drift. Unknown fields are errors, reported by path. An `environments`
  entry is the list of tiers that may deploy to it, or
  `{ tiers, reviewers, preventSelfReview }` to also require an approval;
  leave `tiers` out to keep the branch policy, as `preview` needs (see
  [Branch rulesets](../CONTRIBUTING.md#branch-rulesets)).
- `cloudflare` is optional: the repo's scoped Cloudflare deploy tokens, for
  `voidflow plan|check|apply tokens` (see [Cloudflare tokens](#cloudflare-tokens)).
- `settings` is optional: the repo settings to check on top of the baseline,
  for `voidflow plan|check|apply settings` (see [Settings](#settings)).

There is no `owner/name` key. The repo is the `origin` remote of the checkout,
or `GITHUB_REPOSITORY` (set in Actions) when the checkout has no GitHub origin.
If both exist and differ, voidflow exits 2 naming both, so a stale variable or
a job that checked out a second repo cannot send writes to the wrong repo.

## Defaults

The running voidflow release defines what `kind` means, so a repo gets new
defaults by changing the version it pins, and the changelog says when they
change. A field you set replaces the default for that field.

<!-- defaults:start -->
| kind | tiers | checks | codeowners | linearHistory | mergeQueue | retire |
|------|-------|--------|------------|---------------|------------|--------|
| site | main | validate / Validate | true | true | false | next (staging), live (prod) |
| node-tool | main | validate / Validate | true | true | false | none |
| py-tool | main | validate / Validate | true | true | false | none |
<!-- defaults:end -->

A site's `retire` list names the old `next` and `live` rulesets from before
sites ran a single `main`. They are deleted only with `--prune`.

### Agent branches

With rookery's agent dispatch (`init --enable-agentic`), agents push to
`agent/**` branches (crow uses `agent/crow/<slug>`). The `agent` tier makes
that namespace the flock's GitHub App's alone: its ruleset blocks creating
and pushing `agent/**` branches for everyone but the App, so agent work
always carries the App's identity. Deleting them stays allowed, so GitHub can
delete a merged head branch and you can clear stale ones.

```ts
export default {
    kind: 'node-tool',
    rulesets: {
        tiers: ['main', 'agent'],
        bypass: {
            // The App ID (not the client ID): gh api apps/<app-slug> --jq .id
            agent: [
                { actor_id: 6028648, actor_type: 'Integration', bypass_mode: 'always' },
            ],
        },
    },
} satisfies VoidflowConfig
```

- The tier needs an `Integration` actor in `bypass.agent`; without one the
  config is an error, since the ruleset would lock `agent/**` for everyone.
- Install the App on the repo and add its secrets (see
  [init](init.md#files)) before applying. Until then the dispatch pushes as
  `github-actions[bot]`, which this ruleset refuses.
- Admins are not exempt. To let them push to agent branches too, add
  `{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }`.
- `agent` cannot be one of an environment's tiers: agent branches never
  deploy.

## Cloudflare tokens

Setting up a new site's deploys, in order: [Deploys](init.md#deploys).

The `cloudflare` section lists the repo's scoped deploy tokens (see
[`cloudflare/tokens.ts`](../cloudflare/tokens.ts) for every `envs` field), and
names the variable holding the admin token:

```ts
export default {
    kind: 'site',
    cloudflare: {
        account: '0123456789abcdef0123456789abcdef',
        adminTokenEnv: 'CF_TOKEN_ADMIN_EXAMPLE',
        envs: [
            { env: 'prod' },
            { env: 'preview', zones: [] },
        ],
    },
} satisfies VoidflowConfig
```

- `account` is the repo's Cloudflare account id (32 hex characters): the
  default for its envs and `retire` names.
- `adminTokenEnv` names the variable that holds the admin token, never the
  token itself. Default: `CF_TOKEN_ADMIN`. Give each Cloudflare account its own
  variable, so repos in different accounts each use a token for their own.
- `envs` is required and lists the tokens: one per env, named
  `voidflow:<owner/name>:<env>`, its value set as that GitHub environment's
  `CLOUDFLARE_API_TOKEN` (or the repo's, with `secret: 'repo'`). Keep each
  env's token in its environment: a repository secret is readable by every
  job, and a Worker Preview token can deploy to the prod Worker (see
  [Where the secret goes](../CONTRIBUTING.md#where-the-secret-goes)).
- `retire` lists pre-voidflow token names to delete with `--prune`. Default:
  none.

The admin token can mint tokens, so it stays on a maintainer's machine:
token commands run locally, never from CI, and voidflow refuses the admin
token variable when `CI` or `GITHUB_ACTIONS` is set. Checks that run elsewhere
use less (see [Token checks in three tiers](#token-checks-in-three-tiers)). A plan needs `gh` with admin on the
repo; it reads the wrangler config from the default branch,
prints where each env's Worker and zones came from, and warns when the
checkout's wrangler file resolves differently or its `account_id` is not the
env's account. `--local-wrangler <env>` reads the checkout's file for that env
instead, for a first preview whose `env.preview` block is not merged yet: until then
`preview` resolves to the prod Worker (see
[First preview](../CONTRIBUTING.md#first-preview)). The admin token's permissions are listed in
[Cloudflare deploy tokens as code](../CONTRIBUTING.md#cloudflare-deploy-tokens-as-code).

### Token checks in three tiers

No check needs the admin token, and none runs it in CI:

1. **Pre-push, no Cloudflare credential.** The `cf-tokens` command in
   `lefthook/base.yml` runs `voidflow check tokens --recorded`: it reads the
   `VOIDFLOW_CF_TOKEN_EXPIRY` repo variable and each env's
   `CLOUDFLARE_API_TOKEN` secret (whether it exists, and its update date)
   through `gh`, and makes no call to Cloudflare. It warns when a token is
   inside its 14-day rotation window, has no record, has no secret, or its
   secret was written after the recorded token was minted (an `apply` that
   stopped before recording). Advisory: it never blocks a push, and
   `--no-verify` skips it, so it is no gate.
2. **Deploy preflight, the job's own token.** `actions/cloudflare-deploy` and
   `actions/cloudflare-preview` verify their token before anything uses it,
   with `GET /accounts/<account>/tokens/verify` (account-owned tokens, which
   voidflow mints; `/user/tokens/verify` for a user-owned `cfut_` token passed
   without an account id). That endpoint needs no permission. Any status but
   `active` fails the job; an expiry inside 14 days warns. Verify proves the
   token is valid, not that it is scoped right, so the step then reads the
   Worker named by the action's `worker` input and fails when the token
   cannot. Without `worker` it lists the account's Workers and only warns.
   The probe needs `cloudflare-account-id`: without it, a `cfut_` token is
   only verified, any other token is not checked at all, and setting
   `worker` fails the step.
3. **Scheduled reconciliation, a read-only token.** Pass the drift workflow
   a Cloudflare token with only Account API Tokens Read, Workers Scripts
   Read and Zone Read as `cf-token-read`, and run it daily. Its check then
   lists the live tokens (and reads each match, since the list omits
   policies) and reports, without changing anything, a token due to rotate,
   one changed or deleted in the dashboard, and a `VOIDFLOW_CF_TOKEN_EXPIRY`
   that disagrees with a live `expires_on`. voidflow reads that token from
   `VOIDFLOW_CF_TOKEN_READ`, sends it only GETs, and refuses it outside CI,
   so it never lives on a laptop.

```yaml
    uses: taraxvoid/voidflow/.github/workflows/voidflow-drift.yml@<sha> # vX.Y.Z
    secrets:
      cf-token-read: ${{ secrets.VOIDFLOW_CF_TOKEN_READ }}
```

Like `gh-token`, it is seen only by the `check` step, which has installed
your dependencies. `GITHUB_TOKEN` cannot list secrets, so that run says it
did not check them; tier 1 does.

### Keeping the admin token out of voidflow

`voidflow init --kind site` writes a sample `fnox.toml` (and gitignores
`fnox.local.toml`); like `voidflow.config.ts`, the repo owns it, and an
existing one is kept. It declares the admin token in the macOS Keychain for
[fnox](https://fnox.jdx.dev), without its value, plus a proxy rule. Store the
token once, then run the token verbs behind `fnox proxy run`, with the
voidflow your `package.json` pins (`bun run` never downloads one):

```sh
fnox set CF_TOKEN_ADMIN  # hidden input
fnox proxy run -- bun run voidflow plan tokens
fnox proxy run -- bun run voidflow apply tokens
```

voidflow (and every dependency it loads) sees a placeholder, and fnox puts
the real token into the `Authorization` header only on calls to
`api.cloudflare.com/client/v4`. The secret has `env = false`, so the fnox
shell hook doesn't export it into your shell, where voidflow would read the
real value. If `adminTokenEnv` names another variable, rename the secret and
the rule's `secret` to match.

Egress is strict: the proxy refuses every host but `api.cloudflare.com` and
`api.github.com` (the verbs call `gh`). That binds only clients that honor
`HTTPS_PROXY`; the token is safe either way, since only the proxy holds it.

`try tokens` works behind the proxy too: the command gets the throwaway
token, which fnox passes through untouched (it replaces only the
placeholder). The command shares the proxy's limits, though. On
`api.cloudflare.com` only the rule's methods and paths get through, and
request bodies need a `Content-Length` and stay under 10 MiB; other hosts it
needs, such as `registry.npmjs.org` for a `bunx` that downloads, are refused.
To allow more, restate the whole `[proxy]` table in `fnox.local.toml` with
them added (a `[proxy]` there replaces the committed one).

To keep the token behind a YubiKey touch, redefine it in `fnox.local.toml`
with fnox's `fido2` provider:

```sh
fnox -c fnox.local.toml provider add cf-admin fido2   # PIN if set, two touches
fnox -c fnox.local.toml set CF_TOKEN_ADMIN --provider cf-admin
```

Then add `env = false` to that secret in `fnox.local.toml` (an entry there
replaces the one in `fnox.toml` whole, and the shell hook can't run `fido2`),
run `plan tokens` once, and delete the Keychain copy (`security
delete-generic-password -s fnox -a <the value in fnox.toml>`). Keep the
provider named `cf-admin`, because the name is part of key derivation. The
ciphertext only decrypts with the key, so copying `fnox.local.toml` into a
new worktree is fine. Leave `fnox daemon` off: it caches resolved values, so
after one touch any process of yours could read the token from it.

## Settings

GitHub repo settings (the ones `voidflow init` applies) are checked like
rulesets. Every repo gets the baseline; `settings` lists what else must be on,
what must be off, and what to leave alone:

```ts
export default {
    kind: 'node-tool',
    settings: {
        enable: ['auto-merge', 'pvr', 'actions-relock'],
        disable: ['ai-scan', 'update-branch'],
        skip: ['codeql'],
    },
} satisfies VoidflowConfig
```

- `enable` takes any name in the table below. A setting's name turns on that
  one setting; a group's name (the `init` flag: `--enable-agentic` is
  `agentic`) turns on all of its settings and is what makes `init` write the
  group's files. `actions-relock` implies `actions-lock`, which has no
  settings of its own (it adds files only), and neither have `aube-relock` and `biome-fix`.
- `disable` checks that a setting is off, and `apply` turns it off (its row
  says `off`). It wins over a group, so `enable: ['agentic']` with
  `disable: ['auto-merge']` is the agentic group without auto-merge.
- Only `pvr`, `ai-scan`, `auto-merge`, `update-branch` and
  `delete-branch-on-merge` can be disabled. The baseline stays on (voidflow is
  secure by default), and labels, `actions-permissions` and
  `fork-pr-approval` have no single off state. `ai-scan` covers AI Scan for
  pull requests and for the repository together.
- `skip` names settings to leave alone. A skipped setting must be in the
  baseline or an enabled group.
- A name goes in one list only, except that `skip` can name `pvr` or `ai-scan`
  next to `enable`, for the group's files without its setting.
- `init` keeps the file's `disable`, and refuses an `--enable-*` flag that
  names a setting in it.
- A setting's name as a key (`'auto-merge': true`, `pvr: false`) is the older
  spelling of `enable` and `disable`, and still works.
- `init` writes both: a fresh config records the run's `--enable-*` flags and
  setting `--skip`s. In a repo that already has a config, the file's settings
  run along with the flags', and when the flags add any, `init` writes the file
  back from its data, but only when the file is exactly what `init` would
  write for that data. A file with comments or its own layout is kept as it
  is, and `init` prints the lines to add instead, as it does with
  `--skip config`. `--force` overwrites it anyway.

<!-- settings:start -->
| group | settings |
|-------|----------|
| baseline | `pr-policy`, `issue-policy`, `dependabot-alerts`, `dependabot-security-updates`, `secret-scanning`, `codeql` |
| pvr | `pvr` |
| ai-scan | `ai-scan` |
| agentic | `auto-merge`, `update-branch`, `delete-branch-on-merge`, `actions-permissions`, `fork-pr-approval`, `label-low-risk`, `label-needs-you` |
| actions-lock | none (files only) |
| actions-relock | `label-relock-actions` |
| aube-relock | none (files only) |
| biome-fix | none (files only) |
<!-- settings:end -->

Taking a group out of `enable`, or skipping a setting, stops checking it
without turning anything off; list it in `disable` to assert it is off.

Reading them needs `gh` authenticated as an admin of the repo. voidflow checks
that first: without admin, a 403 would look like a plan limit and hide drift.
A private repo without GitHub Code Security or Secret Protection cannot use
`codeql` or `secret-scanning`, and AI Scan needs a public repo owned by an
organization or Code Security; those settings show as `skipped-plan` and
never count as drift. `codeql` shows `skipped-no-code` until the first push.
Some settings have no API (Dependabot malware alerts, the Require lockfile
policy, code scanning for AI applications); `apply settings` prints them as
manual steps.

## Running it

From inside the repo, as `voidflow <verb> <preset>`:

```sh
voidflow check pins         # the voidflow refs in .github and lefthook match the installed voidflow
voidflow apply pins         # move them to it
voidflow plan rulesets      # what apply would change, read-only
voidflow check rulesets     # exit 1 on drift
voidflow apply rulesets     # make GitHub match the file
voidflow plan settings      # the settings section, on top of the baseline
voidflow apply settings     # turn on the settings that differ
voidflow plan tokens        # the cloudflare section's tokens
voidflow apply tokens       # create, update and rotate them; set each env's secret and the repo's CLOUDFLARE_ACCOUNT_ID variable
voidflow apply tokens --prune    # also delete `retire` tokens
voidflow plan tokens --groups    # the live names of the permission groups used
voidflow validate           # load and check the file, with no network calls
voidflow try tokens prod -- bunx wrangler deploy   # a throwaway token scoped like prod's
voidflow try tokens prod -- bunx cf deploy --prebuilt   # the same with cf, after `cf build`
```

voidflow reads the `voidflow.config.ts` found from the current directory up to
the repo's git root, and only that file: there is no flag or variable that
points it elsewhere, and it writes only the repo the file belongs to. Without
one, every verb exits 2 pointing at `voidflow init`. Every run prints a header
line per preset with the voidflow version, the config path, the repo, and the
name of the credential it uses (never its value: `gh`'s for pins, rulesets
and settings, the admin token variable for tokens).

A bare `voidflow plan` or `check` looks at the workflow files for Cloudflare
tokens (see [Workflow tokens](#workflow-tokens)), then runs pins, then rulesets, then settings, then tokens
when the file has a `cloudflare` section and its admin token variable is set.
Settings are skipped, with the reason, when `gh` lacks admin on the repo (or
is missing); tokens are skipped, with the reason, otherwise. Neither skip
changes the exit code, so a repo's CI (which has neither) still checks
rulesets. Naming the preset (`voidflow check settings`) makes a missing admin
an error (exit 2) instead, and so does naming tokens in a file without a
`cloudflare` section. `apply` always names one preset, shows its plan and asks before writing (`--yes` skips the question).

| Code | Meaning |
|---|---|
| 0 | in sync, or applied cleanly |
| 1 | drift (`check`), or a failed write (`apply`) |
| 2 | config, usage or auth error, or a read that failed, so a check that could not finish never reads as drift |

With several presets the worst code wins, 2 over 1 over 0.

### Workflow tokens

A bare `plan` or `check` reads the checkout's `.github/workflows` and reports,
as drift under `check`:

- a job that can run on `pull_request` or `pull_request_target` and uses
  `CLOUDFLARE_API_TOKEN` with no `environment:`, so it reads a repository secret
- such a job that deploys Previews under the top-level, production Worker
  (`cloudflare-preview` without `env`, or `wrangler preview` without `--env`)
- a workflow that uses `CLOUDFLARE_API_TOKEN` while the config has no
  `cloudflare` section, since nothing then checks the token's scope
- without a `cloudflare` section, a repository-wide `CLOUDFLARE_API_TOKEN`
  secret. Listing secrets takes admin; without it the run says they were not
  read
- an env with `secret: 'repo'` and no `secretReason`. With a reason, jobs that
  read the token without an environment are not reported either

A job counts as running on pull requests unless its `if` rules that out by
`github.event_name` or `github.ref`. Local reusable workflows
(`./.github/workflows/...`) are followed; ones in other repos are not. The fix
is the setup in
[Where the secret goes](../CONTRIBUTING.md#where-the-secret-goes).

### Pins

A caller names its voidflow release in three places: `@taraxvoid/voidflow`
in `package.json`, every `uses: taraxvoid/voidflow/...@<ref>` in
`.github/workflows` and `.github/actions`, and the lefthook remote's `ref:`.
Renovate's voidflow group moves all three in one PR; a bump through the
package manager (`bun update`, `aube update`, ...) moves only the first, and
CI keeps calling the old release. `pins` compares the other two against the
voidflow that is installed, offline: a tag pin by its ref, a commit pin
(`@<sha> # vX.Y.Z`, from `init --pin-sha`) by its comment. A commit pin
without a comment, or a lefthook remote without a `ref:`, is drift.
`voidflow apply pins` rewrites them, looking the tag's commit up with `gh`
for a commit pin; it writes files in the checkout, nothing on GitHub. The
shared lefthook pre-commit runs `voidflow check pins` when `package.json`, a
lockfile, `lefthook.yml` or a workflow changes, and blocks on drift.

Up to 1.2, voidflow also read fleet configs (`rulesets.ts` and
`cf-tokens.ts` in an infra repo, found with `--config`, `VOIDFLOW_CONFIG` or
`~/.config/voidflow`) and had per-tool commands (`voidflow rulesets`,
`voidflow tokens cf`, `voidflow settings`). Those are gone, and the old
commands exit 2 naming their replacement. To move a repo over, copy its fleet
entries into its `voidflow.config.ts` (the rulesets entry into `rulesets`,
the `cf-tokens.ts` entry into `cloudflare`, adding `adminTokenEnv` if its
account's admin token is not `CF_TOKEN_ADMIN`), run `voidflow plan` in the
repo (it should show no changes), then delete the fleet entries.

### Reviewing and applying a change

A change to `voidflow.config.ts` goes through a PR like any other: reviewed
as a plan there, applied after merge, and checked for drift from then on.

1. **On the PR**, CI (`tool-ci.yml`, `site-ci.yml`; not `py-tool-ci.yml`) runs `voidflow validate`,
   which fails the job on a file that does not load or validate (and warns,
   without failing, when a wrangler config deploys a Worker without
   `observability.enabled: true`, or turns it or its logs off in an env), then
   `voidflow plan` against live GitHub, printed in the job summary. Drift
   never fails CI: the PR's config is not applied yet, and drift someone made
   in the GitHub UI is not the PR's problem. Exit 1 or 2 from the plan (a read
   failed, or the default token cannot read something) is a warning.
2. **After merge**, run `voidflow apply <preset>` from an up-to-date checkout
   of `main`. It shows the plan and asks before writing; `--yes` writes
   without asking, and without a terminal `apply` refuses unless given
   `--yes`.
3. **On `main`**, the `voidflow-drift` workflow (`init` writes its caller,
   `.github/workflows/voidflow-drift.yml`) runs `voidflow check` after each
   push and weekly, and keeps one issue open while GitHub differs from the
   file (or a voidflow pin from the installed version), closing it once a
   later run is in sync. It installs from the
   lockfile and runs the voidflow version `package.json` pins, on the
   default branch.

Both CI steps run only when the repo defines a `check:voidflow` script (the
templates add `voidflow check`) and `node_modules/.bin/voidflow` is
installed. CI and the drift workflow use `GITHUB_TOKEN`, which is not an
admin: settings are skipped and rulesets are compared without their
`bypass_actors`. The summary says so: a `partial:` line counts the rulesets
whose `bypass_actors` were not compared (everything else in them was), after
`in sync for what was compared` when nothing else differs or after the drift
count when something does, and settings print
`settings not checked (...): partial check`. Neither counts as drift. To check both in
full, pass the drift workflow the optional `gh-token` secret (below). Without the Cloudflare admin token a bare `voidflow check`
cannot list tokens, so it checks only the expiry `voidflow apply tokens`
records in the `VOIDFLOW_CF_TOKEN_EXPIRY` repo variable (JSON, env name to
date): a token within 14 days of expiry, or an env with no record, is drift.
The drift workflow passes that variable from the `vars` context, so its
weekly run opens the drift issue in time to rotate the token locally with
`voidflow apply tokens` behind `fnox proxy run --`.

**Full rulesets and settings check in the drift workflow.** Create a
fine-grained personal access token (owned by someone with admin on the repo)
scoped to that one repo with only Administration: read and Actions: read (the environments check needs
the latter, as the caller's `actions: read` does not apply to this token), store
it as a repo secret, and pass it as `gh-token`:

```yaml
    uses: taraxvoid/voidflow/.github/workflows/voidflow-drift.yml@<sha> # vX.Y.Z
    secrets:
      gh-token: ${{ secrets.VOIDFLOW_GH_TOKEN }}
```

Only the `check` step sees it, never the `report` job. That step runs the
voidflow your lockfile pins, in a job that has installed your dependencies, so
the token is exposed to them; keep it read-only and single-repo, and rotate it
before it expires (fine-grained tokens must expire). Without the secret the
run uses `GITHUB_TOKEN` and the partial check above. With the token, the run
shows no `partial:` line and no `settings not checked` line: `bypass_actors`
are compared and every setting is read (checked on this repo's own drift run).

The `pre-push` hook in `lefthook/base.yml` runs when the pushed commits
change `voidflow.config.ts`, on any branch: `voidflow validate` blocks the
push on a bad file, and `voidflow plan` prints what applying would change
without blocking. It then runs the repo's optional `try:deploy` script, so a
missing token grant shows up before CI depends on it:

```json
"try:deploy": "voidflow try tokens prod -- bunx wrangler deploy --dry-run"
```

`try` creates and deletes a real Cloudflare token, so guard the script on
the admin token being set.

A file that does not load, or fails validation, exits 2 naming the file, before
anything is sent to GitHub.
