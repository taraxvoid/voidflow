/**
 * Branch rulesets as code: the config shape and the plan logic.
 *
 * A repo's voidflow.config.ts says which tiers, checks and bypasses it wants
 * (config/index.ts turns its `rulesets` section into a one-repo map); this
 * module only builds and checks it. `scripts/presets/rulesets.ts` diffs the
 * result against what GitHub has and (with apply) creates/updates it. Rulesets that exist in a repo but
 * are not described in the config are reported, never deleted.
 */

export type BypassActor = {
    actor_id: number | null
    actor_type:
        | 'RepositoryRole'
        | 'Integration'
        | 'DeployKey'
        | 'OrganizationAdmin'
    bypass_mode: 'always' | 'pull_request'
}

export type Ruleset = {
    name: string
    target: 'branch'
    enforcement: 'active'
    conditions: { ref_name: { include: string[]; exclude: string[] } }
    bypass_actors: BypassActor[]
    rules: Array<{ type: string; parameters?: Record<string, unknown> }>
}

// Integration (GitHub App) ids as they appear in required status checks.
export const GITHUB_ACTIONS = 15368

// RepositoryRole 5 is "Admin".
const ADMIN_VIA_PR: BypassActor = {
    actor_id: 5,
    actor_type: 'RepositoryRole',
    bypass_mode: 'pull_request',
}
const ADMIN_ALWAYS: BypassActor = { ...ADMIN_VIA_PR, bypass_mode: 'always' }
const DEPLOY_KEY: BypassActor = {
    actor_id: null,
    actor_type: 'DeployKey',
    bypass_mode: 'always',
}
export const app = (id: number): BypassActor => ({
    actor_id: id,
    actor_type: 'Integration',
    bypass_mode: 'always',
})

export type Tier =
    | 'main'
    | 'next'
    | 'live'
    | 'prerelease'
    | 'maintenance'
    | 'agent'

export type RepoConfig = {
    /** Tiers to manage; a tier not listed gets no ruleset. */
    tiers: Tier[]
    /** Status check contexts from GitHub Actions. */
    checks: string[]
    /** Require CODEOWNERS review. */
    codeowners: boolean
    /**
     * Require linear history on main (and so squash-only). Repos that promote
     * a prerelease branch into main with merge commits set this to false.
     */
    linearHistory: boolean
    /**
     * Require a merge queue on main (default false). GitHub offers merge
     * queues on public repos owned by an organization, and on private org
     * repos only with Enterprise Cloud. Personal repos and private repos on
     * other plans leave it off. The required checks must also run on
     * `merge_group` (see site-ci.yml).
     */
    mergeQueue?: boolean
    /** Extra bypass actors per tier, on top of the tier defaults. */
    bypass: Partial<Record<Tier, BypassActor[]>>
    /** Existing ruleset names to adopt (rename) instead of duplicating. */
    aka: Partial<Record<Tier, string[]>>
    /**
     * Ruleset names that should no longer exist (e.g. next/live protection for
     * a site that moved to a single stable main). Only deleted with --prune.
     */
    retire: string[]
    /**
     * Deployment environments whose branch policy follows the tiers: each
     * environment named here may only be deployed to from the branches of the
     * tiers listed, e.g. `{ prod: ['main'] }` or, for a package published from
     * every release channel, `{ npm: ['main', 'prerelease', 'maintenance'] }`.
     * The policy is an explicit branch list, not "protected branches only",
     * which GitHub reads from classic branch protection and which allows every
     * branch when a repo has none. An environment not listed is left alone.
     *
     * An entry may also be an object, `{ tiers, reviewers, preventSelfReview }`,
     * to require an approval before a job can use the environment (see
     * EnvConfig).
     */
    environments: Record<string, Tier[] | EnvConfig>
}

/**
 * An environment's entry in its object form: the tiers that may deploy to it,
 * and optionally who must approve each deployment. It needs at least one of
 * `tiers` and `reviewers`.
 */
export type EnvConfig = {
    /**
     * As in the list form. Left out, the environment's deployment branch
     * policy is kept as it is (a missing environment is created with none),
     * for an environment such as `preview` that PR branches deploy to.
     */
    tiers?: Tier[]
    /**
     * Required reviewers, up to 6: a user's login (`'taraxvoid'`) or an org
     * team as `'org/team-slug'`. Any one of them approving lets the job run.
     * Left out, the environment's reviewers are kept as they are; `[]`
     * removes them. GitHub offers required reviewers on public repos on every
     * plan, but on private and internal repos only with GitHub Enterprise.
     */
    reviewers?: string[]
    /**
     * Stop whoever triggered a deployment from approving it (default false).
     * A repo with one maintainer leaves it off, or nobody can approve. Only
     * meaningful with `reviewers`.
     */
    preventSelfReview?: boolean
}

/** An environment entry in object form, whichever form it was written in. */
export const envConfig = (spec: Tier[] | EnvConfig): EnvConfig =>
    Array.isArray(spec) ? { tiers: spec } : spec

/**
 * A repo whose rulesets are spelled out in full instead of built from tiers,
 * for a repo whose protection doesn't fit the tier model.
 */
export type RawConfig = {
    rulesets: Ruleset[]
    /** As in RepoConfig: names to delete with --prune. */
    retire: string[]
}

export type Fleet = Record<string, RepoConfig | RawConfig>

const isRaw = (cfg: RepoConfig | RawConfig): cfg is RawConfig =>
    'rulesets' in cfg

// Reported by both site-ci.yml and tool-ci.yml when the caller job is `validate`.
const VALIDATE_CHECK = 'validate / Validate'

// Tools (CLIs, libraries) run a single `main` validated by tool-ci.yml, with
// nothing to retire.
export const tool = (over: Partial<RepoConfig> = {}): RepoConfig => ({
    tiers: ['main'],
    checks: [VALIDATE_CHECK],
    codeowners: true,
    linearHistory: true,
    mergeQueue: false,
    bypass: {},
    aka: {},
    retire: [],
    environments: {},
    ...over,
})

/**
 * Sites run a single `main` that deploys to prod (previews on PRs), so the old
 * next and live protection is retired. Retire only acts with --prune.
 */
export const SITE_RETIRE = ['next (staging)', 'live (prod)']

export const site = (over: Partial<RepoConfig> = {}): RepoConfig =>
    tool({ retire: [...SITE_RETIRE], ...over })

const NAMES: Record<Tier, string> = {
    main: 'main (prod)',
    next: 'next (staging)',
    live: 'live (prod)',
    prerelease: 'next (prerelease)',
    maintenance: 'release/* (maintenance)',
    agent: 'agent/** (agents)',
}

const REFS: Record<Tier, string> = {
    main: '~DEFAULT_BRANCH',
    next: 'refs/heads/next',
    live: 'refs/heads/live',
    prerelease: 'refs/heads/next',
    maintenance: 'refs/heads/release/*',
    // `*` stops at `/`; crow's branches are agent/crow/<slug>.
    agent: 'refs/heads/agent/**/*',
}

function mergeMethods(tier: Tier, cfg: RepoConfig): string[] {
    switch (tier) {
        case 'main':
            // Squash-only keeps history linear; repos that promote with merge
            // commits also allow `merge` (never `rebase`).
            return cfg.linearHistory ? ['squash'] : ['squash', 'merge']
        case 'prerelease':
            // Back-merges from main must be merge commits to keep shared ancestry.
            return ['squash', 'merge']
        case 'maintenance':
            return ['squash']
        default:
            // next/live merge promotion branches with any method.
            return ['merge', 'squash', 'rebase']
    }
}

function bypassFor(tier: Tier, cfg: RepoConfig): BypassActor[] {
    switch (tier) {
        case 'next':
            return [DEPLOY_KEY, ADMIN_ALWAYS, ...(cfg.bypass.next ?? [])]
        case 'live':
        case 'agent':
            return [...(cfg.bypass[tier] ?? [])]
        default:
            return [ADMIN_VIA_PR, ...(cfg.bypass[tier] ?? [])]
    }
}

/**
 * agent/** is the agents' namespace: only its bypass actors (the flock's
 * GitHub App, from `bypass.agent`) may create or push those branches, so
 * agent work always carries the App's identity. Deletion stays open, so
 * GitHub can delete a merged head branch and people can clear stale ones.
 */
function buildAgent(cfg: RepoConfig): Ruleset {
    return {
        name: NAMES.agent,
        target: 'branch',
        enforcement: 'active',
        conditions: { ref_name: { include: [REFS.agent], exclude: [] } },
        bypass_actors: bypassFor('agent', cfg),
        rules: [{ type: 'creation' }, { type: 'update' }],
    }
}

export function build(tier: Tier, cfg: RepoConfig): Ruleset {
    if (tier === 'agent') return buildAgent(cfg)
    const contexts = [
        ...cfg.checks.map((context) => ({
            context,
            integration_id: GITHUB_ACTIONS,
        })),
    ]
    return {
        name: NAMES[tier],
        target: 'branch',
        enforcement: 'active',
        conditions: {
            ref_name: {
                include: [REFS[tier]],
                exclude: [],
            },
        },
        bypass_actors: bypassFor(tier, cfg),
        rules: [
            { type: 'deletion' },
            { type: 'non_fast_forward' },
            ...(tier === 'main' && cfg.linearHistory
                ? [{ type: 'required_linear_history' }]
                : []),
            ...(tier === 'main' && cfg.mergeQueue
                ? [
                      {
                          type: 'merge_queue',
                          parameters: {
                              check_response_timeout_minutes: 60,
                              grouping_strategy: 'ALLGREEN',
                              max_entries_to_build: 5,
                              max_entries_to_merge: 5,
                              merge_method: cfg.linearHistory
                                  ? 'SQUASH'
                                  : 'MERGE',
                              min_entries_to_merge: 1,
                              min_entries_to_merge_wait_minutes: 0,
                          },
                      },
                  ]
                : []),
            {
                type: 'pull_request',
                parameters: {
                    required_approving_review_count: 0,
                    dismiss_stale_reviews_on_push: false,
                    required_reviewers: [],
                    require_code_owner_review: cfg.codeowners,
                    require_last_push_approval: false,
                    required_review_thread_resolution: false,
                    require_extra_approval_for_unattributed_changes: true,
                    allowed_merge_methods: mergeMethods(tier, cfg),
                },
            },
            {
                type: 'required_status_checks',
                parameters: {
                    strict_required_status_checks_policy: false,
                    // A freshly cut release/N.x has no CI statuses yet; protection
                    // applies from the first push after creation.
                    do_not_enforce_on_create: tier === 'maintenance',
                    required_status_checks: contexts,
                },
            },
        ],
    }
}

/** Every ruleset we want, per repo, with the names it may already have. */
export function desired(
    repo: string,
    fleet: Fleet,
): Array<{ ruleset: Ruleset; aka: string[] }> {
    const cfg = fleet[repo]
    if (!cfg) throw new Error(`unknown repo ${repo}`)
    if (isRaw(cfg)) return cfg.rulesets.map((ruleset) => ({ ruleset, aka: [] }))
    return cfg.tiers.map((tier) => ({
        ruleset: build(tier, cfg),
        aka: cfg.aka[tier] ?? [],
    }))
}

// ---- environment branch policies -------------------------------------------

/**
 * Branch name patterns an environment's deployment branch policy allows, for
 * the given tiers. GitHub's policy patterns take branch names, not refs, so
 * the main tier needs the repo's actual default branch.
 */
export function envBranches(tiers: Tier[], defaultBranch: string): string[] {
    const name = (t: Tier) =>
        t === 'main' ? defaultBranch : REFS[t].replace(/^refs\/heads\//, '')
    return [...new Set(tiers.map(name))].sort()
}

/** What `repos/<repo>/environments/<env>` reports, reduced to the policy. */
export type EnvPolicy = {
    /** False when the environment does not exist yet. */
    exists: boolean
    protectedBranches: boolean
    customBranchPolicies: boolean
    /** Names of the `branch` type custom policies. */
    branches: string[]
    /** Custom policies of type `tag`; an env that wants only branches drops them. */
    tags: string[]
}

/** Lines describing how `have` differs from an explicit list of `want` branches. */
export function envDiff(have: EnvPolicy, want: string[]): string[] {
    if (!have.exists)
        return ['+ environment (missing)', ...want.map((b) => `+ branch ${b}`)]
    const lines: string[] = []
    if (have.protectedBranches) lines.push('- protected branches only')
    if (!have.customBranchPolicies) {
        if (!have.protectedBranches) lines.push('- any branch may deploy')
        lines.push('+ selected branches')
    }
    const current = have.customBranchPolicies ? have.branches : []
    for (const b of current.filter((b) => !want.includes(b)))
        lines.push(`- branch ${b}`)
    for (const b of want.filter((b) => !current.includes(b)))
        lines.push(`+ branch ${b}`)
    if (have.customBranchPolicies)
        for (const t of have.tags) lines.push(`- tag ${t}`)
    return lines
}

/** An environment's required reviewers, as names (`login` or `org/team`). */
export type EnvReviewers = { reviewers: string[]; preventSelfReview: boolean }

/** GitHub allows at most this many required reviewers per environment. */
export const MAX_REVIEWERS = 6

/**
 * Lines describing how an environment's reviewers differ from `want`. Names
 * compare case-insensitively, as GitHub logins and slugs do. With no
 * reviewers wanted there is no rule, so preventSelfReview is moot.
 */
export function reviewersDiff(
    have: EnvReviewers,
    want: EnvReviewers,
): string[] {
    const key = (n: string) => n.toLowerCase()
    const haveKeys = new Set(have.reviewers.map(key))
    const wantKeys = new Set(want.reviewers.map(key))
    const lines = [
        ...have.reviewers
            .filter((n) => !wantKeys.has(key(n)))
            .map((n) => `- reviewer ${n}`),
        ...want.reviewers
            .filter((n) => !haveKeys.has(key(n)))
            .map((n) => `+ reviewer ${n}`),
    ]
    if (
        want.reviewers.length > 0 &&
        have.preventSelfReview !== want.preventSelfReview
    )
        lines.push(`${want.preventSelfReview ? '+' : '-'} prevent self-review`)
    return lines
}

/**
 * Why GitHub cannot give this repo's environments required reviewers, or
 * null when it can or might. Public repos get them on every plan; private
 * and internal ones only with GitHub Enterprise, which a personal account's
 * own repos never have. For an org, `orgPlan` is `plan.name` from
 * `orgs/<org>`, which only org owners can read: undefined when it could not
 * be read, and then GitHub's API is left to decide.
 */
export function reviewersIneligible(
    info: { owner: { type: string }; private: boolean },
    orgPlan?: string,
): string | null {
    if (!info.private) return null
    if (info.owner.type !== 'Organization')
        return 'private repo owned by a personal account; required reviewers need GitHub Enterprise'
    if (orgPlan === undefined || /enterprise|business/i.test(orgPlan))
        return null
    return `private repo on the ${orgPlan} plan; required reviewers need GitHub Enterprise`
}

// ---- config from elsewhere ------------------------------------------------

const TIERS: Tier[] = [
    'main',
    'next',
    'live',
    'prerelease',
    'maintenance',
    'agent',
]

const ENV_FIELDS = ['tiers', 'reviewers', 'preventSelfReview']

/**
 * True for a user login, or an org team as `org/team-slug`. Logins may hold
 * `_` (Enterprise Managed Users are `handle_shortcode`); org names may not.
 */
function isReviewer(name: string): boolean {
    const parts = name.split('/')
    if (parts.length === 1) return /^[A-Za-z0-9_-]+$/.test(name)
    return (
        parts.length === 2 &&
        /^[A-Za-z0-9-]+$/.test(parts[0]) &&
        /^[A-Za-z0-9._-]+$/.test(parts[1])
    )
}

/**
 * Check an untyped repo map (from a voidflow.config.ts) and throw with
 * every problem, by path. A tiered repo may leave out any field: it gets
 * `tool()`'s value, so a field added to RepoConfig later defaults for configs
 * written before it. A field that is given must have the default's type, and
 * an unknown one (likely a typo) is an error. Returns the filled-in fleet.
 */
export function checkFleet(x: unknown): Fleet {
    const isObj = (v: unknown): v is Record<string, unknown> =>
        typeof v === 'object' && v !== null && !Array.isArray(v)
    const isStr = (v: unknown): v is string => typeof v === 'string' && v !== ''
    const strList = (v: unknown) => Array.isArray(v) && v.every(isStr)
    const field = (v: unknown, k: string) => (isObj(v) ? v[k] : undefined)
    if (!isObj(x)) throw new Error('config is not an object of repos')
    const errs: string[] = []
    const bad = (path: string, why: string) => errs.push(`${path}: ${why}`)
    const kind = (v: unknown) =>
        Array.isArray(v) ? 'list' : isObj(v) ? 'object' : typeof v
    const defaults: Record<string, unknown> = tool()
    const out: Fleet = {}
    for (const [repo, cfg] of Object.entries(x)) {
        const at = JSON.stringify(repo)
        if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) bad(at, 'key is not owner/name')
        if (!isObj(cfg)) {
            bad(at, 'not an object')
            continue
        }
        if ('rulesets' in cfg) {
            out[repo] = cfg as RawConfig
            for (const k of Object.keys(cfg))
                if (k !== 'rulesets' && k !== 'retire')
                    bad(`${at}.${k}`, 'unknown field')
            if (!strList(cfg.retire)) bad(`${at}.retire`, 'not a list')
            if (!Array.isArray(cfg.rulesets)) {
                bad(`${at}.rulesets`, 'not a list')
                continue
            }
            for (const [i, r] of cfg.rulesets.entries()) {
                const rs = `${at}.rulesets[${i}]`
                if (!isObj(r)) {
                    bad(rs, 'not an object')
                    continue
                }
                if (!isStr(r.name)) bad(`${rs}.name`, 'missing')
                if (!strList(field(field(r.conditions, 'ref_name'), 'include')))
                    bad(`${rs}.conditions.ref_name.include`, 'not a list')
                if (!Array.isArray(r.bypass_actors))
                    bad(`${rs}.bypass_actors`, 'not a list')
                if (
                    !Array.isArray(r.rules) ||
                    !r.rules.every((u) => isStr(field(u, 'type')))
                )
                    bad(`${rs}.rules`, 'not a list')
            }
            continue
        }
        for (const k of Object.keys(cfg)) {
            if (!(k in defaults)) bad(`${at}.${k}`, 'unknown field')
        }
        const full = { ...defaults, ...cfg }
        for (const [k, d] of Object.entries(defaults)) {
            if (kind(full[k]) !== kind(d)) bad(`${at}.${k}`, `not a ${kind(d)}`)
        }
        for (const k of ['checks', 'retire'])
            if (Array.isArray(full[k]) && !strList(full[k]))
                bad(`${at}.${k}`, 'not a list of names')
        for (const [i, t] of (Array.isArray(full.tiers)
            ? full.tiers
            : []
        ).entries()) {
            if (!TIERS.includes(t))
                bad(`${at}.tiers[${i}]`, `unknown tier ${JSON.stringify(t)}`)
        }
        for (const [env, spec] of Object.entries(
            isObj(full.environments) ? full.environments : {},
        )) {
            const ep = `${at}.environments.${JSON.stringify(env)}`
            if (!isStr(env)) bad(ep, 'missing environment name')
            let tp = ep
            let tiers: unknown = spec
            if (isObj(spec)) {
                tp = `${ep}.tiers`
                tiers = spec.tiers
                for (const k of Object.keys(spec))
                    if (!ENV_FIELDS.includes(k))
                        bad(`${ep}.${k}`, 'unknown field')
                const rv = spec.reviewers
                if (rv !== undefined && !strList(rv))
                    bad(`${ep}.reviewers`, 'not a list of names')
                else if (rv !== undefined) {
                    if (rv.length > MAX_REVIEWERS)
                        bad(
                            `${ep}.reviewers`,
                            `GitHub allows at most ${MAX_REVIEWERS}`,
                        )
                    const seen = new Set<string>()
                    for (const [i, n] of rv.entries()) {
                        if (!isReviewer(n))
                            bad(
                                `${ep}.reviewers[${i}]`,
                                `${JSON.stringify(n)} is not a login or org/team-slug`,
                            )
                        if (seen.has(n.toLowerCase()))
                            bad(`${ep}.reviewers[${i}]`, 'listed twice')
                        seen.add(n.toLowerCase())
                    }
                }
                const psr = spec.preventSelfReview
                if (psr !== undefined && typeof psr !== 'boolean')
                    bad(`${ep}.preventSelfReview`, 'not a boolean')
                else if (psr !== undefined && rv === undefined)
                    bad(`${ep}.preventSelfReview`, 'needs reviewers')
                // Reviewers alone: the branch policy is left as it is.
                if (tiers === undefined && rv !== undefined) continue
                if (tiers === undefined) {
                    bad(ep, 'needs tiers or reviewers')
                    continue
                }
            }
            if (!Array.isArray(tiers) || tiers.length === 0) {
                bad(tp, 'not a non-empty list of tiers')
                continue
            }
            for (const [i, t] of tiers.entries())
                if (!TIERS.includes(t))
                    bad(`${tp}[${i}]`, `unknown tier ${JSON.stringify(t)}`)
                else if (t === 'agent')
                    bad(`${tp}[${i}]`, 'agent branches never deploy')
        }
        for (const [t, actors] of Object.entries(
            isObj(full.bypass) ? full.bypass : {},
        )) {
            const bp = `${at}.bypass.${t}`
            if (!TIERS.includes(t as Tier))
                bad(bp, `unknown tier ${JSON.stringify(t)}`)
            else if (!Array.isArray(actors) || !actors.every(isObj))
                bad(bp, 'not a list of bypass actors')
        }
        // With no App to bypass it, the agent ruleset would lock agent/*
        // for everyone.
        const agentBypass = field(full.bypass, 'agent')
        if (
            Array.isArray(full.tiers) &&
            full.tiers.includes('agent') &&
            !(
                Array.isArray(agentBypass) &&
                agentBypass.some(
                    (a) =>
                        field(a, 'actor_type') === 'Integration' &&
                        typeof field(a, 'actor_id') === 'number',
                )
            )
        )
            bad(
                `${at}.bypass.agent`,
                "the agent tier needs the flock's GitHub App: { actor_id: <App ID>, actor_type: 'Integration', bypass_mode: 'always' }",
            )
        out[repo] = full as RepoConfig
    }
    if (errs.length) throw new Error(errs.join('\n'))
    return out
}

// ---- normalisation + diff -------------------------------------------------

/** Order-insensitive canonical form so GitHub's ordering never shows as drift. */
export function normalise(
    r: Ruleset,
    opts: { bypass?: boolean } = {},
): unknown {
    const sortBy = <T>(xs: T[], key: (x: T) => string) =>
        [...xs].sort((a, b) => key(a).localeCompare(key(b)))
    return {
        name: r.name,
        target: r.target,
        enforcement: r.enforcement,
        conditions: r.conditions,
        // GitHub omits bypass_actors from tokens without write access to the
        // repo (the read-only drift App), so the caller can drop the field
        // from both sides rather than report it as drift.
        ...(opts.bypass === false
            ? {}
            : {
                  bypass_actors: sortBy(
                      r.bypass_actors,
                      (a) => `${a.actor_type}:${a.actor_id}:${a.bypass_mode}`,
                  ),
              }),
        rules: sortBy(r.rules, (x) => x.type).map((rule) => {
            const p = rule.parameters
            if (rule.type === 'required_status_checks' && p) {
                return {
                    type: rule.type,
                    parameters: {
                        ...p,
                        required_status_checks: sortBy(
                            p.required_status_checks as Array<{
                                context: string
                            }>,
                            (c: { context: string }) => c.context,
                        ),
                    },
                }
            }
            if (rule.type === 'pull_request' && p) {
                // Org-owned repos echo this back with defaults; we never set it.
                const { dismissal_restriction: _ignored, ...rest } = p
                return { type: rule.type, parameters: rest }
            }
            return rule.parameters
                ? { type: rule.type, parameters: p }
                : { type: rule.type }
        }),
    }
}

function flatten(v: unknown, path = ''): string[] {
    if (v === null || typeof v !== 'object')
        return [`${path} = ${JSON.stringify(v)}`]
    const entries = Array.isArray(v)
        ? v.map((x, i) => [String(i), x] as const)
        : Object.entries(v as Record<string, unknown>)
    if (entries.length === 0)
        return [`${path} = ${Array.isArray(v) ? '[]' : '{}'}`]
    return entries.flatMap(([k, x]) => flatten(x, path ? `${path}.${k}` : k))
}

/** Lines only in `have` ("-") or only in `want` ("+"). Empty means in sync. */
export function diff(have: unknown, want: unknown): string[] {
    const h = new Set(flatten(have))
    const w = new Set(flatten(want))
    return [
        ...[...h].filter((l) => !w.has(l)).map((l) => `- ${l}`),
        ...[...w].filter((l) => !h.has(l)).map((l) => `+ ${l}`),
    ]
}

// ---- merge queue eligibility ------------------------------------------------

/** True when a fleet entry asks for a merge queue (tiered or spelled out). */
export function wantsMergeQueue(cfg: RepoConfig | RawConfig): boolean {
    return isRaw(cfg)
        ? cfg.rulesets.some((r) =>
              r.rules.some((u) => u.type === 'merge_queue'),
          )
        : cfg.mergeQueue === true && cfg.tiers.includes('main')
}

/**
 * Why GitHub cannot give this repo a merge queue, or null when it can or
 * might. Merge queues need an organization owner; a private org repo also
 * needs Enterprise Cloud, which `repos/<repo>` does not reveal, so that case
 * is left to the API. Takes the fields of `gh api repos/<repo>` it reads.
 */
export function mergeQueueIneligible(info: {
    owner: { type: string }
    private: boolean
}): string | null {
    return info.owner.type === 'Organization'
        ? null
        : `owner is a ${info.owner.type}, and merge queues need an organization`
}
