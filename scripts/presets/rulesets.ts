/**
 * `voidflow plan|check|apply rulesets`: the branch rulesets a repo's
 * voidflow.config.ts asks for (its `kind` defaults, overridden by its
 * `rulesets` section), planned, checked or applied against GitHub.
 *
 * Uses the `gh` CLI for auth, so apply as someone with admin on the repo.
 * Rulesets not described in the config are reported and left alone; only the
 * ones listed under `retire` are deleted, and only with --prune. A private
 * repo on a plan without rulesets (GitHub answers 403) is skipped and
 * reported, never counted as drift, so check stays green for it. Asking for a
 * merge queue the repo can't have (not org-owned) fails before anything is
 * written.
 *
 * A tiered config's `environments` get an explicit deployment branch list
 * built from their tiers. Applying one creates a missing environment and
 * keeps its wait timer and admin bypass as they are; policies for branches or
 * tags outside the list are deleted. Its required reviewers are set when the
 * entry names them (`{ tiers, reviewers }`) and kept as they are otherwise;
 * a private repo whose plan can't have them reports them `skipped-plan`. An
 * entry without tiers keeps the branch policy and manages only reviewers.
 * Environments not in the config are never read or changed.
 */

import { toFleet } from '../../config/index.ts'
import {
    desired,
    diff,
    type EnvPolicy,
    type EnvReviewers,
    envBranches,
    envConfig,
    envDiff,
    type Fleet,
    mergeQueueIneligible,
    normalise,
    type Ruleset,
    reviewersDiff,
    reviewersIneligible,
    wantsMergeQueue,
} from '../../rulesets/index.ts'
import { isPlanGated } from '../../rulesets/plan-gate.ts'
import { capture } from '../lib/proc.ts'
import type { PresetCtx } from './context.ts'

async function gh<T = unknown>(args: string[], body?: unknown): Promise<T> {
    const { code, out, err } = await capture(
        ['gh', 'api', ...args],
        body === undefined ? undefined : JSON.stringify(body),
    )
    if (code !== 0) throw new Error(`gh api ${args.join(' ')}: ${err || out}`)
    return (out ? JSON.parse(out) : null) as T
}

export type EnvResponse = {
    can_admins_bypass?: boolean
    deployment_branch_policy: {
        protected_branches: boolean
        custom_branch_policies: boolean
    } | null
    protection_rules?: Array<{
        type: string
        wait_timer?: number
        prevent_self_review?: boolean
        reviewers?: Array<{
            type: string
            reviewer: { id: number; login?: string; slug?: string }
        }>
    }>
}
type BranchPolicy = { id: number; name: string; type?: 'branch' | 'tag' }

const is404 = (e: unknown) => /\(HTTP 404\)/.test(String(e))

async function readEnv(
    repo: string,
    env: string,
): Promise<{
    raw: EnvResponse | null
    policy: EnvPolicy
    ids: BranchPolicy[]
}> {
    const path = `repos/${repo}/environments/${encodeURIComponent(env)}`
    let raw: EnvResponse
    try {
        raw = await gh<EnvResponse>([path])
    } catch (e) {
        if (!is404(e)) throw e
        const none = {
            exists: false,
            protectedBranches: false,
            customBranchPolicies: false,
            branches: [],
            tags: [],
        }
        return { raw: null, policy: none, ids: [] }
    }
    const p = raw.deployment_branch_policy
    const custom = p?.custom_branch_policies === true
    const ids = custom
        ? (
              await gh<Array<{ branch_policies: BranchPolicy[] }>>([
                  `${path}/deployment-branch-policies?per_page=100`,
                  '--paginate',
                  '--slurp',
              ])
          ).flatMap((page) => page.branch_policies)
        : []
    return {
        raw,
        policy: {
            exists: true,
            protectedBranches: p?.protected_branches === true,
            customBranchPolicies: custom,
            branches: ids.filter((b) => b.type !== 'tag').map((b) => b.name),
            tags: ids.filter((b) => b.type === 'tag').map((b) => b.name),
        },
        ids,
    }
}

/** A required reviewer as the environments API takes it. */
export type ReviewerId = { type: 'User' | 'Team'; id: number }

/**
 * The environment's required reviewers by name: users by login, teams as
 * `<owner>/<slug>` (an environment's reviewer teams belong to the repo's org).
 */
export function haveReviewers(
    raw: EnvResponse | null,
    owner: string,
): EnvReviewers {
    const rule = raw?.protection_rules?.find(
        (r) => r.type === 'required_reviewers',
    )
    return {
        reviewers: (rule?.reviewers ?? []).map((r) =>
            r.type === 'Team'
                ? `${owner}/${r.reviewer.slug ?? r.reviewer.id}`
                : (r.reviewer.login ?? String(r.reviewer.id)),
        ),
        preventSelfReview: rule?.prevent_self_review === true,
    }
}

/**
 * The PUT body for an environment: an explicit branch list (or, with
 * `branches` false, its branch policy as it is), the given reviewers when
 * there are any to set, and the rest of its protection (wait timer, admin
 * bypass, and reviewers when none are given) as it is.
 */
export function envPutBody(
    raw: EnvResponse | null,
    reviewers?: { ids: ReviewerId[]; preventSelfReview: boolean },
    branches = true,
): Record<string, unknown> {
    const rules = raw?.protection_rules ?? []
    const wait = rules.find((r) => r.type === 'wait_timer')
    const review = rules.find((r) => r.type === 'required_reviewers')
    const keep = review
        ? {
              prevent_self_review: review.prevent_self_review === true,
              reviewers: (review.reviewers ?? []).map((r) => ({
                  type: r.type,
                  id: r.reviewer.id,
              })),
          }
        : {}
    return {
        ...(wait?.wait_timer !== undefined
            ? { wait_timer: wait.wait_timer }
            : {}),
        ...(reviewers
            ? {
                  prevent_self_review:
                      reviewers.ids.length > 0 && reviewers.preventSelfReview,
                  reviewers: reviewers.ids,
              }
            : keep),
        ...(raw?.can_admins_bypass !== undefined
            ? { can_admins_bypass: raw.can_admins_bypass }
            : {}),
        deployment_branch_policy: branches
            ? { protected_branches: false, custom_branch_policies: true }
            : (raw?.deployment_branch_policy ?? null),
    }
}

/** Look up the id the environments API wants for a login or `org/team`. */
async function reviewerId(name: string): Promise<ReviewerId> {
    if (name.includes('/')) {
        const [org, slug] = name.split('/')
        const t = await gh<{ id: number }>([`orgs/${org}/teams/${slug}`])
        return { type: 'Team', id: t.id }
    }
    const u = await gh<{ id: number }>([`users/${name}`])
    return { type: 'User', id: u.id }
}

/**
 * Set an explicit branch list (unless `want` is undefined, which keeps the
 * branch policy) and the given reviewers, keeping the rest of the
 * environment's protection.
 */
async function writeEnv(
    repo: string,
    env: string,
    have: { raw: EnvResponse | null; policy: EnvPolicy; ids: BranchPolicy[] },
    want: string[] | undefined,
    reviewers?: EnvReviewers,
) {
    const path = `repos/${repo}/environments/${encodeURIComponent(env)}`
    await gh(
        ['-X', 'PUT', path, '--input', '-'],
        envPutBody(
            have.raw,
            reviewers && {
                ids: await Promise.all(reviewers.reviewers.map(reviewerId)),
                preventSelfReview: reviewers.preventSelfReview,
            },
            want !== undefined,
        ),
    )
    if (want === undefined) return
    // Switching to custom policies may keep earlier ones; reread before diffing.
    const { ids } = await readEnv(repo, env)
    // Add the missing policies before deleting the obsolete ones. An old
    // pattern (say `*`) may be what lets a wanted branch deploy; if a POST
    // fails, it should still be there. Until the first POST lands, a repo that
    // had no custom policies deploys from nowhere (GitHub only takes policies
    // on an environment already set to custom ones), so a failed run is
    // finished by running again.
    const kept = ids.filter((b) => b.type !== 'tag').map((b) => b.name)
    for (const name of want.filter((b) => !kept.includes(b)))
        await gh(
            [
                '-X',
                'POST',
                `${path}/deployment-branch-policies`,
                '--input',
                '-',
            ],
            {
                name,
                type: 'branch',
            },
        )
    for (const b of ids.filter(
        (b) => b.type === 'tag' || !want.includes(b.name),
    ))
        await gh(['-X', 'DELETE', `${path}/deployment-branch-policies/${b.id}`])
}
/** One call against the GitHub rulesets API; throws with `(HTTP nnn)` on failure. */
export type RulesetApi = <T = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
) => Promise<T>

export type RulesetOutcome = {
    name: string
    kind: 'ok' | 'create' | 'update' | 'retire' | 'unmanaged'
    /** True when the change was written. */
    done: boolean
}

/**
 * Plan (and with `apply`, write) one repo's rulesets against `fleet`. Shared
 * by `voidflow apply rulesets` and `voidflow init --preset rulesets`. A repo that is
 * private on a plan without rulesets comes back `gated`, never as drift.
 */
export async function syncRepo(
    api: RulesetApi,
    repo: string,
    fleet: Fleet,
    opts: { apply: boolean; prune: boolean },
    log: (line: string) => void,
): Promise<{
    drift: number
    gated: boolean
    outcomes: RulesetOutcome[]
    /** Rulesets whose bypass_actors this token could not read, so were not compared. */
    unseen: string[]
}> {
    let drift = 0
    const outcomes: RulesetOutcome[] = []
    const unseen: string[] = []
    let listed: Array<{ id: number; name: string }>
    try {
        listed = await api<typeof listed>('GET', `repos/${repo}/rulesets`)
    } catch (e) {
        if (!isPlanGated(String(e))) throw e
        log('  skipped: private repo on a plan without rulesets (HTTP 403)')
        return { drift, gated: true, outcomes, unseen }
    }
    const matched = new Set<number>()

    for (const { ruleset, aka } of desired(repo, fleet)) {
        const hit = listed.find(
            (r) => r.name === ruleset.name || aka.includes(r.name),
        )
        if (!hit) {
            drift++
            log(`+ create "${ruleset.name}"`)
            if (opts.apply) {
                await api('POST', `repos/${repo}/rulesets`, ruleset)
                log('  created')
            }
            outcomes.push({
                name: ruleset.name,
                kind: 'create',
                done: opts.apply,
            })
            continue
        }
        matched.add(hit.id)
        const have = await api<Ruleset>(
            'GET',
            `repos/${repo}/rulesets/${hit.id}`,
        )
        // A read-only token gets no bypass_actors back; compare the rest.
        const bypass = Array.isArray(have.bypass_actors)
        if (!bypass) {
            unseen.push(ruleset.name)
            log(
                `  note "${ruleset.name}": bypass_actors not visible to this token, not compared`,
            )
        }
        const lines = diff(
            normalise(have, { bypass }),
            normalise(ruleset, { bypass }),
        )
        if (lines.length === 0) {
            log(`  ok "${ruleset.name}"`)
            outcomes.push({ name: ruleset.name, kind: 'ok', done: false })
            continue
        }
        drift++
        log(`~ update "${hit.name}" (id ${hit.id})`)
        for (const l of lines) log(`    ${l}`)
        if (opts.apply) {
            await api('PUT', `repos/${repo}/rulesets/${hit.id}`, ruleset)
            log('  updated')
        }
        outcomes.push({
            name: ruleset.name,
            kind: 'update',
            done: opts.apply,
        })
    }

    const retire = new Set(fleet[repo].retire)
    for (const r of listed.filter((r) => !matched.has(r.id))) {
        if (!retire.has(r.name)) {
            log(`? unmanaged ruleset "${r.name}" (id ${r.id}), left alone`)
            outcomes.push({ name: r.name, kind: 'unmanaged', done: false })
            continue
        }
        drift++
        log(
            `- retire "${r.name}" (id ${r.id})${opts.prune ? '' : ' (needs --prune)'}`,
        )
        const done = opts.apply && opts.prune
        if (done) {
            await api('DELETE', `repos/${repo}/rulesets/${r.id}`)
            log('  deleted')
        }
        outcomes.push({ name: r.name, kind: 'retire', done })
    }
    return { drift, gated: false, outcomes, unseen }
}

/**
 * Plan (and with `apply`, write) a tiered repo's environment branch policies;
 * returns the number that differ. Only `voidflow apply rulesets` does this, not
 * `voidflow init --preset rulesets`.
 */
async function syncEnvs(
    repo: string,
    cfg: Fleet[string],
    apply: boolean,
): Promise<number> {
    // Raw configs pass through checkFleet unvalidated beyond their rulesets,
    // so an `environments` field on one is not ours to read.
    const envs = 'rulesets' in cfg ? [] : Object.entries(cfg.environments)
    if (envs.length === 0) return 0
    let drift = 0
    const info = await gh<{
        default_branch: string
        private: boolean
        owner: { login: string; type: string }
    }>([`repos/${repo}`])
    // Only worth an extra call when some environment asks for reviewers.
    let gate: string | null = null
    if (envs.some(([, spec]) => envConfig(spec).reviewers !== undefined)) {
        let plan: string | undefined
        if (info.private && info.owner.type === 'Organization')
            plan = await gh<{ plan?: { name?: string } }>([
                `orgs/${info.owner.login}`,
            ])
                .then((o) => o.plan?.name)
                .catch(() => undefined)
        gate = reviewersIneligible(info, plan)
    }
    for (const [env, spec] of envs) {
        const cfg = envConfig(spec)
        // No tiers: the branch policy is not ours, only the reviewers are.
        const want = cfg.tiers && envBranches(cfg.tiers, info.default_branch)
        const have = await readEnv(repo, env)
        const lines = want
            ? envDiff(have.policy, want)
            : have.policy.exists
              ? []
              : ['+ environment (missing)']
        // Reviewers are compared only when the config names them, and the
        // repo's plan can have them; otherwise they are kept as they are.
        let reviewers: EnvReviewers | undefined
        if (cfg.reviewers !== undefined && gate)
            console.log(
                `  skipped-plan environment "${env}" reviewers: ${gate}`,
            )
        else if (cfg.reviewers !== undefined) {
            reviewers = {
                reviewers: cfg.reviewers,
                preventSelfReview: cfg.preventSelfReview === true,
            }
            lines.push(
                ...reviewersDiff(
                    haveReviewers(have.raw, info.owner.login),
                    reviewers,
                ),
            )
        }
        const what = [
            want
                ? `deploys from ${want.join(', ')} only`
                : 'branch policy kept',
            ...(reviewers
                ? [
                      reviewers.reviewers.length > 0
                          ? `reviewed by ${reviewers.reviewers.join(', ')}`
                          : 'no required reviewers',
                  ]
                : []),
        ].join('; ')
        if (lines.length === 0) {
            console.log(`  ok environment "${env}" (${what})`)
            continue
        }
        drift++
        console.log(`~ environment "${env}": ${what}`)
        for (const l of lines) console.log(`    ${l}`)
        if (apply) {
            await writeEnv(repo, env, have, want, reviewers)
            console.log('  updated')
        }
    }
    return drift
}

/** Plan, check or apply the repo's rulesets; returns the exit code. */
export async function rulesets(ctx: PresetCtx): Promise<number> {
    const { repo } = ctx
    const apply = ctx.verb === 'apply'
    let fleet: Fleet
    try {
        fleet = toFleet(ctx.cfg, repo)
    } catch (e) {
        console.error(`${ctx.file}: ${(e as Error).message}`)
        return 2
    }

    // Fail before any write if the repo wants a merge queue GitHub can't give it.
    if (wantsMergeQueue(fleet[repo])) {
        let info: { owner: { type: string }; private: boolean } | undefined
        try {
            info = await gh<{ owner: { type: string }; private: boolean }>([
                `repos/${repo}`,
            ])
        } catch (e) {
            // Without access to the repo, the rulesets call below reports it.
            console.log(
                `note ${repo}: merge queue eligibility not checked (${e})`,
            )
        }
        const why = info && mergeQueueIneligible(info)
        if (why) {
            console.error(`${repo}: mergeQueue: true, but ${why}`)
            return 2
        }
        if (info?.private)
            console.log(
                `note ${repo}: private org repo; a merge queue needs Enterprise Cloud`,
            )
    }

    const api: RulesetApi = (method, path, body) =>
        gh(
            method === 'GET' ? [path] : ['-X', method, path, '--input', '-'],
            body,
        )

    const r = await syncRepo(
        api,
        repo,
        fleet,
        { apply, prune: ctx.prune },
        (l) => console.log(l),
    )
    let drift = r.drift
    if (r.gated)
        console.log(`\nskipped ${repo}: private repo without ruleset support`)
    else drift += await syncEnvs(repo, fleet[repo], apply)

    // A check that could not compare something must not read as a clean one.
    const partial =
        r.unseen.length > 0
            ? `partial: bypass_actors not compared for ${r.unseen.length} ruleset(s); this token cannot read them (needs admin on ${repo})`
            : null
    const verdict =
        drift === 0
            ? partial
                ? 'in sync for what was compared'
                : 'in sync'
            : `${drift} ruleset(s) or environment(s) ${apply ? 'changed' : `differ (${ctx.applyHint})`}`
    console.log(`\n${verdict}${partial ? `\n${partial}` : ''}`)
    return ctx.verb === 'check' && drift > 0 ? 1 : 0
}
