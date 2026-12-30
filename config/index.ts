/**
 * The per-repo `voidflow.config.ts`: a checked-in, non-secret file at a repo's
 * root that says what voidflow manages for it. Plain data, so it loads under
 * Bun or Node without the package installed; use `import type` for the type.
 *
 *   import type { VoidflowConfig } from '@taraxvoid/voidflow/config'
 *   export default { kind: 'site' } satisfies VoidflowConfig
 *
 * `kind` selects the defaults, which the running voidflow release defines
 * (see docs/config.md).
 */

import {
    checkRepos,
    type EnvConfig,
    type Retire,
    type RepoConfig as TokenRepoConfig,
} from '../cloudflare/tokens.ts'
import {
    checkFleet,
    type Fleet,
    type RepoConfig,
    type Ruleset,
    site,
    tool,
} from '../rulesets/index.ts'
import { type SettingsConfig, settingsProblems } from './settings.ts'

export {
    type EnableName,
    enabledGroups,
    GROUPS,
    SETTING_GROUPS,
    type SettingName,
    type SettingsConfig,
    type SettingsGroup,
} from './settings.ts'

export const KINDS = ['site', 'node-tool', 'py-tool'] as const
export type Kind = (typeof KINDS)[number]

/** `node-tool`'s name before `py-tool` existed; still read, with a warning. */
export const OLD_TOOL_KIND = 'tool'

/** `kind` under its current name, or null when it is not a kind. */
export function kindOf(kind: unknown): Kind | null {
    if (kind === OLD_TOOL_KIND) return 'node-tool'
    return KINDS.find((k) => k === kind) ?? null
}

export type VoidflowConfig = {
    /** `tool` is the deprecated name of `node-tool`. */
    kind: Kind | typeof OLD_TOOL_KIND
    /** Overrides on the kind's defaults, or the rulesets spelled out in full. */
    rulesets?: Partial<RepoConfig> | RawRulesets
    /** The repo's scoped Cloudflare deploy tokens (`voidflow plan tokens`). */
    cloudflare?: CloudflareConfig
    /** Repo settings to check (`voidflow plan settings`). */
    settings?: SettingsConfig
}

/**
 * Rulesets spelled out in full, for protection that does not fit the tiers:
 * each as GitHub's API takes it (`name`, `target`, `enforcement`,
 * `conditions`, `bypass_actors`, `rules`).
 */
export type RawRulesets = {
    raw: Ruleset[]
    /** Ruleset names to delete with --prune. Default: none. */
    retire?: string[]
}

/**
 * A repo's token entry (cloudflare/tokens.ts) plus the variable holding
 * the admin token for this repo's account.
 */
export type CloudflareConfig = {
    /** Default account for the envs and `retire` names. */
    account: string
    /** Names the variable that holds the admin token. Default: CF_TOKEN_ADMIN. */
    adminTokenEnv?: string
    envs: EnvConfig[]
    /** Pre-voidflow token names to delete with --prune. Default: none. */
    retire?: Retire[]
}

export const DEFAULT_ADMIN_TOKEN_ENV = 'CF_TOKEN_ADMIN'

/**
 * The read-only Cloudflare token the scheduled reconciliation passes in CI,
 * in place of the admin token: it lists and reads tokens, never writes them.
 */
export const READ_TOKEN_VAR = 'VOIDFLOW_CF_TOKEN_READ'

const KEYS = ['kind', 'rulesets', 'cloudflare', 'settings']
const CLOUDFLARE_KEYS = ['account', 'adminTokenEnv', 'envs', 'retire']
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/
const RESERVED_ADMIN_TOKEN_ENVS = new Set([
    'CLOUDFLARE_API_TOKEN',
    'GH_TOKEN',
    'GITHUB_TOKEN',
])

/** The key `rulesets` is validated under; rewritten to `rulesets` in messages. */
const PLACEHOLDER = '_/_'

const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)

export function defaultsFor(kind: Kind): RepoConfig {
    return kind === 'site' ? site() : tool()
}

/**
 * `rulesets` as an entry for checkFleet: tiered overrides on the kind's
 * defaults, or the `raw` list as a RawConfig. Other keys beside `raw` pass
 * through, so checkFleet reports them.
 */
function entry(kind: Kind, rulesets: unknown): unknown {
    if (!isObj(rulesets)) return rulesets
    if ('raw' in rulesets) {
        const { raw, ...rest } = rulesets
        return { retire: [], ...rest, rulesets: raw }
    }
    return { ...defaultsFor(kind), ...rulesets }
}

/** checkFleet's messages for one entry, with its repo key rewritten to `rulesets`. */
function rulesetProblems(kind: Kind, rulesets: unknown): string[] {
    if (isObj(rulesets) && 'rulesets' in rulesets)
        return [
            'rulesets.rulesets: renamed; spell rulesets out in full as rulesets.raw',
        ]
    const raw = isObj(rulesets) && 'raw' in rulesets
    try {
        checkFleet({ [PLACEHOLDER]: entry(kind, rulesets) })
        return []
    } catch (e) {
        return (e as Error).message.split('\n').map((l) =>
            l
                .replace(
                    `"${PLACEHOLDER}".rulesets`,
                    raw ? 'rulesets.raw' : 'rulesets.rulesets',
                )
                .replace(`"${PLACEHOLDER}".`, 'rulesets.')
                .replace(`"${PLACEHOLDER}"`, 'rulesets'),
        )
    }
}

/** The Cloudflare token entry, with `retire` filled in. */
function toTokenEntry(cf: CloudflareConfig): TokenRepoConfig
function toTokenEntry(cf: Record<string, unknown>): Record<string, unknown>
function toTokenEntry(cf: Record<string, unknown>) {
    return {
        account: cf.account,
        envs: cf.envs,
        retire: cf.retire ?? [],
    }
}

/** checkRepos' messages for the cloudflare section, under `cloudflare.` paths. */
function tokenProblems(cf: Record<string, unknown>): string[] {
    try {
        checkRepos({ [PLACEHOLDER]: toTokenEntry(cf) })
        return []
    } catch (e) {
        return (e as Error).message
            .split('\n')
            .map((l) => l.replace(`"${PLACEHOLDER}".`, 'cloudflare.'))
    }
}

/** The config, or an Error listing every problem by path, one per line. */
export function checkVoidflowConfig(x: unknown): VoidflowConfig {
    if (!isObj(x)) throw new Error('config is not an object')
    const errs: string[] = []
    for (const k of Object.keys(x))
        if (!KEYS.includes(k)) errs.push(`${k}: unknown field`)

    const kind = kindOf(x.kind)
    if (x.kind === undefined) errs.push(`kind: missing (${KINDS.join(' or ')})`)
    else if (kind === null)
        errs.push(
            `kind: unknown ${JSON.stringify(x.kind)} (${KINDS.join(' or ')})`,
        )

    if (x.rulesets !== undefined) {
        if (!isObj(x.rulesets)) errs.push('rulesets: not an object')
        else errs.push(...rulesetProblems(kind ?? 'node-tool', x.rulesets))
    }

    const cf = x.cloudflare
    if (cf !== undefined) {
        if (!isObj(cf)) errs.push('cloudflare: not an object')
        else {
            for (const k of Object.keys(cf))
                if (!CLOUDFLARE_KEYS.includes(k))
                    errs.push(`cloudflare.${k}: unknown field`)
            errs.push(...tokenProblems(cf))
            const env = cf.adminTokenEnv
            if (
                env !== undefined &&
                (typeof env !== 'string' || !ENV_NAME.test(env))
            )
                errs.push(
                    'cloudflare.adminTokenEnv: not an environment variable name',
                )
            else if (
                typeof env === 'string' &&
                RESERVED_ADMIN_TOKEN_ENVS.has(env)
            )
                errs.push(
                    `cloudflare.adminTokenEnv: ${env} is reserved for deploy or GitHub credentials`,
                )
        }
    }

    if (x.settings !== undefined) errs.push(...settingsProblems(x.settings))

    if (errs.length > 0) throw new Error(errs.join('\n'))
    return x as VoidflowConfig
}

/** The one-repo map the rulesets planner runs on, defaults filled in. */
export function toFleet(cfg: VoidflowConfig, repo: string): Fleet {
    return checkFleet({
        [repo]: entry(kindOf(cfg.kind) ?? 'node-tool', cfg.rulesets ?? {}),
    })
}

/** The variable that holds the admin token for `cf`'s account. */
export const adminTokenVar = (cf: CloudflareConfig): string =>
    cf.adminTokenEnv ?? DEFAULT_ADMIN_TOKEN_ENV

/** The one-repo token map `voidflow plan|apply tokens` runs on. */
export function toTokenRepos(
    cfg: VoidflowConfig,
    repo: string,
): Record<string, TokenRepoConfig> {
    const cf = cfg.cloudflare
    if (!cf) throw new Error('no cloudflare section')
    return { [repo]: toTokenEntry(cf) }
}

/** The markdown table of each kind's defaults, as docs/config.md carries it. */
export function renderDefaultsTable(): string {
    const cell = (v: unknown) =>
        Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : String(v)
    const rows = KINDS.map((k) => {
        const d = defaultsFor(k)
        return `| ${k} | ${[d.tiers, d.checks, d.codeowners, d.linearHistory, d.mergeQueue, d.retire].map(cell).join(' | ')} |`
    })
    return [
        '| kind | tiers | checks | codeowners | linearHistory | mergeQueue | retire |',
        '|------|-------|--------|------------|---------------|------------|--------|',
        ...rows,
    ].join('\n')
}
