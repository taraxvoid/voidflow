/**
 * `voidflow init`: write a repo's starter files and apply the GitHub repo
 * settings voidflow wants. Safe to re-run: identical files are `unchanged`,
 * settings already as desired are `unchanged`.
 *
 *   voidflow init --kind node-tool               # plan only (the default), current dir
 *   voidflow init --kind site --apply ../app     # write the files, change the settings
 *   voidflow init --preset settings --apply      # settings only, no --kind needed
 *
 * node: APIs only, so it runs under Node 24+ as well as Bun.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
    KINDS,
    kindOf,
    OLD_TOOL_KIND,
    toFleet,
    type VoidflowConfig,
} from '../config/index.ts'
import {
    enabledGroups,
    GROUPS,
    SETTING_GROUPS,
    type SettingName,
    settingGroup,
    statedSettings,
} from '../config/settings.ts'
import {
    credentialNotes,
    defaultGhActionsLock,
    type GhActionsLock,
    lockScope,
    relockCredentials,
    runActionsLock,
} from './init/actions-lock.ts'
import { colorEnabled, type Paint, painter } from './init/color.ts'
import {
    disableConflicts,
    mergeSettings,
    withSettings,
} from './init/config-settings.ts'
import { deployCtx, deploySteps } from './init/deploy-steps.ts'
import {
    applyFiles,
    existingCronMinute,
    FILE_ITEMS,
    type FileAction,
    fileNames,
    planFiles,
    selectedItems,
} from './init/files.ts'
import {
    credentialSource,
    type Gh,
    ghAvailable,
    ghCli,
    isOwnerHandle,
    resolveCodeOwner,
    resolveRepo,
    rulesetsPlanGated,
} from './init/gh.ts'
import {
    compileAgentDispatch,
    defaultGhAw,
    type GhAw,
    installDepsReview,
} from './init/gh-aw.ts'
import { firstInstallCommand } from './init/install.ts'
import { aubeNotes, settingNotes } from './init/notes.ts'
import { ageGateNote, pythonSteps } from './init/python.ts'
import {
    resolveSha as defaultResolveSha,
    type RenderCtx,
} from './init/render.ts'
import { conflictDiffs, fileRow, row as reportRow } from './init/report.ts'
import { runRulesets } from './init/rulesets.ts'
import {
    manualReminders,
    oidcSubjectPrefix,
    runSettings,
    type SettingResult,
    settingNames,
} from './init/settings.ts'
import { parseOrExit } from './lib/args.ts'
import { packageRoot } from './lib/package-root.ts'
import { capture } from './lib/proc.ts'
import { CONFIG_FILE, loadVoidflowConfig } from './lib/repo-config.ts'
import { readRootWrangler } from './lib/wrangler-config.ts'

/**
 * Presets are data: each names the file items it selects and whether the
 * settings half runs. A new preset is one more entry here.
 */
export const PRESETS: Record<
    string,
    { files: 'all' | string[] | null; settings: boolean; rulesets?: boolean }
> = {
    full: { files: 'all', settings: true },
    files: { files: 'all', settings: false },
    settings: { files: null, settings: true },
    ci: { files: ['ci', 'zizmor', 'arbitre'], settings: false },
    codeowners: { files: ['codeowners'], settings: false },
    // Opt-in only: rulesets block direct pushes to main, which surprises a
    // fresh repo before its first push.
    rulesets: { files: null, settings: false, rulesets: true },
}

const KIND_LIST = KINDS.join('|')
/** File items whose templates call voidflow at `@{{sha}} # v{{version}}`. */
const SHA_PINNED = ['ci', 'drift', 'agentic']

const OPTIONS = {
    kind: { type: 'string' },
    preset: { type: 'string', default: 'full' },
    skip: { type: 'string', multiple: true, default: [] as string[] },
    only: { type: 'string', multiple: true, default: [] as string[] },
    'enable-pvr': { type: 'boolean', default: false },
    'enable-ai-scan': { type: 'boolean', default: false },
    'enable-agentic': { type: 'boolean', default: false },
    'agentic-stage': { type: 'string', default: 'shadow' },
    'enable-actions-lock': { type: 'boolean', default: false },
    'enable-actions-relock': { type: 'boolean', default: false },
    'enable-aube-relock': { type: 'boolean', default: false },
    'enable-biome-fix': { type: 'boolean', default: false },
    'pin-sha': { type: 'boolean', default: false },
    repo: { type: 'string' },
    owner: { type: 'string' },
    force: { type: 'boolean', short: 'f', default: false },
    'dry-run': { type: 'boolean', default: false },
    diff: { type: 'boolean', default: false },
    'no-color': { type: 'boolean', default: false },
    apply: { type: 'boolean', default: false },
} as const

const usage = (
    prog: string,
) => `usage: ${prog} --kind ${KIND_LIST} [flags] [dir]

Sets up a whole repo: every starter file plus the repo settings, and the
--enable-* flags add to that. For one file, use voidflow add <file>. For one
setting, list it in voidflow.config.ts and run voidflow apply settings.

  --kind <kind>           ${KIND_LIST}; required, except with --preset settings (it writes no files).
                          node-tool is a CLI, TUI or library in TypeScript; py-tool is one in Python, managed with uv
  --preset <name>         ${Object.keys(PRESETS).join('|')}(default full)
  --skip <name>           leave this file or setting out (comma-separated or repeated, names below)
  --only <name>           do just this file or setting, skipping the rest (repeatable, names below; not with --skip);
                          an opt-in's name (pvr, ai-scan, agentic, actions-lock, actions-relock, aube-relock, biome-fix) also turns it on, with all its files and settings;
                          one of its files or settings (security, auto-merge) is done alone
  --enable-pvr            opt in: private vulnerability reporting and SECURITY.md
  --enable-ai-scan        opt in: AI Scan for pull requests and the repository
  --enable-agentic        opt in (experimental): deps-review (deprecated), its caller workflow, rookery's label sync, agent dispatch, PR template and agent-task issue form, and the repo settings and labels it relies on
  --agentic-stage <s>     with --enable-agentic: shadow (default; nothing merges) or gate (adds the gate job and Renovate automerge)
  --enable-actions-lock   opt in: verify-lockfile.yml, then run gh actions-lock once to write .github/workflows/actions.lock
  --enable-actions-relock opt in (implies --enable-actions-lock): relock-actions.yml, which relocks and pushes actions.lock on Renovate PRs and PRs labelled relock-actions; needs a GitHub App
  --enable-aube-relock    opt in: relock-aube.yml, which relocks the lockfile with aube and pushes it on Renovate PRs (Renovate cannot run aube); needs a GitHub App
  --enable-biome-fix      opt in: biome-fix.yml, which runs biome check --write on Renovate PRs and pushes the result; needs a GitHub App
  --pin-sha               pin voidflow's workflows to the release commit SHA (default: the immutable vX.Y.Z tag)
  --repo owner/name       the GitHub repo (default: the origin remote)
  --owner @handle         CODEOWNERS owner: @user or @org/team (default: the repo owner when it is a user)
  --diff                  plan only: show how each conflicting file differs from what --force would write
  --no-color              no ANSI colors (also off when NO_COLOR is set or stdout is not a terminal; FORCE_COLOR=1 forces them on)
  --apply                 write the files and change the settings (default: plan only)
  -f, --force             with --apply, overwrite files that differ

dir defaults to the current directory and must be a git work tree. Settings
need the gh CLI, authenticated as someone with admin on the repo.

Files:    ${FILE_ITEMS.map((i) => i.name).join(', ')}
Settings: ${settingNames().join(', ')}`

type Deps = {
    gh?: Gh
    /** Runs `gh aw` in dir; for tests. */
    ghAw?: GhAw
    resolveSha?: (version: string) => Promise<string | null>
    /** Runs `gh actions-lock` in dir; for tests. */
    ghActionsLock?: GhActionsLock
}

function fail(msg: string, prog: string): never {
    console.error(`${msg}\n\n${usage(prog)}`)
    process.exit(2)
}

/** A word to paste into a shell: single-quoted unless plainly safe. */
const shellWord = (w: string) =>
    /^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`

/** Set once per run from the flags and environment; plain text until then. */
let paint: Paint = (_style, text) => text

const row = (status: string, name: string, extra = '') =>
    reportRow(paint, status, name, extra)

/** The gh-aw version the reusable agentic-locks workflow compiles with by default. */
function agenticLocksGhAwVersion(): string | null {
    try {
        const text = readFileSync(
            join(packageRoot(), 'templates/common/gh-aw-version'),
            'utf8',
        ).trim()
        return /^v\d[\w.-]*$/.test(text) ? text : null
    } catch {
        return null
    }
}

/** rookery's agent dispatch docs at the commit the shipped caller pins. */
function dispatchDocs(): string | undefined {
    try {
        const text = readFileSync(
            join(packageRoot(), 'templates/common/agent-dispatch.md'),
            'utf8',
        )
        return /https:\/\/github\.com\/taraxvoid\/rookery\/blob\/[0-9a-f]{40}\/docs\/agent-dispatch\.md/.exec(
            text,
        )?.[0]
    } catch {
        return undefined
    }
}

async function isWorkTree(dir: string): Promise<boolean> {
    try {
        const r = await capture(
            ['git', '-C', dir, 'rev-parse', '--is-inside-work-tree'],
            undefined,
            {
                timeoutMs: 15_000,
            },
        )
        return r.code === 0 && r.out.trim() === 'true'
    } catch {
        return false
    }
}

/** The values `added` (`path + value` entries) adds to `path`. */
const addedTo = (path: string, added: string[]) =>
    added.flatMap((a) => {
        const [p, v] = a.split(' + ')
        return p === path && v ? [v] : []
    })

/**
 * The names `--only` selects. An opt-in group turns on and selects all of it:
 * `--only pvr` is `--enable-pvr` with its setting and SECURITY.md.
 */
function expandOnly(names: string[], stage: string) {
    const only = new Set(names)
    const groups = enabledGroups(GROUPS.filter((g) => only.has(g)))
    for (const g of groups) {
        for (const i of FILE_ITEMS) if (i.optIn === g) only.add(i.name)
        for (const [name, group] of Object.entries(SETTING_GROUPS))
            if (group === g) only.add(name)
    }
    // Base files whose content an opt-in changes come along: the lock picks
    // zizmor's policy (gh actions-lock writes tag refs it must accept), and
    // the agentic gate adds Renovate's automerge.
    if (groups.has('actions-lock')) only.add('zizmor')
    if (groups.has('agentic') && stage === 'gate') only.add('renovate')
    // arbitre's config carries the same pin policy as zizmor's, so the
    // two are written together.
    if (only.has('zizmor')) only.add('arbitre')
    return { only, groups }
}

type Values = ReturnType<
    typeof parseOrExit<{ options: typeof OPTIONS }>
>['values']

/**
 * The same run with every conflicting item left out, to paste; null when no
 * such command exists. `--only` cannot take `--skip`, so there the conflicts
 * come out of its list, which fails for one that another name pulls in, and
 * for an opt-in's name, which stands for its other files and settings too.
 */
function rerunSkipping(
    flags: Values,
    conflicts: string[],
    dir: string | undefined,
): string | null {
    let selection: string[]
    if (flags.only.length > 0) {
        const rest = flags.only.filter((n) => !conflicts.includes(n))
        const { only } = expandOnly(rest, flags['agentic-stage'])
        const dropsGroup = GROUPS.some(
            (g) => flags.only.includes(g) && conflicts.includes(g),
        )
        if (
            rest.length === 0 ||
            dropsGroup ||
            conflicts.some((n) => only.has(n))
        )
            return null
        selection = ['--only', rest.join(',')]
    } else {
        selection = [
            '--skip',
            [...new Set([...flags.skip, ...conflicts])].join(','),
        ]
    }
    const words = ['voidflow', 'init']
    for (const [name, opt] of Object.entries(OPTIONS)) {
        // skip and only are `selection`; the other two change nothing here.
        if (['skip', 'only', 'dry-run', 'diff'].includes(name)) continue
        const value = flags[name as keyof Values]
        if (opt.type === 'boolean') {
            if (value) words.push(`--${name}`)
        } else if (
            typeof value === 'string' &&
            !('default' in opt && opt.default === value)
        )
            words.push(`--${name}`, value)
    }
    words.push(...selection)
    // A directory named like an option needs the terminator it came with.
    if (dir?.startsWith('-')) words.push('--')
    if (dir !== undefined) words.push(dir)
    return words.map(shellWord).join(' ')
}

/** Repeated list flags with comma-separated parts, flattened and trimmed. */
const splitList = (values: string[]) =>
    values.flatMap((v) => v.split(',').map((s) => s.trim()))

/** `prog` names the command in the --help usage; `deps` are for tests. */
export async function main(
    argv: string[],
    prog = 'voidflow init',
    deps: Deps = {},
) {
    const { values, positionals } = parseOrExit(
        argv,
        { options: OPTIONS, allowPositionals: true },
        usage(prog),
    )
    // `--only a,b` is `--only a --only b`. No file or setting name has a
    // comma, and space-separated values can't work (the next word is [dir]).
    // An empty part (`a,,b`) stays, so validation names it.
    values.skip = splitList(values.skip)
    values.only = splitList(values.only)
    const preset = PRESETS[values.preset]
    if (!Object.hasOwn(PRESETS, values.preset) || !preset) {
        fail(
            `unknown --preset "${values.preset}", expected one of: ${Object.keys(PRESETS).join(', ')}`,
            prog,
        )
    }
    if (positionals.length > 1)
        fail(`expected at most one dir, got ${positionals.length}`, prog)
    const kind = values.kind === undefined ? undefined : kindOf(values.kind)
    if (kind === null)
        fail(
            `unknown --kind "${values.kind}", expected ${KINDS.join(' or ')}`,
            prog,
        )
    if (values.kind === OLD_TOOL_KIND)
        console.error(
            `--kind ${OLD_TOOL_KIND} is deprecated, use --kind ${kind}`,
        )
    values.kind = kind
    const wantFiles = preset.files !== null
    if (wantFiles && kind === undefined)
        fail(`--preset ${values.preset} needs --kind ${KIND_LIST}`, prog)

    const validFiles = kind ? fileNames(kind) : FILE_ITEMS.map((i) => i.name)
    const valid = [...validFiles, ...settingNames()]
    for (const n of values.skip) {
        if (!valid.includes(n))
            fail(
                `unknown --skip "${n}", expected one of: ${valid.join(', ')}`,
                prog,
            )
    }

    for (const n of values.only) {
        if (!valid.includes(n))
            fail(
                `unknown --only "${n}", expected one of: ${valid.join(', ')}`,
                prog,
            )
    }
    if (values.only.length > 0 && values.skip.length > 0)
        fail('--only and --skip cannot be combined', prog)
    // As given, for the re-run command: --only turns opt-ins on below.
    const flags = { ...values }
    // An existing voidflow.config.ts is selected with an opt-in, so it
    // records it; --only never creates one.
    const { only, groups: onlyGroups } = expandOnly(
        values.only,
        values['agentic-stage'],
    )
    for (const g of onlyGroups) values[`enable-${g}`] = true
    // A setting named by itself (`--only auto-merge`) is turned on without the
    // rest of its group; the baseline is on anyway.
    const onlySettings = values.only.filter(
        (n): n is SettingName =>
            (settingGroup(n) ?? 'baseline') !== 'baseline' &&
            !(GROUPS as readonly string[]).includes(n),
    )
    if (
        (onlyGroups.size > 0 || onlySettings.length > 0) &&
        existsSync(join(resolve(positionals[0] ?? '.'), CONFIG_FILE))
    )
        only.add('config')
    // --only is a one-run selection: it skips every other name but, unlike
    // --skip, is never recorded in voidflow.config.ts (values.skip is).
    const skipNames =
        only.size > 0 ? valid.filter((n) => !only.has(n)) : values.skip

    const dir = resolve(positionals[0] ?? '.')
    if (!(await isWorkTree(dir)))
        fail(`${dir} is not a git work tree (run git init first)`, prog)

    const owner = values.owner
    if (owner !== undefined && !isOwnerHandle(owner))
        fail(`invalid --owner "${owner}", expected @user or @org/team`, prog)

    const stage = values['agentic-stage']
    if (stage !== 'shadow' && stage !== 'gate')
        fail(
            `unknown --agentic-stage "${stage}", expected shadow or gate`,
            prog,
        )

    if (values.force && !values.apply) fail('--force needs --apply', prog)
    if (values.diff && values.apply)
        fail('--diff is plan only, drop --apply', prog)
    const dryRun = !values.apply
    const enablePvr = values['enable-pvr']
    const enableAiScan = values['enable-ai-scan']
    const enableAgentic = values['enable-agentic']
    const enableActionsRelock = values['enable-actions-relock']
    const enableAubeRelock = values['enable-aube-relock']
    const enableBiomeFix = values['enable-biome-fix']
    if (kind === 'py-tool')
        for (const [on, flag] of [
            [enableAubeRelock, '--enable-aube-relock'],
            [enableBiomeFix, '--enable-biome-fix'],
        ])
            if (on) fail(`${flag} does not apply to --kind py-tool`, prog)
    // Relock without verify is half a feature: relock implies lock.
    const enableActionsLock =
        values['enable-actions-lock'] || enableActionsRelock
    const flagGroups = (
        [
            [enablePvr, 'pvr'],
            [enableAiScan, 'ai-scan'],
            [enableAgentic, 'agentic'],
            [enableActionsLock, 'actions-lock'],
            [enableActionsRelock, 'actions-relock'],
            [enableAubeRelock, 'aube-relock'],
            [enableBiomeFix, 'biome-fix'],
        ] as const
    )
        .filter(([on]) => on)
        .map(([, g]) => g)
    // A repo's voidflow.config.ts adds its settings to the flags', and gets
    // the flags' written back. A broken one stops here: the rewrite would
    // throw it away.
    const configFile = join(dir, CONFIG_FILE)
    let existingConfig: VoidflowConfig | undefined
    if (existsSync(configFile)) {
        try {
            existingConfig = await loadVoidflowConfig(configFile)
        } catch (e) {
            console.error((e as Error).message)
            process.exit(2)
        }
    }
    // Rulesets come from the repo's config when it has one, else the kind's
    // defaults.
    const rulesetsCfg: VoidflowConfig | undefined =
        existingConfig ?? (kind ? { kind } : undefined)
    if (preset.rulesets && !rulesetsCfg)
        fail(
            `--preset rulesets needs --kind ${KIND_LIST} or a ${CONFIG_FILE}`,
            prog,
        )
    const flagSettings = [...flagGroups, ...onlySettings]
    const clash = disableConflicts(existingConfig?.settings, flagSettings)
    if (clash.length > 0)
        fail(
            `${CONFIG_FILE} disables ${clash.join(', ')}, which this run's flags would turn on; take ${clash.length > 1 ? 'them' : 'it'} out of settings.disable (or drop the false) first`,
            prog,
        )
    const merged = mergeSettings(
        existingConfig?.settings,
        flagSettings,
        values.skip,
    )
    const enabled = enabledGroups(merged.settings?.enable)
    const stated = statedSettings(merged.settings)
    const settingSkip = new Set([
        ...skipNames,
        ...(merged.settings?.skip ?? []),
    ])
    const version = JSON.parse(
        readFileSync(join(packageRoot(), 'package.json'), 'utf8'),
    ).version as string

    // The repo feeds SECURITY.md and the settings half; a failure here only
    // stops the settings half.
    let repo: string | null = null
    let repoError: string | null = null
    try {
        repo = await resolveRepo(dir, values.repo)
    } catch (e) {
        repoError = `${(e as Error).message}; pass --repo owner/name`
    }

    const out: string[] = []
    const refusal: string[] = []
    paint = painter(colorEnabled(values['no-color']))
    const notes: string[] = []
    let exitCode = 0

    // Files half.
    let fileActions: FileAction[] = []
    const securityPlanned = () => fileActions.some((a) => a.name === 'security')
    if (wantFiles && kind) {
        const picked = preset.files === 'all' ? null : new Set(preset.files)
        const wants = (name: string) =>
            (picked === null || picked.has(name)) && !skipNames.includes(name)
        // Releases are immutable, so the tag is as fixed as its commit; a
        // SHA pin is opt-in for callers whose policy wants one anyway. Only
        // the workflows that call voidflow carry one.
        const pinSha =
            values['pin-sha'] && SHA_PINNED.some((name) => wants(name))
        const sha = pinSha
            ? await (deps.resolveSha ?? defaultResolveSha)(version)
            : null
        if (pinSha && sha === null) {
            notes.push(
                `could not resolve the v${version} tag (offline?); the voidflow workflows pin @v${version} instead of its SHA; rerun with --pin-sha to pin the SHA`,
            )
        }
        // The lock policy (a ref on every action) only where a lock checks
        // the pins: one already committed, or the verify workflow this run
        // writes. A re-run without the flag keeps it while actions.lock exists.
        const actionsLock =
            existsSync(join(dir, '.github/workflows/actions.lock')) ||
            (enableActionsLock && wants('actions-lock'))
        const codeownersWanted =
            (picked === null || picked.has('codeowners')) &&
            !skipNames.includes('codeowners')
        const codeOwner = codeownersWanted
            ? await resolveCodeOwner(deps.gh ?? ghCli(), owner, repo)
            : { handle: owner ?? null }
        if (codeOwner.note) notes.push(codeOwner.note)
        const ownerWhy = codeOwner.why ?? null
        // No usable owner: a placeholder would ship a CODEOWNERS that owns
        // nothing, so require --owner instead of writing it.
        const dropCodeowners = ownerWhy !== null
        if (ownerWhy !== null) {
            const need = `${ownerWhy}; pass --owner @user or @org/team (needs write access)`
            if (preset.files !== 'all' && picked?.size === 1)
                fail(`cannot write CODEOWNERS: ${need}`, prog)
            notes.push(`CODEOWNERS skipped: ${need}`)
        }
        const ctx: RenderCtx = {
            version,
            sha,
            kind,
            repo,
            cronMinute:
                existingCronMinute(dir) ?? Math.floor(Math.random() * 60),
            stage,
            actionsLock,
            owner: codeOwner.handle,
            config: withSettings(existingConfig ?? { kind }, merged.settings),
            ...deployCtx(dir),
        }
        const skip = new Set([
            ...skipNames,
            ...(dropCodeowners ? ['codeowners'] : []),
            ...(picked ? fileNames(kind).filter((n) => !picked.has(n)) : []),
        ])
        const sel = {
            kind,
            skip,
            // Naming an opt-in's file is asking for it, without the opt-in.
            named: new Set(values.only),
            force: values.force,
            enablePvr,
            enableAgentic: values['enable-agentic'],
            enableActionsLock,
            enableActionsRelock,
            enableAubeRelock,
            enableBiomeFix,
            configChange:
                existingConfig && merged.added.length > 0
                    ? merged.added.join(', ')
                    : undefined,
            configAdd: {
                enable: addedTo('settings.enable', merged.added),
                skip: addedTo('settings.skip', merged.added),
            },
            configBefore: existingConfig,
        }
        const scope = enableActionsLock
            ? lockScope(
                  dir,
                  selectedItems(sel).map((i) => i.target),
                  enableAgentic,
              )
            : { paths: null, skipped: [] }
        if (scope.skipped.length > 0)
            notes.push(
                `actions-lock is limited to plainly named workflows; lock these by hand: ${scope.skipped.join(', ')}`,
            )
        fileActions = planFiles(dir, { ...sel, lockPaths: scope.paths }, ctx)
        const conflicts = fileActions.filter((a) => a.status === 'conflict')
        const blocked = conflicts.length > 0
        out.push(
            blocked
                ? 'files (nothing written):'
                : dryRun
                  ? 'files (dry run):'
                  : 'files:',
        )
        for (const a of fileActions)
            out.push(fileRow(paint, a, dryRun || blocked))
        if (values.diff)
            out.push(...(await conflictDiffs(paint, dir, conflicts)))
        if (blocked) {
            exitCode = 1
            const rerun = rerunSkipping(
                flags,
                conflicts.map((a) => a.name),
                positionals[0],
            )
            // What the re-run would still change in a file it skips.
            const names = new Set(conflicts.map((a) => a.name))
            const caveats = planFiles(
                dir,
                {
                    ...sel,
                    skip: new Set([...skip, ...names]),
                    lockPaths: scope.paths,
                },
                ctx,
            )
                .filter((a) => names.has(a.name) && a.status !== 'unchanged')
                .map((a) => `${a.target}: ${a.detail ?? a.status}`)
            if (enableActionsLock && wants('actions-lock'))
                caveats.push(
                    ...conflicts
                        .filter(
                            (a) =>
                                !names.has('actions-lock') &&
                                a.target.startsWith('.github/workflows/') &&
                                (scope.paths?.includes(a.target) ?? true),
                        )
                        .map(
                            (a) =>
                                `${a.target}: gh actions-lock turns SHA pins into tags`,
                        ),
                )
            // Printed first, above every section, so the refusal is the
            // first thing read.
            refusal.push(
                paint(
                    'red',
                    `refused: nothing was written, ${conflicts.length} existing file(s) differ from the voidflow templates:`,
                ),
                ...conflicts.map(
                    (a) => `  ${a.target}${a.detail ? `  (${a.detail})` : ''}`,
                ),
                `re-run with ${paint('bold', '--force')} to overwrite them, or ${paint('bold', '--skip <name>')} to leave one alone`,
                ...(rerun
                    ? [
                          caveats.length > 0
                              ? 'to skip all of them:'
                              : 'to leave all of them alone:',
                          `  ${rerun}`,
                          ...caveats.map((c) => `  still changes ${c}`),
                      ]
                    : []),
                ...(values.diff
                    ? []
                    : [
                          `to see how they differ: ${paint('bold', '--diff')}${dryRun ? '' : ' (without --apply)'}`,
                      ]),
                '',
            )
        } else if (!dryRun) {
            applyFiles(dir, fileActions)
        }
        if (fileActions.some((a) => a.name === 'codeowners')) {
            const gh = deps.gh ?? ghCli()
            if (
                repo &&
                (await ghAvailable(gh)) === null &&
                (await rulesetsPlanGated(gh, repo))
            )
                notes.push(
                    `CODEOWNERS is written but not enforced: ${repo} is private on a plan without rulesets (upgrade to GitHub Pro or make it public)`,
                )
        }
        const agenticPlanned = fileActions.some((a) => a.name === 'agentic')
        if (enableAgentic && (!agenticPlanned || conflicts.length > 0)) {
            notes.push(
                conflicts.length > 0
                    ? 'deps-review was not installed (file conflicts, nothing written)'
                    : 'deps-review was not installed (the files half did not include agentic)',
            )
        } else if (enableAgentic) {
            const r = await installDepsReview(
                dir,
                version,
                dryRun,
                deps.ghAw ?? defaultGhAw,
            )
            out.push('agentic:')
            out.push(row(r.status, r.name, r.detail))
            if (r.status === 'failed' && !dryRun) exitCode = 1
            notes.push(
                'deps-review is deprecated and will be removed in the next voidflow major (--skip agentic leaves it out): https://github.com/taraxvoid/voidflow/blob/main/docs/agentic.md#moving-off-deps-review',
            )
        }
        // Compiled whenever its Markdown is planned, also when --only or
        // --skip leaves deps-review out.
        const dispatch = fileActions.find((a) => a.name === 'agent-dispatch')
        if (dispatch && conflicts.length === 0) {
            const c = await compileAgentDispatch(
                dir,
                dispatch,
                dryRun,
                deps.ghAw ?? defaultGhAw,
            )
            if (!agenticPlanned) out.push('agentic:')
            out.push(row(c.status, c.name, c.detail))
            if (c.status === 'failed' && !dryRun) exitCode = 1
        }
        // Lock last, after every workflow (deps-review included) is in place.
        const lockPlanned = fileActions.some((a) => a.name === 'actions-lock')
        if (enableActionsLock && (!lockPlanned || conflicts.length > 0)) {
            notes.push(
                conflicts.length > 0
                    ? 'gh actions-lock was not run (file conflicts, nothing written)'
                    : 'gh actions-lock was not run (the files half did not include actions-lock)',
            )
        } else if (enableActionsLock) {
            const r = await runActionsLock(
                dir,
                scope.paths,
                dryRun,
                deps.ghActionsLock ?? defaultGhActionsLock,
            )
            out.push('actions-lock:')
            out.push(row(r.status, r.name, r.detail))
            if (r.status === 'failed' && !dryRun) exitCode = 1
        }
        // Both relock workflows push with the same App: check it once.
        let creds: Awaited<ReturnType<typeof relockCredentials>> | undefined
        const appCredentials = async () => {
            if (creds) return creds
            const gh = deps.gh ?? ghCli()
            const unavailable = repoError ?? (await ghAvailable(gh))
            creds =
                repo && unavailable === null
                    ? await relockCredentials(gh, repo)
                    : { variable: null, secret: null }
            return creds
        }
        if (
            enableActionsRelock &&
            !fileActions.some((a) => a.name === 'actions-relock')
        )
            notes.push(
                'relock-actions.yml was not written (the files half did not include actions-relock)',
            )
        else if (enableActionsRelock)
            notes.push(
                ...credentialNotes(
                    repo ?? 'OWNER/REPO',
                    await appCredentials(),
                ),
            )
        if (
            enableAubeRelock &&
            !fileActions.some((a) => a.name === 'aube-relock')
        )
            notes.push(
                'relock-aube.yml was not written (the files half did not include aube-relock)',
            )
        else if (enableAubeRelock) {
            notes.push(
                ...credentialNotes(
                    repo ?? 'OWNER/REPO',
                    await appCredentials(),
                    'relock-aube',
                ),
            )
            notes.push(...aubeNotes(dir))
        }
        if (enableBiomeFix && !fileActions.some((a) => a.name === 'biome-fix'))
            notes.push(
                'biome-fix.yml was not written (the files half did not include biome-fix)',
            )
        else if (enableBiomeFix)
            notes.push(
                ...credentialNotes(
                    repo ?? 'OWNER/REPO',
                    await appCredentials(),
                    'biome-fix',
                ),
            )
    }

    // Settings half.
    let settingResults: SettingResult[] = []
    // deps-review's federation rule must match this repo's OIDC subject.
    let oidcPrefix: string | null = null
    if (preset.settings) {
        out.push(dryRun ? 'settings (dry run):' : 'settings:')
        const gh = deps.gh ?? ghCli()
        const unavailable = repoError ?? (await ghAvailable(gh))
        if (unavailable) {
            out.push(row('unavailable', 'settings', unavailable))
            if (!dryRun) exitCode = 1
        } else if (repo) {
            const run = await runSettings(gh, repo, {
                enabled,
                skip: settingSkip,
                // What the file states, minus this run's --skip/--only.
                require: new Set(
                    [...stated.on].filter((n) => !settingSkip.has(n)),
                ),
                disable: new Set(
                    [...stated.off].filter((n) => !settingSkip.has(n)),
                ),
                dryRun,
            })
            settingResults = run.results
            if (enabled.has('agentic'))
                oidcPrefix = await oidcSubjectPrefix(gh, repo)
            if (run.notAdmin !== undefined) {
                out.push(
                    row(
                        'unavailable',
                        'settings',
                        `settings need admin on ${repo} (${credentialSource(process.env)} has ${run.notAdmin})`,
                    ),
                )
                if (!dryRun) exitCode = 1
            }
            for (const r of settingResults)
                out.push(row(r.status, r.name, r.detail))
            if (settingResults.some((r) => r.status === 'failed')) exitCode = 1
        }
    }

    // Rulesets half.
    if (preset.rulesets && rulesetsCfg) {
        out.push(dryRun ? 'rulesets (dry run):' : 'rulesets:')
        const gh = deps.gh ?? ghCli()
        const unavailable = repoError ?? (await ghAvailable(gh))
        if (unavailable) {
            out.push(row('unavailable', 'rulesets', unavailable))
            if (!dryRun) exitCode = 1
        } else if (repo) {
            const results = await runRulesets(
                gh,
                repo,
                toFleet(rulesetsCfg, repo),
                dryRun,
            )
            for (const r of results) out.push(row(r.status, r.name, r.detail))
            if (results.some((r) => r.status === 'failed')) exitCode = 1
        }
    }

    // Settings the flags add, when the file is not being rewritten with them.
    // A conflict anywhere writes no files, the config included.
    const configWritten =
        !fileActions.some((a) => a.status === 'conflict') &&
        fileActions.some(
            (a) =>
                a.name === 'config' &&
                (a.status === 'merge' || a.status === 'overwrite'),
        )
    if (existingConfig && !configWritten)
        for (const a of merged.added) {
            const [path, value] = a.split(' + ')
            notes.push(
                `add '${value}' to ${path} in ${CONFIG_FILE} so voidflow check covers it`,
            )
        }

    // Opt-ins act only on the halves that ran; say what was left out.
    if (enablePvr) {
        if (!securityPlanned())
            notes.push(
                'SECURITY.md was not written (the files half did not include it)',
            )
        if (!settingResults.some((r) => r.name === 'pvr')) {
            notes.push(
                'private vulnerability reporting was not enabled (the settings half did not include it)',
            )
        }
    }

    if (!fileActions.some((a) => a.status === 'conflict'))
        notes.push(
            ...settingNotes(
                fileActions.filter((a) => values.only.includes(a.name)),
                merged.settings,
                existingConfig !== undefined,
            ),
        )
    const fileSkips: readonly string[] = existingConfig?.settings?.skip ?? []
    for (const n of values.only)
        if (fileSkips.includes(n))
            notes.push(
                `${n} was left alone: settings.skip in ${CONFIG_FILE} lists it`,
            )

    const relockPlanned = fileActions.some((a) => a.name === 'actions-relock')
    if (relockPlanned && !preset.settings) {
        notes.push(
            "the relock-actions label was not created (the settings half did not run); create it, or rely on Renovate's PRs alone",
        )
    }
    if (relockPlanned) {
        notes.push(
            'relock-actions runs on renovate[bot] PRs by itself; label any other PR that changes a uses: line relock-actions. The hosted Renovate app has no postUpgradeTasks, so it cannot relock on its own',
        )
    }
    if (enableAgentic && !preset.settings) {
        notes.push(
            'agentic settings were not applied (the settings half did not run)',
        )
    }
    if (enableAgentic) {
        const pin = agenticLocksGhAwVersion()
        if (pin) {
            notes.push(
                `agentic-locks recompiles with gh-aw ${pin} and fails on a different lock; use the same version locally: gh extension install github/gh-aw --pin ${pin}`,
            )
        }
    }

    if (repo && preset.settings) {
        out.push('manual:')
        for (const l of manualReminders(repo, enabled, {
            dispatchDocs: dispatchDocs(),
            stated,
            oidcPrefix,
        }))
            out.push(`  ${l}`)
    }
    const pyproject = fileActions.find((a) => a.name === 'pyproject')
    const gate = pyproject && ageGateNote(dir, pyproject)
    if (gate) notes.push(gate)
    if (notes.length > 0) {
        out.push('notes:')
        for (const n of notes) out.push(`  ${n}`)
    }
    out.push('next:')
    if (wantFiles)
        out.push(
            '  mise install',
            ...(kind === 'py-tool'
                ? pythonSteps(dir)
                : [firstInstallCommand(dir)]
            ).map((l) => `  ${l}`),
        )
    // A Python repo has no node_modules to run voidflow from.
    const voidflow = kind === 'py-tool' ? 'npx @taraxvoid/voidflow' : 'voidflow'
    if (fileActions.some((a) => a.name === 'biome'))
        out.push('  bun run format   (CI checks formatting)')
    if (
        fileActions.some((a) => a.name === 'config') &&
        !fileActions.some((a) => a.status === 'conflict')
    ) {
        out.push(
            '  review and commit voidflow.config.ts, then run:',
            `    ${voidflow} plan`,
            `    ${voidflow} apply rulesets`,
            `    ${voidflow} apply settings`,
            '  (see https://github.com/taraxvoid/voidflow/blob/main/docs/config.md)',
        )
    } else if (
        !existingConfig &&
        fileActions.some((a) => a.name === 'config' && a.status !== 'conflict')
    ) {
        // The config was planned but a conflict elsewhere blocked every
        // write: re-running the same command would refuse again. The retry
        // keeps the dir and the opt-ins the config records; --only cannot
        // take --skip, so the setting skips are listed to add by hand.
        const optIns = (
            [
                'enable-pvr',
                'enable-ai-scan',
                'enable-agentic',
                'enable-actions-lock',
                'enable-actions-relock',
                'enable-aube-relock',
                'enable-biome-fix',
                'pin-sha',
            ] as const
        )
            .filter((f) => values[f])
            .map((f) => `--${f}`)
        const target = positionals[0] === undefined ? [] : [positionals[0]]
        const retry = [
            'voidflow init',
            `--kind ${kind}`,
            ...optIns,
            '--apply --only config',
            ...target.map(shellWord),
        ].join(' ')
        out.push(
            `  ${CONFIG_FILE} was not written (file conflicts above); write it alone with:`,
            `    ${retry}`,
        )
        for (const a of merged.added) {
            const [path, value] = a.split(' + ')
            if (path === 'settings.skip')
                out.push(`  then add '${value}' to ${path} in ${CONFIG_FILE}`)
        }
    } else {
        out.push(
            existingConfig
                ? `  ${voidflow} plan   (checks this repo against ${CONFIG_FILE})`
                : `  write a ${CONFIG_FILE} (voidflow init --kind ${kind ?? KIND_LIST} --apply) so voidflow plan and check cover this repo`,
        )
    }
    if (
        kind === 'site' &&
        fileActions.some((a) => a.name === 'ci') &&
        !existingConfig?.cloudflare
    ) {
        out.push(...deploySteps(readRootWrangler(dir)))
    }
    if (dryRun) out.push('plan only: re-run with --apply to make these changes')
    console.log([...refusal, ...out].join('\n'))

    process.exit(exitCode)
}
