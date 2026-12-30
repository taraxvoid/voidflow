/**
 * What `voidflow init --kind py-tool` needs to know about a uv project:
 * merging pyproject.toml, the steps to run next, and whether a repo is one.
 * node: APIs only, so the CLI runs under Node as well as Bun.
 */
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parse } from 'smol-toml'

type Table = Record<string, unknown>

/** What the hooks and py-tool-ci.yml run when the environment has it. */
const PY_TOOLS = ['ruff', 'ty', 'pytest']

const isTable = (v: unknown): v is Table =>
    typeof v === 'object' && v !== null && !Array.isArray(v)

const sub = (t: Table | null | undefined, key: string): Table | undefined => {
    const v = t?.[key]
    return isTable(v) ? v : undefined
}

const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []

function parseToml(text: string): Table | null {
    try {
        return parse(text) as Table
    } catch {
        return null
    }
}

/** The TOML file `name` in `dir`; null when missing or not valid TOML. */
function readToml(dir: string, name: string): Table | null {
    const path = join(dir, name)
    // A fixed name in the repo this runs in.
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    return existsSync(path) ? parseToml(readFileSync(path, 'utf8')) : null
}

/** A Python repo: a pyproject.toml and no package.json. */
export const isPythonRepo = (dir: string): boolean =>
    existsSync(join(dir, 'pyproject.toml')) &&
    !existsSync(join(dir, 'package.json'))

/** The directory's name as a valid Python project name. */
function projectName(dir: string): string {
    const name = basename(resolve(dir))
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^[._-]+|[._-]+$/g, '')
    return name || 'app'
}

/**
 * `block` (the template's `[tool.uv]` table) added to pyproject.toml. It goes
 * in as text at the end, so comments and layout stay, and only when the file
 * has no `tool.uv` at all: ageGateNote covers one that has it without
 * `exclude-newer`.
 */
export function planPyproject(
    dir: string,
    path: string,
    block: string,
): {
    status: 'create' | 'merge' | 'unchanged' | 'conflict'
    content: string
    detail?: string
} {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    if (!existsSync(path))
        return {
            status: 'create',
            content: `[project]\nname = "${projectName(dir)}"\nversion = "0.1.0"\nrequires-python = ">=3.12"\n\n${block}`,
        }
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const raw = readFileSync(path, 'utf8')
    const parsed = parseToml(raw)
    if (parsed === null)
        return {
            status: 'conflict',
            content: raw,
            detail: 'pyproject.toml is not valid TOML',
        }
    const kept = { status: 'unchanged' as const, content: raw }
    if (existsSync(join(dir, 'uv.toml')))
        return { ...kept, detail: 'uv.toml holds the uv settings' }
    if (sub(parsed, 'tool')?.uv !== undefined) return kept
    const eol = raw.includes('\r\n') ? '\r\n' : '\n'
    const sep = raw === '' || raw.endsWith('\n') ? '' : eol
    const gap = raw === '' ? '' : eol
    const content = `${raw}${sep}${gap}${block.replaceAll('\n', eol)}`
    // An inline `tool = { ... }` can't be extended by a table header.
    if (parseToml(content) === null)
        return { ...kept, detail: 'no place to add [tool.uv], kept' }
    return { status: 'merge', content, detail: '[tool.uv] exclude-newer' }
}

/**
 * What to add by hand when planPyproject leaves a repo without a release-age
 * gate; null when it has one or gets one.
 */
export function ageGateNote(
    dir: string,
    action: { status: string; content: string },
): string | null {
    const line = 'exclude-newer = "3 days"'
    const uvToml = readToml(dir, 'uv.toml')
    if (uvToml !== null)
        return 'exclude-newer' in uvToml
            ? null
            : `uv.toml sets no exclude-newer, so uv installs releases the day they come out (it ignores [tool.uv] in pyproject.toml while uv.toml exists); add to uv.toml, then run uv lock: ${line}`
    if (action.status === 'conflict') return null
    const uv = sub(sub(parseToml(action.content), 'tool'), 'uv')
    return uv && 'exclude-newer' in uv
        ? null
        : `pyproject.toml sets no exclude-newer, so uv installs releases the day they come out; add under [tool.uv], then run uv lock: ${line}`
}

/** A requirement's name, normalized as PyPI compares them. */
const requirementName = (r: string): string =>
    (/^\s*([A-Za-z0-9._-]+)/.exec(r)?.[1] ?? '')
        .toLowerCase()
        .replace(/[._-]+/g, '-')

/** The packages a plain `uv sync` installs directly: CI runs no other. */
function syncedPackages(pyproject: Table | null): Set<string> {
    const uv = sub(sub(pyproject, 'tool'), 'uv')
    const groups = sub(pyproject, 'dependency-groups') ?? {}
    const names = new Set<string>()
    const add = (reqs: string[]) => {
        for (const r of reqs) names.add(requirementName(r))
    }
    const seen = new Set<string>()
    const addGroup = (wanted: string) => {
        const name = requirementName(wanted)
        if (seen.has(name)) return
        seen.add(name)
        const key = Object.keys(groups).find((g) => requirementName(g) === name)
        const entries = key === undefined ? undefined : groups[key]
        add(strings(entries))
        for (const e of Array.isArray(entries) ? entries : [])
            if (isTable(e) && typeof e['include-group'] === 'string')
                addGroup(e['include-group'])
    }
    add(strings(sub(pyproject, 'project')?.dependencies))
    const defaults = uv?.['default-groups']
    const synced =
        defaults === 'all'
            ? Object.keys(groups)
            : Array.isArray(defaults)
              ? strings(defaults)
              : ['dev']
    for (const g of synced) addGroup(g)
    // uv's older spelling of the dev group.
    if (synced.includes('dev') || defaults === 'all')
        add(strings(uv?.['dev-dependencies']))
    return names
}

/**
 * The commands after `mise install`. `uv lock` is there even with nothing to
 * add: a new exclude-newer makes an existing uv.lock stale, and CI installs
 * with --locked. A Python repo has no `prepare` script to install the hooks.
 */
export function pythonSteps(dir: string): string[] {
    const have = syncedPackages(readToml(dir, 'pyproject.toml'))
    const missing = PY_TOOLS.filter((t) => !have.has(t))
    return [
        ...(missing.length > 0 ? [`uv add --dev ${missing.join(' ')}`] : []),
        'uv lock',
        'lefthook install',
        'uv run ruff format   (CI checks formatting)',
    ]
}
