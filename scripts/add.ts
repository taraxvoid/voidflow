/**
 * `voidflow add <file>...`: write just the starter files named, into a repo
 * that may or may not use the rest of voidflow. Setting up a whole repo is
 * `voidflow init`; GitHub settings are voidflow.config.ts and
 * `voidflow apply settings`, so a file that relies on one gets a note.
 *
 *   voidflow add security             # SECURITY.md
 *   voidflow add ci zizmor            # more than one
 *   voidflow add biome --kind site    # a file that differs by kind, no config
 *
 * It writes right away (`--dry-run` plans), but refuses to replace a file that
 * differs without --force. node: APIs only, so it runs under Node 24+ as well
 * as Bun.
 */
import { randomInt } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
    KINDS,
    kindOf,
    OLD_TOOL_KIND,
    type VoidflowConfig,
} from '../config/index.ts'
import { SETTING_GROUPS } from '../config/settings.ts'
import {
    credentialNotes,
    lockScope,
    relockCredentials,
} from './init/actions-lock.ts'
import { colorEnabled, painter } from './init/color.ts'
import { DEPLOY_DOCS, deployCtx } from './init/deploy-steps.ts'
import {
    applyFiles,
    differsByKind,
    existingCronMinute,
    FILE_ITEMS,
    type FileAction,
    type FileItem,
    planFiles,
} from './init/files.ts'
import {
    type Gh,
    ghAvailable,
    ghCli,
    isOwnerHandle,
    resolveCodeOwner,
    resolveRepo,
} from './init/gh.ts'
import { compileAgentDispatch, defaultGhAw, type GhAw } from './init/gh-aw.ts'
import { firstInstallCommand } from './init/install.ts'
import { aubeNotes, settingNotes } from './init/notes.ts'
import { ageGateNote, isPythonRepo } from './init/python.ts'
import {
    resolveSha as defaultResolveSha,
    type Kind,
    type RenderCtx,
} from './init/render.ts'
import { conflictDiffs, fileRow, row } from './init/report.ts'
import { parseOrExit } from './lib/args.ts'
import { packageRoot } from './lib/package-root.ts'
import { capture } from './lib/proc.ts'
import {
    CONFIG_FILE,
    findRepoConfig,
    loadVoidflowConfig,
} from './lib/repo-config.ts'

const OPTIONS = {
    kind: { type: 'string' },
    repo: { type: 'string' },
    owner: { type: 'string' },
    'pin-sha': { type: 'boolean', default: false },
    force: { type: 'boolean', short: 'f', default: false },
    'dry-run': { type: 'boolean', default: false },
    diff: { type: 'boolean', default: false },
    'no-color': { type: 'boolean', default: false },
} as const

/** deps-review's caller: deprecated, and no use without `init`'s other steps. */
const NOT_ADDED = 'agentic'

/** The files `add` writes. */
export const ADDABLE: FileItem[] = FILE_ITEMS.filter(
    (i) => i.name !== NOT_ADDED,
)

/** Templates that link to the repo, so a placeholder would be a broken file. */
const NEEDS_REPO = new Set(['security', 'fnox'])

/** Files whose workflow calls voidflow, which --pin-sha pins by commit. */
const SHA_PINNED = new Set(['ci', 'drift'])

/**
 * Files that go with a named one: relock-actions.yml is half a feature without
 * the verify workflow, the lock needs a zizmor policy that accepts its tag
 * pins, and arbitre's config carries the same policy.
 */
const COMPANIONS = new Map([
    ['actions-relock', ['actions-lock', 'zizmor', 'arbitre']],
    ['actions-lock', ['zizmor', 'arbitre']],
    ['zizmor', ['arbitre']],
])

const usage = (prog: string) => {
    const width = Math.max(...ADDABLE.map((i) => i.name.length))
    return `usage: ${prog} <file>... [flags]

Writes the named starter files into this repo and nothing else. A file that
exists and differs is left alone (nothing is written) unless --force.

  --kind <kind>      ${KINDS.join('|')}: only for a file that differs by kind, in a repo without a ${CONFIG_FILE}
  --dry-run          show what would be written
  --diff             show how an existing file differs from voidflow's, writing nothing
  -f, --force        overwrite the named files where they differ
  --repo owner/name  the GitHub repo (default: the origin remote)
  --owner @handle    CODEOWNERS owner: @user or @org/team (default: the repo owner when it is a user)
  --pin-sha          pin voidflow's workflows to the release commit SHA (default: the immutable vX.Y.Z tag)
  --no-color         no ANSI colors

Run it anywhere in the repo: files go next to ${CONFIG_FILE}, or in the git
root without one. To set up a whole repo, use voidflow init. For a GitHub
setting, list it in ${CONFIG_FILE} and run voidflow apply settings.

Files:
${ADDABLE.map((i) => `  ${i.name.padEnd(width)}  ${i.target}${i.kinds.length < KINDS.length ? ` (${i.kinds.join(', ')})` : ''}`).join('\n')}`
}

export type Deps = {
    gh?: Gh
    ghAw?: GhAw
    resolveSha?: (version: string) => Promise<string | null>
    cwd?: string
}

function fail(msg: string, prog: string): never {
    console.error(`${msg}\n\nRun \`${prog} --help\` for the files and flags.`)
    process.exit(2)
}

/** The item called `name`, or whose path in the repo it is (`SECURITY.md`). */
const findItem = (name: string) =>
    ADDABLE.find((i) => i.name === name || i.target === name)

/** Why `name` is not a file to add, and what to do about it. */
function unknown(name: string): string {
    if (
        name === NOT_ADDED ||
        name === FILE_ITEMS.find((i) => i.name === NOT_ADDED)?.target
    )
        return `"${name}" is deps-review, which is deprecated; if you still want it, use voidflow init --only ${NOT_ADDED}`
    const file = ADDABLE.find((i) => i.optIn === name)
    if (Object.hasOwn(SETTING_GROUPS, name))
        return `"${name}" is a GitHub setting, not a file: list it in ${CONFIG_FILE} and run voidflow apply settings${file ? ` (its file is ${file.name})` : ''}`
    return `unknown file "${name}", expected one of: ${ADDABLE.map((i) => i.name).join(', ')}`
}

/** The git root above `cwd`, or null outside a work tree (or without git). */
const gitRoot = (cwd: string): Promise<string | null> =>
    capture(['git', 'rev-parse', '--show-toplevel'], undefined, {
        cwd,
        timeoutMs: 15_000,
    }).then(
        (r) => (r.code === 0 && r.out.trim()) || null,
        () => null,
    )

/**
 * The kind to render for: the config's, the flag's, what the repo looks like
 * (`inferred`), or that of a file only one kind has. Null when nothing says;
 * `error` is the reason it can't be used.
 */
export function pickKind(
    items: FileItem[],
    fromConfig: Kind | undefined,
    flag: Kind | undefined,
    inferred?: Kind,
): Kind | null | { error: string } {
    if (fromConfig && flag && fromConfig !== flag)
        return {
            error: `--kind ${flag}, but ${CONFIG_FILE} says ${fromConfig}`,
        }
    const kind =
        fromConfig ??
        flag ??
        inferred ??
        items.find((i) => i.kinds.length === 1)?.kinds[0] ??
        null
    const wrong = kind && items.find((i) => !i.kinds.includes(kind))
    if (wrong)
        return {
            error: `${wrong.name} (${wrong.target}) is only for kind ${wrong.kinds.join(', ')}, not ${kind}${fromConfig || flag ? '' : ' (this repo has a pyproject.toml and no package.json); pass --kind to choose another'}`,
        }
    const needs = kind ? undefined : items.find(differsByKind)
    if (needs)
        return {
            error: `${needs.name} differs by kind and there is no ${CONFIG_FILE} to read it from; pass --kind ${KINDS.join('|')}`,
        }
    return kind
}

/** `prog` names the command in its usage; `deps` are for tests. */
export async function main(
    argv: string[],
    prog = 'voidflow add',
    deps: Deps = {},
) {
    const { values, positionals } = parseOrExit(
        argv,
        { options: OPTIONS, allowPositionals: true },
        usage(prog),
    )
    if (positionals.length === 0) {
        console.error(usage(prog))
        process.exit(2)
    }
    const items: FileItem[] = []
    for (const name of new Set(positionals)) {
        const item = findItem(name)
        if (!item) fail(unknown(name), prog)
        if (!items.includes(item)) items.push(item)
    }
    const named = new Set(items.map((i) => i.name))
    const flagKind = values.kind === undefined ? undefined : kindOf(values.kind)
    if (flagKind === null)
        fail(
            `unknown --kind "${values.kind}", expected ${KINDS.join(' or ')}`,
            prog,
        )
    if (values.kind === OLD_TOOL_KIND)
        console.error(
            `--kind ${OLD_TOOL_KIND} is deprecated, use --kind ${flagKind}`,
        )
    if (values.owner !== undefined && !isOwnerHandle(values.owner))
        fail(
            `invalid --owner "${values.owner}", expected @user or @org/team`,
            prog,
        )
    if (values.diff && values.force)
        fail('--diff writes nothing, drop --force', prog)
    const dryRun = values['dry-run'] || values.diff

    const cwd = deps.cwd ?? process.cwd()
    const root = await gitRoot(cwd)
    if (root === null)
        fail(`${cwd} is not in a git work tree (run git init first)`, prog)
    const configFile = findRepoConfig(cwd)
    const dir = configFile ? dirname(configFile) : root
    let config: VoidflowConfig | undefined
    if (configFile) {
        try {
            config = await loadVoidflowConfig(configFile)
        } catch (e) {
            console.error((e as Error).message)
            process.exit(2)
        }
    }
    const picked = pickKind(
        items,
        kindOf(config?.kind) ?? undefined,
        flagKind,
        isPythonRepo(dir) ? 'py-tool' : undefined,
    )
    if (picked !== null && typeof picked === 'object') fail(picked.error, prog)
    // Without a kind, every file asked for is the same for site and node-tool.
    const kind: Kind = picked ?? 'node-tool'

    let repo: string | null = null
    try {
        repo = await resolveRepo(dir, values.repo)
    } catch (e) {
        const needs = items.find((i) => NEEDS_REPO.has(i.name))
        if (values.repo !== undefined || needs)
            fail(
                `${(e as Error).message}${needs ? `; ${needs.target} links to the repo, so pass --repo owner/name` : ''}`,
                prog,
            )
    }

    const notes: string[] = []
    const gh = deps.gh ?? ghCli()
    let owner = values.owner ?? null
    if (named.has('codeowners')) {
        const r = await resolveCodeOwner(gh, values.owner, repo)
        if (r.why)
            fail(
                `cannot write CODEOWNERS: ${r.why}; pass --owner @user or @org/team (needs write access)`,
                prog,
            )
        owner = r.handle
        if (r.note) notes.push(r.note)
    }

    const version = JSON.parse(
        // voidflow's own package.json, never caller input.
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        readFileSync(join(packageRoot(), 'package.json'), 'utf8'),
    ).version as string
    let sha: string | null = null
    if (values['pin-sha'] && items.some((i) => SHA_PINNED.has(i.name))) {
        sha = await (deps.resolveSha ?? defaultResolveSha)(version)
        if (sha === null)
            notes.push(
                `could not resolve the v${version} tag (offline?); pinned @v${version} instead of its SHA`,
            )
    }

    // A fixed path in the repo this runs in.
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const hasLock = existsSync(join(dir, '.github/workflows/actions.lock'))
    const companions = new Set(
        [...named]
            .flatMap((n) => COMPANIONS.get(n) ?? [])
            .filter((n) => !named.has(n)),
    )
    const addsLock = [...named, ...companions].includes('actions-lock')
    const ctx: RenderCtx = {
        version,
        sha,
        kind,
        repo,
        cronMinute: existingCronMinute(dir) ?? randomInt(60),
        actionsLock: hasLock || addsLock,
        owner,
        config: config ?? { kind },
        ...deployCtx(dir),
    }
    const scope = addsLock
        ? lockScope(
              dir,
              ADDABLE.filter(
                  (i) => named.has(i.name) || companions.has(i.name),
              ).map((i) => i.target),
              named.has('agent-dispatch'),
          )
        : { paths: null, skipped: [] }
    const plan = (names: ReadonlySet<string>, force: boolean) =>
        planFiles(
            dir,
            {
                kind,
                skip: new Set(
                    FILE_ITEMS.map((i) => i.name).filter((n) => !names.has(n)),
                ),
                named: names,
                force,
                enablePvr: false,
                lockPaths: scope.paths,
                viaAdd: true,
            },
            ctx,
        )
    const actions = plan(named, values.force)
    // Nobody named the companions, so one that differs is left alone, --force
    // or not, and does not stop the rest.
    for (const a of plan(companions, false)) {
        if (actions.some((b) => b.name === a.name)) continue
        if (a.status !== 'conflict') {
            actions.push(a)
            continue
        }
        notes.push(
            `${a.target} goes with ${[...named].filter((n) => COMPANIONS.get(n)?.includes(a.name)).join(', ')} but differs from voidflow's, so it was left alone; to compare, run: ${prog} ${a.name} --diff`,
        )
    }

    const paint = painter(colorEnabled(values['no-color']))
    const conflicts = actions.filter((a) => a.status === 'conflict')
    const blocked = conflicts.length > 0
    const out: string[] = []
    let exitCode = 0
    if (blocked && !values.diff) {
        exitCode = 1
        const names = conflicts.map((a) => a.name).join(' ')
        out.push(
            paint(
                'red',
                `refused: nothing was written, ${conflicts.length} existing file(s) differ from the voidflow templates`,
            ),
            `to see how they differ: ${prog} ${names} --diff`,
            `to overwrite them, re-run with ${paint('bold', '--force')}`,
            '',
        )
    }
    out.push(
        blocked
            ? 'files (nothing written):'
            : dryRun
              ? 'files (dry run):'
              : 'files:',
        ...actions.map((a) => fileRow(paint, a, dryRun || blocked)),
    )
    if (values.diff) out.push(...(await conflictDiffs(paint, dir, conflicts)))
    if (!blocked) {
        if (!dryRun) applyFiles(dir, actions)
        const dispatch = actions.find((a) => a.name === 'agent-dispatch')
        if (dispatch) {
            const c = await compileAgentDispatch(
                dir,
                dispatch,
                dryRun,
                deps.ghAw ?? defaultGhAw,
            )
            out.push('compile:', row(paint, c.status, c.name, c.detail))
            if (c.status === 'failed') exitCode = 1
        }
        notes.push(
            ...settingNotes(actions, config?.settings, config !== undefined),
            ...lockNotes(actions, hasLock, addsLock, scope),
            ...(await appNotes(gh, repo, named)),
            ...(named.has('aube-relock') ? aubeNotes(dir) : []),
        )
        if (
            actions.some(
                (a) => a.name === 'package' && a.status !== 'unchanged',
            )
        )
            notes.push(`to install: ${firstInstallCommand(dir)}`)
        const pyproject = actions.find((a) => a.name === 'pyproject')
        if (pyproject) {
            const gate = ageGateNote(dir, pyproject)
            if (gate) notes.push(gate)
            if (pyproject.status !== 'unchanged')
                notes.push(
                    'to update uv.lock, which CI installs with --locked: uv lock',
                )
        }
        if (named.has('ci') && kind === 'site' && !config?.cloudflare)
            notes.push(
                `ci.yml's deploy job is skipped until Cloudflare is set up: ${DEPLOY_DOCS}`,
            )
    }
    if (notes.length > 0) out.push('notes:', ...notes.map((n) => `  ${n}`))
    console.log(out.join('\n'))
    process.exit(exitCode)
}

/**
 * `gh actions-lock` rewrites every workflow it covers, so `add` says to run it
 * rather than run it.
 */
function lockNotes(
    actions: FileAction[],
    hasLock: boolean,
    addsLock: boolean,
    scope: { paths: string[] | null; skipped: string[] },
): string[] {
    const written = actions
        .filter(
            (a) =>
                a.status !== 'unchanged' &&
                /^\.github\/workflows\/[^/]+\.ya?ml$/.test(a.target),
        )
        .map((a) => a.target)
    if (written.length === 0) return []
    if (addsLock)
        return [
            ...(scope.skipped.length > 0
                ? [
                      `actions-lock is limited to plainly named workflows; lock these by hand: ${scope.skipped.join(', ')}`,
                  ]
                : []),
            `to write actions.lock (it turns SHA pins in the workflows into tags), commit .github/workflows after running: ${['gh actions-lock', ...(scope.paths ?? [])].join(' ')}`,
        ]
    return hasLock
        ? [
              `to keep actions.lock current, commit it after running: gh actions-lock ${written.join(' ')}`,
          ]
        : []
}

/** What is missing of the GitHub App the relock workflows push with. */
async function appNotes(
    gh: Gh,
    repo: string | null,
    named: ReadonlySet<string>,
): Promise<string[]> {
    const flows = [
        ...(named.has('actions-relock') ? (['relock-actions'] as const) : []),
        ...(named.has('aube-relock') ? (['relock-aube'] as const) : []),
        ...(named.has('biome-fix') ? (['biome-fix'] as const) : []),
    ]
    if (flows.length === 0) return []
    const creds =
        repo && (await ghAvailable(gh)) === null
            ? await relockCredentials(gh, repo)
            : { variable: null, secret: null }
    return flows.flatMap((f) => credentialNotes(repo ?? 'OWNER/REPO', creds, f))
}
