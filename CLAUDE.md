# voidflow

Secure-by-default CI/CD, repo settings and git hooks for TypeScript repos,
published to npm and JSR as `@taraxvoid/voidflow`. Other repos consume it at
pinned tags, so what ships here lands in all of them.

CONTRIBUTING.md is the full reference. This file is the part you need every
session.

## Checks

```sh
just validate   # lint (Biome, arbitre, schemas, shellcheck, gitleaks),
                # tsc, bun test, zizmor
just format     # Biome fixes
just doctor     # which local tools are missing
```

Run `just validate` before pushing. It covers most of CI, not all of it: CI
also compiles the agentic package, checks rookery files against the pin
(`bun scripts/rookery-files.ts --check`) and validates the voidflow config, so
a green local run is not a green CI. lefthook runs most of it on commit and
push anyway; a hook failure is a real failure, not something to bypass.

`just dry-run` (act) does not work from a git worktree: `git ls-files` sees
nothing and passes vacuously. Don't treat a green dry-run from a worktree as
evidence.

## Rules that bite

- **Public surface is semver-bound.** STABILITY.md lists what's covered
  (reusable workflow inputs and job names, composite action inputs, the
  Biome and lefthook configs, the agentic package's check and label names).
  Removing or renaming any of it is `feat!:` and goes out only in a major,
  after a deprecating minor. The one exception is security: a fix that has
  to break callers to stop exposing them ships in a patch or minor, under
  **Security (breaking)** in the release notes (STABILITY.md, "Security
  exception"). When in doubt, read STABILITY.md before changing a workflow
  input.
- **Templates are generated.** Don't edit `templates/` by hand: edit
  `scripts/build-templates.ts` or its sources, then `just templates`.
  `test/templates.test.ts` fails on drift.
- **Actions are pinned by `.github/workflows/actions.lock`**, not inline SHAs.
  Use a full version tag in `uses:`, run `gh actions-lock <file>` after
  changing any `uses:`, and commit `actions.lock` with the workflow. Never run
  it bare (it rewrites gh-aw's `*.lock.yml`) or with `--accept-moved` from
  automation.
- **Conventional commits drive releases** (release-please on `main`). The
  commit type is the version bump, so pick it deliberately: `fix:` patch,
  `feat:` minor, `feat!:` major.
- **Releases and canaries are Tara's.** Don't run `just canary`,
  `just sync-next` or `just apply`, and don't merge release-please PRs.
  `just plan` is read-only and fine.
- **Secrets**: `CF_TOKEN_ADMIN` stays behind `fnox proxy run` (CONTRIBUTING.md,
  "Cloudflare deploy tokens as code"). Never print, export or write it.
- **Playwright inside the Claude sandbox** runs Chromium `--single-process`
  (docs/tools.md). A Chromium launch failure with `bootstrap_check_in ...
  Permission denied (1100)` is the sandbox, not the code under test.

## Where things live

- `actions/` composite actions, `.github/workflows/` reusable workflows and
  this repo's own CI
- `scripts/cli.ts` the `voidflow` bin (`bun scripts/cli.ts` from a checkout)
- `cloudflare/`, `rulesets/`, `config/` config-as-code modules behind the CLI
- `agentic/` the gh-aw package (`deps-review`) other repos install
- `docs/` user docs; `specs/` design specs
