/**
 * `voidflow plan|check|apply tokens` and `voidflow try tokens`: the scoped
 * Cloudflare deploy tokens in the `cloudflare` section of a repo's
 * voidflow.config.ts, shaped as in cloudflare/tokens.ts.
 *
 *   voidflow plan tokens                    # read-only
 *   voidflow check tokens                   # exit 1 on drift or a token due to rotate
 *   voidflow apply tokens                   # create/update/rotate, set the GitHub env secrets
 *   voidflow apply tokens --rotate          # ...and rotate every token now
 *   voidflow apply tokens --prune           # ...and delete the `retire` tokens
 *   voidflow plan tokens --groups           # live names of the permission group ids used
 *   voidflow try tokens prod -- bunx wrangler deploy
 *                                           # run a command with a throwaway token scoped like prod's
 *
 * Needs the admin token in the variable `cloudflare.adminTokenEnv` names
 * (default CF_TOKEN_ADMIN), with Account API Tokens Edit, Workers Scripts
 * Read (Worker tags; Workers Metadata Read-Only in the dashboard) and Zone
 * Read (zone ids) on the account. Without a read permission Cloudflare lists
 * nothing rather than refusing, so the errors for a missing Worker or zone
 * say so. D1 Read is optional: with it, a plan that finds a D1 binding with
 * no database_id also prints the id to pin. Keep it local; never put it in CI: voidflow refuses it when CI or
 * GITHUB_ACTIONS is set.
 *
 * Three tiers check the tokens with less than that:
 *   - pre-push: `voidflow check tokens --recorded` reads the expiry `apply`
 *     recorded and the secrets' dates through `gh`, with no Cloudflare
 *     credential and no Cloudflare call.
 *   - deploy: actions/cloudflare-deploy and cloudflare-preview verify their own
 *     token (no permission needed) and read the Worker before deploying.
 *   - scheduled: `voidflow check tokens` in CI with a read-only token in
 *     READ_TOKEN_VAR (Account API Tokens Read, Workers Scripts Read, Zone
 *     Read), which reconciles the record with the live expiries. That token
 *     only ever sends GETs, and voidflow refuses it outside CI.
 *
 * GitHub goes through the `gh` CLI, with admin on the repo: even a plan reads
 * the repo's wrangler config (for envs that don't spell out worker and zones)
 * and its repo-wide secret names. New token values are piped straight into
 * `gh secret set` and never printed.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
    ACCOUNT_VAR,
    type Action,
    ASTRO_SESSION,
    accountVarChange,
    type EnvConfig,
    EXPIRY_VAR,
    type ExpiryRecord,
    envAccount,
    expiresOn,
    expiryDrift,
    expiryStatus,
    fromWrangler,
    missingWorkerMessage,
    missingZoneMessage,
    nextExpiryRecord,
    type Policy,
    parseExpiryRecord,
    plan,
    policies,
    type RepoConfig,
    renderExpiryRecord,
    repoAccounts,
    resolveTarget,
    retireTargets,
    sameToken,
    secretStatus,
    type Token,
    tokenName,
    UNMERGED_WRANGLER_HINT,
    type UnpinnedD1,
    type UnpinnedKV,
    undeclaredSession,
    undeclaredSessionMessage,
    unpinnedD1,
    unpinnedD1Message,
    unpinnedKV,
    unpinnedKVMessage,
    WORKER_EDITOR,
    WORKERS_ROUTES_WRITE,
    WORKERS_SCRIPTS_WRITE,
    type WranglerTarget,
    wranglerWarnings,
} from '../../cloudflare/tokens.ts'
import {
    adminTokenVar,
    READ_TOKEN_VAR,
    toTokenRepos,
} from '../../config/index.ts'

export { READ_TOKEN_VAR }

import { capture, inherit } from '../lib/proc.ts'
import {
    parseWranglerConfig,
    patchWranglerConfig,
} from '../lib/wrangler-config.ts'
import { fnoxDecl, missingAdminMessage } from './admin-hint.ts'
import type { PresetCtx } from './context.ts'

/** What `voidflow try tokens` and `plan tokens --groups` ask for instead of a plan. */
export type TokensMode =
    | { kind: 'sync' }
    | { kind: 'groups' }
    | { kind: 'try'; env: string; cmd: string[] }
    /** No admin token: check the expiry `apply` recorded in EXPIRY_VAR. */
    | { kind: 'expiry' }

/**
 * Variables that could point a deploy CLI at some other credential, under the
 * names wrangler and cf read. Wrangler takes a global API key with its email
 * over CLOUDFLARE_API_TOKEN, so leaving one set would hide a missing grant.
 * The token does beat a cf profile and the old CF_API_TOKEN name; those go too,
 * so the result does not rest on either CLI's precedence.
 */
const OTHER_CREDENTIALS = [
    'CLOUDFLARE_API_KEY',
    'CF_API_KEY',
    'CLOUDFLARE_EMAIL',
    'CF_EMAIL',
    'CF_API_TOKEN',
    'CLOUDFLARE_AUTH_PROFILE',
]

/**
 * The environment for a --try command: `env` without CF_TOKEN_ADMIN, its
 * validated admin variable or any other Cloudflare credential, with the
 * throwaway token and its account.
 */
export function tryChildEnv(
    env: Record<string, string | undefined>,
    adminVar: string,
    value: string,
    account: string,
): Record<string, string | undefined> {
    const drop = new Set(['CF_TOKEN_ADMIN', adminVar, ...OTHER_CREDENTIALS])
    return {
        ...Object.fromEntries(
            Object.entries(env).filter(([name]) => !drop.has(name)),
        ),
        // The value is the throwaway --try token, created at run time and
        // deleted after the command; nothing is hard-coded here.
        // nosemgrep
        CLOUDFLARE_API_TOKEN: value,
        CLOUDFLARE_ACCOUNT_ID: account,
    }
}

/** A CI marker counts when set to anything but empty, `false` or `0`. */
const marker = (v: string | undefined) =>
    v !== undefined && v !== '' && v !== 'false' && v !== '0'

/** Whether this process runs in CI, by the variables CI runners set. */
export const inCI = (env: Record<string, string | undefined>): boolean =>
    marker(env.CI) || marker(env.GITHUB_ACTIONS)

export type AdminCredential =
    | { var: string; value: string; readOnly: boolean }
    | { error: string }
    | undefined

/**
 * The Cloudflare credential a run of `verb` may use: the admin token
 * (`adminVar`) only outside CI, the read-only one (READ_TOKEN_VAR) only in CI
 * and never to write. Undefined when neither is set; an error when the one set
 * is not allowed here.
 */
export function adminCredential(
    adminVar: string,
    env: Record<string, string | undefined>,
    verb: 'plan' | 'check' | 'apply',
): AdminCredential {
    const ci = inCI(env)
    const admin = env[adminVar]
    const read = env[READ_TOKEN_VAR]
    if (ci && admin)
        return {
            error: `${adminVar} is set in CI: the admin token can write tokens and stays on a human's machine; pass a read-only token as ${READ_TOKEN_VAR} for scheduled checks`,
        }
    if (!ci && read)
        return {
            error: `${READ_TOKEN_VAR} is set outside CI: the read-only token belongs only to the scheduled reconciliation workflow; locally, use ${adminVar} (or \`voidflow check tokens --recorded\`, which needs no Cloudflare token)`,
        }
    if (admin) return { var: adminVar, value: admin, readOnly: false }
    if (read) {
        if (verb === 'apply')
            return {
                error: `${READ_TOKEN_VAR} is read-only: apply runs locally with ${adminVar}`,
            }
        return { var: READ_TOKEN_VAR, value: read, readOnly: true }
    }
    return undefined
}

/**
 * Plan, check or apply the repo's tokens, list their permission groups, or
 * run a command with a throwaway one; returns the exit code (for a try, the
 * command's).
 */
export async function tokens(
    ctx: PresetCtx,
    mode: TokensMode = { kind: 'sync' },
): Promise<number> {
    const cf0 = ctx.cfg.cloudflare
    if (!cf0) {
        console.error(
            `${ctx.file}: no cloudflare section (see docs/config.md#cloudflare-tokens)`,
        )
        return 2
    }
    const REPOS: Record<string, RepoConfig> = toTokenRepos(ctx.cfg, ctx.repo)
    const adminVar = adminTokenVar(cf0)
    /** The checkout the config sits in, for comparing its wrangler files. */
    const localRoot = dirname(ctx.file)
    const apply = ctx.verb === 'apply'
    /** Envs whose wrangler config comes from the checkout, not the default branch. */
    const localEnvs = new Set(ctx.localWrangler)
    const known = new Set(
        Object.values(REPOS).flatMap((c) => c.envs.map((e) => e.env)),
    )
    for (const e of localEnvs) {
        if (!known.has(e)) {
            console.error(
                `--local-wrangler ${e}: no such env in the cloudflare section (${[...known].join(', ')})`,
            )
            return 2
        }
    }

    if (mode.kind === 'expiry') return recordedExpiry()

    const cred = adminCredential(adminVar, ctx.env, ctx.verb)
    if (cred === undefined) {
        const fnoxFile = join(localRoot, 'fnox.toml')
        console.error(
            missingAdminMessage({
                adminVar,
                args: process.argv.slice(2),
                ci: inCI(ctx.env),
                fnox: fnoxDecl(
                    existsSync(fnoxFile)
                        ? readFileSync(fnoxFile, 'utf8')
                        : undefined,
                    adminVar,
                ),
            }),
        )
        return 2
    }
    if ('error' in cred) {
        console.error(cred.error)
        return 2
    }
    // try mints a token, so it needs the admin token.
    if (cred.readOnly && mode.kind === 'try') {
        console.error(`try mints a token: it needs ${adminVar}`)
        return 2
    }
    const ADMIN = cred.value
    const credVar = cred.var
    const readOnly = cred.readOnly

    const API = 'https://api.cloudflare.com/client/v4'

    async function cfRaw<T>(
        method: string,
        path: string,
        body?: unknown,
    ): Promise<{
        result: T
        result_info?: { total_pages?: number; total_count?: number }
    }> {
        // The read-only token never writes, even where Cloudflare would let it.
        if (readOnly && method !== 'GET')
            throw new Error(
                `${method} ${path}: refused, ${credVar} is read-only (only apply writes, with ${adminVar})`,
            )
        const res = await fetch(`${API}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${ADMIN}`,
                'Content-Type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
        const json = (await res.json().catch(() => undefined)) as
            | {
                  success: boolean
                  errors?: Array<{ code: number; message: string }>
                  result: T
                  result_info?: { total_pages?: number; total_count?: number }
              }
            | undefined
        if (!json?.success) {
            const why = (json?.errors ?? []).map(
                (e) => `${e.code} ${e.message}`,
            )
            if (!json) why.push('response was not JSON')
            const hint =
                // Cloudflare answers 403 9109 "Invalid access token" for a
                // token that is expired, rolled, deleted, mistyped, or used
                // outside its IP filter. Account-owned admin tokens work:
                // Account API Tokens Edit is an account permission.
                res.status === 401 ||
                (json?.errors ?? []).some((e) => e.code === 9109)
                    ? ` (${credVar} is invalid: expired, rolled or deleted in the dashboard, mistyped, or its IP filter does not allow this address)`
                    : res.status === 403
                      ? readOnly
                          ? ` (${credVar} lacks permission for this call; it needs Account API Tokens Read, Workers Scripts Read and Zone Read, see docs/config.md)`
                          : ` (${credVar} lacks permission for this call; it needs account API token edit rights, see CONTRIBUTING.md)`
                      : ''
            throw new Error(
                `${method} ${path}: ${res.status} ${why.join('; ')}${hint}`,
            )
        }
        return json
    }

    async function cf<T>(
        method: string,
        path: string,
        body?: unknown,
    ): Promise<T> {
        return (await cfRaw<T>(method, path, body)).result
    }

    /**
     * Every page of a list endpoint, going by `result_info` (total_pages, else
     * total_count). Without either the endpoint is taken as unpaged: one that
     * ignores `page` would return its whole list on every page, forever.
     */
    async function cfAll<T>(path: string): Promise<T[]> {
        const out: T[] = []
        for (let page = 1; ; page++) {
            const sep = path.includes('?') ? '&' : '?'
            const { result, result_info } = await cfRaw<T[]>(
                'GET',
                `${path}${sep}per_page=50&page=${page}`,
            )
            out.push(...result)
            const info = result_info ?? {}
            const done =
                info.total_pages !== undefined
                    ? page >= info.total_pages
                    : info.total_count !== undefined
                      ? out.length >= info.total_count || result.length === 0
                      : true
            if (done) return out
        }
    }

    async function gh(args: string[], stdin?: string): Promise<string> {
        const { code, out, err } = await capture(['gh', ...args], stdin)
        if (code !== 0) throw new Error(`gh ${args.join(' ')}: ${err || out}`)
        return out
    }

    /**
     * The repo's EXPIRY_VAR as `gh` reads it: undefined when the variable is
     * not set, an Error when it holds something else.
     */
    async function readRecord(
        repo: string,
    ): Promise<ExpiryRecord | Error | undefined> {
        let text: string
        try {
            text = await gh(['variable', 'get', EXPIRY_VAR, '-R', repo])
        } catch (e) {
            if (/not found|HTTP 404/i.test((e as Error).message))
                return undefined
            throw e
        }
        return parseExpiryRecord(text.trim())
    }

    /**
     * The record as a check sees it: CI passes it in the environment (from the
     * `vars` context, which needs no permission, unlike reading variables
     * with GITHUB_TOKEN); otherwise `gh` reads it.
     */
    async function loadRecord(
        repo: string,
    ): Promise<ExpiryRecord | Error | undefined> {
        const passed = ctx.env[EXPIRY_VAR]
        return passed ? parseExpiryRecord(passed) : readRecord(repo)
    }

    /**
     * Each secret's name and update date at `args`'s scope; undefined when a
     * plan or check cannot list them (GITHUB_TOKEN never can), so it says it
     * could not tell instead of calling them missing. A missing environment
     * is an empty list.
     */
    async function listSecrets(
        args: string[],
    ): Promise<Map<string, string> | undefined> {
        let out: string
        try {
            out = await gh([
                'secret',
                'list',
                ...args,
                '--json',
                'name,updatedAt',
                '-q',
                '.[] | "\\(.name) \\(.updatedAt)"',
            ])
        } catch (e) {
            const msg = (e as Error).message
            if (/HTTP 404|Not Found/i.test(msg)) return new Map()
            if (!apply && /HTTP 403|not accessible|Forbidden/i.test(msg))
                return undefined
            throw e
        }
        return new Map(
            out
                .split('\n')
                .filter(Boolean)
                .map((l): [string, string] => {
                    const [name, at] = l.split(' ')
                    return [name, at]
                }),
        )
    }

    /** `gh` flags for where an env's secret and variable live. */
    function scope(repo: string, env: EnvConfig) {
        return env.secret === 'repo'
            ? ['-R', repo]
            : ['--env', env.env, '-R', repo]
    }

    function scopeLabel(repo: string, env: EnvConfig) {
        return env.secret === 'repo'
            ? `${repo} (repo-wide)`
            : `${repo} env ${env.env}`
    }

    /**
     * `check` without a Cloudflare token (the drift workflow, CI, and the
     * pre-push hook's `--recorded`): each env's token by the expiry `apply`
     * recorded, and, where `gh` can list them, each env's secret. Makes no
     * Cloudflare call.
     */
    async function recordedExpiry(): Promise<number> {
        const [repo] = Object.keys(REPOS)
        const cfg = REPOS[repo]
        const envs = cfg.envs.map((e) => e.env)
        // Same test as loadRecord: an empty value is not a record.
        const passed = Boolean(ctx.env[EXPIRY_VAR])
        const recorded = await loadRecord(repo)
        console.log(
            `\n== ${repo} (no Cloudflare token: checking the expiry recorded in the ${EXPIRY_VAR} repo variable)`,
        )
        const rotate = `run \`voidflow apply tokens\` with ${adminVar} (behind \`fnox proxy run --\` when fnox holds it)`
        if (recorded instanceof Error) {
            console.log(`! ${recorded.message}; ${rotate} to record it again`)
            return ctx.verb === 'check' ? 1 : 0
        }
        let due = 0
        for (const s of expiryStatus(envs, recorded ?? {}, new Date())) {
            if (s.kind === 'ok') {
                console.log(`  ok ${s.env}, expires ${s.expires}`)
                continue
            }
            due++
            if (s.kind === 'missing') {
                console.log(
                    `! ${s.env}: no expiry recorded (apply records it, and rotates the token only if it is due)`,
                )
            } else {
                const when =
                    s.left < 0 ? 'expired' : `expires in ${Math.floor(s.left)}d`
                console.log(`@ ${s.env}: ${when} (${s.expires}), rotate it`)
            }
        }
        // CI passes the record and cannot list secrets; locally gh can.
        if (!passed) {
            for (const env of cfg.envs) {
                const secrets = await listSecrets(scope(repo, env))
                if (secrets === undefined) {
                    console.log(
                        `  ? ${env.env}: cannot list secrets in ${scopeLabel(repo, env)} with this gh login`,
                    )
                    continue
                }
                const s = secretStatus(
                    recorded?.[env.env],
                    secrets.get('CLOUDFLARE_API_TOKEN'),
                )
                if (s === 'ok') continue
                due++
                console.log(
                    s === 'missing'
                        ? `! ${env.env}: no CLOUDFLARE_API_TOKEN secret in ${scopeLabel(repo, env)}`
                        : `! ${env.env}: the CLOUDFLARE_API_TOKEN secret changed after the recorded token was minted, so ${EXPIRY_VAR} is likely stale (an apply that stopped before recording?)`,
                )
            }
        }
        console.log(
            `\n${due === 0 ? 'recorded expiries ok; the live tokens were not checked' : `${due} token(s) to rotate or record: ${rotate}`}`,
        )
        return ctx.verb === 'check' && due > 0 ? 1 : 0
    }

    // ---- --groups ---------------------------------------------------------------

    if (mode.kind === 'groups') {
        const accounts = [
            ...new Set(Object.values(REPOS).flatMap(repoAccounts)),
        ]
        const used = new Map<string, string[]>()
        const note = (id: string, where: string) =>
            used.set(id, [...(used.get(id) ?? []), where])
        for (const id of WORKER_EDITOR) note(id, 'WORKER_EDITOR')
        note(WORKERS_ROUTES_WRITE, 'WORKERS_ROUTES_WRITE')
        note(WORKERS_SCRIPTS_WRITE, 'WORKERS_SCRIPTS_WRITE')
        for (const acct of accounts) {
            const live = await cf<
                Array<{ id: string; name: string; scopes?: string[] }>
            >('GET', `/accounts/${acct}/tokens/permission_groups`)
            const byId = new Map(live.map((g) => [g.id, g]))
            console.log(`== account ${acct}`)
            for (const [id, where] of used) {
                const g = byId.get(id)
                const desc = g
                    ? `${g.name}  [${(g.scopes ?? []).join(',')}]`
                    : 'NOT FOUND'
                console.log(`  ${id}  ${desc}  (${where.join(', ')})`)
            }
        }
        return 0
    }

    // ---- plan / apply -----------------------------------------------------------

    const repos = Object.keys(REPOS)

    const now = new Date()
    let pending = 0
    let failed = 0

    /** Per-account lists every env in that account shares, fetched once. */
    const memo = <T>(load: (key: string) => Promise<T>) => {
        const seen = new Map<string, Promise<T>>()
        return (key: string) => {
            if (!seen.has(key)) seen.set(key, load(key))
            return seen.get(key) as Promise<T>
        }
    }
    const scriptsIn = memo((acct) =>
        cfAll<{ id: string; tag: string }>(`/accounts/${acct}/workers/scripts`),
    )
    const zonesIn = memo((acct) =>
        cfAll<{ id: string; name: string }>(`/zones?account.id=${acct}`),
    )
    /** The account's D1 databases; an Error when the list call fails. */
    const d1In = memo((acct) =>
        cfAll<{ uuid: string; name: string }>(
            `/accounts/${acct}/d1/database`,
        ).catch((e: Error) => e),
    )
    /**
     * A repo's wrangler config, parsed: on its default branch, or in this
     * checkout for a --local-wrangler env. Key: repo:path:remote|local.
     */
    const wranglerAt = memo(async (key) => {
        const [repo, path, where] = key.split(':')
        if (where === 'local') {
            const parsed = localWrangler(path)
            if (parsed === undefined)
                throw new Error(
                    `${path} is not in this checkout (--local-wrangler reads it from ${localRoot})`,
                )
            return parsed
        }
        let text: string
        try {
            text = await gh([
                'api',
                `repos/${repo}/contents/${path}`,
                '-H',
                'Accept: application/vnd.github.raw',
            ])
        } catch (e) {
            const local = localRoot && join(localRoot, path)
            if (
                local &&
                existsSync(local) &&
                /HTTP 404|Not Found/i.test((e as Error).message)
            ) {
                throw new Error(
                    `${path} is not on ${repo}'s default branch, only in this checkout; the plan reads the default branch's. ${UNMERGED_WRANGLER_HINT}`,
                )
            }
            throw e
        }
        return parseWranglerConfig(path, text)
    })
    /** The same file in this checkout; undefined if absent. */
    function localWrangler(path: string): unknown {
        const file = localRoot && join(localRoot, path)
        if (!file || !existsSync(file)) return undefined
        return parseWranglerConfig(path, readFileSync(file, 'utf8'))
    }

    /**
     * The env's Worker and zones, the ids its policies reference them by, and
     * where the Worker and zones came from.
     */
    async function lookups(repo: string, acct: string, env: EnvConfig) {
        const zones = await zonesIn(acct)
        const zoneNames = zones.map((z) => z.name)
        const file = env.wrangler ?? 'wrangler.jsonc'
        const fromLocal = localEnvs.has(env.env)
        const wrangler =
            env.worker && env.zones
                ? undefined
                : await wranglerAt(
                      `${repo}:${file}:${fromLocal ? 'local' : 'remote'}`,
                  )
        let t: ReturnType<typeof resolveTarget>
        try {
            t = resolveTarget(env, wrangler, zoneNames)
        } catch (e) {
            // An env block only in this checkout: say so, rather than the bare error.
            if (
                wrangler !== undefined &&
                /has no env\./.test((e as Error).message)
            ) {
                let inLocal = false
                try {
                    const lp = localWrangler(file)
                    if (lp !== undefined) {
                        fromWrangler(lp, env.env, env.wranglerEnv)
                        inLocal = true
                    }
                } catch {}
                if (inLocal)
                    throw new Error(
                        `${env.env}: ${(e as Error).message} on ${file}'s default branch, but the local ${file} has it; the plan reads the default branch's. ${UNMERGED_WRANGLER_HINT}`,
                    )
            }
            throw e
        }
        // null: an explicit worker with no wrangler env named, so unknown
        let block: string | null | undefined =
            wrangler === undefined && env.wranglerEnv === undefined
                ? null
                : env.wranglerEnv
        let source = 'worker and zones from the config'
        let unpinned: UnpinnedD1[] = []
        let unpinnedKv: UnpinnedKV[] = []
        let noSession = false
        if (wrangler !== undefined) {
            unpinned = unpinnedD1(wrangler, env.env, env.wranglerEnv)
            unpinnedKv = unpinnedKV(wrangler, env.env, env.wranglerEnv)
            noSession =
                undeclaredSession(wrangler, env.env, env.wranglerEnv) !==
                undefined
            source = fromLocal
                ? `${file} in this checkout, not the default branch`
                : `${file} on the default branch`
            const used = fromWrangler(wrangler, env.env, env.wranglerEnv)
            block = used.block
            let local: WranglerTarget | Error | undefined
            // With --local-wrangler the plan already reads the local copy.
            if (!fromLocal) {
                try {
                    const parsed = localWrangler(file)
                    if (parsed !== undefined)
                        local = fromWrangler(parsed, env.env, env.wranglerEnv)
                } catch (e) {
                    local = e as Error
                }
            }
            for (const w of wranglerWarnings({
                env: env.env,
                account: acct,
                file,
                used,
                local,
            }))
                console.log(`  ! ${w}`)
        }
        const scripts = await scriptsIn(acct)
        const script = scripts.find((s) => s.id === t.worker)
        if (!script) {
            // Per-Worker grants apply only to Workers that exist; creating one
            // needs product-level Workers Admin, which no deploy token gets.
            throw new Error(
                missingWorkerMessage(t.worker, acct, scripts.length, block),
            )
        }
        const zoneIds: Record<string, string> = {}
        for (const name of t.zones) {
            const zone = zones.find((z) => z.name === name)
            if (!zone)
                throw new Error(missingZoneMessage(name, acct, zoneNames))
            zoneIds[name] = zone.id
        }
        return {
            target: t,
            ids: { scriptTag: script.tag, zoneIds },
            source,
            unpinned,
            unpinnedKv,
            noSession,
            file,
        }
    }

    /** This checkout's copy of `file`, when `apply` can write ids into it. */
    function writableConfig(env: EnvConfig, file: string) {
        const path = localRoot && join(localRoot, file)
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- the repo's own wrangler config
        if (!path || file.endsWith('.toml') || !existsSync(path)) {
            console.log(
                `  ${env.env}: not writing ${file} (TOML, or not in this checkout); pin the ids above by hand`,
            )
            return undefined
        }
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const text = readFileSync(path, 'utf8')
        return { path, text, config: parseWranglerConfig(path, text) }
    }

    /** Write `edits` into the checkout's config, for a commit. */
    function writePins(
        env: EnvConfig,
        file: string,
        local: { path: string; text: string },
        edits: Parameters<typeof patchWranglerConfig>[1],
        what: string,
    ) {
        if (edits.length === 0) return
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        writeFileSync(local.path, patchWranglerConfig(local.text, edits))
        console.log(
            `  ${env.env}: wrote ${edits.length} ${what}(s) to ${file} in this checkout; commit and merge it (the plan reads the default branch's)`,
        )
    }

    /**
     * Report the env's D1 bindings with no database_id, with the id to pin
     * when the account lists it. Each one is a pending change (the deploy
     * would fail); `apply` writes the ids it found into this
     * checkout's wrangler config (JSONC only) for a commit, the way wrangler
     * offers to write back the ids it provisions.
     */
    async function checkUnpinnedD1(
        acct: string,
        env: EnvConfig,
        file: string,
        unpinned: UnpinnedD1[],
    ) {
        if (unpinned.length === 0) return
        const dbs = await d1In(acct)
        const found: Array<{ u: UnpinnedD1; id: string }> = []
        for (const u of unpinned) {
            const id =
                dbs instanceof Error
                    ? dbs
                    : u.name === undefined
                      ? undefined
                      : dbs.find((d) => d.name === u.name)?.uuid
            console.log(`  ! ${unpinnedD1Message(env, file, u, id)}`)
            if (typeof id === 'string') found.push({ u, id })
            pending++
        }
        if (!apply || found.length === 0) return
        const local = writableConfig(env, file)
        if (!local) return
        // Match by binding in the same list: the checkout's indexes may differ.
        const here = unpinnedD1(local.config, env.env, env.wranglerEnv)
        const list = (p: Array<string | number>) =>
            JSON.stringify(p.slice(0, -1))
        const pins = found.flatMap(({ u, id }) => {
            const l = here.find(
                (h) => h.binding === u.binding && list(h.path) === list(u.path),
            )
            return l ? [{ path: [...l.path, 'database_id'], value: id }] : []
        })
        writePins(env, file, local, pins, 'database_id')
    }

    /**
     * Report the env's KV bindings with no id. One the live Worker already
     * binds is inherited by the next deploy, so it is a note with the id to
     * pin; any other would fail the deploy and is a pending change. A live
     * SESSION the config does not declare (Astro adds it at build time) is a
     * note too. `apply` writes the live ids into this checkout's config, which
     * wrangler never does for a binding it inherits or does not find there.
     */
    async function checkUnpinnedKV(
        acct: string,
        env: EnvConfig,
        file: string,
        worker: string,
        unpinned: UnpinnedKV[],
        noSession: boolean,
    ) {
        if (unpinned.length === 0 && !noSession) return
        type Live = {
            bindings?: Array<{
                type: string
                name: string
                namespace_id?: string
            }>
        }
        let live: Live
        try {
            live = await cf<Live>(
                'GET',
                `/accounts/${acct}/workers/scripts/${worker}/settings`,
            )
        } catch (e) {
            // The SESSION note alone is not worth failing a plan over.
            if (unpinned.length === 0) return
            throw e
        }
        const liveId = (name: string) =>
            live.bindings?.find(
                (b) => b.type === 'kv_namespace' && b.name === name,
            )?.namespace_id
        const found = new Map<string, string>()
        for (const u of unpinned) {
            const id = u.preview ? undefined : liveId(u.binding)
            console.log(
                `  ${id === undefined ? '!' : '~'} ${unpinnedKVMessage(env, file, u, id)}`,
            )
            if (id === undefined) pending++
            else found.set(u.binding, id)
        }
        const session = noSession ? liveId(ASTRO_SESSION) : undefined
        if (session !== undefined)
            console.log(`  ~ ${undeclaredSessionMessage(env, file, session)}`)
        if (!apply || (found.size === 0 && session === undefined)) return
        const local = writableConfig(env, file)
        if (!local) return
        const edits: Parameters<typeof patchWranglerConfig>[1] = unpinnedKV(
            local.config,
            env.env,
            env.wranglerEnv,
        ).flatMap((u) => {
            const id = u.preview ? undefined : found.get(u.binding)
            return id === undefined
                ? []
                : [{ path: [...u.path, 'id'], value: id }]
        })
        const list = undeclaredSession(local.config, env.env, env.wranglerEnv)
        if (session !== undefined && list)
            edits.push({
                path: [...list, -1],
                value: { binding: ASTRO_SESSION, id: session },
            })
        writePins(env, file, local, edits, 'KV id')
    }

    async function setSecret(repo: string, env: EnvConfig, value: string) {
        await gh(
            ['secret', 'set', 'CLOUDFLARE_API_TOKEN', ...scope(repo, env)],
            value,
        )
    }

    /** Mirror the config's fallback into the variable the deploy action reads. */
    async function syncFallbackVar(repo: string, env: EnvConfig) {
        if (env.fallback) {
            const body = `${env.fallback.reason} (since ${env.fallback.since})`
            await gh([
                'variable',
                'set',
                'CF_TOKEN_FALLBACK',
                ...scope(repo, env),
                '--body',
                body,
            ])
        } else {
            // Not set is the normal case: nothing to delete.
            await gh([
                'variable',
                'delete',
                'CF_TOKEN_FALLBACK',
                ...scope(repo, env),
            ]).catch(() => {})
        }
    }

    /**
     * Whether the env's secret exists in GitHub. A missing environment counts
     * as missing (the apply creates it); any other gh failure throws.
     */
    async function secretExists(repo: string, env: EnvConfig) {
        const secrets = await listSecrets(scope(repo, env))
        // Unknown (a check whose gh token cannot list secrets): not reported
        // as missing, which would ask for a rotation nobody needs.
        if (secrets === undefined) {
            console.log(
                `  ? ${env.env}: cannot list secrets in ${scopeLabel(repo, env)}; secret not checked`,
            )
            return true
        }
        return secrets.has('CLOUDFLARE_API_TOKEN')
    }

    /**
     * Mint a token and put its value in the env's secret. If the secret can't be
     * set, delete the new token again, so a token with this name only outlives
     * the call once GitHub holds it.
     */
    async function createAndSet(
        repo: string,
        acct: string,
        env: EnvConfig,
        name: string,
        want: Policy[],
    ) {
        const t = await cf<Token & { value: string }>(
            'POST',
            `/accounts/${acct}/tokens`,
            { name, policies: want, expires_on: expiresOn(now) },
        )
        try {
            await setSecret(repo, env, t.value)
        } catch (e) {
            await cf('DELETE', `/accounts/${acct}/tokens/${t.id}`).catch(
                (d: Error) =>
                    console.error(
                        `  x could not delete ${t.id} after the failed secret write; the next run rotates it away: ${d.message}`,
                    ),
            )
            throw e
        }
        return t
    }

    async function act(
        repo: string,
        acct: string,
        env: EnvConfig,
        name: string,
        want: Policy[],
        a: Action,
    ): Promise<string | undefined> {
        const label = `${env.env} "${name}"`
        if (a.kind === 'ok') {
            const used = a.token.last_used_on ?? 'never'
            console.log(
                `  ok ${label}, expires ${a.token.expires_on}, last used ${used}`,
            )
            return a.token.expires_on ?? undefined
        }
        pending++
        const sign = { create: '+', update: '~', rotate: '@' }[a.kind]
        console.log(`${sign} ${a.kind} ${label}: ${a.reason}`)
        if (!apply)
            return a.kind === 'update'
                ? (a.token.expires_on ?? undefined)
                : undefined
        const path = `/accounts/${acct}/tokens`
        switch (a.kind) {
            case 'create': {
                const t = await createAndSet(repo, acct, env, name, want)
                console.log(
                    `  created ${t.id}, secret set in ${scopeLabel(repo, env)}`,
                )
                return t.expires_on ?? expiresOn(now)
            }
            case 'update':
                await cf('PUT', `${path}/${a.token.id}`, {
                    name,
                    policies: want,
                    expires_on: a.token.expires_on,
                    status: 'active',
                })
                console.log('  updated (value unchanged)')
                return a.token.expires_on ?? undefined
            case 'rotate': {
                // New token, then the secret, then delete the old ones, so a
                // deploy in between still has a working token. A stop before the
                // deletes leaves duplicates, which the next plan rotates away.
                const t = await createAndSet(repo, acct, env, name, want)
                for (const old of a.tokens)
                    await cf('DELETE', `${path}/${old.id}`)
                const ids = a.tokens.map((o) => o.id).join(', ')
                console.log(`  rotated ${ids} to ${t.id}, secret set`)
                return t.expires_on ?? expiresOn(now)
            }
        }
    }

    async function run(
        repo: string,
        cfg: RepoConfig,
        env: EnvConfig,
        tokens: Map<string, Token[]>,
    ) {
        const acct = envAccount(cfg, env)
        const name = tokenName(repo, env.env)
        const { target, ids, source, unpinned, unpinnedKv, noSession, file } =
            await lookups(repo, acct, env)
        const want = policies(cfg, env, ids, target.zones)
        const zones = target.zones.length ? target.zones.join(', ') : 'no zones'
        console.log(
            `  ${env.env}: Worker ${target.worker}, ${zones}, secret in ${scopeLabel(repo, env)} (${source})`,
        )
        // The list endpoint omits policies; fetch each match in full.
        const have = await Promise.all(
            (tokens.get(acct) ?? [])
                // An older config may have spelled owner/name with
                // different casing. Treat it as this token, then update it
                // to the canonical lowercase name instead of minting another.
                // Only the repo part is case-folded: env names stay exact.
                .filter((t) => sameToken(t.name, name))
                .map((t) =>
                    cf<Token>('GET', `/accounts/${acct}/tokens/${t.id}`),
                ),
        )
        await checkUnpinnedD1(acct, env, file, unpinned)
        await checkUnpinnedKV(
            acct,
            env,
            file,
            target.worker,
            unpinnedKv,
            noSession,
        )
        if (env.fallback) {
            console.log(
                `  ! ${env.env}: FALLBACK account-wide Workers Scripts Write: ${env.fallback.reason} (since ${env.fallback.since})`,
            )
        }
        const secretMissing = !(await secretExists(repo, env))
        if (secretMissing) {
            console.log(
                `  ! ${env.env}: no CLOUDFLARE_API_TOKEN secret in ${scopeLabel(repo, env)}`,
            )
        }
        let expires: string | undefined
        for (const a of plan(want, have, now, {
            rotate: ctx.rotate,
            secretMissing,
            name,
        })) {
            expires = await act(repo, acct, env, name, want, a)
        }
        if (apply) await syncFallbackVar(repo, env)
        return expires
    }

    /**
     * Keep EXPIRY_VAR in step with the expiries this run knows (`known`): a
     * pending change under plan or check, written under apply.
     */
    async function syncExpiryRecord(
        repo: string,
        cfg: RepoConfig,
        known: Map<string, string>,
    ) {
        // apply writes what gh reads; a check reconciles what CI passed.
        const read = apply ? await readRecord(repo) : await loadRecord(repo)
        const recorded = read instanceof Error || !read ? {} : read
        for (const d of expiryDrift(recorded, known)) {
            console.log(
                `  ! ${d.env}: ${EXPIRY_VAR} records ${d.recorded ?? 'nothing'}, the live token expires ${d.live}`,
            )
        }
        const next = nextExpiryRecord(
            cfg.envs.map((e) => e.env),
            recorded,
            known,
        )
        const text = renderExpiryRecord(next)
        if (text === renderExpiryRecord(recorded) && !(read instanceof Error))
            return
        pending++
        const why =
            read instanceof Error
                ? read.message
                : read === undefined
                  ? 'not set'
                  : 'out of date'
        console.log(
            `~ record token expiry in the ${EXPIRY_VAR} variable (${why}), for checks without a Cloudflare token`,
        )
        if (!apply) return
        await gh(['variable', 'set', EXPIRY_VAR, '-R', repo, '--body', text])
        console.log('  recorded')
    }

    /**
     * Keep ACCOUNT_VAR (repo-wide) at prod's account. The deploy job in
     * the site caller reads it, and skips until it is set: a job-level `if`
     * cannot see environment variables, so it lives on the repo.
     */
    async function syncAccountVar(repo: string, account: string) {
        let have: string | undefined
        // CI passes it from the vars context: GITHUB_TOKEN cannot read
        // variables. Only in CI, where a developer's shell value for wrangler
        // cannot stand in for the repo's.
        if (!apply && inCI(ctx.env) && ctx.env[ACCOUNT_VAR] !== undefined) {
            have = ctx.env[ACCOUNT_VAR]
        } else {
            try {
                have = (
                    await gh(['variable', 'get', ACCOUNT_VAR, '-R', repo])
                ).trim()
            } catch (e) {
                if (!/not found|HTTP 404/i.test((e as Error).message)) throw e
            }
        }
        const why = accountVarChange(have, account)
        if (why === null) return
        pending++
        console.log(
            `~ set the ${ACCOUNT_VAR} variable to ${account} (${why}), for the deploy job`,
        )
        if (!apply) return
        await gh([
            'variable',
            'set',
            ACCOUNT_VAR,
            '-R',
            repo,
            '--body',
            account,
        ])
        console.log('  set')
    }

    // ---- --try ------------------------------------------------------------------

    /**
     * Run a command (a deploy, say) with a throwaway token that has exactly the
     * env's policies, to prove they are enough before CI depends on them. The
     * real token's value only exists in GitHub, so a local deploy can't use it,
     * and a shell holding a wider token would hide a missing grant. The child gets
     * the throwaway token as CLOUDFLARE_API_TOKEN, with every other Cloudflare
     * credential removed (the admin token, a global API key, a cf profile),
     * runs in the current directory, and the token is deleted after (it
     * expires within the hour regardless).
     */
    async function tryEnv(envName: string, cmd: string[]): Promise<number> {
        if (cmd.length === 0) {
            console.error('try needs a command after --')
            return 2
        }
        const [repo] = repos
        const cfg = REPOS[repo]
        const env = cfg.envs.find((e) => e.env === envName)
        if (!env) {
            console.error(
                `no env ${envName} in the cloudflare section (envs: ${cfg.envs.map((e) => e.env).join(', ')})`,
            )
            return 2
        }
        const acct = envAccount(cfg, env)
        const { target, ids } = await lookups(repo, acct, env)
        const expires = new Date(now.getTime() + 3_600_000)
        const t = await cf<Token & { value: string }>(
            'POST',
            `/accounts/${acct}/tokens`,
            {
                name: `${tokenName(repo, env.env)}:try`,
                policies: policies(cfg, env, ids, target.zones),
                expires_on: `${expires.toISOString().slice(0, 19)}Z`,
            },
        )
        const zones = target.zones.length ? target.zones.join(', ') : 'no zones'
        console.log(
            `try ${t.id}: Worker ${target.worker}, ${zones}, until ${expires.toISOString()}`,
        )
        let code = 1
        try {
            code = await inherit(cmd, {
                cwd: process.cwd(),
                env: tryChildEnv(ctx.env, adminVar, t.value, acct),
            })
        } finally {
            await cf('DELETE', `/accounts/${acct}/tokens/${t.id}`)
            console.log(`try ${t.id} deleted; the command exited ${code}`)
        }
        return code
    }

    if (mode.kind === 'try') return tryEnv(mode.env, mode.cmd)

    for (const repo of repos) {
        const cfg = REPOS[repo]
        console.log(`\n== ${repo}`)
        const tokens = new Map<string, Token[]>()
        try {
            for (const acct of repoAccounts(cfg)) {
                tokens.set(acct, await cfAll<Token>(`/accounts/${acct}/tokens`))
            }
        } catch (e) {
            failed++
            console.error(`  x listing tokens: ${(e as Error).message}`)
            continue
        }
        let envsOk = true
        let prodOk = false
        const known = new Map<string, string>()
        for (const env of cfg.envs) {
            try {
                const expires = await run(repo, cfg, env, tokens)
                if (expires) known.set(env.env, expires)
                if (env.env === 'prod') prodOk = true
            } catch (e) {
                envsOk = false
                failed++
                console.error(`  x ${env.env}: ${(e as Error).message}`)
            }
        }
        try {
            await syncExpiryRecord(repo, cfg, known)
        } catch (e) {
            failed++
            console.error(`  x ${EXPIRY_VAR}: ${(e as Error).message}`)
        }
        // The deploy job deploys prod, so the variable that enables it follows
        // prod's account, and only once prod's secret is in place.
        const prod = cfg.envs.find((e) => e.env === 'prod')
        try {
            if (prod && prodOk)
                await syncAccountVar(repo, envAccount(cfg, prod))
        } catch (e) {
            failed++
            console.error(`  x ${ACCOUNT_VAR}: ${(e as Error).message}`)
        }
        // Retire old tokens (and a shadowed repo secret) only once every env, in
        // every account, has its replacement.
        const note = !ctx.prune
            ? ' (needs --prune)'
            : envsOk
              ? ''
              : ' (skipped: an env failed above)'
        const prune = apply && ctx.prune && envsOk
        const old = retireTargets(cfg).flatMap(({ account, name }) =>
            (tokens.get(account) ?? [])
                .filter((t) => t.name === name)
                .map((t) => ({ account, t })),
        )
        for (const { account, t } of old) {
            pending++
            console.log(`- retire "${t.name}" (${t.id})${note}`)
            if (prune) {
                await cf('DELETE', `/accounts/${account}/tokens/${t.id}`)
                console.log('  deleted')
            }
        }
        // With every env's secret in an environment, a repo-wide one is a
        // pre-voidflow leftover: environment jobs never read it, and any job
        // without an environment that still does is deploying with an old token.
        if (!cfg.envs.some((e) => e.secret === 'repo')) {
            const repoSecrets = await listSecrets(['-R', repo])
            if (repoSecrets?.has('CLOUDFLARE_API_TOKEN')) {
                pending++
                console.log(
                    `- repo-wide secret CLOUDFLARE_API_TOKEN: every env's is in an environment; jobs without one still read this${note}`,
                )
                if (prune) {
                    await gh([
                        'secret',
                        'delete',
                        'CLOUDFLARE_API_TOKEN',
                        '-R',
                        repo,
                    ])
                    console.log('  deleted')
                }
            }
        }
    }

    const summary =
        pending === 0
            ? 'in sync'
            : `${pending} change(s) ${apply ? 'applied' : `pending (${ctx.applyHint})`}`
    console.log(`\n${summary}${failed ? `, ${failed} env(s) failed` : ''}`)
    // A read that failed is "could not tell" (2) when planning or checking,
    // so it never reads as drift; a failed write is 1.
    if (failed > 0) return apply ? 1 : 2
    return ctx.verb === 'check' && pending > 0 ? 1 : 0
}
