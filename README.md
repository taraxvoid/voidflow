# voidflow

Secure-by-default CI/CD, GitHub settings and git hooks for TypeScript repos,
and for Python tools. One command, for Astro sites, bun tools and uv tools,
with Cloudflare Workers deploys.

```sh
npx @taraxvoid/voidflow init --kind site          # show the plan, change nothing
npx @taraxvoid/voidflow init --kind site --apply  # write files, change settings
```

Use `--kind node-tool` for a CLI, TUI or library in TypeScript. Works with
`bun`, `pnpm`, `aube` and `npm`. For one in Python, managed with
[uv](https://docs.astral.sh/uv/), use [`--kind py-tool`](docs/init.md#python-tools).

## Setup

Needs Node 24+ or Bun, and [`gh`](https://cli.github.com/) logged in as a repo
admin. Run it in a git repo with a `package.json` (or, for a Python tool, a
`pyproject.toml`; step 2 differs, and `init` prints its commands).

```sh
# 1. Write the starter files and apply repo settings
npx @taraxvoid/voidflow init --kind site --apply

# 2. Install, format to the shared Biome config, then commit and push.
#    The flag lets this first install take a voidflow release under 3 days old.
bun install --minimum-release-age-excludes='@taraxvoid/voidflow' && bun run format
git add -A && git commit -m "ci: add voidflow" && git push

# 3. Turn on CodeQL, if step 1 skipped it because the repo had no code yet
npx @taraxvoid/voidflow init --preset settings --apply

# 4. Protect main (blocks direct pushes from here on)
npx @taraxvoid/voidflow init --preset rulesets --apply
```

To deploy a site from `main`, follow [Deploys](docs/init.md#deploys). The deploy
job is skipped until you do.

**Existing repo?** `init` merges `.gitignore` and `package.json`. If another
file it would write already exists and differs, it lists the conflicts and
writes no files. It also prints the command that skips all of them.

```sh
npx @taraxvoid/voidflow init --kind site --diff                    # show how each conflict differs
npx @taraxvoid/voidflow init --kind site --apply --skip renovate   # keep your renovate.json
npx @taraxvoid/voidflow init --kind site --apply --force           # overwrite with voidflow's
```

**Updating?** Run the new version with `--diff` to see what would change in
your files, then with `--apply --force` to overwrite them.

## What it sets up

| Area | Setup |
|---|---|
| CI | your `lint`, `check`, `build` and test scripts, plus gitleaks, [arbitre](https://arbitre.jdx.dev) and [zizmor](https://github.com/zizmorcore/zizmor) |
| Deploys | Cloudflare Workers from `main`; [PR previews](docs/workflows.md#deploys) are a separate action |
| GitHub settings | **PRs and issues from collaborators only**, Dependabot, secret scanning with push protection, CodeQL |
| Rulesets | protected `main` (opt-in, step 4) |
| Dependencies | Renovate with a release-age delay, a license check that fails on copyleft and source-available |
| Local | lefthook hooks and Biome (ruff and ty for Python); Playwright and Lighthouse budgets for sites |
| Agentic | [rookery](https://github.com/taraxvoid/rookery)'s agent dispatch and label sync (opt-in, experimental) |

## `init` options

| Option | Effect |
|---|---|
| `--apply` | make the changes (default: plan only) |
| `--diff` | show how each conflicting file differs from voidflow's; not with `--apply` |
| `--preset files\|settings\|ci\|rulesets` | do one part of the setup |
| `--skip <names>` | leave out files or settings, like `--skip ci,codeql` |
| `--only <names>` | do just these; not with `--skip` |
| `--repo owner/name` | target repo (default: the `origin` remote) |
| `--enable-pvr` | also private vulnerability reporting and a `SECURITY.md` |
| `--enable-actions-lock` | lock workflow actions with `actions.lock` |
| `--enable-agentic` | rookery's agent dispatch and label sync, plus [deps-review](docs/agentic.md#deps-review) (deprecated); experimental |
| `-f`, `--force` | with `--apply`, overwrite files that differ |

All flags, files and exit codes: [docs/init.md](docs/init.md). `init` is
[experimental](STABILITY.md#experimental): flags may change in a minor.

## Use one piece

One starter file, without the rest of the setup ([docs/add.md](docs/add.md)):

```sh
npx @taraxvoid/voidflow add security   # SECURITY.md
```

CI only:

```yaml
# .github/workflows/ci.yml
name: CI
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]

permissions:
  contents: read
  pull-requests: read

jobs:
  validate:
    uses: taraxvoid/voidflow/.github/workflows/site-ci.yml@vX.Y.Z # or tool-ci.yml, py-tool-ci.yml
```

Renovate preset only:

```json
{ "extends": ["github>taraxvoid/voidflow"] }
```

Biome, Playwright, Lighthouse, the license check and git hooks:
[docs/tools.md](docs/tools.md).

## Pinning

Pin a full `vX.Y.Z` tag and let Renovate move it. Releases since v0.5.1 are
immutable, so their tags can't be moved
([verify one](RELEASING.md#verify-a-release)). `@v1` and branches do move.

zizmor wants hashes by default. Allow voidflow's tags (`init` writes this):

```yaml
# .github/zizmor.yml
rules:
  unpinned-uses:
    config:
      policies:
        'taraxvoid/voidflow/*': ref-pin
```

`ref-pin` also accepts `@v1` and `@main`, so check the ref in review. For SHA
pins, use `init --pin-sha` or write `@<sha> # vX.Y.Z`; Renovate updates both
parts.

## Docs

- [Init](docs/init.md): flags, files, settings, deploy setup, [canaries](docs/init.md#trying-a-canary-release)
- [Add](docs/add.md): one starter file at a time
- [Workflows](docs/workflows.md): reusable CI, release, code scanning, deploy and preview
- [Tools](docs/tools.md): npm package, Renovate preset, git hooks
- [Config](docs/config.md): `voidflow.config.ts`, drift checks, rulesets and tokens as code
- [Agentic](docs/agentic.md): agent workflows, `voidflow detect`, deps-review (deprecated)
- [Stability](STABILITY.md) and [Releasing](RELEASING.md): what versions may change, verifying releases

## Used by

[taraxvoid.net](https://taraxvoid.net), [Queer Omaha](https://queeromaha.net),
[Synth Omaha](https://synthomaha.net), [Soundry](https://soundryomaha.org)

<details>
<summary>Add the badge</summary>

```html
<a href="https://github.com/taraxvoid/voidflow">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/CI-voidflow-8b8fd9?labelColor=2b2d3a&style=flat">
    <img alt="CI: voidflow" src="https://img.shields.io/badge/CI-voidflow-5a5fb8?labelColor=3a3d4d&style=flat">
  </picture>
</a>
```

</details>

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed.
