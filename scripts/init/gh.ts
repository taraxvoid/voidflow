/**
 * Thin adapter over the `gh` CLI so the settings code can be faked in tests.
 */
import { isUpgradeMessage } from '../../rulesets/plan-gate.ts'
import { capture } from '../lib/proc.ts'

/** The name of the credential `gh` will use, never its value. */
export function credentialSource(
    env: Record<string, string | undefined>,
): string {
    if (env.GH_TOKEN) return 'GH_TOKEN'
    if (env.GITHUB_TOKEN) return 'GITHUB_TOKEN'
    return 'gh auth'
}

export type GhResult = { status: number; body: unknown }

export interface Gh {
    rest(
        method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
        path: string,
        body?: unknown,
    ): Promise<GhResult>
    graphql(query: string, vars: Record<string, string>): Promise<unknown>
    /** null when gh is installed and authenticated, else the reason it is not. */
    available(): Promise<string | null>
}

function object(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null
}

/** argv for `gh api` REST calls; a body is piped on stdin. */
export function restArgv(
    method: string,
    path: string,
    hasBody: boolean,
): string[] {
    const cmd = ['gh', 'api', '--include', '--method', method, path]
    if (hasBody) cmd.push('--input', '-')
    return cmd
}

/** argv for a GraphQL call; `-f` keeps every variable a string (no coercion). */
export function graphqlArgv(
    query: string,
    vars: Record<string, string>,
): string[] {
    const cmd = ['gh', 'api', 'graphql', '-f', `query=${query}`]
    for (const [k, v] of Object.entries(vars)) cmd.push('-f', `${k}=${v}`)
    return cmd
}

/**
 * Parse `gh api --include` output: an HTTP status line, headers, a blank line,
 * then the body (which may be empty or not JSON).
 */
export function parseInclude(text: string): GhResult {
    const normalized = text.replace(/\r\n/g, '\n')
    const first = normalized.split('\n', 1)[0]
    const m = /^HTTP\/\S+\s+(\d{3})/.exec(first)
    const status = m ? Number(m[1]) : 0
    const split = normalized.indexOf('\n\n')
    const raw = split === -1 ? '' : normalized.slice(split + 2).trim()
    let body: unknown = null
    if (raw) {
        try {
            body = JSON.parse(raw)
        } catch {
            body = raw
        }
    }
    return { status, body }
}

export function ghCli(): Gh {
    return {
        async rest(method, path, body) {
            const cmd = restArgv(method, path, body !== undefined)
            const r = await capture(
                cmd,
                body === undefined ? undefined : JSON.stringify(body),
                { timeoutMs: 60_000 },
            )
            const parsed = parseInclude(r.out)
            if (parsed.status === 0) {
                throw new Error(
                    r.err.trim() || `gh api ${method} ${path} exited ${r.code}`,
                )
            }
            return parsed
        },
        async graphql(query, vars) {
            const cmd = graphqlArgv(query, vars)
            const r = await capture(cmd, undefined, { timeoutMs: 60_000 })
            let json: unknown = null
            try {
                json = JSON.parse(r.out)
            } catch {
                // fall through to the error below
            }
            const response = object(json)
            const errors = response?.errors
            if (r.code !== 0 || errors) {
                const errorMessages = Array.isArray(errors)
                    ? errors
                          .map((error) => object(error)?.message)
                          .filter(
                              (message): message is string =>
                                  typeof message === 'string',
                          )
                          .join('; ')
                    : ''
                const msg =
                    errorMessages ||
                    r.err.trim() ||
                    `gh api graphql exited ${r.code}`
                throw new Error(msg)
            }
            return response?.data
        },
        async available() {
            try {
                // Exits 0 when the active host has a token, unlike `auth status`,
                // which fails if any other configured account is invalid.
                const r = await capture(['gh', 'auth', 'token'], undefined, {
                    timeoutMs: 30_000,
                })
                if (r.code === 0) return null
                return 'gh is not authenticated (run gh auth login)'
            } catch {
                return 'gh CLI not found on PATH (install from https://cli.github.com)'
            }
        },
    }
}

/** null when `gh` is usable, else the reason it is not (delegates to the Gh). */
export function ghAvailable(gh: Gh): Promise<string | null> {
    return gh.available()
}

/** `owner/repo` from an override or the origin remote of `dir`. */
export async function resolveRepo(
    dir: string,
    override?: string,
): Promise<string> {
    if (override) {
        if (!/^[\w.-]+\/[\w.-]+$/.test(override)) {
            throw new Error(`invalid repo "${override}", expected owner/repo`)
        }
        return override
    }
    let url = ''
    try {
        const r = await capture(
            ['git', '-C', dir, 'remote', 'get-url', 'origin'],
            undefined,
            { timeoutMs: 15_000 },
        )
        if (r.code !== 0) throw new Error(r.err.trim())
        url = r.out.trim()
    } catch (e) {
        throw new Error(
            `cannot resolve the repo: no origin remote in ${dir} (${(e as Error).message})`,
        )
    }
    const m =
        /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
            url,
        ) ?? /^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url)
    if (!m) {
        throw new Error(`origin remote "${url}" is not a github.com repository`)
    }
    return `${m[1]}/${m[2]}`
}

/**
 * True when GitHub refuses rulesets on `repo` because it is private on a plan
 * without them, so CODEOWNERS would be written but never enforced. Any other
 * outcome, including errors, is false: this only ever adds a note.
 */
export async function rulesetsPlanGated(
    gh: Gh,
    repo: string,
): Promise<boolean> {
    try {
        const r = await gh.rest('GET', `repos/${repo}/rulesets`)
        const message = object(r.body)?.message
        return (
            r.status === 403 &&
            typeof message === 'string' &&
            isUpgradeMessage(message)
        )
    } catch {
        return false
    }
}

/** `User`, `Organization`, or null when GitHub did not say (offline, no access). */
export async function ownerType(
    gh: Gh,
    login: string,
): Promise<'User' | 'Organization' | null> {
    try {
        const r = await gh.rest('GET', `users/${login}`)
        const type = object(r.body)?.type
        return r.status === 200 && (type === 'User' || type === 'Organization')
            ? type
            : null
    } catch {
        return null
    }
}

/** A `--owner` value CODEOWNERS accepts: `@user` or `@org/team`. */
export function isOwnerHandle(s: string): boolean {
    const parts = s.slice(1).split('/')
    return (
        s.startsWith('@') &&
        parts.length <= 2 &&
        parts.every((p) => /^[A-Za-z0-9][\w-]*$/.test(p))
    )
}

/**
 * The CODEOWNERS owner: `override`, or the repo's owner when it is a user (an
 * organization cannot be a code owner, only its users and teams). `why` is set
 * when there is none to use.
 */
export async function resolveCodeOwner(
    gh: Gh,
    override: string | undefined,
    repo: string | null,
): Promise<{ handle: string | null; why?: string; note?: string }> {
    if (override !== undefined) return { handle: override }
    if (!repo)
        return {
            handle: null,
            why: 'there is no repo to take the owner from',
        }
    const login = repo.split('/')[0] as string
    const type =
        (await ghAvailable(gh)) === null ? await ownerType(gh, login) : null
    if (type === 'Organization')
        return {
            handle: null,
            why: `${login} is an organization, which cannot be a code owner`,
        }
    if (type === null)
        return {
            handle: `@${login}`,
            note: `could not tell whether ${login} is a user; if it is an organization, pass --owner @${login}/team or @user for CODEOWNERS`,
        }
    return { handle: `@${login}` }
}
