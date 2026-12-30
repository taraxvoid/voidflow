# npm package, Renovate preset and git hooks

The pieces a repo installs or extends directly.

## npm package

```sh
bun add -d @taraxvoid/voidflow   # or: pnpm add -D @taraxvoid/voidflow
```

Also published as `voidflow`. Every bin (`voidflow`, `check-licenses`,
`unlighthouse-runner`, and `deps-signals`, which is
[deprecated](agentic.md#deps-review)) runs under Bun or Node 24+, so `npx`
works as well as `bunx`. `unlighthouse-runner` fetches Unlighthouse with
`bunx` when Bun is installed and with `npx` otherwise. Each npm tarball has a
GitHub build attestation;
[`RELEASING.md`](../RELEASING.md#verify-an-npm-tarball) shows how to check one.
Releases are immutable on GitHub, and `gh release verify v<version> --repo taraxvoid/voidflow`
checks it against GitHub's own attestation;
[`RELEASING.md`](../RELEASING.md#verify-a-release) has the details and the limits.

**Lighthouse budgets** - runs [Unlighthouse](https://unlighthouse.dev/) against
the build and fails on a missed budget. Options: `--dir` (default `dist`, use
`dist/client` for the Cloudflare adapter), `--config` (default
`unlighthouse.config.ts`, see [example](../scripts/unlighthouse/unlighthouse.config.example.ts)),
`--version`. Add `.unlighthouse/` to `.gitignore`.

```json
"test:e2e:lighthouse": "bun run build && unlighthouse-runner --dir dist"
```

**License check** - fails on copyleft (GPL, AGPL, EUPL and similar) and
source-available licenses (SSPL, BUSL, Elastic, Commons Clause, PolyForm).
LGPL is allowed. Compound SPDX expressions count: an `AND` or `WITH` fails if
any part is blocked, an `OR` only if every choice is. A package whose license
is only `SEE LICENSE IN <file>` isn't read.

```json
"check:licenses": "check-licenses"
```

**`voidflow` CLI** - [`init`](init.md) for a whole repo, [`add`](add.md) for one
starter file, and branch rulesets, repo settings and
scoped Cloudflare deploy tokens as code, from the repo's own
[`voidflow.config.ts`](config.md). Run it with `bunx` or `npx` (Node 24+)
inside the repo; no voidflow checkout needed. Rulesets and settings need
`gh` with admin on the repo; tokens also need the admin token variable the
config names. Experimental while it settles: the CLI's commands and flags
and the `./config`, `./cloudflare` and `./rulesets` exports may change in a
minor ([`STABILITY.md`](../STABILITY.md#experimental)). Pin an exact version.

```sh
bunx @taraxvoid/voidflow@<version> plan                  # rulesets, settings and tokens, read-only
bunx @taraxvoid/voidflow@<version> check rulesets        # exit 1 on drift
bunx @taraxvoid/voidflow@<version> apply rulesets        # make GitHub match the file
npx @taraxvoid/voidflow@<version> apply tokens --rotate  # the same bin under Node 24+
```

**Playwright** - for Astro sites testing against `astro preview`. Needs
`@playwright/test` 1.62 or later. Options: `ciPort` (required in CI), `runner` (`bun`),
`timeout` (`30000`), `projects` (Pixel 7, Desktop Chrome), `testDir`
(`./test/e2e`), `ignoreLock`. Skips `webServer` when `PLAYWRIGHT_BASE_URL`
is set. The `webServer` runs `<runner> run preview --port <port>` (with `--`
before the flags for npm), so the site's `preview` script must take `--port`:
`astro preview`, or `wrangler dev` for a site served by its Worker. When
`preview` runs `astro preview` it also gets `--ignore-lock`, which stops a
stale `.astro/preview.json` from blocking the server (Playwright already owns
its lifecycle). Other preview commands don't get it (`wrangler dev` rejects
it); `ignoreLock: true` or `false` overrides the detection.

```js
// playwright.config.js
import { definePreviewConfig } from '@taraxvoid/voidflow/playwright'

export default definePreviewConfig({ ciPort: 4141 })
```

Inside the Claude Code sandbox (`SANDBOX_RUNTIME=1`, outside CI) the config
launches Chromium with `--single-process`. The sandbox profile never allows the
Mach name Chromium registers for its child processes, so normal launches abort
with `bootstrap_check_in ... Permission denied (1100)`. A single-process
browser survives only one browser context, so the config also sets
`reuseContext` (Playwright 1.62+): each worker keeps one context and
Playwright resets most of its state between tests. The reset is best-effort:
granted permissions, history and `window.name` can carry over, so tests must
not rely on them being cleared. `test.use()` options Playwright can apply to a live context (such as
`colorScheme`) work. A test that needs a new context still crashes the browser
in the sandbox: `test.use()` with options like `isMobile`, its own
`browser.newContext()`, or video recording.

**Biome** (2.6 or later) - 4-space indent, width 80, single quotes,
`recommended` rules. Markdown and YAML formatting and linting are off (Biome
2.6 rewrites release-please's `CHANGELOG.md` and fails every release PR).
Older Biome rejects the base config's `markdown` and `yaml` keys before it
checks anything; the package's optional peer range says so at install time.
Lists merge with the base; scalar values in your config win.

```json
{
  "$schema": "https://biomejs.dev/schemas/2.6.8/schema.json",
  "extends": ["@taraxvoid/voidflow/biome"],
  "files": {
    "includes": ["**", "!**/bun.lock", "!public/admin/**"]
  }
}
```

## Renovate

Requires the Renovate GitHub App. Extends `config:best-practices` with a 3-day
release age, grouped `chore(deps):` updates on Monday mornings, and bumps for
lefthook `ref`, annotated `justfile` versions and the `$schema` version in
`biome.json` (in the same PR as Biome itself). A Biome release that changes
formatting still needs a `biome check --write` on that PR:
[`biome-fix`](init.md#biome-fix) does it for you. voidflow's own releases wait
out the release age too. Node minors and
patches skip the Monday schedule, since security releases arrive that way; they
still wait out the release age. It leaves gh-aw's compiled
`.github/workflows/*.lock.yml` alone: they move with a gh-aw upgrade and
`gh aw compile`, and an in-place bump fails the stale-lock check.

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["github>taraxvoid/voidflow"]
}
```

## Git hooks

Shared lefthook hooks for bun, pnpm or aube repos (aube is detected from
`packageManager`). Each step runs your `package.json` script if it exists.

- `pre-commit`: dependency guard, `format`, `lint:actions`, `check`,
  `test:unit`, plus `check:licenses` / `audit` when the lockfile changed
- `commit-msg`: Conventional Commits hint (non-blocking)
- `pre-push`: stops if the remote is ahead or `node_modules` is missing (runs
  everywhere), then `test:push` (tagged `ci`, so Claude's sandboxed pre-push
  check, which sets `LEFTHOOK_EXCLUDE=ci`, skips only the tests and leaves them
  to CI; pushes from your own shell still run them)

```yaml
# lefthook.yml
remotes:
  - git_url: https://github.com/taraxvoid/voidflow
    ref: vX.Y.Z # a tag, not a SHA
    configs:
      - lefthook/base.yml
```

```toml
# mise.toml
[tools]
lefthook = "2.2.2"
gitleaks = "8.30.1"
arbitre = "3.1.0"
```

```json
"prepare": "lefthook install || echo 'lefthook not installed (run mise install); git hooks skipped'"
```

Define `test:unit:precommit` or `check:precommit` (e.g. `bun test --changed`)
to run less on commit. Don't set `parallel: true` on `pre-commit`; it breaks
the shared steps' ordering.

### Python hooks

Repos managed with uv use `lefthook/python.yml` instead (experimental). It runs
the tools in the project's `.venv` and skips one that isn't installed:

- `pre-commit`: `ruff check --fix` and `ruff format` on the staged files, then
  `ty check`; stops if `.venv` is missing
- `commit-msg`: the same hint
- `pre-push`: the same remote check, then `pytest` (tagged `ci`; finding no
  tests passes)

There is no `prepare` script to install the hooks: run `lefthook install` once
per clone.

Upgrading from `lefthook/site.yml` (<= v0.13): switch `configs` to
`lefthook/base.yml`.
