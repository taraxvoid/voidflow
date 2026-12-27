/**
 * Scoped Cloudflare deploy tokens: the config shape and the plan logic. A
 * repo lists its account and envs in the `cloudflare` section of its
 * voidflow.config.ts.
 *
 * `scripts/presets/tokens.ts` diffs that config against the account's API
 * tokens and (with apply) creates, updates or rotates them, writing each new value to
 * the repo's `CLOUDFLARE_API_TOKEN` secret (per GitHub environment by default,
 * or repo-wide). Tokens it did not create are left alone unless a repo lists
 * them under `retire` (deleted only with --prune).
 *
 * The Worker and its zones come from the repo's own wrangler config unless an
 * env spells them out, so a route added there shows up as drift here.
 *
 * Each token is owned by its env's account (envs can live in different
 * accounts) and scoped to one Worker (Workers Editor on that
 * Worker), plus Workers Routes Write on the zones of its routes. No token gets
 * D1: Cloudflare scopes D1 Write to the whole account, so a Worker pins its
 * databases' ids and migrates through its binding (see `unpinnedD1`). Custom Domains do not support per-Worker roles yet; when a deploy proves the
 * zone grant is not enough, record a `fallback` and the token also gets
 * account-wide Workers Scripts Write. Every plan and every deploy says so.
 */

export type Fallback = {
    /** Why the narrow token was not enough, e.g. 'custom-domain'. */
    reason: string
    /** ISO date the fallback was recorded. */
    since: string
}

export type EnvConfig = {
    /**
     * Names the token, and is the GitHub environment that holds its secret
     * (unless `secret` is 'repo').
     */
    env: string
    /**
     * Where the secret goes: 'env' (default) is an environment secret, read
     * only by jobs with `environment: <env>`, so branch policies on that
     * environment gate it; 'repo' is a repository secret every job can read,
     * for repos that deploy without environments. One env per repo at most.
     */
    secret?: 'env' | 'repo'
    /**
     * Why `secret` is 'repo', when that is on purpose. Without it
     * `voidflow check` reports the repository secret, and each pull request
     * job that reads it.
     */
    secretReason?: string
    /** Worker script name. Default: from the wrangler config. */
    worker?: string
    /**
     * Zones to grant Workers Routes Write on, by name. Default: the zones of
     * the wrangler config's routes; `[]` for none (e.g. a Worker Preview
     * token, which deploys no routes).
     */
    zones?: string[]
    /**
     * Wrangler config path in the repo, read from its default branch (a plan
     * inside a checkout warns when the local file resolves differently, and
     * `--local-wrangler <env>` reads the checkout's instead).
     * Default: wrangler.jsonc.
     */
    wrangler?: string
    /**
     * Wrangler `env.<name>` block to read. Default: the block named like
     * `env` if the config has one, else the top level.
     */
    wranglerEnv?: string
    /** Account the Worker and token live in, when not the repo's `account`. */
    account?: string
    fallback?: Fallback
}

/** What an env's token is scoped to, once resolved. */
export type Target = { worker: string; zones: string[] }

/** An old token to retire; a bare name means the repo's `account`. */
export type Retire = string | { account: string; name: string }

export type RepoConfig = {
    /** Default account for the repo's envs and `retire` names. */
    account: string
    envs: EnvConfig[]
    /** Pre-voidflow token names to delete with --prune once cut over. */
    retire: Retire[]
}

export type Resources = Record<string, string | Record<string, string>>

export type Policy = {
    effect: 'allow'
    permission_groups: Array<{ id: string; name?: string }>
    resources: Resources
}

/** A token as the account tokens API returns it (the fields we read). */
export type Token = {
    id: string
    name: string
    status?: string
    policies: Array<Policy & { id?: string }>
    expires_on?: string | null
    last_used_on?: string | null
}

export const TAG = 'voidflow'
/** Token lifetime; `apply` rotates and `--check` fails inside RENEW_DAYS. */
export const TTL_DAYS = 90
export const RENEW_DAYS = 14

// Permission group ids. Names are cosmetic and can change; ids are stable.
// `voidflow plan tokens --groups` prints the live names next to these.
//
// WORKER_EDITOR is the set the dashboard produced for "Specified Workers >
// Editor" (2026-10, twice). It mixes the new Workers role groups with legacy
// ones (KV, R2, Scripts, Account Settings).
export const WORKER_EDITOR = [
    'cb142f7fbc3540f0bade0cbe75f606dc',
    'bdbcd690c763475a985e8641dddc09f7',
    '82c075da3f4647a2a03becd0fe240f8a',
    '2e095cf436e2455fa62c9a9c2e18c478',
    '8d28297797f24fb8a0c332fe0866ec89',
    'bf7481a1826f439697cb59a20b22293e',
    '05880cd1bdc24d8bae0be2136972816b',
    'f7f0eda5697f475c90846e879bab8666',
    'e086da7e2179491d91ee5f35b3ca210a',
    'c1fde68c7bcc44588cbb6ddbc16d6480',
]
/** Zone > Workers Routes > Write: add or keep routes and custom domains. */
export const WORKERS_ROUTES_WRITE = '28f4b596e7d643029c524985477ae49a'
/** Legacy account-wide Workers Scripts Write, used only for a fallback. */
export const WORKERS_SCRIPTS_WRITE = 'e086da7e2179491d91ee5f35b3ca210a'

export const tokenName = (repo: string, env: string) =>
    `${TAG}:${repo.toLowerCase()}:${env}`

/**
 * Whether two token names are the same token: the tag and repo compare
 * case-insensitively (a former config may have cased the repo differently),
 * the env after the last colon compares exactly.
 */
export function sameToken(a: string, b: string): boolean {
    const split = (n: string) => {
        const i = n.lastIndexOf(':')
        return [n.slice(0, i).toLowerCase(), n.slice(i + 1)]
    }
    const [ar, ae] = split(a)
    const [br, be] = split(b)
    return ar === br && ae === be
}

/** The account an env's Worker and token live in. */
export const envAccount = (cfg: RepoConfig, env: EnvConfig) =>
    env.account ?? cfg.account

/** `retire` entries with their accounts filled in. */
export const retireTargets = (cfg: RepoConfig) =>
    cfg.retire.map((r) =>
        typeof r === 'string' ? { account: cfg.account, name: r } : r,
    )

/** Every account a repo's envs and `retire` entries touch. */
export const repoAccounts = (cfg: RepoConfig) => [
    ...new Set([
        ...cfg.envs.map((e) => envAccount(cfg, e)),
        ...retireTargets(cfg).map((r) => r.account),
    ]),
]

// ---- wrangler config --------------------------------------------------------

type Route = string | { pattern: string; zone_name?: string }

/** What an env deploys, as read from its wrangler config. */
export type WranglerTarget = {
    worker: string
    hosts: string[]
    zones: string[]
    /** The `env.<name>` block used, if any: what `wrangler --env` takes. */
    block?: string
    /** `account_id`, when the config pins one (env block, else top level). */
    account?: string
}

/**
 * The Worker name and route hostnames an env deploys, read from a parsed
 * wrangler config the way wrangler reads it: an `env.<name>` block's `name`,
 * else the top-level name plus `-<name>`; its `routes`/`route`, else the
 * top level's. A route's `zone_name`, when set, is used as is.
 */
export function fromWrangler(
    config: unknown,
    env: string,
    wranglerEnv?: string,
): WranglerTarget {
    const { top, block, sub } = wranglerBlock(config, env, wranglerEnv)
    const worker =
        sub?.name ?? (top.name && block ? `${top.name}-${block}` : top.name)
    if (!worker) throw new Error('wrangler config has no name')
    const pick = (b?: Block) => b?.routes ?? (b?.route ? [b.route] : undefined)
    const hosts: string[] = []
    const zones: string[] = []
    for (const r of pick(sub) ?? pick(top) ?? []) {
        if (typeof r !== 'string' && r.zone_name) zones.push(r.zone_name)
        else hosts.push(routeHost(typeof r === 'string' ? r : r.pattern))
    }
    const out: WranglerTarget = { worker, hosts, zones }
    if (block !== undefined) out.block = block
    const account = sub?.account_id ?? top.account_id
    if (account) out.account = account
    return out
}

type Block = {
    name?: string
    route?: Route
    routes?: Route[]
    account_id?: string
    d1_databases?: unknown
    kv_namespaces?: unknown
    previews?: { d1_databases?: unknown; kv_namespaces?: unknown }
}

/**
 * The wrangler block an env deploys: `env.<wranglerEnv>`, else `env.<env>`
 * when the config has one, else the top level (`block` undefined).
 */
function wranglerBlock(
    config: unknown,
    env: string,
    wranglerEnv?: string,
): { top: Block; block?: string; sub?: Block } {
    const top = config as Block & { env?: Record<string, Block> }
    const block = wranglerEnv ?? (top.env?.[env] ? env : undefined)
    const sub = block === undefined ? undefined : top.env?.[block]
    if (block !== undefined && !sub) {
        throw new Error(`wrangler config has no env.${block}`)
    }
    return { top, block, sub }
}

/** A D1 binding with no `database_id`, so wrangler resolves it at deploy. */
export type UnpinnedD1 = {
    binding: string
    /** `database_name`, when the binding sets one. */
    name?: string
    /** Where the binding sits in the wrangler config, for writing the id. */
    path: Array<string | number>
}

/**
 * The D1 bindings an env deploys without a `database_id`, in its block and
 * that block's `previews` (what `wrangler preview` binds). Bindings do not
 * inherit into an env block, so a block's own lists are the only ones read.
 *
 * `wrangler deploy` resolves such a binding through the D1 API (automatic
 * provisioning: look the database up by name, or create it), which needs
 * account-wide D1 Write. With the id pinned it makes no D1 call, and the
 * Worker's Editor role is enough to bind it.
 */
export function unpinnedD1(
    config: unknown,
    env: string,
    wranglerEnv?: string,
): UnpinnedD1[] {
    return unpinned(
        config,
        env,
        wranglerEnv,
        'd1_databases',
        'database_id',
        (b) => b?.d1_databases,
    ).map(({ entry, ...u }) => {
        const { database_name } = entry
        return typeof database_name === 'string' && database_name !== ''
            ? { ...u, name: database_name }
            : u
    })
}

/**
 * The `field` bindings (read by `list`) with no `idKey`, in an env's block and
 * its `previews`.
 */
function unpinned(
    config: unknown,
    env: string,
    wranglerEnv: string | undefined,
    field: 'd1_databases' | 'kv_namespaces',
    idKey: string,
    list: (b: Block['previews']) => unknown,
) {
    const { top, block, sub } = wranglerBlock(config, env, wranglerEnv)
    const base = sub ?? top
    const prefix = block === undefined ? [] : ['env', block]
    const scan = (found: unknown, at: Array<string | number>) =>
        (Array.isArray(found) ? found : []).flatMap((entry, i) => {
            if (typeof entry !== 'object' || entry === null) return []
            const { binding, [idKey]: id } = entry as Record<string, unknown>
            if (typeof id === 'string' && id !== '') return []
            return [
                {
                    binding: typeof binding === 'string' ? binding : `#${i}`,
                    path: [...at, field, i],
                    entry: entry as Record<string, unknown>,
                },
            ]
        })
    return [
        ...scan(list(base), prefix),
        ...scan(list(base.previews), [...prefix, 'previews']),
    ]
}

/** A KV binding with no `id`; `preview` when it sits in a `previews` block. */
export type UnpinnedKV = {
    binding: string
    preview: boolean
    /** Where the binding sits in the wrangler config, for writing the id. */
    path: Array<string | number>
}

/** The KV binding Astro's Cloudflare adapter adds when the config has none. */
export const ASTRO_SESSION = 'SESSION'

/**
 * Where an env's block would list Astro's SESSION binding, when the source
 * config does not declare it; undefined when it does.
 */
export function undeclaredSession(
    config: unknown,
    env: string,
    wranglerEnv?: string,
): Array<string | number> | undefined {
    const { top, block, sub } = wranglerBlock(config, env, wranglerEnv)
    const list: unknown = (sub ?? top).kv_namespaces
    if (
        Array.isArray(list) &&
        list.some((b) => (b as UnpinnedKV | null)?.binding === ASTRO_SESSION)
    )
        return undefined
    return [...(block === undefined ? [] : ['env', block]), 'kv_namespaces']
}

/** What the plan says about a live SESSION binding the config lacks. */
export const undeclaredSessionMessage = (
    env: EnvConfig,
    file: string,
    id: string,
) =>
    `${env.env}: the live Worker binds KV ${ASTRO_SESSION}, which ${file} does not declare (Astro's adapter adds it at build time); deploys inherit its namespace. Declare { "binding": "${ASTRO_SESSION}", "id": "${id}" } in kv_namespaces to keep it if the Worker is recreated`

/**
 * The KV bindings an env deploys without an `id`. As with D1, wrangler then
 * provisions the namespace, through an API Cloudflare grants only for the
 * whole account. Sees only what the source config declares: one a framework
 * adds at build time (Astro's SESSION) is caught by the deploy action's
 * bindings preflight.
 */
export function unpinnedKV(
    config: unknown,
    env: string,
    wranglerEnv?: string,
): UnpinnedKV[] {
    return unpinned(
        config,
        env,
        wranglerEnv,
        'kv_namespaces',
        'id',
        (b) => b?.kv_namespaces,
    ).map(({ binding, path }) => ({
        binding,
        path,
        preview: path.includes('previews'),
    }))
}

/**
 * What the plan says about an unpinned KV binding. `liveId` is the namespace
 * the deployed Worker binds under that name: a deploy inherits it, so that
 * one works today (previews inherit nothing).
 */
export function unpinnedKVMessage(
    env: EnvConfig,
    file: string,
    u: UnpinnedKV,
    liveId: string | undefined,
): string {
    const where = `${env.env}: ${file} binds KV ${u.binding}${u.preview ? ' (previews)' : ''} with no id`
    if (liveId !== undefined)
        return `${where}; deploys inherit the live Worker's namespace. Pin "id": "${liveId}" to keep it if the Worker is recreated`
    return `${where}, ${
        u.preview
            ? 'which wrangler preview needs'
            : 'so wrangler deploy provisions it through the KV API, which needs account-wide KV Write no deploy token has (Authentication error 10000)'
    }. Create the namespace with your own login (cf kv namespaces create --title NAME), then pin its id`
}

/**
 * What the plan says about an unpinned D1 binding. `id` is the database the
 * account lists under the binding's name, undefined when none is visible (an
 * Error when the list call failed). The deploy would fail with
 * Authentication error 10000, since no token gets D1.
 */
export function unpinnedD1Message(
    env: EnvConfig,
    file: string,
    u: UnpinnedD1,
    id: string | undefined | Error,
): string {
    const where = `${env.env}: ${file} binds D1 ${u.binding}${u.name ? ` (${u.name})` : ''} with no database_id`
    const cost =
        'so wrangler deploy resolves it through the D1 API, which needs account-wide D1 Write no deploy token has (Authentication error 10000)'
    if (typeof id === 'string')
        return `${where}, ${cost}. Pin "database_id": "${id}"`
    if (!u.name)
        return `${where} or database_name, ${cost}. Create the database with your own login (cf d1 create --name <name>), then set both`
    const why =
        id instanceof Error
            ? `the D1 list failed (${id.message})`
            : `the account lists no database named ${u.name} to this token (it may lack D1 Read, or the database does not exist yet)`
    return `${where}, ${cost}. Could not find its id: ${why}. Pin it from cf d1 list, or create it first with cf d1 create --name ${u.name}`
}

/** `*.example.com/api/*` and `https://example.com:443/` to their hostname. */
export const routeHost = (pattern: string) =>
    pattern
        .replace(/^[a-z]+:\/\//, '')
        .replace(/[/:].*$/, '')
        .replace(/^\*\.?/, '')

/** The zone a hostname belongs to: the longest zone name it ends with. */
export function zoneOf(host: string, zoneNames: string[]): string | undefined {
    return zoneNames
        .filter((z) => host === z || host.endsWith(`.${z}`))
        .sort((a, b) => b.length - a.length)[0]
}

/**
 * The Worker and zone names an env's token covers: its own `worker`/`zones`
 * when given, else the wrangler config's (`wrangler` is undefined only when
 * the env gives both). Throws when a route's host is in none of `zoneNames`
 * (the account's zones), rather than leaving it out.
 */
export function resolveTarget(
    env: EnvConfig,
    wrangler: unknown,
    zoneNames: string[],
): Target {
    const from = () => fromWrangler(wrangler, env.env, env.wranglerEnv)
    const worker = env.worker ?? from().worker
    if (env.zones) return { worker, zones: env.zones }
    const { hosts, zones } = from()
    for (const h of hosts) {
        const z = zoneOf(h, zoneNames)
        if (!z) throw new Error(noZoneMessage(h, zoneNames))
        zones.push(z)
    }
    return { worker, zones: [...new Set(zones)].sort() }
}

// ---- error messages ---------------------------------------------------------
//
// Cloudflare answers a list call the admin token lacks the permission for with
// success and an empty list, not a 403, so "not found" may mean "not visible".

/** A route host in none of the zones the admin token sees in the account. */
export function noZoneMessage(host: string, zoneNames: string[]): string {
    return zoneNames.length === 0
        ? `route host ${host}: the account lists no zones to the admin token; it likely lacks Zone Read on this account`
        : `route host ${host} is in none of the account's zones (${zoneNames.join(', ')}); if its zone is in this account, the admin token's Zone Read does not include it`
}

/** A zone name the admin token does not see in the account. */
export function missingZoneMessage(
    zone: string,
    account: string,
    zoneNames: string[],
): string {
    return zoneNames.length === 0
        ? `zone ${zone}: account ${account} lists no zones to the admin token; it likely lacks Zone Read on this account`
        : `zone ${zone} not found in account ${account}; if it is there, the admin token's Zone Read does not include it`
}

/**
 * The command that deploys an env's Worker, `block` being its wrangler env;
 * `null` when it is unknown (explicit worker override), so none is guessed.
 */
export const deployCommand = (block?: string | null) =>
    block === null
        ? 'wrangler deploy with the --env of the wrangler block that holds this Worker (not the top-level one, which may be production)'
        : block === undefined
          ? 'wrangler deploy'
          : `wrangler deploy --env ${block}`

/**
 * A Worker missing from the account's scripts list. `scripts` is how many the
 * list had: none at all usually means the admin token can't list them.
 */
export function missingWorkerMessage(
    worker: string,
    account: string,
    scripts: number,
    block?: string | null,
): string {
    const deploy = `deploy it once with your own login (${deployCommand(block)}, with account_id ${account} in the wrangler config so it lands in this account), then re-run. A Worker the dashboard shows with only Previews and no deployed script does not count`
    if (scripts === 0) {
        return `Worker "${worker}": account ${account} lists no Workers to the admin token. It likely lacks Workers Scripts Read (Workers Metadata Read-Only in the dashboard) on this account; if the account has no Workers yet, ${deploy}`
    }
    return `Worker "${worker}" is not among the ${scripts} Worker(s) in account ${account}; if it is deployed there, the admin token's Workers Scripts Read (Workers Metadata Read-Only in the dashboard) may not include it. Otherwise ${deploy}`
}

/**
 * What to do when the wrangler config this checkout has is not on the default
 * branch yet (a first preview's `env.preview` block, say).
 */
export const UNMERGED_WRANGLER_HINT =
    "Merge it first, pass --local-wrangler <env> to read this checkout's for that env, or set worker and zones on the env in voidflow.config.ts"

/**
 * Warnings about an env's wrangler config: an `account_id` other than the
 * env's account (wrangler would deploy there), and a local copy that resolves
 * to another Worker or zones than the one the plan read.
 */
export function wranglerWarnings(opts: {
    env: string
    account: string
    file: string
    used: WranglerTarget
    local?: WranglerTarget | Error
}): string[] {
    const { env, account, file, used, local } = opts
    const out: string[] = []
    if (used.account && used.account !== account) {
        out.push(
            `${env}: ${file} sets account_id ${used.account}, not the env's account ${account}; wrangler deploys there`,
        )
    }
    if (local === undefined) return out
    const show = (t: WranglerTarget) =>
        `Worker ${t.worker}, routes ${[...t.hosts, ...t.zones].join(', ') || 'none'}${t.account ? `, account_id ${t.account}` : ''}`
    const sameAs = (t: WranglerTarget) => show(t) === show(used)
    if (local instanceof Error) {
        out.push(
            `${env}: the local ${file} does not resolve (${local.message}); the plan uses the default branch's`,
        )
    } else if (!sameAs(local)) {
        out.push(
            `${env}: the local ${file} (${show(local)}) differs from the default branch's (${show(used)}), which the plan uses. ${UNMERGED_WRANGLER_HINT}`,
        )
    }
    return out
}

// ---- config from elsewhere --------------------------------------------------

const ENV_FIELDS = [
    'env',
    'secret',
    'worker',
    'zones',
    'wrangler',
    'wranglerEnv',
    'account',
    'fallback',
    'secretReason',
] satisfies Array<keyof EnvConfig> as string[]

/** Why an env's `d1` is refused: the field and its account-wide grant are gone. */
export const D1_REMOVED =
    "removed: no token gets D1 Write (Cloudflare grants it account-wide). Pin each D1 binding's database_id in the wrangler config and migrate through the binding at runtime; the token plan prints the ids to pin"

/**
 * Check an untyped repo map (from a voidflow.config.ts) and throw with
 * every problem, by path. Returns the config unchanged.
 */
export function checkRepos(x: unknown): Record<string, RepoConfig> {
    const isObj = (v: unknown): v is Record<string, unknown> =>
        typeof v === 'object' && v !== null && !Array.isArray(v)
    const isStr = (v: unknown): v is string => typeof v === 'string' && v !== ''
    const isAcct = (v: unknown) =>
        typeof v === 'string' && /^[0-9a-f]{32}$/.test(v)
    if (!isObj(x)) throw new Error('config is not an object of repos')
    const errs: string[] = []
    const bad = (path: string, why: string) => errs.push(`${path}: ${why}`)
    for (const [repo, cfg] of Object.entries(x)) {
        const at = JSON.stringify(repo)
        if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) bad(at, 'key is not owner/name')
        if (!isObj(cfg)) {
            bad(at, 'not an object')
            continue
        }
        if (!isAcct(cfg.account))
            bad(`${at}.account`, 'not a 32-hex account id')
        if (!Array.isArray(cfg.envs)) bad(`${at}.envs`, 'not a list')
        else if (cfg.envs.length === 0) bad(`${at}.envs`, 'empty')
        const seen = new Set<string>()
        let repoScoped = 0
        for (const [i, env] of (Array.isArray(cfg.envs)
            ? cfg.envs
            : []
        ).entries()) {
            const e = `${at}.envs[${i}]`
            if (!isObj(env)) {
                bad(e, 'not an object')
                continue
            }
            for (const k of Object.keys(env))
                if (k === 'd1') bad(`${e}.d1`, D1_REMOVED)
                else if (!ENV_FIELDS.includes(k))
                    bad(`${e}.${k}`, 'unknown field')
            if (!isStr(env.env)) bad(`${e}.env`, 'missing')
            else if (seen.has(env.env))
                bad(`${e}.env`, `duplicate "${env.env}"`)
            else seen.add(env.env)
            if (
                env.secret !== undefined &&
                env.secret !== 'env' &&
                env.secret !== 'repo'
            )
                bad(`${e}.secret`, "'env' or 'repo'")
            if (env.secret === 'repo' && ++repoScoped === 2)
                bad(
                    `${e}.secret`,
                    "a second 'repo' env would overwrite the first's secret",
                )
            if (env.secretReason !== undefined) {
                if (!isStr(env.secretReason))
                    bad(`${e}.secretReason`, 'not a reason')
                else if (env.secret !== 'repo')
                    bad(`${e}.secretReason`, "only goes with secret: 'repo'")
            }
            for (const k of ['worker', 'wrangler', 'wranglerEnv'])
                if (env[k] !== undefined && !isStr(env[k]))
                    bad(`${e}.${k}`, 'not a name')
            if (
                env.zones !== undefined &&
                (!Array.isArray(env.zones) || !env.zones.every(isStr))
            )
                bad(`${e}.zones`, 'not a list of zone names')
            if (env.account !== undefined && !isAcct(env.account))
                bad(`${e}.account`, 'not a 32-hex account id')
            if (
                env.fallback !== undefined &&
                !(
                    isObj(env.fallback) &&
                    isStr(env.fallback.reason) &&
                    isStr(env.fallback.since)
                )
            )
                bad(`${e}.fallback`, 'needs reason and since')
        }
        if (!Array.isArray(cfg.retire)) bad(`${at}.retire`, 'not a list')
        for (const [i, r] of (Array.isArray(cfg.retire)
            ? cfg.retire
            : []
        ).entries()) {
            if (!(isStr(r) || (isObj(r) && isAcct(r.account) && isStr(r.name))))
                bad(`${at}.retire[${i}]`, 'a name or { account, name }')
        }
    }
    if (errs.length) throw new Error(errs.join('\n'))
    return x as Record<string, RepoConfig>
}

const account = (id: string) => `com.cloudflare.api.account.${id}`

/**
 * Policies for one env. `scriptTag` is the Worker's tag (not its name) and
 * `zoneIds` maps each of the target's zone names to its id; tokens reference
 * resources by id, so the script looks both up.
 */
export function policies(
    cfg: RepoConfig,
    env: EnvConfig,
    ids: { scriptTag: string; zoneIds: Record<string, string> },
    zones: string[] = Object.keys(ids.zoneIds),
): Policy[] {
    const acct = account(envAccount(cfg, env))
    const out: Policy[] = [
        {
            effect: 'allow',
            permission_groups: WORKER_EDITOR.map((id) => ({ id })),
            resources: {
                [acct]: {
                    [`com.cloudflare.edge.worker.script.${ids.scriptTag}`]: '*',
                },
            },
        },
    ]
    if (zones.length > 0) {
        const resources: Resources = {}
        for (const z of zones) {
            const id = ids.zoneIds[z]
            if (!id) throw new Error(`no zone id for ${z}`)
            resources[`com.cloudflare.api.account.zone.${id}`] = '*'
        }
        out.push({
            effect: 'allow',
            permission_groups: [{ id: WORKERS_ROUTES_WRITE }],
            resources,
        })
    }
    if (env.fallback) {
        out.push({
            effect: 'allow',
            permission_groups: [{ id: WORKERS_SCRIPTS_WRITE }],
            resources: { [acct]: '*' },
        })
    }
    return out
}

/** Expiry `days` from `now`, at the end of that UTC day (dashboard style). */
export function expiresOn(now: Date, days = TTL_DAYS): string {
    const d = new Date(now.getTime() + days * 86_400_000)
    return `${d.toISOString().slice(0, 10)}T23:59:59Z`
}

// ---- normalisation + plan ---------------------------------------------------

/** Order-insensitive policies, without the ids and names the API adds. */
export function normalise(ps: Policy[]): string {
    const sortKeys = (r: Resources | string): unknown =>
        typeof r === 'string'
            ? r
            : Object.fromEntries(
                  Object.keys(r)
                      .sort()
                      .map((k) => [k, sortKeys(r[k] as Resources | string)]),
              )
    return JSON.stringify(
        ps
            .map((p) =>
                JSON.stringify({
                    effect: p.effect,
                    permission_groups: p.permission_groups
                        .map((g) => g.id)
                        .sort(),
                    resources: sortKeys(p.resources),
                }),
            )
            .sort(),
    )
}

export type Action =
    | { kind: 'create'; reason: string }
    | { kind: 'update'; token: Token; reason: string }
    /** Create a replacement, set the secret, then delete every `tokens`. */
    | { kind: 'rotate'; tokens: Token[]; reason: string }
    | { kind: 'ok'; token: Token }

const daysLeft = (iso: string, now: Date) =>
    (Date.parse(iso) - now.getTime()) / 86_400_000

/**
 * What to do for one env's token. `have` is every account token with the
 * env's name. More than one means a rotation stopped between creating a token
 * and deleting the old one, and nothing says which value the GitHub secret
 * holds, so rotate: once the secret has a fresh value, all of them are unused.
 */
export function plan(
    want: Policy[],
    have: Token[],
    now: Date,
    opts: { rotate?: boolean; secretMissing?: boolean; name?: string } = {},
): Action[] {
    if (have.length === 0) return [{ kind: 'create', reason: 'missing' }]
    if (have.length > 1) {
        return [
            {
                kind: 'rotate',
                tokens: have,
                reason: `${have.length} tokens (interrupted rotation?)`,
            },
        ]
    }
    const [token] = have
    // The value can't be read back from Cloudflare, so a token nothing holds
    // is replaced, whatever its expiry.
    if (opts.secretMissing) {
        return [{ kind: 'rotate', tokens: [token], reason: 'secret not set' }]
    }
    const left = token.expires_on ? daysLeft(token.expires_on, now) : null
    if (opts.rotate || left === null || left < RENEW_DAYS) {
        // The replacement is created with the wanted policies, so a rotation
        // also fixes any drift.
        const why = opts.rotate
            ? 'requested'
            : left === null
              ? 'no expiry'
              : left < 0
                ? 'expired'
                : `expires in ${Math.floor(left)}d`
        return [{ kind: 'rotate', tokens: [token], reason: why }]
    }
    if (normalise(token.policies) !== normalise(want)) {
        return [{ kind: 'update', token, reason: 'policies differ' }]
    }
    // A token found under a differently cased repo name is renamed to the
    // canonical one (the update PUT sets the name).
    if (opts.name !== undefined && token.name !== opts.name) {
        return [{ kind: 'update', token, reason: 'name differs' }]
    }
    return [{ kind: 'ok', token }]
}

// ---- account variable -------------------------------------------------------

/**
 * Repo variable `apply` sets to the `prod` env's account, once prod's token
 * secret is in place. The site caller's deploy job passes it to wrangler and
 * skips while it is empty, so a repo deploys only once its token exists. Not
 * a secret.
 */
export const ACCOUNT_VAR = 'CLOUDFLARE_ACCOUNT_ID'

/** Why the variable needs setting (`have` is its value, undefined when unset); null when it is right. */
export function accountVarChange(
    have: string | undefined,
    want: string,
): string | null {
    if (have === undefined || have === '') return 'not set'
    return have === want ? null : `is ${have}`
}

// ---- recorded expiry --------------------------------------------------------

/**
 * Repo variable `apply` writes each env's token expiry to, as JSON (env name
 * to ISO date). Not a secret: a check without the admin token (the drift
 * workflow, which gets it from the `vars` context) reads it to warn before a
 * token expires, since only the admin token can list tokens.
 */
export const EXPIRY_VAR = 'VOIDFLOW_CF_TOKEN_EXPIRY'

export type ExpiryRecord = Record<string, string>

/** The record in a variable's text; an Error when it is not one. */
export function parseExpiryRecord(text: string): ExpiryRecord | Error {
    let v: unknown
    try {
        v = JSON.parse(text)
    } catch {
        return new Error(`${EXPIRY_VAR} is not JSON`)
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v))
        return new Error(`${EXPIRY_VAR} is not an object of env to date`)
    for (const [env, date] of Object.entries(v)) {
        if (typeof date !== 'string' || Number.isNaN(Date.parse(date)))
            return new Error(`${EXPIRY_VAR}.${env} is not a date`)
    }
    return v as ExpiryRecord
}

/** The variable's text: keys sorted, so equal records render equal. */
export const renderExpiryRecord = (r: ExpiryRecord): string =>
    JSON.stringify(
        Object.fromEntries(
            Object.keys(r)
                .sort()
                .map((k) => [k, r[k]]),
        ),
    )

/**
 * The record a run leaves: `recorded` cut to the config's envs, with each
 * expiry this run knows (`known`) over it.
 */
export function nextExpiryRecord(
    envs: string[],
    recorded: ExpiryRecord,
    known: Map<string, string>,
): ExpiryRecord {
    const out: ExpiryRecord = {}
    for (const env of envs) {
        const date = known.get(env) ?? recorded[env]
        if (date !== undefined) out[env] = date
    }
    return out
}

export type ExpiryStatus =
    | { env: string; kind: 'ok' | 'due'; expires: string; left: number }
    | { env: string; kind: 'missing' }

/**
 * Each env's token by its recorded expiry: due inside RENEW_DAYS (when `plan`
 * rotates it), missing without a record.
 */
export function expiryStatus(
    envs: string[],
    recorded: ExpiryRecord,
    now: Date,
): ExpiryStatus[] {
    return envs.map((env) => {
        const expires = recorded[env]
        if (expires === undefined) return { env, kind: 'missing' }
        const left = daysLeft(expires, now)
        return { env, kind: left < RENEW_DAYS ? 'due' : 'ok', expires, left }
    })
}

/**
 * Envs whose recorded expiry disagrees with the live token's (`live`, env to
 * the token's expires_on): the record reflects the last `apply`, so it goes
 * stale when a token is rotated or deleted in the dashboard, or when `apply`
 * stops between writing the secret and writing the record. Dates compare as
 * instants, so `...Z` and `....000Z` agree. Only envs `live` knows are compared.
 */
export function expiryDrift(
    recorded: ExpiryRecord,
    live: Map<string, string>,
): Array<{ env: string; recorded?: string; live: string }> {
    const out: Array<{ env: string; recorded?: string; live: string }> = []
    for (const [env, date] of live) {
        const have = recorded[env]
        if (have === undefined || Date.parse(have) !== Date.parse(date))
            out.push({ env, recorded: have, live: date })
    }
    return out
}

/**
 * An env's CLOUDFLARE_API_TOKEN secret against its recorded expiry, with no
 * Cloudflare call: `missing` without the secret; `newer` when the secret was
 * written more than a day after the recorded token was minted (expiry less
 * TTL_DAYS), so a later `apply` set a new value but never recorded its expiry.
 */
export function secretStatus(
    recordedExpiry: string | undefined,
    updatedAt: string | undefined,
): 'ok' | 'missing' | 'newer' {
    if (updatedAt === undefined) return 'missing'
    if (recordedExpiry === undefined) return 'ok'
    const minted = Date.parse(recordedExpiry) - TTL_DAYS * 86_400_000
    return Date.parse(updatedAt) - minted > 86_400_000 ? 'newer' : 'ok'
}
