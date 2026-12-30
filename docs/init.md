# `voidflow init`

Every preset, flag, skip name, file and setting `init` handles, and how to try a canary release.

`init` sets up a whole repo, and the `--enable-*` flags add to that setup. For
one file, use [`voidflow add`](add.md); for one setting, list it in
[`voidflow.config.ts`](config.md#settings) and run `voidflow apply settings`.

`init` is experimental: its flags may change in a minor
([`STABILITY.md`](../STABILITY.md#experimental)).

## Presets

| `--preset` | Does |
|---|---|
| `full` (default) | starter files and repo settings |
| `files` | starter files only |
| `settings` | repo settings only (no `--kind` needed) |
| `ci` | only `.github/workflows/ci.yml`, `.github/zizmor.yml` and `.github/arbitre.yaml` (which let zizmor and arbitre accept its tag pins) |
| `codeowners` | only `.github/CODEOWNERS` |
| `rulesets` | only branch rulesets: from the repo's `voidflow.config.ts` when it has one, else the `--kind` defaults |

## Flags

| Flag | Effect |
|---|---|
| `--kind site\|node-tool\|py-tool` | what the repo is: a site, a TypeScript CLI, TUI or library, or a [Python one](#python-tools). Picks which starter files to write; required except with `--preset settings`, or `--preset rulesets` in a repo with a `voidflow.config.ts` |
| `--skip <name>` | leave one file or setting out (repeatable, [names below](#skip-names)) |
| `--only <name>` | do just this file or setting and skip the rest (repeatable, same [names](#skip-names)). An opt-in's name (`pvr`, `ai-scan`, `agentic`, `actions-lock`, `actions-relock`, `aube-relock`, `biome-fix`) also turns it on with all its files and settings, plus the base files it changes (`zizmor` and `arbitre` for `actions-lock`, `renovate` for `agentic` at the gate stage): `--only pvr` is `--enable-pvr` with just the `pvr` setting and `SECURITY.md`. A `--preset` still limits the halves that run, so `--only pvr --preset files` writes `SECURITY.md` but leaves the setting. The name of one file or setting in an opt-in (`security`, `auto-merge`) does just that one. Cannot be combined with `--skip`. The selection itself is not recorded in `voidflow.config.ts`; an opt-in or opt-in setting it turns on is, when the file exists |
| `--enable-pvr` | opt in: private vulnerability reporting, and a `SECURITY.md` pointing at it, on top of everything else (for the file alone: `voidflow add security`) |
| `--enable-ai-scan` | opt in: AI Scan for pull requests and for the repository (`repository_scan`, preview) |
| `--enable-agentic` | opt in, experimental: [deps-review](agentic.md#deps-review) (deprecated), rookery's [agent dispatch](#files) and the repo settings and labels they rely on. deps-review's Anthropic [credentials](agentic.md#credentials) (four Actions variables) and agent dispatch's `COPILOT_GITHUB_TOKEN` Actions secret are manual steps |
| `--agentic-stage shadow\|gate` | with `--enable-agentic`: `shadow` (default, nothing merges) or `gate` (adds the gate job and Renovate automerge). Automerge is only safe once `deps-review` is a required status check, which init does not set: add it to `rulesets.checks` in the repo's `voidflow.config.ts` |
| `--enable-actions-lock` | opt in: [actions.lock](#actionslock) for the repo's own workflows. Writes `verify-lockfile.yml`, then runs `gh actions-lock` once |
| `--enable-actions-relock` | opt in, implies `--enable-actions-lock`: also writes [`relock-actions.yml`](#relock-actions), which relocks and pushes `actions.lock` on Renovate PRs and PRs labelled `relock-actions`. Needs a GitHub App |
| `--enable-aube-relock` | opt in, for aube repos: writes [`relock-aube.yml`](#relock-aube), which relocks the lockfile with aube and pushes it on Renovate PRs. Needs a GitHub App |
| `--enable-biome-fix` | opt in: writes [`biome-fix.yml`](#biome-fix), which runs `biome check --write` on Renovate PRs and pushes the result. Needs a GitHub App |
| `--pin-sha` | pin voidflow's reusable workflows to the release commit SHA (`@<sha> # vX.Y.Z`) instead of the immutable `@vX.Y.Z` tag. Not recorded: pass it on every run, or a re-run moves the pins back to tags. If the SHA can't be resolved (offline), init writes the tag and says so in a note |
| `--repo owner/name` | the GitHub repo, if not the `origin` remote |
| `--owner @handle` | who owns the paths in `.github/CODEOWNERS`: `@user` or `@org/team` (default: the repo's owner when it is a user; an organization cannot be a code owner, so for org repos, or with no repo to read, a full run skips CODEOWNERS with a note and `--preset codeowners` fails until you pass `--owner`) |
| `--apply` | write the files and change the settings. Without it `init` only plans and changes nothing |
| `--diff` | plan only (not with `--apply`): for each conflicting file, print a unified diff from your file (`-`) to what `--force` would write (`+`). A symlinked file gets no diff: init never writes through a link |
| `-f`, `--force` | with `--apply`, overwrite files that differ |

## Skip names

`--skip` and `--only` take any file or setting name; `init --help` lists them all.

- **Files:** `lefthook`, `mise`, `renovate`, `bunfig`, `gitleaks`, `biome`, `gitignore`,
  `ci`, `codeowners`, `config`, `drift`, `zizmor`, `arbitre`, `tsconfig` (node-tool), `playwright`,
  `smoke`, `fnox` and `unlighthouse` (site), `package`, `pyproject` (py-tool), `security` (with `--enable-pvr`), `agentic`,
  `sync-labels`, `agent-dispatch`, `pr-template` and `agent-task` (with
  `--enable-agentic`),
  `actions-lock` and `actions-relock` (with
  `--enable-actions-lock` / `--enable-actions-relock`), `aube-relock` (with
  `--enable-aube-relock`), `biome-fix` (with
  `--enable-biome-fix`). `bunfig`, `biome`, `drift`, `package`,
  `aube-relock` and `biome-fix` are not for py-tool
- **Settings:** `pr-policy`, `issue-policy`, `dependabot-alerts`,
  `dependabot-security-updates`, `secret-scanning`, `codeql`, `pvr`, `ai-scan`,
  and with `--enable-agentic`: `auto-merge`, `update-branch`,
  `delete-branch-on-merge`, `actions-permissions`, `fork-pr-approval`,
  `label-low-risk`, `label-needs-you`; with `--enable-actions-relock`:
  `label-relock-actions`

The `--enable-*` groups and the settings you skip are recorded in
`voidflow.config.ts` (`settings`), so `voidflow check` keeps covering them; see
[docs/config.md](config.md#settings). A config edited by hand is changed by
insertion only: init adds the new names to `settings.enable` or
`settings.skip` (or a `settings` key) and keeps every existing line,
comments included. When the file is not a plain `export default { ... }`
object with string-literal lists (a spread, settings built in code, a
one-line object or `settings` object that needs a new key, an escaped or
repeated key), it is left alone and init prints what to add instead.
`--only <opt-in>` records the opt-in in an existing config the same way, but
never creates one.

## Files

`lefthook.yml`, `mise.toml`, `renovate.json`, `bunfig.toml`,
`.gitleaks.toml` (gitleaks' default rules plus an allowlist for values public
by design, such as PostHog `phc_` project keys), `biome.json`,
`.github/workflows/ci.yml` (the CI caller for the kind, pinned to the release
tag, see [Pinning](../README.md#pinning); a site's also [deploys](#deploys)), `.github/zizmor.yml` (the policy
that lets zizmor accept those tag refs), `.github/arbitre.yaml`
([arbitre](https://arbitre.jdx.dev)'s `default` profile with the same pin policy, so the pre-commit
hook and CI's workflow lint agree; `--only zizmor` writes it too), `.github/CODEOWNERS`, `voidflow.config.ts` (the repo's
[per-repo config](config.md), holding only `kind`),
`.github/workflows/voidflow-drift.yml` (the [drift check](config.md#reviewing-and-applying-a-change)
on `main`), and `tsconfig.json`
(node-tool) or `playwright.config.js`, `test/e2e/smoke.spec.ts` and
`unlighthouse.config.ts` (site). The smoke test only checks that the home page
loads, so CI has a test to run; it is yours to edit, and a repo that already
has a Playwright config doesn't get one.
`.gitignore` and `package.json` are merged: missing lines, scripts and
devDependencies are added and the rest kept. An Astro site with no `check`
script gets `astro check`, since CI skips the typecheck without one. `voidflow.config.ts` and
`.gitleaks.toml` belong to the repo: an existing one is kept as it is unless
`--force` (bar the settings insert above), and carries no version comment.

If any other file exists with different content, or `package.json` has a
script with a different value (your own `format`, `test` and, on a site,
`check` are kept), `init` lists them, writes no files and exits 1;
`--force` overwrites. Each written file starts with a comment naming the
voidflow version that wrote it (`renovate.json` carries it in `description`).
There's no `dependabot.yml`: Renovate does version updates.

`.github/CODEOWNERS` puts the paths a misbehaving bot or a malicious pull
request would edit to change how the repo behaves (`.github/`, agent directives
such as `CLAUDE.md`, `AGENTS.md` and `.claude/`, tooling config, `package.json`
and lockfiles, `SECURITY.md`) under one owner. It only gates anything where the
branch ruleset requires code owner review (the `codeowners` flag, on for
`tool()`), and the owner should be someone other than the account the bot
pushes as. GitHub does not apply rulesets to a private repo on a plan without
them (free personal accounts): `init` probes for that and prints a note when
the file would not be enforced.

With `--enable-agentic`, `init` also installs deps-review
([deprecated](agentic.md#moving-off-deps-review)) with `gh aw add`
(pinned to this version, needs the gh-aw extension) and writes
`.github/workflows/agentic.yml`. Moving from `shadow` to `gate` merges both
files, no `--force` needed.

It also writes `.github/workflows/agent-dispatch.md`, rookery's
[agent dispatch](https://github.com/taraxvoid/rookery/blob/main/docs/agent-dispatch.md)
caller: adding `ready-for-agent` to an issue hands it to crow, which can only
ask for a draft PR on an `agent/crow/*` branch. It imports rookery's shared
component at the same rookery commit as the label sync, and init compiles it
with `gh aw compile agent-dispatch`, which also writes `.github/aw/` (the
cached import and gh-aw's action pins): commit it with the `.lock.yml`. A
re-run compiles again only when it rewrites the Markdown or the lock is
missing. Without the flock's GitHub App (its client ID as an Actions
variable, its private key as an Actions secret), agent PRs are opened as
`github-actions[bot]` and don't trigger CI; init prints the App setup as a
manual step. Once the App is installed, the `agent` ruleset tier limits
`agent/**` branches to it (see [Agent branches](config.md#agent-branches)).

## Python tools

`--kind py-tool` sets up a CLI or library managed with
[uv](https://docs.astral.sh/uv/). Experimental, like the workflow and hooks it
uses. What differs from `node-tool`:

| Area | Setup |
|---|---|
| CI | [`py-tool-ci.yml`](workflows.md#python-tool-ci): `uv sync --locked`, then `ruff check`, `ruff format --check`, `ty check` and `pytest` |
| Hooks | [`lefthook/python.yml`](tools.md#python-hooks): ruff and ty on commit, pytest on push |
| `pyproject.toml` | a `[tool.uv]` table with `exclude-newer = "3 days"`, the release-age gate |
| `mise.toml` | uv instead of bun |
| `.gitignore`, `.github/CODEOWNERS` | Python paths |

CI and the hooks run each tool the project has in `.venv` and skip the others,
so `init` prints the command that adds the missing ones. After it:

```sh
mise install
uv add --dev ruff ty pytest   # only those you don't have
uv lock                       # a new exclude-newer makes an existing lock stale
lefthook install              # no `prepare` script does it here
```

- `pyproject.toml` is only ever appended to, and only when it has no
  `[tool.uv]`: one without `exclude-newer` is left alone, with a note. uv
  ignores `[tool.uv]` when there is a `uv.toml`, so then the note is about that
  file. Without a `pyproject.toml`, `init` writes a minimal one
  (`requires-python = ">=3.12"`; change it to suit).
- There is no ruff config: ruff's defaults apply until you add `[tool.ruff]`.
- Not covered yet: `voidflow-drift.yml` and the `voidflow.config.ts` check in
  CI (both run voidflow from `node_modules`), and a license check. Run
  `npx @taraxvoid/voidflow check` by hand.
- `--enable-aube-relock` and `--enable-biome-fix` are refused.

## Deploys

A site's `ci.yml` has a `deploy` job: after `validate`, each push to `main`
builds (`bun run build`, when the repo has that script) and deploys the prod
Worker, in the `prod` GitHub environment. The prod Worker is the wrangler
config's `env.prod` block when it has one (the job then runs
`wrangler deploy --env prod`), else its top level, the same Worker the
`prod` token is scoped to. The job is skipped until the `CLOUDFLARE_ACCOUNT_ID`
repository variable is set, so CI is green before Cloudflare is set up.

The deploy runs no D1 migrations and its token gets no D1: a Worker that
binds a D1 database pins its `database_id` and migrates through the binding
at runtime (see [D1](../CONTRIBUTING.md#d1)). `init` prints these steps under
`next:` while `voidflow.config.ts` has no `cloudflare` section.

1. **The Worker.** Commit a `wrangler.jsonc` (name, routes, bindings). If the
   Worker has never been deployed, deploy it once with your own login
   (`bunx wrangler deploy`, plus `--env prod` for an `env.prod` block): the
   token plan looks the Worker up and fails without it.
2. **The config.** Add a `cloudflare` section to `voidflow.config.ts` with
   the account id (the dashboard URL, or `account_id` in wrangler) and one
   env per deploy target:

   ```ts
   export default {
       kind: 'site',
       cloudflare: {
           account: '0123456789abcdef0123456789abcdef',
           envs: [{ env: 'prod' }],
       },
   } satisfies VoidflowConfig
   ```

   Add `{ env: 'preview', zones: [] }` only with a preview job (see
   [First preview](../CONTRIBUTING.md#first-preview)).
3. **The admin token.** Create an account-owned Cloudflare API token with the
   permissions in [Cloudflare deploy tokens as code](../CONTRIBUTING.md#cloudflare-deploy-tokens-as-code)
   and store it once with fnox (the `fnox.toml` init writes declares it):

   ```sh
   fnox set CF_TOKEN_ADMIN
   ```

   It mints deploy tokens, so it stays on your machine and never goes into
   CI ([Keeping the admin token out of voidflow](config.md#keeping-the-admin-token-out-of-voidflow)).
4. **The deploy token.** Plan, then apply:

   ```sh
   fnox proxy run -- bun run voidflow plan tokens
   fnox proxy run -- bun run voidflow apply tokens
   ```

   `apply` mints a token scoped to the Worker and its zones, stores it as
   the `CLOUDFLARE_API_TOKEN` secret of the `prod` environment (creating the
   environment), and then sets the `CLOUDFLARE_ACCOUNT_ID` repository variable
   to prod's account. The next push to `main` deploys.

Tokens expire after 90 days; the drift workflow opens an issue before then,
and `apply tokens` again rotates them.

## actions.lock

A caller's [`actions.lock`](https://gh.io/actions-lockfile) covers its own
workflows' `uses:` steps (the call into voidflow's reusable workflows is not
locked, an upstream limitation). With the Require lockfile policy on, a stale
lock fails the run at startup with no jobs and no logs, so keep it current.

`--enable-actions-lock` writes `.github/workflows/verify-lockfile.yml`, which
runs `gh actions-lock --verify` on pull requests, pushes to `main` and weekly,
then runs `gh actions-lock` once so every workflow, the new one included, is
locked; commit `.github/workflows`. `gh actions-lock` rewrites SHA pins to
tags and keeps the SHAs in the lock, so `.github/zizmor.yml` switches to
`'*': ref-pin` (a ref on every action, not a hash), the policy voidflow uses
for itself. It does so only when this run writes `verify-lockfile.yml` or
`actions.lock` is already committed. The lock does not cover reusable
workflows called at `jobs.<id>.uses`, and that policy no longer flags a tag
on one, so pin a third-party reusable workflow by SHA yourself.
arbitre (jactionlint before v3) reads `actions.lock` itself, so its config keeps
hash pins for anything the lock doesn't cover. When this run writes the
arbitre config but leaves `mise.toml` alone (`--only`, `--skip mise`), a
`jactionlint = "X.Y.Z"` pin there becomes the template's `arbitre` pin, since
jactionlint doesn't read `.github/arbitre.yaml`. Writing only the lock
workflows does the same to a pin older than 2.3.0, which can't read the lock.
An `arbitre` pin is never changed. CI reads `.github/arbitre.yaml` only when
`ci.yml` pins a voidflow release that runs arbitre, so bump an older pin in
the same PR. Without the
[gh-actions-lock](https://github.com/github/gh-actions-lock) extension the run
is a `manual` row with the command to run; any other failure exits 1. `init`
prints the Require lockfile policy as a manual step: turn it on once the lock
is committed and verify passes (Evaluate first where your plan offers it).

### relock-actions

Verify only fails the PR. `--enable-actions-relock` also writes
`.github/workflows/relock-actions.yml`, which fixes it: on a pull request that
touches `.github/workflows/` and is opened by `renovate[bot]` or labelled
`relock-actions`, it runs `gh actions-lock` and pushes the result to the PR
branch. Same-repo pull requests only.

- **GitHub App.** The push uses an App token, since a push with
  `GITHUB_TOKEN` would not re-trigger CI. The App needs Contents and Workflows
  read and write on the repo. Set its client ID as the `RELEASE_BOT_CLIENT_ID`
  Actions variable and its private key as the `RELEASE_BOT_APP_PRIVATE_KEY`
  secret (repo or organization level). `init` checks for both and prints a
  setup note when either is missing; it does not fail.
- **The `relock-actions` label.** The settings half creates it. Add it to any
  non-Renovate pull request that changes a `uses:` line, such as a hand edit
  or a rebase that moved one.
- **Renovate.** The hosted Renovate app has no `postUpgradeTasks`, so it
  cannot run `gh actions-lock` itself; relock-actions runs on its PRs instead.
  The shared preset bumps the pinned gh-actions-lock version in both workflows.
- **Safety.** Only the lockfile tooling runs: nothing from the pull request is
  installed or executed, the checkout keeps no credentials, and it never passes
  `--accept-moved` (check why a pin moved before accepting it, by hand).
- **`pull_request_target`.** The workflow runs as it is on the base branch,
  against the base branch's `actions.lock`. Under `pull_request`, a PR that
  bumps an action relock-actions itself uses would have the Require lockfile
  policy refuse the relock run at startup. The PR head is checked out by SHA as
  data, and fork PRs never run it. zizmor's `dangerous-triggers` finding is
  ignored inline with that reason.
- **gh-aw.** If the repo has gh-aw workflows (a `*.lock.yml`, or
  `--enable-agentic`), both workflows and the one-off run are limited to the
  repo's other workflows, listed by name when `init` runs: `gh actions-lock`
  rewrites SHA pins to tags, and gh-aw's compiled locks must stay as gh-aw
  wrote them. Add a workflow you create later to both lists by hand. Without
  gh-aw workflows nothing is listed and every run covers the whole directory.

### relock-aube

The hosted Renovate app updates `pnpm-lock.yaml` with pnpm, and pnpm refuses
a project whose `packageManager` is aube (`ERR_PNPM_OTHER_PM_EXPECTED`). Its
PRs then change `package.json` alone, and `aube ci` fails on the stale
lockfile. Renovate has no aube support yet.

`--enable-aube-relock` writes `.github/workflows/relock-aube.yml`: on a
same-repo pull request opened by `renovate[bot]` that touches a
`package.json` (or `pnpm-workspace.yaml`, `aube-workspace.yaml`), it runs
`aube install --lockfile-only --fix-lockfile --ignore-scripts --ignore-pnpmfile`
and pushes the lockfile (`pnpm-lock.yaml` or `aube-lock.yaml`) to the PR
branch. `--fix-lockfile` keeps every locked version the PR did not change.

- **Two jobs.** `relock` checks out the PR and runs mise (for the aube pinned
  in `mise.toml`) and aube, with a read-only token, no secrets and no cache.
  `push` holds the App token and runs nothing from the PR: it checks the PR
  out again, takes only the lockfile from `relock`'s artifact, commits it
  and pushes.
- **Nothing from the PR or its dependencies runs in aube.** `--lockfile-only`
  fetches metadata, not tarballs, and links no `node_modules`;
  `--ignore-scripts` skips lifecycle scripts; `--ignore-pnpmfile` skips
  `.pnpmfile.cjs`, `.pnpmfile.mjs` and a `pnpmfilePath` or `global-pnpmfile`
  set in `pnpm-workspace.yaml` or `.npmrc`.
- **A repo with a pnpmfile is refused.** Its hooks can change resolution, so
  a lockfile resolved without them would be wrong. The job fails with a
  message to relock by hand.
- **Only the root lockfile is pushed.** With `sharedWorkspaceLockfile: false`
  each package has its own; if the relock changes one of those, the job fails
  with a message to relock by hand.
- **`pull_request`, not `pull_request_target`.** Unlike relock-actions, it has
  no lockfile of its own to fix, so it runs as the PR has it, and its caches
  and tokens stay scoped to the PR.
- **GitHub App.** The same App as relock-actions, with Contents read and
  write (`RELEASE_BOT_CLIENT_ID` variable, `RELEASE_BOT_APP_PRIVATE_KEY`
  secret). `init` checks for both.
- **Renovate.** voidflow's preset lists the relock commits' author in
  `gitIgnoredAuthors`, so Renovate still rebases its branch; each rebase
  relocks again. That author is `github-actions[bot]`, so this covers every
  commit made as it, in every repo on the preset: if another workflow
  (autofix, codegen) pushes to Renovate branches as that bot, a rebase
  discards its commits unless the workflow runs again. `lockFileMaintenance` still runs pnpm and fails in an aube
  repo: turn it off in the repo's `renovate.json` and run `aube update` by
  hand.
- **Private registries.** aube reads the repo's `.npmrc`, but the job passes
  it no registry credentials.

### biome-fix

A Biome release, or a shared config that moves with one, can change how code is
formatted, and then Renovate's PR fails lint until someone runs
`biome check --write` on it. `--enable-biome-fix` writes
`.github/workflows/biome-fix.yml`, which does that: on a same-repo pull request
opened by `renovate[bot]` that touches a `package.json`, it installs with
`--ignore-scripts`, runs the PR's Biome and pushes what it changed. It never
passes `--unsafe`, so a new lint error that has no safe fix still fails CI.

- **Read the commit.** The new Biome decides what the source files say, and
  they are pushed as it wrote them. If you automerge these PRs, a compromised
  Biome release can change your code with nobody reading it. The release age is
  what stands in the way.
- **Two jobs**, as in [relock-aube](#relock-aube): `fix` has a read-only token
  and no secrets; `push` holds the App token and runs nothing from the PR.
- **What it may push.** Files Biome formats that the PR already tracks. Never a
  dot path (`.github/`, editor and agent config), a `package.json` or a
  lockfile.
- **Package managers.** bun (`bun.lock`) or aube (`pnpm-lock.yaml`,
  `aube-lock.yaml`). The `bunfig.toml` security scanner runs during a bun
  install.
- **With relock-aube.** Both push to the PR branch. The one that pushes second
  is rejected and runs again on the new commit, so one failed run can show in
  the PR's history.
- **GitHub App.** The same one as relock-aube, with Contents read and write.

## Settings

Always applied: pull requests and issues limited to collaborators (bots with
write access count), Dependabot alerts and security updates, secret scanning
with push protection, and CodeQL default setup. Opt-ins are never turned off.

- On a private repo without GitHub Code Security, CodeQL and secret scanning
  are reported `skipped-plan`.
- Before the first push CodeQL has nothing to scan and is `skipped-no-code`;
  re-run `init --preset settings --apply` after it.
- `--enable-agentic` adds: allow auto-merge, always suggest updating PR
  branches, delete head branches on merge, a read-only workflow token with
  Actions unable to approve PRs, and the `low-risk` and `needs-you`
  labels. `.github/workflows/sync-labels.yml` applies rookery's whole shared
  label set
  ([CONVENTIONS.md](https://github.com/taraxvoid/rookery/blob/main/CONVENTIONS.md#labels))
  at the rookery commit voidflow pins. It runs when that file changes on
  main (the first push, then each Renovate bump of the pin) and when
  dispatched by hand on main, not on a schedule: newer rookery labels arrive
  only with a pin update. The two labels init creates are the stopgap until
  its first run. A label voidflow used to create under an old name
  (`deps:low-risk`, `deps:needs-you`) is renamed in place, so issues and PRs
  keep it; where the new name exists as well, the old label's issues and PRs
  get the new one and the old label is deleted.
- `--enable-agentic` also writes rookery's PR template
  (`.github/pull_request_template.md`) and its `agent-task` issue form
  (`.github/ISSUE_TEMPLATE/agent-task.yml`), taken from rookery at the same
  pin. Both are the repo's to edit: init writes each once and never
  compares it again, and leaves the PR template out when the repo already has
  one anywhere GitHub looks for it.
- `--enable-actions-relock` adds the `relock-actions` label.
- Settings with no API (Dependabot malware alerts, the AI previews, the
  Anthropic federation for deps-review, the `COPILOT_GITHUB_TOKEN` secret, the
  flock's GitHub App for agent dispatch) are printed as manual steps with a link.

`--preset rulesets` applies the same rulesets as
`voidflow apply rulesets`, creating or updating but never pruning. A
private repo on a plan without rulesets is `skipped-plan`.

## Exit codes

0 done, 1 a file conflict, a failed setting or a failed `gh actions-lock`
run, 2 a usage error. None of the
`skipped-*` statuses set 1. A file conflict doesn't stop the settings, and a
missing `gh` or `origin` doesn't stop the files.

## Release age and new voidflow releases

The generated `bunfig.toml` holds every package, voidflow included, for 3 days
after publication. `init` pins the version you ran, which can be newer than
that, so the install command it prints under `next:` exempts voidflow for that
one run with `--minimum-release-age-excludes`. After that `bun.lock` holds the
version, and `bun install` needs no flag. A `bunfig.toml` from an earlier `init`
still exempts voidflow and Playwright: remove the `minimumReleaseAgeExcludes`
line to match, or keep only the packages you added yourself.

## Trying a canary release

Canaries are published on demand, not on every merge, to the `next` dist-tag, so `npx @taraxvoid/voidflow@next init`
(or the `bunx` form) runs the newest one. If your npm config has a release-age
cooldown (`min-release-age` or `before`), a fresh canary is filtered
out and `@next` silently resolves to an older version. For the unscoped mirror
this fails with `could not determine executable to run`, because the old
release has no `voidflow` bin. Exempt voidflow in `~/.npmrc`, next to the
cooldown you already have:

```ini
min-release-age-exclude[]=voidflow
min-release-age-exclude[]=@taraxvoid/*
```

Only the matching packages are exempt; their dependencies still follow the
cooldown. To check what resolves, run `npm view @taraxvoid/voidflow@next version`.
Bun has the same idea in `bunfig.toml` (`minimumReleaseAgeExcludes`).

`npx` does not honor the exclusion in current npm releases
([npm/cli#9765](https://github.com/npm/cli/issues/9765)), and npm before 11.17
does not know the setting at all, so `npx` can still pick an older release.
Until that is fixed, turn the cutoff off for that one command:

```sh
npx --min-release-age=0 @taraxvoid/voidflow@next init --kind node-tool --apply
```

This also lifts the cooldown for the dependencies `npx` installs for that run.
If your cooldown is `before`, pass a `--before` date later than the canary's
publish date instead. `npm install` honors the exclusion.
