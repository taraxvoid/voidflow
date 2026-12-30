/**
 * Plan and write the starter files for `voidflow init`.
 * node: APIs only, so the CLI runs under Node as well as Bun.
 */
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { KINDS } from '../../config/index.ts'
import type { EnableName } from '../../config/settings.ts'
import { packageRoot } from '../lib/package-root.ts'
import { json } from '../lib/template-format.ts'
import { scopeLockWorkflow } from './actions-lock.ts'
import { addSettings, type SettingsAdd } from './config-edit.ts'
import { planPyproject } from './python.ts'
import {
    type Kind,
    lockPins,
    type RenderCtx,
    render,
    sameIgnoringMarkerVersion,
    withMarker,
} from './render.ts'

export type FileItem = {
    name: string
    target: string
    /** Template paths under templates/; `{kind}` expands to the selected kind. A leading `?` marks an optional template; any other missing one throws. */
    templates: string[]
    kinds: Kind[]
    /** The template for py-tool, where the file differs from the other kinds'. */
    python?: string
    merge?: 'package' | 'gitignore' | 'pyproject'
    optIn?:
        | 'pvr'
        | 'agentic'
        | 'actions-lock'
        | 'actions-relock'
        | 'aube-relock'
        | 'biome-fix'
    /** Existing files that already fill this item's role; the item is left alone when one is present. */
    altTargets?: string[]
    /** The repo owns this file: no marker, and an existing one is kept unless forced. */
    repoOwned?: true
    /**
     * What the file needs from the repo's settings: a name for
     * settings.enable, and why.
     */
    relies?: { on: EnableName; why: string }
}

const ALL: Kind[] = [...KINDS]
/** The kinds with a package.json. */
const NODE: Kind[] = ['node-tool', 'site']

export const FILE_ITEMS: FileItem[] = [
    {
        name: 'lefthook',
        target: 'lefthook.yml',
        templates: ['common/lefthook.yml'],
        python: 'py-tool/lefthook.yml',
        kinds: ALL,
    },
    {
        name: 'mise',
        target: 'mise.toml',
        templates: ['common/mise.toml'],
        python: 'py-tool/mise.toml',
        kinds: ALL,
    },
    {
        name: 'renovate',
        target: 'renovate.json',
        templates: ['common/renovate.json'],
        kinds: ALL,
    },
    {
        name: 'bunfig',
        target: 'bunfig.toml',
        templates: ['common/bunfig.toml'],
        kinds: NODE,
    },
    {
        name: 'gitleaks',
        target: '.gitleaks.toml',
        templates: ['common/gitleaks.toml'],
        kinds: ALL,
        repoOwned: true,
    },
    {
        name: 'biome',
        target: 'biome.json',
        templates: ['{kind}/biome.json'],
        kinds: NODE,
    },
    {
        name: 'gitignore',
        target: '.gitignore',
        templates: ['common/gitignore', '?{kind}/gitignore'],
        python: 'py-tool/gitignore',
        kinds: ALL,
        merge: 'gitignore',
    },
    {
        name: 'ci',
        target: '.github/workflows/ci.yml',
        templates: ['{kind}/ci.yml'],
        kinds: ALL,
    },
    {
        name: 'codeowners',
        target: '.github/CODEOWNERS',
        templates: ['common/CODEOWNERS'],
        python: 'py-tool/CODEOWNERS',
        kinds: ALL,
    },
    {
        name: 'config',
        target: 'voidflow.config.ts',
        templates: ['common/voidflow.config.ts'],
        kinds: ALL,
        repoOwned: true,
    },
    {
        name: 'drift',
        target: '.github/workflows/voidflow-drift.yml',
        templates: ['common/voidflow-drift.yml'],
        kinds: NODE,
    },
    {
        name: 'tsconfig',
        target: 'tsconfig.json',
        templates: ['node-tool/tsconfig.json'],
        kinds: ['node-tool'],
    },
    {
        name: 'playwright',
        target: 'playwright.config.js',
        templates: ['site/playwright.config.js'],
        kinds: ['site'],
        altTargets: [
            'playwright.config.ts',
            'playwright.config.mjs',
            'playwright.config.cjs',
        ],
    },
    // Without a test `playwright test` fails. A repo that already has a
    // Playwright config has its own tests, wherever they live.
    {
        name: 'smoke',
        target: 'test/e2e/smoke.spec.ts',
        templates: ['site/smoke.ts'],
        kinds: ['site'],
        repoOwned: true,
        altTargets: [
            'playwright.config.js',
            'playwright.config.ts',
            'playwright.config.mjs',
            'playwright.config.cjs',
        ],
    },
    {
        name: 'fnox',
        target: 'fnox.toml',
        templates: ['site/fnox.toml'],
        kinds: ['site'],
        repoOwned: true,
    },
    {
        name: 'unlighthouse',
        target: 'unlighthouse.config.ts',
        templates: ['site/unlighthouse.config.ts'],
        kinds: ['site'],
    },
    {
        name: 'package',
        target: 'package.json',
        templates: ['{kind}/package.json', '?{kind}/package-astro.json'],
        kinds: NODE,
        merge: 'package',
    },
    {
        name: 'pyproject',
        target: 'pyproject.toml',
        templates: ['py-tool/pyproject.toml'],
        kinds: ['py-tool'],
        merge: 'pyproject',
    },
    {
        name: 'security',
        target: 'SECURITY.md',
        templates: ['common/SECURITY.md'],
        kinds: ALL,
        optIn: 'pvr',
        relies: {
            on: 'pvr',
            why: 'SECURITY.md sends reporters to private vulnerability reporting',
        },
    },
    {
        name: 'zizmor',
        target: '.github/zizmor.yml',
        templates: ['common/zizmor{lock}.yml'],
        kinds: ALL,
    },
    {
        name: 'arbitre',
        target: '.github/arbitre.yaml',
        templates: ['common/arbitre.yaml'],
        kinds: ALL,
        // arbitre reads the first of these it finds (jactionlint is its name
        // before v3; it reads those files until v4).
        altTargets: [
            '.github/arbitre.yml',
            '.github/jactionlint.yaml',
            '.github/jactionlint.yml',
            '.github/actionlint.yaml',
            '.github/actionlint.yml',
        ],
    },
    {
        name: 'agentic',
        target: '.github/workflows/agentic.yml',
        templates: ['common/agentic-{stage}.yml'],
        kinds: ALL,
        optIn: 'agentic',
    },
    {
        name: 'sync-labels',
        target: '.github/workflows/sync-labels.yml',
        templates: ['common/sync-labels.yml'],
        kinds: ALL,
        optIn: 'agentic',
    },
    // rookery's agent dispatch caller (gh-aw Markdown); init compiles its
    // .lock.yml after writing it.
    {
        name: 'agent-dispatch',
        target: '.github/workflows/agent-dispatch.md',
        templates: ['common/agent-dispatch.md'],
        kinds: ALL,
        optIn: 'agentic',
        relies: {
            on: 'agentic',
            why: 'agent dispatch counts on the agentic settings (a read-only Actions token, approval for fork PRs, its labels)',
        },
    },
    // rookery's PR template and agent-task issue form: a starting point the
    // repo then edits, so written once and never compared again.
    {
        name: 'pr-template',
        target: '.github/pull_request_template.md',
        templates: ['common/pull_request_template.md'],
        kinds: ALL,
        optIn: 'agentic',
        repoOwned: true,
        // Every place GitHub looks for one; a case-sensitive filesystem can
        // hold both spellings, which GitHub would then pick between.
        altTargets: [
            '.github/PULL_REQUEST_TEMPLATE.md',
            '.github/PULL_REQUEST_TEMPLATE',
            '.github/pull_request_template',
            'pull_request_template.md',
            'PULL_REQUEST_TEMPLATE.md',
            'docs/pull_request_template.md',
            'docs/PULL_REQUEST_TEMPLATE.md',
            'PULL_REQUEST_TEMPLATE',
            'docs/PULL_REQUEST_TEMPLATE',
        ],
    },
    {
        name: 'agent-task',
        target: '.github/ISSUE_TEMPLATE/agent-task.yml',
        templates: ['common/agent-task.yml'],
        kinds: ALL,
        optIn: 'agentic',
        repoOwned: true,
        altTargets: ['.github/ISSUE_TEMPLATE/agent-task.yaml'],
    },
    {
        name: 'actions-lock',
        target: '.github/workflows/verify-lockfile.yml',
        templates: ['common/verify-lockfile.yml'],
        kinds: ALL,
        optIn: 'actions-lock',
    },
    {
        name: 'actions-relock',
        target: '.github/workflows/relock-actions.yml',
        templates: ['common/relock-actions.yml'],
        kinds: ALL,
        optIn: 'actions-relock',
        relies: {
            on: 'label-relock-actions',
            why: 'relock-actions.yml runs on PRs labelled relock-actions',
        },
    },
    {
        name: 'aube-relock',
        target: '.github/workflows/relock-aube.yml',
        templates: ['common/relock-aube.yml'],
        kinds: NODE,
        optIn: 'aube-relock',
    },
    {
        name: 'biome-fix',
        target: '.github/workflows/biome-fix.yml',
        templates: ['common/biome-fix.yml'],
        kinds: NODE,
        optIn: 'biome-fix',
    },
]

/** Renovate preset that automerges low-risk updates once deps-review is required. */
/**
 * An existing `renovate.json` with the automerge preset added to `extends`,
 * keeping everything else; null when it is not plain JSON with an array
 * `extends` (the caller then reports the usual conflict).
 */
function mergeAutomerge(raw: string): string | null {
    let parsed: { extends?: unknown }
    try {
        parsed = JSON.parse(raw)
    } catch {
        return null
    }
    if (typeof parsed !== 'object' || parsed === null) return null
    if (!Array.isArray(parsed.extends)) return null
    if (parsed.extends.includes(AUTOMERGE_PRESET)) return raw
    const eol = raw.includes('\r\n') ? '\r\n' : '\n'
    let text = json(
        { ...parsed, extends: [...parsed.extends, AUTOMERGE_PRESET] },
        detectIndent(raw),
    )
    if (!raw.endsWith('\n')) text = text.slice(0, -1)
    return eol === '\r\n' ? text.replaceAll('\n', eol) : text
}

export const AUTOMERGE_PRESET =
    'github>taraxvoid/voidflow:deps-review-automerge'

/** `renovate.json` text with the automerge preset appended to `extends`. */
function withAutomerge(text: string): string {
    const parsed = JSON.parse(text) as { extends?: string[] }
    const extend = parsed.extends ?? []
    if (!extend.includes(AUTOMERGE_PRESET)) extend.push(AUTOMERGE_PRESET)
    return json({ ...parsed, extends: extend })
}

export type FileStatus =
    'create' | 'overwrite' | 'merge' | 'unchanged' | 'conflict'

export type FileAction = {
    name: string
    target: string
    status: FileStatus
    content: string
    detail?: string
}

type Selection = {
    kind: Kind
    skip: Set<string>
    /** Items asked for by name: selected without their opt-in. */
    named?: ReadonlySet<string>
    force: boolean
    enablePvr: boolean
    enableAgentic?: boolean
    /** Implied by enableActionsRelock. */
    enableActionsLock?: boolean
    enableActionsRelock?: boolean
    enableAubeRelock?: boolean
    enableBiomeFix?: boolean
    /** `voidflow add` is writing: the marker names it instead of `init`. */
    viaAdd?: boolean
    /** Workflows the lockfile workflows are limited to; null or unset runs on the whole directory. */
    lockPaths?: string[] | null
    /** What merging settings changes in an existing voidflow.config.ts; unset when nothing. */
    configChange?: string
    /** The same change as values, for an insert-only edit of a hand-edited file. */
    configAdd?: SettingsAdd
    /**
     * The existing voidflow.config.ts's data, before the merge: the file is
     * rewritten only when it is exactly what init would write for it.
     */
    configBefore?: Record<string, unknown>
}

/** The file items `sel` selects, in FILE_ITEMS order. */
export function selectedItems(sel: Selection): FileItem[] {
    return FILE_ITEMS.filter((item) => {
        if (!item.kinds.includes(sel.kind) || sel.skip.has(item.name))
            return false
        if (sel.named?.has(item.name)) return true
        switch (item.optIn) {
            case 'pvr':
                return sel.enablePvr
            case 'agentic':
                return sel.enableAgentic === true
            case 'actions-lock':
                return (
                    sel.enableActionsLock === true ||
                    sel.enableActionsRelock === true
                )
            case 'actions-relock':
                return sel.enableActionsRelock === true
            case 'aube-relock':
                return sel.enableAubeRelock === true
            case 'biome-fix':
                return sel.enableBiomeFix === true
            default:
                return true
        }
    })
}

/**
 * Whether the item's content depends on the kind, or only one kind has it. A
 * file that differs only for py-tool (`python`) does not count: `voidflow add`
 * tells a Python repo by its pyproject.toml.
 */
export function differsByKind(item: FileItem): boolean {
    return (
        item.kinds.length === 1 ||
        item.name === 'config' ||
        item.templates.some((t) => t.includes('{kind}'))
    )
}

/** Names of the file items that apply to `kind`. */
export function fileNames(kind: Kind): string[] {
    return FILE_ITEMS.filter((i) => i.kinds.includes(kind)).map((i) => i.name)
}

function templateTexts(item: FileItem, ctx: RenderCtx): string[] {
    const root = join(packageRoot(), 'templates')
    const templates =
        item.python && ctx.kind === 'py-tool' ? [item.python] : item.templates
    return templates.flatMap((t) => {
        const optional = t.startsWith('?')
        const p = join(
            root,
            t
                .replace(/^\?/, '')
                .replaceAll('{kind}', ctx.kind)
                .replaceAll('{stage}', ctx.stage ?? 'shadow')
                .replaceAll('{lock}', ctx.actionsLock ? '-lock' : ''),
        )
        if (!existsSync(p)) {
            if (optional) return []
            throw new Error(`missing template: ${p}`)
        }
        const text = render(readFileSync(p, 'utf8'), ctx)
        const locked =
            ctx.actionsLock &&
            /^\.github\/workflows\/[^/]+\.ya?ml$/.test(item.target)
        return [locked ? lockPins(text) : text]
    })
}

/** Significant gitignore lines: trimmed, no blanks, no comments. */
function patterns(text: string): string[] {
    return text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '' && !l.startsWith('#'))
}

function planGitignore(
    path: string,
    texts: string[],
    ctx: RenderCtx,
): Pick<FileAction, 'status' | 'content'> {
    const wanted = [...new Set(texts.flatMap(patterns))]
    if (!existsSync(path)) {
        return {
            status: 'create',
            content: withMarker('.gitignore', `${wanted.join('\n')}\n`, ctx),
        }
    }
    const existing = readFileSync(path, 'utf8')
    const have = new Set(patterns(existing))
    const missing = wanted.filter((l) => !have.has(l))
    if (missing.length === 0) return { status: 'unchanged', content: existing }
    const eol = existing.includes('\r\n') ? '\r\n' : '\n'
    const sep = existing === '' || existing.endsWith('\n') ? '' : eol
    const gap = existing === '' ? '' : eol
    // No marker on merged content: we can't know where it ends up in the file.
    const block = `${missing.join('\n')}\n`
    return {
        status: 'merge',
        content: `${existing}${sep}${gap}${block.replaceAll('\n', eol)}`,
    }
}

type Pkg = Record<string, unknown> & {
    scripts?: Record<string, string>
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
}

/** Scripts added when missing; a repo's own version is kept, not a conflict. */
const KEEP_OWN_SCRIPTS = new Set(['format', 'test'])

function detectIndent(text: string): string {
    const m = text.match(/^([ \t]+)\S/m)
    return m?.[1] ?? '    '
}

function planPackage(
    dir: string,
    path: string,
    texts: string[],
    sel: Selection,
): Pick<FileAction, 'status' | 'content' | 'detail'> {
    const fragment = JSON.parse(texts[0] ?? '{}') as Pkg
    if (!existsSync(path)) {
        return {
            status: 'create',
            content: json({
                name: basename(resolve(dir)),
                private: true,
                type: 'module',
                ...fragment,
            }),
        }
    }
    const raw = readFileSync(path, 'utf8')
    let pkg: Pkg
    try {
        pkg = JSON.parse(raw) as Pkg
    } catch {
        return {
            status: 'conflict',
            content: raw,
            detail: 'package.json is not valid JSON',
        }
    }
    const isObj = (v: unknown) =>
        typeof v === 'object' && v !== null && !Array.isArray(v)
    if (
        !isObj(pkg) ||
        (pkg.scripts !== undefined && !isObj(pkg.scripts)) ||
        (pkg.devDependencies !== undefined && !isObj(pkg.devDependencies))
    ) {
        return {
            status: 'conflict',
            content: raw,
            detail: 'package.json is not an object with object scripts and devDependencies',
        }
    }
    const scripts = { ...(pkg.scripts ?? {}) }
    const devDeps = { ...(pkg.devDependencies ?? {}) }
    const conflicts: string[] = []
    let changed = false
    // CI skips the typecheck without a `check` script.
    const hasAstro = [pkg.dependencies, pkg.devDependencies].some(
        (d) => isObj(d) && 'astro' in (d as object),
    )
    if (texts[1] && hasAstro && !('check' in scripts)) {
        const astro = JSON.parse(texts[1]) as Pkg
        fragment.scripts = { ...fragment.scripts, ...astro.scripts }
        fragment.devDependencies = {
            ...fragment.devDependencies,
            ...astro.devDependencies,
        }
    }
    for (const [k, v] of Object.entries(fragment.scripts ?? {})) {
        if (KEEP_OWN_SCRIPTS.has(k) && k in scripts) continue
        if (!(k in scripts)) {
            scripts[k] = v
            changed = true
        } else if (scripts[k] !== v) {
            conflicts.push(k)
            // What --force writes; a conflict writes nothing, so this only
            // feeds --diff.
            scripts[k] = v
        }
    }
    for (const [k, v] of Object.entries(fragment.devDependencies ?? {})) {
        if (!(k in devDeps)) {
            devDeps[k] = v
            changed = true
        }
    }
    const next: Pkg = { ...pkg }
    if (Object.keys(scripts).length > 0) next.scripts = scripts
    if (Object.keys(devDeps).length > 0) next.devDependencies = devDeps
    const eol = raw.includes('\r\n') ? '\r\n' : '\n'
    let content = json(next, detectIndent(raw))
    if (!raw.endsWith('\n')) content = content.slice(0, -1)
    if (eol === '\r\n') content = content.replaceAll('\n', eol)
    const detail = conflicts.length
        ? `scripts differ: ${conflicts.join(', ')}`
        : undefined
    if (conflicts.length > 0) {
        return { status: sel.force ? 'overwrite' : 'conflict', content, detail }
    }
    return changed
        ? { status: 'merge', content }
        : { status: 'unchanged', content: raw }
}

/**
 * A repo-owned file: created when missing, merged when `change` says what
 * init adds to it, otherwise kept unless forced.
 */
/**
 * A file the repo owns once written. `change` is what a merge would add, and
 * `pristine` what init would write for the file's current data: a merge
 * happens only when the file still is that, so comments and layout someone
 * added are never rewritten away.
 */
function planRepoOwned(
    path: string,
    content: string,
    sel: Selection,
    change?: string,
    pristine?: string,
    add?: SettingsAdd,
): Pick<FileAction, 'status' | 'content' | 'detail'> {
    if (!existsSync(path)) return { status: 'create', content }
    const existing = readFileSync(path, 'utf8')
    if (existing === content) return { status: 'unchanged', content }
    if (sel.force) return { status: 'overwrite', content }
    if (change && existing === pristine)
        return { status: 'merge', content, detail: change }
    // Hand-edited: insert the additions, never rewriting what is there.
    const added = change && add ? addSettings(existing, add) : null
    if (change && added !== null && added !== existing)
        return { status: 'merge', content: added, detail: change }
    if (change)
        return {
            status: 'unchanged',
            content: existing,
            detail: 'edited by hand, kept (see notes for what to add)',
        }
    return {
        status: 'unchanged',
        content: existing,
        detail: 'repo-owned, kept (--force overwrites)',
    }
}

/**
 * An alt target fills the item's role: a file, or a directory of templates
 * (GitHub reads the `.md` files in PULL_REQUEST_TEMPLATE/), not an empty one.
 */
function altPresent(path: string): boolean {
    if (!existsSync(path)) return false
    if (statSync(path).isFile()) return true
    return readdirSync(path, { withFileTypes: true }).some(
        (e) => e.isFile() && e.name.toLowerCase().endsWith('.md'),
    )
}

export function planFiles(
    dir: string,
    sel: Selection,
    runCtx: RenderCtx,
): FileAction[] {
    const actions: FileAction[] = []
    for (const item of selectedItems(sel)) {
        const ctx: RenderCtx = sel.viaAdd
            ? {
                  ...runCtx,
                  addArgs:
                      differsByKind(item) ||
                      (item.python && runCtx.kind === 'py-tool')
                          ? `${item.name} --kind ${runCtx.kind}`
                          : item.name,
              }
            : runCtx
        const path = join(dir, item.target)
        const alt = item.altTargets?.find((t) => altPresent(join(dir, t)))
        if (alt && !existsSync(path)) {
            actions.push({
                name: item.name,
                target: alt,
                status: 'unchanged',
                // An alt target can be a directory (PULL_REQUEST_TEMPLATE/).
                content: statSync(join(dir, alt)).isFile()
                    ? readFileSync(join(dir, alt), 'utf8')
                    : '',
                detail: `${alt} already exists`,
            })
            continue
        }
        let texts = templateTexts(item, ctx)
        if (item.name === 'actions-lock' || item.name === 'actions-relock')
            texts = texts.map((t) =>
                scopeLockWorkflow(
                    item.name as 'actions-lock' | 'actions-relock',
                    t,
                    sel.lockPaths ?? null,
                ),
            )
        const base = { name: item.name, target: item.target }
        if (item.merge === 'gitignore') {
            actions.push({ ...base, ...planGitignore(path, texts, ctx) })
            continue
        }
        if (item.merge === 'package') {
            actions.push({ ...base, ...planPackage(dir, path, texts, sel) })
            continue
        }
        if (item.merge === 'pyproject') {
            actions.push({
                ...base,
                ...planPyproject(dir, path, texts[0] ?? ''),
            })
            continue
        }
        if (item.repoOwned) {
            actions.push({
                ...base,
                ...planRepoOwned(
                    path,
                    texts[0] ?? '',
                    sel,
                    item.name === 'config' ? sel.configChange : undefined,
                    item.name === 'config' && sel.configBefore
                        ? templateTexts(item, {
                              ...ctx,
                              config: sel.configBefore,
                          })[0]
                        : undefined,
                    item.name === 'config' ? sel.configAdd : undefined,
                ),
            })
            continue
        }
        const content = withMarker(
            item.target,
            item.name === 'renovate' &&
                sel.enableAgentic &&
                ctx.stage === 'gate'
                ? withAutomerge(texts[0] ?? '')
                : (texts[0] ?? ''),
            ctx,
        )
        if (!existsSync(path)) {
            actions.push({ ...base, status: 'create', content })
            continue
        }
        const existing = readFileSync(path, 'utf8')
        // Moving a repo from the shadow to the gate stage merges the two
        // stage-dependent files instead of reporting a conflict.
        if (
            ctx.stage === 'gate' &&
            sel.enableAgentic &&
            (item.name === 'renovate' || item.name === 'agentic') &&
            !sameIgnoringMarkerVersion(existing, content)
        ) {
            const shadowTexts = templateTexts(item, { ...ctx, stage: 'shadow' })
            const shadow = withMarker(item.target, shadowTexts[0] ?? '', ctx)
            if (sameIgnoringMarkerVersion(existing, shadow)) {
                actions.push({ ...base, status: 'merge', content })
                continue
            }
        }
        // A customised renovate.json keeps its settings: only the preset is
        // added to its `extends`.
        if (
            item.name === 'renovate' &&
            ctx.stage === 'gate' &&
            sel.enableAgentic &&
            !sameIgnoringMarkerVersion(existing, content)
        ) {
            const merged = mergeAutomerge(existing)
            if (merged !== null) {
                actions.push({
                    ...base,
                    status: merged === existing ? 'unchanged' : 'merge',
                    content: merged,
                })
                continue
            }
        }
        // With actions.lock on, SHA pins from before it are no conflict:
        // `gh actions-lock` turns them into the tags `content` has.
        const same =
            sameIgnoringMarkerVersion(existing, content) ||
            (ctx.actionsLock === true &&
                sameIgnoringMarkerVersion(lockPins(existing), content))
        const status: FileStatus = same
            ? 'unchanged'
            : sel.force
              ? 'overwrite'
              : 'conflict'
        actions.push({ ...base, status, content })
    }
    const bump = planArbitrePin(dir, actions, runCtx)
    if (bump) actions.push(bump)
    return actions
}

/**
 * The oldest jactionlint (arbitre's name before v3) that reads actions.lock
 * (the `actions-lock` option of `unpinned-uses`): older ones fail every
 * lock-pinned `@vX.Y.Z`. Every arbitre reads it.
 */
export const JACTIONLINT_LOCK_MIN = '2.3.0'

const semver = (v: string) => v.split('.').map(Number)

function older(a: string, b: string): boolean {
    const [x, y] = [semver(a), semver(b)]
    for (let i = 0; i < 3; i++) {
        if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
    }
    return false
}

const ARBITRE_PIN = /^(\s*)arbitre(\s*=\s*")(\d+\.\d+\.\d+)(")/m
const JACTIONLINT_PIN =
    /^(\s*["']?)jactionlint(["']?\s*=\s*")(\d+\.\d+\.\d+)(")/m

/** Splits a mise.toml around the body of its [tools] table, or null without one. */
function splitTools(text: string): [string, string, string] | null {
    const header = /^[ \t]*\[[ \t]*tools[ \t]*\].*$/m.exec(text)
    if (!header) return null
    const start = header.index + header[0].length
    const next = text.slice(start).search(/^[ \t]*\[/m)
    const end = next < 0 ? text.length : start + next
    return [text.slice(0, start), text.slice(start, end), text.slice(end)]
}

/**
 * When this run leaves mise.toml alone (`--only`, `--skip mise`, a preset),
 * an existing `jactionlint` pin becomes the template's `arbitre` pin if the
 * new files need it: jactionlint never reads .github/arbitre.yaml, and before
 * JACTIONLINT_LOCK_MIN it can't read actions.lock. Anything but a plain X.Y.Z
 * pin is left as it is, and so is a mise.toml that already lists arbitre.
 */
function planArbitrePin(
    dir: string,
    actions: FileAction[],
    ctx: RenderCtx,
): FileAction | null {
    if (actions.some((a) => a.name === 'mise')) return null
    const statuses = new Set(['create', 'overwrite', 'merge'])
    const writes = (name: string) =>
        actions.some((a) => a.name === name && statuses.has(a.status))
    const config = writes('arbitre')
    if (!config && !writes('actions-lock') && !writes('actions-relock'))
        return null
    const path = join(dir, 'mise.toml')
    if (!existsSync(path)) return null
    const existing = readFileSync(path, 'utf8')
    const split = splitTools(existing)
    if (!split) return null
    const [before, tools, after] = split
    if (
        /^\s*["']?arbitre["']?\s*=/m.test(tools) ||
        /^\s*\[\s*tools\s*\.\s*["']?arbitre["']?\s*\]/m.test(existing)
    )
        return null
    const have = JACTIONLINT_PIN.exec(tools)?.[3]
    if (!have || (!config && !older(have, JACTIONLINT_LOCK_MIN))) return null
    const mise = FILE_ITEMS.find((i) => i.name === 'mise')
    const want = mise
        ? ARBITRE_PIN.exec(templateTexts(mise, ctx)[0] ?? '')?.[3]
        : undefined
    if (!want) return null
    return {
        name: 'mise',
        target: 'mise.toml',
        status: 'merge',
        content:
            before +
            tools.replace(JACTIONLINT_PIN, `$1arbitre$2${want}$4`) +
            after,
        detail: `jactionlint ${have} to arbitre ${want} (its new name; change scripts that run \`jactionlint\`)`,
    }
}

/**
 * The first symlink on the way from `dir` to `target` (the target itself or a
 * directory above it), or null. Writing through one would land outside the
 * repo, and a dangling one reads as a file to create.
 */
export function symlinkOnPath(dir: string, target: string): string | null {
    let path = dir
    for (const part of target.split('/')) {
        path = join(path, part)
        let st: ReturnType<typeof lstatSync>
        try {
            st = lstatSync(path)
        } catch {
            return null // nothing there: nothing below it exists either
        }
        if (st.isSymbolicLink()) return path
    }
    return null
}

/**
 * Write every action that changes a file. Throws, writing nothing, if any
 * action is a conflict or would write through a symlink (which --force does
 * not override).
 */
export function applyFiles(dir: string, actions: FileAction[]): void {
    const bad = actions.filter((a) => a.status === 'conflict')
    if (bad.length > 0) {
        throw new Error(
            `conflicting files, nothing written: ${bad.map((a) => a.target).join(', ')}`,
        )
    }
    const linked = actions.filter(
        (a) => a.status !== 'unchanged' && symlinkOnPath(dir, a.target),
    )
    if (linked.length > 0) {
        throw new Error(
            `symlinked, nothing written (replace the link with a file to let voidflow write it): ${linked.map((a) => a.target).join(', ')}`,
        )
    }
    for (const a of actions) {
        if (a.status === 'unchanged') continue
        const path = join(dir, a.target)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, a.content)
    }
}

/**
 * The cron minute from a voidflow-written ci.yml, or else verify-lockfile.yml
 * (which shares it), so a re-run stays unchanged even when ci.yml is skipped.
 */
export function existingCronMinute(dir: string): number | null {
    const sources: [string, RegExp][] = [
        ['ci.yml', /cron:\s*'(\d{1,2}) 6 \* \* \*'/],
        ['verify-lockfile.yml', /cron:\s*'(\d{1,2}) 7 \* \* 1'/],
        ['voidflow-drift.yml', /cron:\s*'(\d{1,2}) 5 \* \* 1'/],
    ]
    for (const [file, re] of sources) {
        const path = join(dir, '.github/workflows', file)
        // One of the fixed names above, in the repo this runs in.
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        if (!existsSync(path)) continue
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const text = readFileSync(path, 'utf8')
        if (!text.includes('Written by voidflow v')) continue
        const m = re.exec(text)
        const n = m ? Number(m[1]) : Number.NaN
        if (n >= 0 && n <= 59) return n
    }
    return null
}
