/**
 * Finding and loading a repo's `voidflow.config.ts`, and working out which
 * GitHub repo it belongs to. See docs/config.md.
 */
import { existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
    checkVoidflowConfig,
    OLD_TOOL_KIND,
    type VoidflowConfig,
} from '../../config/index.ts'
import { capture } from './proc.ts'

export const CONFIG_FILE = 'voidflow.config.ts'

const isFile = (path: string) => {
    try {
        return statSync(path).isFile()
    } catch {
        return false
    }
}

/**
 * The repo's config file, searching up from `cwd` to the nearest git root
 * (a directory holding `.git`, or a file for a worktree or submodule). Null
 * outside a git repo or when the repo has none.
 */
export function findRepoConfig(cwd: string): string | null {
    const start = resolve(cwd)
    let root: string | null = null
    for (let dir = start; ; dir = dirname(dir)) {
        if (existsSync(join(dir, '.git'))) {
            root = dir
            break
        }
        if (dirname(dir) === dir) return null
    }
    for (let dir = start; ; dir = dirname(dir)) {
        const hit = join(dir, CONFIG_FILE)
        if (isFile(hit)) return hit
        if (dir === root) return null
    }
}

const REMOTE =
    /^(?:git@github\.com:|(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/

/** `owner/name` from a GitHub remote URL, or null for any other form. */
export function parseRemote(url: string): string | null {
    const m = REMOTE.exec(url.trim())
    return m ? `${m[1]}/${m[2]}` : null
}

const SLUG = /^[^/\s]+\/[^/\s]+$/

/**
 * The GitHub repo for the checkout at `cwd`: its origin remote, or
 * GITHUB_REPOSITORY (set in Actions) when the checkout has no GitHub origin.
 * When both exist they must agree (ignoring case): a stale variable, or a job
 * that checked out a second repo, must not point writes at another repo.
 */
export async function repoSlug(
    env: Record<string, string | undefined>,
    cwd: string,
): Promise<string> {
    const fromEnv =
        env.GITHUB_REPOSITORY && SLUG.test(env.GITHUB_REPOSITORY)
            ? env.GITHUB_REPOSITORY
            : null
    let remote: string | null = null
    try {
        const r = await capture(
            ['git', 'remote', 'get-url', 'origin'],
            undefined,
            { cwd, timeoutMs: 15_000 },
        )
        if (r.code === 0) remote = parseRemote(r.out)
    } catch {
        // git missing: reported below with the other way out
    }
    if (fromEnv && remote && fromEnv.toLowerCase() !== remote.toLowerCase())
        throw new Error(
            `GITHUB_REPOSITORY is ${fromEnv} but this checkout's origin is ${remote}; run from the repo whose voidflow.config.ts this is, or fix the variable`,
        )
    if (fromEnv) return fromEnv
    if (remote) return remote
    throw new Error(
        'cannot tell which GitHub repo this is: no github.com origin remote; set GITHUB_REPOSITORY=owner/name',
    )
}

/**
 * The variables the config's process keeps: enough to start a runtime and
 * resolve modules, and no credentials. Anything else (CF_TOKEN_ADMIN under
 * whatever name `adminTokenEnv` picks, GH_TOKEN, ...) stays out.
 */
const CONFIG_ENV = [
    'PATH',
    'HOME',
    'USERPROFILE',
    'SystemRoot',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'TZ',
]

/** Marks the result line, so console output from the config can't pass as it. */
const RESULT = '@@voidflow-config@@'

/**
 * Imports the file named by argv[1] and prints its default export as JSON
 * after RESULT, or the import error. `-e` puts the first argument at argv[1]
 * under both Node and Bun. It exits once written, so a config that leaves a
 * timer running can't hold the load open.
 */
const LOADER = `
const put = (r) => process.stdout.write('\\n${RESULT}' + JSON.stringify(r) + '\\n', () => process.exit(0))
import(process.argv[1]).then(
    (m) => {
        if (m.default === undefined) return put({ error: 'no default export' })
        let json
        try { json = JSON.stringify(m.default) } catch (e) { return put({ error: 'default export is not plain data: ' + (e && e.message || e) }) }
        put({ json })
    },
    (e) => put({ error: e instanceof Error ? e.message : String(e) }),
)
`

/**
 * The validated default export of the config at `file`; errors name the file.
 *
 * The file is TypeScript, so loading it runs whatever code it holds. It runs
 * in a child process with a scrubbed environment (CONFIG_ENV), never in this
 * one: the verbs hold the Cloudflare admin token and a GitHub token, and a
 * checked-out branch must not be able to read them by editing the config.
 * Only plain data comes back, and it is checked here.
 */
export async function loadVoidflowConfig(
    file: string,
    timeoutMs = 60_000,
): Promise<VoidflowConfig> {
    const fail = (why: string): never => {
        throw new Error(`${file}: ${why}`)
    }
    const env: Record<string, string> = {}
    for (const k of CONFIG_ENV) {
        const v = process.env[k]
        if (v !== undefined) env[k] = v
    }
    let r: Awaited<ReturnType<typeof capture>>
    try {
        // A relative path means the working directory, not this module's; a
        // file URL so an absolute Windows path (C:\...) imports too.
        r = await capture(
            [process.execPath, '-e', LOADER, pathToFileURL(resolve(file)).href],
            undefined,
            { env, cleanEnv: true, cwd: dirname(resolve(file)), timeoutMs },
        )
    } catch (e) {
        return fail(`could not start ${process.execPath}: ${e}`)
    }
    const at = r.out.lastIndexOf(`\n${RESULT}`)
    if (at < 0)
        return fail(
            r.err.trim() ||
                `loading it exited ${r.code} without a result (timed out after ${timeoutMs / 1000}s?)`,
        )
    let result: { json?: string; error?: string }
    try {
        result = JSON.parse(r.out.slice(at + RESULT.length + 1))
    } catch {
        return fail('loading it printed a malformed result')
    }
    if (typeof result.error === 'string') return fail(result.error)
    if (typeof result.json !== 'string')
        return fail('loading it printed a malformed result')
    try {
        const config = checkVoidflowConfig(JSON.parse(result.json))
        if (config.kind === OLD_TOOL_KIND)
            console.error(
                `${file}: kind '${OLD_TOOL_KIND}' is deprecated, use 'node-tool' (the same defaults)`,
            )
        return config
    } catch (e) {
        return fail((e as Error).message)
    }
}
