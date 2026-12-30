#!/usr/bin/env bun
/**
 * Regenerates templates/ (the starter files `voidflow init` writes) from
 * voidflow's own sources of truth: mise.toml, package.json devDependencies,
 * bunfig.toml, the unlighthouse example config. Run via `just templates`.
 * Init-time placeholders are filled in by `voidflow init`, not here.
 */
import {
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packageRoot } from './lib/package-root.ts'
import { json, TEMPLATE_PLACEHOLDERS } from './lib/template-format.ts'
import { rookeryPin, VENDOR_DIR } from './rookery-files.ts'

export { TEMPLATE_PLACEHOLDERS }

const read = (root: string, p: string) => readFileSync(join(root, p), 'utf8')

function miseVersions(root: string): Record<string, string> {
    const out: Record<string, string> = {}
    let inTools = false
    for (const line of read(root, 'mise.toml').split('\n')) {
        if (/^\s*\[/.test(line)) inTools = /^\s*\[tools\]\s*$/.test(line)
        const m = inTools && line.match(/^(\w[\w-]*)\s*=\s*"([^"]+)"/)
        if (m) out[m[1]] = m[2]
    }
    return out
}

function need<T>(v: T | undefined, what: string): T {
    if (v === undefined) throw new Error(`build-templates: ${what} not found`)
    return v
}

/**
 * The `[proxy]` and `[[proxy.rules]]` tables of a fnox.toml, wherever they
 * sit: from the `[proxy]` header up to the next table that isn't a proxy one,
 * less the comments and blank lines that lead into that table.
 */
export function proxyTables(toml: string): string {
    const lines = toml.split('\n')
    const start = lines.findIndex((l) => l.trim() === '[proxy]')
    if (start === -1)
        throw new Error('build-templates: [proxy] not found in fnox.toml')
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
        const l = lines[i].trim()
        if (l.startsWith('[') && !/^\[\[?proxy[.\]]/.test(l)) {
            end = i
            break
        }
    }
    while (end > start && /^\s*(#.*)?$/.test(lines[end - 1])) end--
    return `${lines.slice(start, end).join('\n')}\n`
}

/**
 * A site's fnox.toml: the admin token for the token verbs, behind fnox's
 * proxy. The [proxy] tables are voidflow's own (fnox.toml), so the two stay
 * the same.
 */
function siteFnox(root: string): string {
    const proxy = proxyTables(read(root, 'fnox.toml'))
    return `# The Cloudflare admin token for \`voidflow plan tokens\` and \`apply tokens\`
# (the cloudflare section of voidflow.config.ts), declared without its value.
# fnox: https://fnox.jdx.dev (\`mise use fnox\`). Nothing here is secret.
#
# Store the token once (hidden input), then run the verbs behind fnox's proxy:
#   fnox set CF_TOKEN_ADMIN
#   fnox proxy run -- bun run voidflow plan tokens
# voidflow sees a placeholder; fnox puts the real token into the Authorization
# header only on Cloudflare API calls, and refuses other hosts but GitHub's
# API. If cloudflare.adminTokenEnv names
# another variable, rename the secret and the rule's \`secret\` to match. To
# keep the token on a YubiKey (fido2) or another backend, redefine the secret
# in a gitignored fnox.local.toml: https://github.com/taraxvoid/voidflow/blob/main/docs/config.md#keeping-the-admin-token-out-of-voidflow

[providers.cf-admin]
type = "keychain"
service = "fnox"

[secrets]
# env = false: the shell hook and \`fnox exec\` leave it out, so it reaches no
# shell; only \`fnox proxy run\` resolves it.
CF_TOKEN_ADMIN = { provider = "cf-admin", value = "voidflow-cf-token-admin:{{repo}}", if_missing = "error", env = false }

${proxy}`
}

const sarifJob = `# Uncomment to upload gitleaks results to code scanning (public repos, or private with GitHub Code Security).
#   sarif:
#     needs: validate
#     if: \${{ !cancelled() && needs.validate.result != 'skipped' }}
#     permissions:
#       contents: read
#       actions: read
#       security-events: write
#     uses: taraxvoid/voidflow/.github/workflows/upload-sarif.yml@{{sha}} # v{{version}}
`

/**
 * The caller's .github/arbitre.yaml (arbitre was jactionlint before v3).
 * Without one arbitre runs its
 * default profile locally while site-ci/tool-ci fall back to correctness, and
 * neither knows voidflow's tag-pinned refs are fine.
 */
const arbitreYaml = `# arbitre's default profile: actionlint's checks plus the policy rules
# (pinning, timeouts, concurrency, permissions). site-ci/tool-ci and a local
# run both read this file, so they agree.
profile: default

rules:
  unpinned-uses:
    # voidflow releases are immutable (a vX.Y.Z tag cannot be moved), so its
    # reusable workflows and actions are referenced by version tag. Every other
    # action needs a commit SHA, or a tag that .github/workflows/actions.lock
    # pins to one (actions-lock, on by default).
    policies:
      taraxvoid/voidflow: ref-pin

paths:
  # gh-aw compiles these; its runtime installs its own pinned npm packages.
  .github/workflows/*.lock.yml:
    ignore: [adhoc-packages]
`

/**
 * Top-level concurrency for a caller of voidflow's reusable workflows. Its
 * group has its own "-caller" part: inside a called workflow github.workflow
 * is the caller's name, so a group built the same way there would be this one
 * and cancel it. Only a pull request's superseded runs are cancelled; on main
 * a second merge waits for the first (and its deploy) instead.
 */
const callerConcurrency = `concurrency:
  group: \${{ github.workflow }}-caller-\${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
`

const toolCi = (workflow: string) => `name: CI
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]
  # Add \`merge_group:\` here if you use a merge queue.
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: read

${callerConcurrency}
jobs:
  validate:
    uses: taraxvoid/voidflow/.github/workflows/${workflow}@{{sha}} # v{{version}}

${sarifJob}`

/**
 * The caller for voidflow-drift.yml: after each push to main and weekly, check
 * GitHub against voidflow.config.ts and keep one issue open while they differ.
 */
const voidflowDrift = `# Checks GitHub against voidflow.config.ts after each push to main and weekly,
# and keeps one issue open while they differ (closed once back in sync).
# Review with \`voidflow plan\`, then \`voidflow apply <preset>\`.
name: voidflow drift
on:
  push:
    branches: [main]
  schedule:
    - cron: '{{cron_minute}} 5 * * 1'
  workflow_dispatch:

permissions: {}

# A newer push supersedes a queued check. The group has its own "-caller"
# part: inside voidflow-drift.yml github.workflow is this workflow's name, so
# a group built the same way there would be this one and cancel it.
concurrency:
  group: \${{ github.workflow }}-caller-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  drift:
    permissions:
      contents: read
      issues: write # the drift issue
      actions: read # environments
    uses: taraxvoid/voidflow/.github/workflows/voidflow-drift.yml@{{sha}} # v{{version}}
    # With a cloudflare section: pass a read-only Cloudflare token (Account API
    # Tokens Read, Workers Scripts Read, Zone Read; never Edit) to reconcile the
    # recorded token expiry with the live tokens, and run daily
    # (cron: '{{cron_minute}} 5 * * *'). See docs/config.md.
    # secrets:
    #   cf-token-read: \${{ secrets.VOIDFLOW_CF_TOKEN_READ }}
`

type DeployPins = { checkout: string; mise: string }

/**
 * A third-party action's pin as voidflow's own actions.lock records it,
 * `<owner/repo>@<sha> # <tag>`: the shape a caller's zizmor policy wants for
 * anything that isn't voidflow's. Renovate bumps the lock here, so callers
 * start on the commit voidflow runs. With several locked versions, the last
 * (newest, as the lock sorts them) wins.
 */
export function lockedPin(lock: string, action: string): string {
    const lines = lock.split('\n').map((l) => l.trim())
    const head = `'${action}@v`
    let found: string | undefined
    lines.forEach((line, i) => {
        if (!line.startsWith(head) || !line.endsWith("':")) return
        const tag = line.slice(head.length - 1, -2)
        const commitLine = lines[i + 2] ?? ''
        const prefix = "commit: 'sha1-"
        const commit = commitLine.slice(prefix.length, -1)
        const isSha =
            commit.length === 40 &&
            [...commit].every((c) => '0123456789abcdef'.includes(c))
        if (
            commitLine.startsWith(prefix) &&
            commitLine.endsWith("'") &&
            isSha &&
            lines[i + 1] === `ref: '${tag}'`
        )
            found = `${action}@${commit} # ${tag}`
    })
    if (!found)
        throw new Error(`build-templates: ${action} not in actions.lock`)
    return found
}

/**
 * The prod deploy job a site's caller runs after validate on pushes to main.
 * It stays skipped until `voidflow apply tokens` sets the
 * CLOUDFLARE_ACCOUNT_ID variable (with the token secret), so a fresh repo's
 * CI is green before Cloudflare is set up.
 */
const siteDeployJob = (pins: DeployPins) => `
  # Deploys main to prod once Cloudflare is set up: add the cloudflare section
  # to voidflow.config.ts and run \`voidflow apply tokens\`, which sets the
  # CLOUDFLARE_API_TOKEN secret (environment prod) and the CLOUDFLARE_ACCOUNT_ID
  # variable. Skipped until then. Steps:
  # https://github.com/taraxvoid/voidflow/blob/main/docs/init.md#deploys
  deploy:
    name: Deploy [prod]
    needs: validate
    # Never from a fork or a PR.
    if: github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.CLOUDFLARE_ACCOUNT_ID != ''
    runs-on: ubuntu-latest
    timeout-minutes: 10
    environment: prod
    concurrency:
      group: deploy-prod
      cancel-in-progress: false
    permissions:
      contents: read
    steps:
      - uses: ${pins.checkout}
        with:
          persist-credentials: false

      - uses: ${pins.mise}

      - uses: taraxvoid/voidflow/actions/bun-install@{{sha}} # v{{version}}

      # The deploy action leaves the build to this job (Astro writes the
      # Worker's real config into its build output).
      - name: Build
        run: if jq -e '.scripts.build' package.json >/dev/null; then bun run build; fi

      # init writes \`--env prod\` below when wrangler has an env.prod block.
      # The token has no D1 grant: pin each D1 binding's database_id in
      # wrangler and migrate through the binding at runtime.
      - uses: taraxvoid/voidflow/actions/cloudflare-deploy@{{sha}} # v{{version}}
        with:
          env: prod
          cloudflare-api-token: \${{ secrets.CLOUDFLARE_API_TOKEN }}
          cloudflare-account-id: \${{ vars.CLOUDFLARE_ACCOUNT_ID }}
          token-fallback: \${{ vars.CF_TOKEN_FALLBACK }}
          command: {{deploy_command}}
`

const siteCi = (pins: DeployPins) => `name: CI
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened, ready_for_review]
  # Add \`merge_group:\` here if you use a merge queue.
  schedule:
    - cron: '{{cron_minute}} 6 * * *'
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: read

${callerConcurrency}
jobs:
  validate:
    uses: taraxvoid/voidflow/.github/workflows/site-ci.yml@{{sha}} # v{{version}}
${siteDeployJob(pins)}
${sarifJob}`

const agenticCaller = (gate: boolean) => `name: Agentic

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

${callerConcurrency}
jobs:
  agentic-locks:
    uses: taraxvoid/voidflow/.github/workflows/agentic-locks.yml@{{sha}} # v{{version}}
${
    gate
        ? `
  deps-review-gate:
    permissions:
      checks: write
      contents: read
      pull-requests: read
    uses: taraxvoid/voidflow/.github/workflows/deps-review-gate.yml@{{sha}} # v{{version}}
`
        : ''
}`

/**
 * The repo's gitleaks config: the default rules plus allowlists for values
 * that are public by design. Repo-owned, so a repo adds its own entries.
 */
const gitleaksToml = `# gitleaks settings: CI and the pre-commit hook scan with gitleaks' default
# rules and the allowlists below. Add allowlists for values that are public by
# design; a one-off finding goes in .gitleaksignore (its fingerprint) instead.
# https://github.com/gitleaks/gitleaks#configuration

[extend]
useDefault = true

# PostHog project API keys are public: they ship in client code to send
# events. Personal API keys (phx_) are secret and stay flagged.
[[allowlists]]
description = "PostHog project API keys (phc_)"
regexes = ['''^phc_[A-Za-z0-9]+$''']
`

const lefthook = (config: string) => `remotes:
  - git_url: https://github.com/taraxvoid/voidflow
    ref: v{{version}} # a tag, not a SHA
    configs:
      - ${config}
`

const owned = (files: string[]) =>
    files.map((f) => `/${f} {{owner}}\n`).join('')

const codeowners = (
    tooling: string[],
    packages: string[],
) => `# Paths a misbehaving bot or a malicious pull request would edit to change how
# the repo, CI or an agent behaves. Require review from Code Owners (the
# branch ruleset's require_code_owner_review) makes a change here need an
# approval from the owner below, who must not be the account the bot pushes as.
# Last match wins; add narrower rules below to hand a path to someone else.

# CI, workflows, actions.lock and this file
/.github/ {{owner}}

# Agent and editor directives
/CLAUDE.md {{owner}}
/AGENTS.md {{owner}}
/GEMINI.md {{owner}}
/.claude/ {{owner}}
/.cursor/ {{owner}}
/.cursorrules {{owner}}
/.mcp.json {{owner}}

# Tooling and hooks
/renovate.json {{owner}}
/lefthook.yml {{owner}}
/mise.toml {{owner}}
${owned(tooling)}
# Scripts, dependencies and lockfiles
${owned(packages)}
/SECURITY.md {{owner}}
`

const securityMd = `# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub:
https://github.com/{{repo}}/security/advisories/new

Do not open a public issue for a security problem. Expect an acknowledgement
within a few days.
`

/**
 * Pins the actions-lock templates share with voidflow's own verify-lockfile
 * and relock-actions workflows, so Renovate bumps there carry over.
 */
function lockPins(root: string) {
    const verify = read(root, '.github/workflows/verify-lockfile.yml')
    const relock = read(root, '.github/workflows/relock-actions.yml')
    const version =
        /^\s*VERSION: (v\S+) # renovate: datasource=github-releases depName=github\/gh-actions-lock$/m
    return {
        lockVersion: need(
            version.exec(verify)?.[1],
            'verify-lockfile.yml gh-actions-lock VERSION',
        ),
        checkout: need(
            /uses: actions\/checkout@(\S+)/.exec(verify)?.[1],
            'verify-lockfile.yml actions/checkout',
        ),
        appToken: need(
            /uses: actions\/create-github-app-token@(\S+)/.exec(relock)?.[1],
            'relock-actions.yml actions/create-github-app-token',
        ),
        lockSha256: need(
            /^\s*SHA256: ([0-9a-f]{64})$/m.exec(relock)?.[1],
            'relock-actions.yml gh-actions-lock SHA256',
        ),
    }
}

type LockPins = ReturnType<typeof lockPins>

/**
 * rookery's label sync caller, as voidflow runs it on itself: Renovate bumps
 * the rookery pin here, and every repo init sets up gets the same one. A
 * commit SHA, since reusable workflows are outside actions.lock and callers'
 * zizmor policy wants a hash on anything that isn't voidflow's.
 */
function syncLabels(root: string): string {
    rookeryPin(root) // throws unless pinned @<sha> # <ref>
    return read(root, '.github/workflows/sync-labels.yml')
}

/**
 * rookery's agent-task issue form, vendored at the pin. It points at
 * "CONVENTIONS.md", rookery's own file, which a caller doesn't have: link
 * rookery's at the pinned commit instead.
 */
function agentTask(root: string): string {
    const { sha } = rookeryPin(root)
    const text = read(
        root,
        `${VENDOR_DIR}/.github/ISSUE_TEMPLATE/agent-task.yml`,
    )
    const bare = /^(\s+)CONVENTIONS\.md first\./m
    need(bare.exec(text)?.[0], 'agent-task.yml "CONVENTIONS.md first." line')
    return text.replace(
        bare,
        `$1[rookery's CONVENTIONS.md](https://github.com/taraxvoid/rookery/blob/${sha}/CONVENTIONS.md#what-makes-an-issue-ready-for-agent) first.`,
    )
}

/**
 * rookery's agent dispatch caller, vendored at the pin. rookery's own copy
 * imports the shared component by its local path; a caller imports it from
 * rookery at the same pinned commit, and its comments point at rookery's
 * docs instead of paths only rookery has.
 */
function agentDispatch(root: string): string {
    const { sha, ref } = rookeryPin(root)
    const blob = `https://github.com/taraxvoid/rookery/blob/${sha}`
    let text = read(root, `${VENDOR_DIR}/.github/workflows/agent-dispatch.md`)
    const swap = (from: RegExp, to: string, what: string) => {
        need(from.exec(text)?.[0], `agent-dispatch.md ${what}`)
        text = text.replace(from, to)
    }
    swap(
        /^ {2}- shared\/agent-dispatch\.md$/m,
        `  - taraxvoid/rookery/.github/workflows/shared/agent-dispatch.md@${sha} # ${ref}`,
        'shared import',
    )
    swap(
        /^description: >-\n(?: {2}.*\n)+/m,
        `description: >-
  Hands an issue labeled ready-for-agent to crow on the Copilot engine
  (rookery agent dispatch). The rules live in rookery's shared component;
  what each gate guards: ${blob}/docs/agent-dispatch.md
`,
        'description',
    )
    swap(
        /^ {2}# The flock's App \(flocks\/<name>\/flock\.toml\)\..*\n(?: {2}#.*\n)*/m,
        `  # The flock's App, named as in its flock.toml: the client ID is a
  # variable (it isn't secret), the private key a secret.
  # ${blob}/docs/agent-dispatch.md#the-flocks-github-app
  # Until both exist, writes fall back to GITHUB_TOKEN and the PR won't
  # trigger CI.
`,
        'App comment',
    )
    // A client ID isn't secret: read it from a variable, as release.yml does
    // RELEASE_BOT_CLIENT_ID. Takes either form, so the swap still holds once
    // rookery's own copy reads vars too.
    swap(
        /^( {4}client-id: \$\{\{ )(?:secrets|vars)(\.[A-Z0-9_]+ \}\})$/m,
        '$1vars$2',
        'client-id',
    )
    return text
}

const versionLine = (v: string) =>
    `VERSION: ${v} # renovate: datasource=github-releases depName=github/gh-actions-lock`

/*
 * The actions-lock lines below are exact: `voidflow init` rewrites them to
 * name the caller's workflows when it has gh-aw ones (scripts/init/actions-lock.ts).
 */
const verifyLockfile = (
    p: LockPins,
) => `# Fails when .github/workflows/actions.lock is out of sync with this repo's
# workflows, or a locked pin no longer verifies upstream. The weekly run
# catches tags that were re-pointed upstream after they were locked.
#
# Relock locally with \`gh actions-lock\` (or \`--relock\` to advance moved refs)
# and commit .github/workflows. Never run \`--accept-moved\` from automation.
# Docs: https://gh.io/actions-lockfile

name: verify-lockfile

on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: '{{cron_minute}} 7 * * 1'
  workflow_dispatch:

permissions:
  contents: read

# A new push to a pull request cancels its older run.
concurrency:
  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    env:
      GH_TOKEN: \${{ github.token }}
      ${versionLine(p.lockVersion)}
    steps:
      - uses: actions/checkout@${p.checkout}
        with:
          persist-credentials: false
      - run: gh extension install github/gh-actions-lock --pin "$VERSION"
      - run: gh actions-lock --verify
`

const relockActions = (
    p: LockPins,
) => `# Keeps .github/workflows/actions.lock in step with workflow edits that
# cannot run gh actions-lock themselves. Renovate (the hosted app has no
# postUpgradeTasks) bumps an action tag; this relocks and pushes the result
# so verify-lockfile passes without a human.
#
# Runs for pull requests opened by renovate[bot], or any same-repo pull
# request carrying the \`relock-actions\` label (apply it after a rebase or a
# hand edit). The push uses a GitHub App token so the new commit triggers CI;
# commits pushed with GITHUB_TOKEN would not. The app needs Contents and
# Workflows read and write on this repo; set its client ID as the
# RELEASE_BOT_CLIENT_ID variable and its private key as the
# RELEASE_BOT_APP_PRIVATE_KEY secret.
#
# Only the lockfile tooling runs here; nothing from the pull request is
# executed. Never run \`gh actions-lock --accept-moved\` from automation.
#
# pull_request_target, not pull_request: the workflow then runs as it is on
# the base branch, checked against the base branch's actions.lock. Under
# pull_request a PR that bumps an action this workflow uses (Renovate groups
# every action bump) would have the Require lockfile policy refuse this very
# run at startup, the stale lock it exists to fix. The PR head is checked out
# by SHA as data, without credentials, and only same-repo PRs run.

name: relock-actions

on:
  # zizmor: ignore[dangerous-triggers] same-repo PRs only; the PR's files are read as data, never run
  pull_request_target:
    types: [opened, synchronize, reopened, labeled]
    paths:
      - '.github/workflows/**'

permissions: {}

concurrency:
  group: relock-actions-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  relock:
    # Never for a PR whose head is the default branch (opened against some
    # other base): the push below would land on it with the App token.
    if: >-
      github.event.pull_request.head.repo.full_name == github.repository &&
      github.event.pull_request.head.ref != github.event.repository.default_branch &&
      (github.event.pull_request.user.login == 'renovate[bot]' ||
      contains(github.event.pull_request.labels.*.name, 'relock-actions'))
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    env:
      ${versionLine(p.lockVersion)}
      HEAD_REF: \${{ github.event.pull_request.head.ref }}
      REPO: \${{ github.repository }}
    steps:
      - name: Generate App token
        id: app-token
        uses: actions/create-github-app-token@${p.appToken}
        with:
          client-id: \${{ vars.RELEASE_BOT_CLIENT_ID }}
          private-key: \${{ secrets.RELEASE_BOT_APP_PRIVATE_KEY }}
          permission-contents: write
          permission-workflows: write

      - uses: actions/checkout@${p.checkout}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          persist-credentials: false

      # By checksum, not by tag alone: this job holds an App token with
      # contents and workflows write, and a tag can be moved. Bump SHA256
      # with VERSION, from the release's linux-amd64 asset:
      #   gh api repos/github/gh-actions-lock/releases/tags/<tag> --jq '.assets[] | select(.name == "linux-amd64") | .digest'
      - name: Install gh-actions-lock
        env:
          GH_TOKEN: \${{ github.token }}
          SHA256: ${p.lockSha256}
        run: |
          set -euo pipefail
          dir="$RUNNER_TEMP/gh-actions-lock"
          mkdir -p "$dir"
          gh release download "$VERSION" --repo github/gh-actions-lock \\
            --pattern linux-amd64 --output "$dir/gh-actions-lock"
          echo "$SHA256  $dir/gh-actions-lock" | sha256sum --check --strict
          chmod +x "$dir/gh-actions-lock"
          cd "$dir"
          gh extension install .

      - name: Relock
        env:
          GH_TOKEN: \${{ github.token }}
        run: gh actions-lock

      - name: Commit and push
        env:
          TOKEN: \${{ steps.app-token.outputs.token }}
        run: |
          # --porcelain also lists an untracked actions.lock (a first lock).
          if [ -z "$(git status --porcelain -- .github/workflows)" ]; then
            echo "Lockfile already in step."
            exit 0
          fi
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add .github/workflows
          git commit -m "chore(deps): relock workflow actions"
          git push "https://x-access-token:\${TOKEN}@github.com/\${REPO}.git" "HEAD:refs/heads/\${HEAD_REF}"
`

type AubePins = {
    checkout: string
    mise: string
    upload: string
    download: string
    appToken: string
}

/*
 * Pins by commit, as site/ci.yml's: the repo may not use actions.lock, and a
 * caller's zizmor policy then wants a hash on anything that isn't voidflow's.
 */
const relockAube = (
    p: AubePins,
) => `# Keeps the lockfile in step with package.json on Renovate PRs in an aube
# repo. The hosted Renovate app updates pnpm-lock.yaml with pnpm, which
# refuses a project whose packageManager is aube (ERR_PNPM_OTHER_PM_EXPECTED),
# so its PRs change package.json alone and \`aube ci\` fails on the stale
# lockfile. This relocks with aube and pushes the lockfile to the PR branch.
#
# Two jobs, so the token that can push never shares a runner with anything
# the pull request controls. relock checks out the PR and runs mise and aube
# with a read-only token and no secrets; push checks out the PR again, takes
# only the lockfile from relock's artifact, and commits it.
#
# --fix-lockfile keeps every locked version the PR did not change; without it
# aube resolves the whole graph again and upgrades unrelated packages.
#
# aube runs with --lockfile-only (no node_modules, no tarballs),
# --ignore-scripts and --ignore-pnpmfile, so nothing from the PR or its
# dependencies runs. A repo with a pnpmfile is refused instead: its hooks can
# change resolution, and a lockfile resolved without them would be wrong.
# Relock it by hand.
#
# The push uses a GitHub App token so the new commit triggers CI; commits
# pushed with GITHUB_TOKEN would not. The app needs Contents read and write on
# this repo; set its client ID as the RELEASE_BOT_CLIENT_ID variable and its
# private key as the RELEASE_BOT_APP_PRIVATE_KEY secret. voidflow's Renovate
# preset ignores the commit's author (gitIgnoredAuthors), so Renovate still
# rebases the branch; each rebase relocks again.

name: relock-aube

on:
  pull_request:
    types: [opened, synchronize, reopened]
    paths:
      - '**/package.json'
      - 'pnpm-workspace.yaml'
      - 'aube-workspace.yaml'

permissions: {}

concurrency:
  group: relock-aube-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  relock:
    if: >-
      github.event.pull_request.head.repo.full_name == github.repository &&
      github.event.pull_request.user.login == 'renovate[bot]'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    outputs:
      changed: \${{ steps.relock.outputs.changed }}
      lockfile: \${{ steps.relock.outputs.lockfile }}
    steps:
      - uses: ${p.checkout}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          persist-credentials: false

      # aube's version comes from mise.toml, as in site-ci and tool-ci.
      - uses: ${p.mise}
        with:
          install_args: aube
          cache: false

      - name: Relock
        id: relock
        run: |
          set -euo pipefail
          if [ -f pnpm-lock.yaml ] && [ -f aube-lock.yaml ]; then
            echo "::error::both pnpm-lock.yaml and aube-lock.yaml exist; keep one"
            exit 1
          elif [ -f pnpm-lock.yaml ]; then
            lockfile=pnpm-lock.yaml
          elif [ -f aube-lock.yaml ]; then
            lockfile=aube-lock.yaml
          else
            echo "::error::no pnpm-lock.yaml or aube-lock.yaml at the repo root"
            exit 1
          fi
          if [ -e .pnpmfile.cjs ] || [ -e .pnpmfile.mjs ] ||
            grep -q '^pnpmfileChecksum:' "$lockfile"; then
            echo "::error::this repo has a pnpmfile, which relock-aube will not run; relock this PR by hand"
            exit 1
          fi
          aube install --lockfile-only --fix-lockfile --ignore-scripts --ignore-pnpmfile
          # sharedWorkspaceLockfile: false gives each package a lockfile, and only
          # the root one is pushed: say so instead of leaving the PR stale.
          nested=$(git status --porcelain -- '*pnpm-lock.yaml' '*aube-lock.yaml' ":(exclude)$lockfile")
          if [ -n "$nested" ]; then
            printf '%s\\n' "$nested"
            echo "::error::aube changed lockfiles other than $lockfile, which relock-aube does not push; relock this PR by hand"
            exit 1
          fi
          echo "lockfile=$lockfile" >> "$GITHUB_OUTPUT"
          if git diff --quiet -- "$lockfile"; then
            echo "Lockfile already in step."
            echo "changed=false" >> "$GITHUB_OUTPUT"
          else
            echo "changed=true" >> "$GITHUB_OUTPUT"
          fi

      - if: steps.relock.outputs.changed == 'true'
        uses: ${p.upload}
        with:
          name: lockfile
          path: \${{ steps.relock.outputs.lockfile }}
          if-no-files-found: error
          retention-days: 1

  push:
    needs: relock
    # Never for a PR whose head is the default branch (opened against some
    # other base): the push below would land on it with the App token.
    if: >-
      needs.relock.outputs.changed == 'true' &&
      github.event.pull_request.head.ref != github.event.repository.default_branch
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    env:
      HEAD_REF: \${{ github.event.pull_request.head.ref }}
      REPO: \${{ github.repository }}
      LOCKFILE: \${{ needs.relock.outputs.lockfile }}
    steps:
      - uses: ${p.checkout}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          persist-credentials: false

      - uses: ${p.download}
        with:
          name: lockfile
          path: \${{ runner.temp }}/relock

      # relock ran what the PR controls, so its outputs are data: take only a
      # lockfile, by one of its two names, as a regular file.
      - name: Take the lockfile
        run: |
          set -euo pipefail
          case "$LOCKFILE" in
            pnpm-lock.yaml | aube-lock.yaml) ;;
            *) echo "::error::unexpected lockfile name"; exit 1 ;;
          esac
          src="$RUNNER_TEMP/relock/$LOCKFILE"
          if [ ! -f "$src" ] || [ -L "$src" ]; then
            echo "::error::the relock artifact has no $LOCKFILE"
            exit 1
          fi
          # The PR could commit the lockfile as a symlink (to .git/config, say),
          # and cp would write through it: replace it instead.
          rm -f -- "$LOCKFILE"
          cp "$src" "$LOCKFILE"

      - name: Generate App token
        id: app-token
        uses: ${p.appToken}
        with:
          client-id: \${{ vars.RELEASE_BOT_CLIENT_ID }}
          private-key: \${{ secrets.RELEASE_BOT_APP_PRIVATE_KEY }}
          permission-contents: write

      - name: Commit and push
        env:
          TOKEN: \${{ steps.app-token.outputs.token }}
        run: |
          set -euo pipefail
          if git diff --quiet -- "$LOCKFILE"; then
            echo "Lockfile already in step."
            exit 0
          fi
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add -- "$LOCKFILE"
          git commit -m "chore(deps): relock $LOCKFILE with aube"
          git push "https://x-access-token:\${TOKEN}@github.com/\${REPO}.git" "HEAD:refs/heads/\${HEAD_REF}"
`

/*
 * Which files biome-fix may push: ones Biome formats, never a dot path (CI,
 * editor and agent config), package.json or a lockfile. Both jobs use it, the
 * one holding the token as the check that counts.
 */
const BIOME_ALLOWED = `allowed() {
            case "$1" in
              .* | */.*) return 1 ;;
              package.json | */package.json | *lock.json) return 1 ;;
              *.ts | *.tsx | *.mts | *.cts | *.js | *.jsx | *.mjs | *.cjs) ;;
              *.json | *.jsonc | *.css | *.graphql | *.gql | *.html | *.svg) ;;
              *.astro | *.vue | *.svelte) ;;
              *) return 1 ;;
            esac
          }`

type BiomeFixPins = AubePins & { bun: string }

const biomeFix = (
    p: BiomeFixPins,
) => `# Applies \`biome check --write\` to Renovate PRs, so a Biome (or shared
# config) bump that changes formatting does not leave the PR failing lint.
#
# Two jobs, so the token that can push never shares a runner with anything
# the pull request controls. fix installs the PR's dependencies without
# lifecycle scripts and runs its Biome, with a read-only token and no secrets;
# push checks out the PR again, takes only the files Biome may rewrite from
# fix's artifact, and commits them. No --unsafe fixes: what is left fails CI.
#
# The new Biome decides what the source files now say, and they are pushed as
# it wrote them. Read that commit before merging, or rely on Renovate's release
# age if you automerge.
#
# In an aube repo relock-aube.yml pushes to the same branch. Whichever pushes
# second is rejected, and runs again on the other's commit.
#
# The push uses a GitHub App token so the new commit triggers CI; commits
# pushed with GITHUB_TOKEN would not. The app needs Contents read and write on
# this repo; set its client ID as the RELEASE_BOT_CLIENT_ID variable and its
# private key as the RELEASE_BOT_APP_PRIVATE_KEY secret.

name: biome-fix

on:
  pull_request:
    types: [opened, synchronize, reopened]
    paths:
      - '**/package.json'

permissions: {}

concurrency:
  group: biome-fix-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  fix:
    if: >-
      github.event.pull_request.head.repo.full_name == github.repository &&
      github.event.pull_request.user.login == 'renovate[bot]'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    outputs:
      changed: \${{ steps.fix.outputs.changed }}
    steps:
      - uses: ${p.checkout}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          persist-credentials: false

      - uses: ${p.bun}
        with:
          bun-version-file: \${{ hashFiles('.bun-version') != '' && '.bun-version' || '' }}

      # aube (or a pinned bun) comes from mise.toml, as in site-ci and tool-ci.
      - uses: ${p.mise}
        if: hashFiles('mise.toml') != ''
        with:
          cache: false

      - name: Fix
        id: fix
        run: |
          set -euo pipefail
          if [ -f bun.lock ] || [ -f bun.lockb ]; then
            bun install --frozen-lockfile --ignore-scripts
          elif [ -f pnpm-lock.yaml ] || [ -f aube-lock.yaml ]; then
            # Renovate leaves an aube lockfile stale; relock-aube pushes the fix.
            aube install --fix-lockfile --ignore-scripts --ignore-pnpmfile
          else
            echo "::error::no bun.lock, pnpm-lock.yaml or aube-lock.yaml at the repo root"
            exit 1
          fi
          if [ ! -x node_modules/.bin/biome ]; then
            echo "::error::Biome is not a dependency of this repo"
            exit 1
          fi
          status=0
          node_modules/.bin/biome check --write . || status=$?
          ${BIOME_ALLOWED}
          out="$RUNNER_TEMP/biome-fix"
          git diff -z --name-only --no-renames --diff-filter=M > "$RUNNER_TEMP/changed"
          changed=false
          while IFS= read -r -d '' file; do
            if ! allowed "$file"; then
              printf 'not pushed: %q\\n' "$file"
              continue
            fi
            mkdir -p "$out/$(dirname -- "$file")"
            cp -- "$file" "$out/$file"
            changed=true
          done < "$RUNNER_TEMP/changed"
          echo "changed=$changed" >> "$GITHUB_OUTPUT"
          if [ "$changed" = false ]; then
            exit "$status"
          fi

      - if: steps.fix.outputs.changed == 'true'
        uses: ${p.upload}
        with:
          name: biome-fix
          path: \${{ runner.temp }}/biome-fix
          if-no-files-found: error
          retention-days: 1

  push:
    needs: fix
    # Never for a PR whose head is the default branch (opened against some
    # other base): the push below would land on it with the App token.
    if: >-
      needs.fix.outputs.changed == 'true' &&
      github.event.pull_request.head.ref != github.event.repository.default_branch
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    env:
      HEAD_REF: \${{ github.event.pull_request.head.ref }}
      REPO: \${{ github.repository }}
    steps:
      - uses: ${p.checkout}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          persist-credentials: false

      - uses: ${p.download}
        with:
          name: biome-fix
          path: \${{ runner.temp }}/biome-fix

      # fix ran what the PR controls, so its outputs are data: only a regular
      # file, at an allowed path the PR already tracks as a regular file.
      - name: Take the files
        run: |
          set -euo pipefail
          ${BIOME_ALLOWED}
          src="$RUNNER_TEMP/biome-fix"
          if [ -n "$(find "$src" ! -type f ! -type d)" ]; then
            echo "::error::the biome-fix artifact holds something other than files"
            exit 1
          fi
          find "$src" -type f -print0 > "$RUNNER_TEMP/files"
          while IFS= read -r -d '' from; do
            file=\${from#"$src"/}
            entry=$(git ls-files -s -- ":(literal)$file")
            case "$entry" in
              "100644 "* | "100755 "*) allowed "$file" && ok=true || ok=false ;;
              *) ok=false ;;
            esac
            if [ "$ok" = false ]; then
              printf '::error::refusing %q\\n' "$file"
              exit 1
            fi
            # Replace, never write through what the checkout holds there.
            rm -f -- "$file"
            cp -- "$from" "$file"
            if [[ "$entry" == 100755* ]]; then chmod +x -- "$file"; fi
          done < "$RUNNER_TEMP/files"

      - name: Generate App token
        id: app-token
        uses: ${p.appToken}
        with:
          client-id: \${{ vars.RELEASE_BOT_CLIENT_ID }}
          private-key: \${{ secrets.RELEASE_BOT_APP_PRIVATE_KEY }}
          permission-contents: write

      - name: Commit and push
        env:
          TOKEN: \${{ steps.app-token.outputs.token }}
        run: |
          set -euo pipefail
          if git diff --quiet; then
            echo "Nothing to commit."
            exit 0
          fi
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add --update
          git commit -m "chore(deps): apply biome fixes"
          git push "https://x-access-token:\${TOKEN}@github.com/\${REPO}.git" "HEAD:refs/heads/\${HEAD_REF}"
`

const FORMAT = 'biome check --write .'
const PREPARE =
    "lefthook install || echo 'lefthook not installed (run mise install); git hooks skipped'"

export function buildTemplates(root: string): Map<string, string> {
    const pkg = JSON.parse(read(root, 'package.json'))
    const dev: Record<string, string> = pkg.devDependencies ?? {}
    const biome = need(
        dev['@biomejs/biome'],
        'devDependencies["@biomejs/biome"]',
    )
    const playwright = need(
        dev['@playwright/test'],
        'devDependencies["@playwright/test"]',
    )
    const scanner = need(
        dev['@socketsecurity/bun-security-scanner'],
        'devDependencies["@socketsecurity/bun-security-scanner"]',
    )
    const tools = miseVersions(root)
    const mise = (names: string[]) =>
        `[tools]\n${names
            .map((n) => `${n} = "${need(tools[n], `mise.toml tool ${n}`)}"\n`)
            .join('')}`

    // voidflow's [install] and [install.security] blocks, without its [test] block.
    const bunfig = `${read(root, 'bunfig.toml')
        .split(/^\[test\]/m)[0]
        .trim()}\n`
    for (const want of [
        '[install]',
        'minimumReleaseAge',
        '[install.security]',
        'scanner = ',
    ]) {
        if (!bunfig.includes(want))
            throw new Error(`build-templates: bunfig.toml lacks ${want}`)
    }

    const t = new Map<string, string>()
    t.set('common/lefthook.yml', lefthook('lefthook/base.yml'))
    t.set('py-tool/lefthook.yml', lefthook('lefthook/python.yml'))
    t.set('common/mise.toml', mise(['lefthook', 'gitleaks', 'arbitre', 'bun']))
    t.set('py-tool/mise.toml', mise(['lefthook', 'gitleaks', 'arbitre', 'uv']))
    t.set(
        'common/renovate.json',
        json({
            $schema: 'https://docs.renovatebot.com/renovate-schema.json',
            extends: ['github>taraxvoid/voidflow'],
        }),
    )
    t.set('common/bunfig.toml', bunfig)
    t.set('common/gitleaks.toml', gitleaksToml)
    const biomeConfig = (includes: string[]) =>
        json({
            $schema: `https://biomejs.dev/schemas/${biome}/schema.json`,
            extends: ['@taraxvoid/voidflow/biome'],
            files: { includes },
        })
    // release-please rewrites its manifest as `{ ".": "x.y.z" }` on one line,
    // which Biome's JSON formatter flags on every release PR.
    t.set(
        'node-tool/biome.json',
        biomeConfig(['**', '!**/bun.lock', '!.release-please']),
    )
    // Sites are Astro: skip its generated dir and svg assets.
    t.set(
        'site/biome.json',
        biomeConfig([
            '**',
            '!**/bun.lock',
            '!.release-please',
            '!.astro',
            '!**/*.svg',
        ]),
    )
    t.set('common/gitignore', 'node_modules/\ndist/\n.env*\n')
    t.set(
        'py-tool/gitignore',
        '.venv/\n__pycache__/\n*.egg-info/\ndist/\n.env*\n',
    )
    // The same delay as the Renovate preset and bunfig.toml. Merged into an
    // existing pyproject.toml, so init adds no marker.
    t.set(
        'py-tool/pyproject.toml',
        `[tool.uv]
# Leave out releases younger than this; uv.lock records it.
exclude-newer = "3 days"
`,
    )
    t.set('common/SECURITY.md', securityMd)
    t.set(
        'common/CODEOWNERS',
        codeowners(
            ['biome.json', 'bunfig.toml'],
            [
                'package.json',
                'bun.lock',
                'package-lock.json',
                'pnpm-lock.yaml',
                'yarn.lock',
            ],
        ),
    )
    t.set(
        'py-tool/CODEOWNERS',
        codeowners(['ruff.toml', 'uv.toml'], ['pyproject.toml', 'uv.lock']),
    )
    // Repo-owned: init writes it once, with no marker, and again only to
    // merge settings into it. render() swaps the whole `{ kind }` literal for
    // the config it writes (CONFIG_LITERAL in scripts/init/render.ts).
    t.set(
        'common/voidflow.config.ts',
        `// voidflow settings for this repo; \`kind\` picks the defaults: https://github.com/taraxvoid/voidflow/blob/main/docs/config.md

import type { VoidflowConfig } from '@taraxvoid/voidflow/config'

export default { kind: '{{kind}}' } satisfies VoidflowConfig
`,
    )
    // The gh-aw version agentic-locks.yml compiles with; init tells you to match it.
    const ghAw = /default:\s*(v\d[\w.-]*)/.exec(
        read(root, '.github/workflows/agentic-locks.yml'),
    )?.[1]
    t.set(
        'common/gh-aw-version',
        `${need(ghAw, 'agentic-locks.yml gh-aw-version default')}\n`,
    )
    t.set('common/agentic-shadow.yml', agenticCaller(false))
    t.set('common/agentic-gate.yml', agenticCaller(true))
    const pins = lockPins(root)
    t.set('common/verify-lockfile.yml', verifyLockfile(pins))
    t.set('common/relock-actions.yml', relockActions(pins))
    t.set('common/voidflow-drift.yml', voidflowDrift)
    t.set('common/sync-labels.yml', syncLabels(root))
    t.set(
        'common/pull_request_template.md',
        read(root, `${VENDOR_DIR}/.github/PULL_REQUEST_TEMPLATE.md`),
    )
    t.set('common/agent-task.yml', agentTask(root))
    t.set('common/agent-dispatch.md', agentDispatch(root))
    // zizmor (run by site-ci/tool-ci on the caller's .github) requires hash
    // pins by default, which fails on init's tag-pinned voidflow refs and, with
    // actions.lock, on every action. Same policy as .github/zizmor.yml here.
    t.set(
        'common/zizmor.yml',
        `# voidflow releases are immutable (a vX.Y.Z tag cannot be moved), so its
# reusable workflows and actions are referenced by version tag. Every other
# action keeps zizmor's default: pinned to a commit SHA.
rules:
  unpinned-uses:
    config:
      policies:
        'taraxvoid/voidflow/*': ref-pin
`,
    )
    t.set(
        'common/zizmor-lock.yml',
        `# Action refs are pinned to commits by .github/workflows/actions.lock
# (gh actions-lock), checked by verify-lockfile.yml, so workflows reference
# version tags. voidflow's reusable workflows are outside the lock (an
# upstream limitation) but its releases are immutable. Require a ref, not a hash.
rules:
  unpinned-uses:
    config:
      policies:
        '*': ref-pin
`,
    )

    // arbitre (lefthook's lint-actions, site-ci/tool-ci's workflow lint)
    // reads its own config, not zizmor's. Same pin policy: voidflow by tag,
    // everything else by commit, where a tag the actions.lock pins counts.
    t.set('common/arbitre.yaml', arbitreYaml)

    t.set('node-tool/ci.yml', toolCi('tool-ci.yml'))
    t.set('py-tool/ci.yml', toolCi('py-tool-ci.yml'))
    t.set(
        'node-tool/tsconfig.json',
        json({
            compilerOptions: {
                target: 'ESNext',
                module: 'Preserve',
                moduleResolution: 'bundler',
                allowImportingTsExtensions: true,
                strict: true,
                skipLibCheck: true,
                noEmit: true,
                types: ['bun'],
            },
        }),
    )
    t.set(
        'node-tool/package.json',
        json({
            scripts: {
                prepare: PREPARE,
                lint: 'biome check .',
                format: FORMAT,
                check: 'tsc --noEmit',
                // A new repo has no tests yet, and CI runs this script.
                test: 'bun test --pass-with-no-tests',
                'check:licenses': 'check-licenses',
                'check:voidflow': 'voidflow check',
            },
            devDependencies: {
                '@taraxvoid/voidflow': '{{version}}',
                '@biomejs/biome': biome,
                '@socketsecurity/bun-security-scanner': scanner,
                typescript: dev.typescript ?? '5.9.3',
                '@types/bun': dev['@types/bun'] ?? '1.4.4',
            },
        }),
    )

    const lock = read(root, '.github/workflows/actions.lock')
    t.set(
        'site/ci.yml',
        siteCi({
            checkout: lockedPin(lock, 'actions/checkout'),
            mise: lockedPin(lock, 'jdx/mise-action'),
        }),
    )
    t.set(
        'common/relock-aube.yml',
        relockAube({
            checkout: lockedPin(lock, 'actions/checkout'),
            mise: lockedPin(lock, 'jdx/mise-action'),
            upload: lockedPin(lock, 'actions/upload-artifact'),
            download: lockedPin(lock, 'actions/download-artifact'),
            appToken: lockedPin(lock, 'actions/create-github-app-token'),
        }),
    )
    t.set(
        'common/biome-fix.yml',
        biomeFix({
            checkout: lockedPin(lock, 'actions/checkout'),
            bun: lockedPin(lock, 'oven-sh/setup-bun'),
            mise: lockedPin(lock, 'jdx/mise-action'),
            upload: lockedPin(lock, 'actions/upload-artifact'),
            download: lockedPin(lock, 'actions/download-artifact'),
            appToken: lockedPin(lock, 'actions/create-github-app-token'),
        }),
    )
    t.set(
        'site/playwright.config.js',
        `import { definePreviewConfig } from '@taraxvoid/voidflow/playwright'

export default definePreviewConfig({ ciPort: 4141 })
`,
    )
    t.set(
        'site/unlighthouse.config.ts',
        read(root, 'scripts/unlighthouse/unlighthouse.config.example.ts'),
    )
    t.set(
        'site/package.json',
        json({
            scripts: {
                prepare: PREPARE,
                lint: 'biome check .',
                format: FORMAT,
                'check:licenses': 'check-licenses',
                'check:voidflow': 'voidflow check',
                'test:e2e:all': 'playwright test',
                'test:e2e:a11y': 'playwright test --grep @a11y',
                'test:e2e:lighthouse':
                    'bun run build && unlighthouse-runner --dir dist',
            },
            devDependencies: {
                '@taraxvoid/voidflow': '{{version}}',
                '@biomejs/biome': biome,
                '@playwright/test': playwright,
                '@socketsecurity/bun-security-scanner': scanner,
            },
        }),
    )
    // Merged only into a package.json that has astro and no `check` of its
    // own. Ranges, not pins: @astrojs/check does not support TypeScript 7 yet.
    t.set(
        'site/package-astro.json',
        json({
            scripts: { check: 'astro check' },
            devDependencies: {
                '@astrojs/check': '^0.9.12',
                typescript: '^6.0.3',
            },
        }),
    )
    // Not named .spec.ts here, or this repo's own `bun test` picks it up.
    t.set(
        'site/smoke.ts',
        `// A first test, so CI has one to run. Yours to edit.
import { expect, test } from '@playwright/test'

test('the home page loads', async ({ page }) => {
    const response = await page.goto('/')
    expect(response?.ok()).toBe(true)
    await expect(page).toHaveTitle(/\\S/)
})
`,
    )
    t.set('site/fnox.toml', siteFnox(root))
    t.set(
        'site/gitignore',
        '.unlighthouse/\ntest-results/\nplaywright-report/\nfnox.local.toml\n',
    )

    return new Map([...t].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

function listFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)],
    )
}

/** Write the built map to <root>/templates, deleting files no longer built. */
export function writeTemplates(root: string): void {
    const out = join(root, 'templates')
    const built = buildTemplates(root)
    try {
        for (const f of listFiles(out)) {
            if (!built.has(relative(out, f))) rmSync(f)
        }
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    for (const [path, content] of built) {
        mkdirSync(dirname(join(out, path)), { recursive: true })
        writeFileSync(join(out, path), content)
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    writeTemplates(packageRoot())
}
