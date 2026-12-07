import { describe, expect, test } from 'bun:test'
import {
    app,
    build,
    checkFleet,
    desired,
    diff,
    type EnvPolicy,
    envBranches,
    envConfig,
    envDiff,
    type Fleet,
    mergeQueueIneligible,
    normalise,
    type RepoConfig,
    type Ruleset,
    reviewersDiff,
    reviewersIneligible,
    tool,
    wantsMergeQueue,
} from '../rulesets/index.ts'
import { isPlanGated } from '../rulesets/plan-gate.ts'
import {
    type EnvResponse,
    envPutBody,
    haveReviewers,
    type RulesetApi,
    syncRepo,
} from '../scripts/presets/rulesets.ts'

describe('syncRepo with a token that cannot read bypass_actors', () => {
    test('reports which rulesets were not fully compared', async () => {
        const repo = 'taraxvoid/queeromaha'
        const fleet: Fleet = { [repo]: REPOS[repo] as RepoConfig }
        const live = desired(repo, fleet).map(({ ruleset }, i) => {
            const have = structuredClone(ruleset) as Partial<Ruleset>
            delete have.bypass_actors
            return { id: i + 1, ...have }
        })
        const api = (async (_method: string, path: string) => {
            if (path === `repos/${repo}/rulesets`) return live
            const id = Number(path.split('/').pop())
            return live.find((r) => r.id === id)
        }) as RulesetApi
        const r = await syncRepo(
            api,
            repo,
            fleet,
            { apply: false, prune: false },
            () => {},
        )
        expect(r.drift).toBe(0)
        expect(r.unseen.length).toBeGreaterThan(0)
        expect(r.unseen).toEqual(live.map((l) => l.name as string))
    })
})

// A fleet as an infra repo would pass it with --config: sites on a
// single main, and voidflow's release channels.
const site = (over: Partial<RepoConfig> = {}) =>
    tool({ retire: ['next (staging)', 'live (prod)'], ...over })
const REPOS: Record<string, RepoConfig> = {
    'taraxvoid/queeromaha': site({
        bypass: { main: [app(85455)] },
    }),
    'taraxvoid/soundry': site({
        bypass: { main: [app(85455), app(1236702)] },
        aka: { main: ['main (live)'] },
    }),
    'taraxvoid/synthomaha': site({ bypass: { main: [app(85455)] } }),
    'taraxvoid/taraxvoid.net': site(),
    'taraxvoid/voidflow': {
        tiers: ['main', 'prerelease', 'maintenance'],
        checks: ['Validation', 'Unit tests'],
        codeowners: false,
        linearHistory: false,
        mergeQueue: false,
        bypass: {},
        aka: { main: ['main/prod'] },
        retire: [],
        environments: { npm: ['main', 'prerelease', 'maintenance'] },
    },
}

const statusCheckParams = <T>(r: ReturnType<typeof build>): T => {
    const rule = r.rules.find((x) => x.type === 'required_status_checks')
    if (!rule) throw new Error('required_status_checks rule missing')
    return rule.parameters as T
}

const statusChecks = (r: ReturnType<typeof build>) =>
    statusCheckParams<{
        required_status_checks: Array<{ context: string }>
    }>(r).required_status_checks.map((c) => c.context)

describe('canonical rulesets', () => {
    test('main is squash-only with linear history and no unreviewed bypass', () => {
        const r = build('main', REPOS['taraxvoid/synthomaha'])
        expect(r.rules.map((x) => x.type)).toContain('required_linear_history')
        const pr = r.rules.find((x) => x.type === 'pull_request')
        expect(pr?.parameters?.allowed_merge_methods).toEqual(['squash'])
        expect(
            r.bypass_actors.filter(
                (a) =>
                    a.actor_type === 'RepositoryRole' &&
                    a.bypass_mode === 'always',
            ),
        ).toEqual([])
    })

    test('every tier of every site requires the reusable workflow check name', () => {
        for (const repo of Object.keys(REPOS)) {
            for (const { ruleset } of desired(repo, REPOS)) {
                const names = statusChecks(ruleset)
                // Bare "Validate" / "pr-checks" never reports from site-ci.yml.
                expect(names).not.toContain('Validate')
                expect(names).not.toContain('pr-checks')
            }
        }
        expect(
            statusChecks(build('live', REPOS['taraxvoid/soundry'])),
        ).toContain('validate / Validate')
    })

    test('live has no bypass actors unless configured', () => {
        expect(
            build('live', REPOS['taraxvoid/synthomaha']).bypass_actors,
        ).toEqual([])
    })

    test('sites manage only main and retire next/live', () => {
        for (const repo of ['queeromaha', 'soundry', 'synthomaha']) {
            const cfg = REPOS[`taraxvoid/${repo}`]
            expect(cfg.tiers).toEqual(['main'])
            expect(cfg.retire).toEqual(['next (staging)', 'live (prod)'])
        }
    })

    test('merge queue is only required where configured (org-owned repos)', () => {
        const queueOf = (cfg: RepoConfig) =>
            build('main', cfg).rules.find((x) => x.type === 'merge_queue')
        for (const repo of Object.keys(REPOS))
            expect(queueOf(REPOS[repo])).toBeUndefined()
        expect(
            queueOf(tool({ mergeQueue: true }))?.parameters?.merge_method,
        ).toBe('SQUASH')
        expect(
            queueOf(tool({ mergeQueue: true, linearHistory: false }))
                ?.parameters?.merge_method,
        ).toBe('MERGE')
        expect(
            build('next', tool({ mergeQueue: true })).rules.some(
                (x) => x.type === 'merge_queue',
            ),
        ).toBe(false)
    })

    test('names within a repo are unique', () => {
        for (const repo of Object.keys(REPOS)) {
            const names = desired(repo, REPOS).map((d) => d.ruleset.name)
            expect(new Set(names).size).toBe(names.length)
        }
    })
})

describe('normalise', () => {
    test('ignores the dismissal_restriction default that org-owned repos echo back', () => {
        const want = build('main', REPOS['taraxvoid/queeromaha'])
        const have = structuredClone(want)
        const pr = have.rules.find((x) => x.type === 'pull_request')
        if (pr?.parameters)
            pr.parameters.dismissal_restriction = {
                enabled: false,
                allowed_actors: [],
            }
        expect(diff(normalise(have), normalise(want))).toEqual([])
    })
})

describe('normalise without bypass_actors', () => {
    test('a read-only API response (no bypass_actors) neither throws nor drifts when bypass is skipped', () => {
        const want = build('main', REPOS['taraxvoid/queeromaha'])
        const have = structuredClone(want) as Partial<Ruleset>
        delete have.bypass_actors
        const opts = { bypass: false }
        expect(
            diff(normalise(have as Ruleset, opts), normalise(want, opts)),
        ).toEqual([])
    })
})

describe('diff', () => {
    test('is empty for the same ruleset in a different order', () => {
        const a = build('next', REPOS['taraxvoid/queeromaha'])
        const b = structuredClone(a)
        b.rules.reverse()
        b.bypass_actors.reverse()
        expect(diff(normalise(a), normalise(b))).toEqual([])
    })

    test('reports a changed status check', () => {
        const a = build('next', REPOS['taraxvoid/synthomaha'])
        const b = structuredClone(a)
        ;(
            b.rules.find((x) => x.type === 'required_status_checks')!
                .parameters as any
        ).required_status_checks[0].context = 'pr-checks'
        const lines = diff(normalise(b), normalise(a))
        expect(
            lines.some((l) => l.startsWith('- ') && l.includes('pr-checks')),
        ).toBe(true)
        expect(
            lines.some(
                (l) => l.startsWith('+ ') && l.includes('validate / Validate'),
            ),
        ).toBe(true)
    })
})

describe('voidflow release channels', () => {
    const cfg = REPOS['taraxvoid/voidflow']
    const mergeMethods = (r: ReturnType<typeof build>) =>
        r.rules.find((x) => x.type === 'pull_request')?.parameters
            ?.allowed_merge_methods as string[]

    test('main drops linear history and allows merge commits for promotion, no rebase', () => {
        const r = build('main', cfg)
        expect(r.rules.map((x) => x.type)).not.toContain(
            'required_linear_history',
        )
        expect(mergeMethods(r)).toEqual(['squash', 'merge'])
    })

    test('sites are byte-for-byte unchanged: linear history, squash only', () => {
        for (const repo of ['queeromaha', 'soundry', 'synthomaha']) {
            const r = build('main', REPOS[`taraxvoid/${repo}`])
            expect(r.rules.map((x) => x.type)).toContain(
                'required_linear_history',
            )
            expect(mergeMethods(r)).toEqual(['squash'])
        }
    })

    test('prerelease protects next, allows merge commits for back-merges, no linear history', () => {
        const r = build('prerelease', cfg)
        expect(r.name).toBe('next (prerelease)')
        expect(r.conditions.ref_name.include).toEqual(['refs/heads/next'])
        expect(mergeMethods(r)).toEqual(['squash', 'merge'])
        expect(r.rules.map((x) => x.type)).not.toContain(
            'required_linear_history',
        )
    })

    test('maintenance protects release/* and is squash only', () => {
        const r = build('maintenance', cfg)
        expect(r.name).toBe('release/* (maintenance)')
        expect(r.conditions.ref_name.include).toEqual(['refs/heads/release/*'])
        expect(mergeMethods(r)).toEqual(['squash'])
    })

    test('release branches block deletion and force-push, require the repo checks, no deploy-key bypass', () => {
        for (const tier of ['main', 'prerelease', 'maintenance'] as const) {
            const r = build(tier, cfg)
            const types = r.rules.map((x) => x.type)
            expect(types).toContain('deletion')
            expect(types).toContain('non_fast_forward')
            expect(statusChecks(r)).toEqual(['Validation', 'Unit tests'])
            expect(
                r.bypass_actors.some((a) => a.actor_type === 'DeployKey'),
            ).toBe(false)
        }
    })

    test('only maintenance may be created without passing checks (a fresh release/N.x has none)', () => {
        const create = (tier: 'main' | 'prerelease' | 'maintenance') =>
            statusCheckParams<{ do_not_enforce_on_create: boolean }>(
                build(tier, cfg),
            ).do_not_enforce_on_create
        expect(create('maintenance')).toBe(true)
        expect(create('main')).toBe(false)
        expect(create('prerelease')).toBe(false)
    })

    test('voidflow manages main, prerelease and maintenance', () => {
        expect(cfg.tiers).toEqual(['main', 'prerelease', 'maintenance'])
    })
})

describe('raw rulesets (another fleet, --config)', () => {
    const live: Ruleset = {
        name: 'prod (live)',
        target: 'branch',
        enforcement: 'active',
        conditions: {
            ref_name: {
                include: ['refs/heads/live', 'refs/heads/promote/*'],
                exclude: [],
            },
        },
        bypass_actors: [
            {
                actor_id: null,
                actor_type: 'OrganizationAdmin',
                bypass_mode: 'always',
            },
        ],
        rules: [
            { type: 'deletion' },
            {
                type: 'required_deployments',
                parameters: { required_deployment_environments: ['staging'] },
            },
        ],
    }
    const fleet: Fleet = {
        'example-org/site': { rulesets: [live], retire: ['old'] },
        'taraxvoid/voidflow': REPOS['taraxvoid/voidflow'],
    }

    test('are wanted verbatim, never adopted under another name', () => {
        expect(desired('example-org/site', fleet)).toEqual([
            { ruleset: live, aka: [] },
        ])
    })

    test('tiered repos in the same fleet still build from tiers', () => {
        expect(desired('taraxvoid/voidflow', fleet)).toEqual(
            desired('taraxvoid/voidflow', REPOS),
        )
    })

    test("show no drift against GitHub's copy, extra fields and order aside", () => {
        const fromApi = {
            ...live,
            id: 1,
            source: 'example-org/site',
            node_id: 'x',
            rules: [...live.rules].reverse(),
        }
        expect(diff(normalise(fromApi), normalise(live))).toEqual([])
    })

    test('checkFleet accepts tiered and raw rulesets', () => {
        expect(checkFleet(REPOS)).toEqual(REPOS)
        expect(checkFleet(fleet)).toEqual(fleet)
    })

    test("checkFleet fills a tiered repo's missing fields from tool()", () => {
        expect(checkFleet({ 'a/b': {} })['a/b']).toEqual(tool())
        expect(checkFleet({ 'a/b': { codeowners: false } })['a/b']).toEqual(
            tool({ codeowners: false }),
        )
    })

    test('checkFleet names every problem by its path', () => {
        let msg = ''
        try {
            checkFleet({
                nope: { rulesets: [], retire: [] },
                'a/b': { rulesets: [{ name: '', rules: {} }] },
                'a/c': {
                    ...REPOS['taraxvoid/voidflow'],
                    tiers: ['main', 'dev'],
                },
                'a/d': { checks: 'validate', codeowners: 'yes' },
                'a/e': { linearhistory: false },
                'a/f': { environments: { prod: [], npm: ['main', 'stable'] } },
                'a/g': { environments: ['prod'] },
                'a/h': { environments: { '': ['main'] } },
                'a/i': { bypass: { main: {}, dev: [] } },
                'a/j': { rulesets: [], retire: [], tiers: ['main'] },
                'a/k': {
                    environments: {
                        prod: { tiers: ['main'], reviewer: ['x'] },
                        preview: { reviewers: 'x' },
                        uat: {},
                        staging: {
                            tiers: ['agent'],
                            reviewers: [
                                'a',
                                'A',
                                'org/team',
                                'not a name',
                                'a/b/c',
                                'my_org/ops',
                            ],
                            preventSelfReview: 'yes',
                        },
                        dev: { tiers: ['main'], preventSelfReview: true },
                        qa: {
                            tiers: ['main'],
                            reviewers: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
                        },
                    },
                },
            })
        } catch (e) {
            msg = (e as Error).message
        }
        for (const want of [
            '"nope": key is not owner/name',
            '"a/b".rulesets[0].name: missing',
            '"a/b".rulesets[0].conditions.ref_name.include: not a list',
            '"a/b".rulesets[0].rules: not a list',
            '"a/b".retire: not a list',
            '"a/c".tiers[1]: unknown tier "dev"',
            '"a/d".checks: not a list',
            '"a/d".codeowners: not a boolean',
            '"a/e".linearhistory: unknown field',
            '"a/f".environments."prod": not a non-empty list of tiers',
            '"a/f".environments."npm"[1]: unknown tier "stable"',
            '"a/g".environments: not a object',
            '"a/h".environments."": missing environment name',
            '"a/i".bypass.main: not a list of bypass actors',
            '"a/i".bypass.dev: unknown tier "dev"',
            '"a/j".tiers: unknown field',
            '"a/k".environments."prod".reviewer: unknown field',
            '"a/k".environments."preview".reviewers: not a list of names',
            '"a/k".environments."uat": needs tiers or reviewers',
            '"a/k".environments."staging".tiers[0]: agent branches never deploy',
            '"a/k".environments."staging".reviewers[1]: listed twice',
            '"a/k".environments."staging".reviewers[3]: "not a name" is not a login or org/team-slug',
            '"a/k".environments."staging".reviewers[4]: "a/b/c" is not a login or org/team-slug',
            '"a/k".environments."staging".reviewers[5]: "my_org/ops" is not a login or org/team-slug',
            '"a/k".environments."staging".preventSelfReview: not a boolean',
            '"a/k".environments."dev".preventSelfReview: needs reviewers',
            '"a/k".environments."qa".reviewers: GitHub allows at most 6',
        ]) {
            expect(msg).toContain(want)
        }
    })
})

describe('tool()', () => {
    const cfg = tool()

    test('is a main-only repo requiring tool-ci and CODEOWNERS', () => {
        expect(cfg).toEqual({
            tiers: ['main'],
            checks: ['validate / Validate'],
            codeowners: true,
            linearHistory: true,
            mergeQueue: false,
            bypass: {},
            aka: {},
            retire: [],
            environments: {},
        })
    })

    test('main ruleset: code owner review, squash only', () => {
        const r = build('main', cfg)
        expect(statusChecks(r)).toEqual(['validate / Validate'])
        const pr = r.rules.find((x) => x.type === 'pull_request')
        expect(pr?.parameters?.require_code_owner_review).toBe(true)
        expect(pr?.parameters?.allowed_merge_methods).toEqual(['squash'])
    })
})

describe('taraxvoid.net', () => {
    test('deploys via voidflow: no app bypass', () => {
        const r = build('main', REPOS['taraxvoid/taraxvoid.net'])
        expect(
            r.bypass_actors.some((a) => a.actor_type === 'Integration'),
        ).toBe(false)
        expect(statusChecks(r)).toEqual(['validate / Validate'])
    })
})

describe('isPlanGated', () => {
    test('recognises the 403 GitHub returns for rulesets on a private repo without Pro', () => {
        expect(
            isPlanGated(
                'gh api repos/taraxvoid/trailguide/rulesets: {"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","status":"403"}gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)',
            ),
        ).toBe(true)
    })

    test('does not swallow other errors, including other 403s', () => {
        expect(
            isPlanGated(
                'gh: Resource not accessible by integration (HTTP 403)',
            ),
        ).toBe(false)
        expect(isPlanGated('gh: Not Found (HTTP 404)')).toBe(false)
    })
})

describe('wantsMergeQueue', () => {
    test('is true only for a tiered repo with mergeQueue on main', () => {
        expect(wantsMergeQueue(tool({ mergeQueue: true }))).toBe(true)
        expect(wantsMergeQueue(tool())).toBe(false)
        expect(
            wantsMergeQueue(tool({ mergeQueue: true, tiers: ['next'] })),
        ).toBe(false)
    })

    test('sees a merge_queue rule in a spelled-out ruleset', () => {
        const rs = (type: string) =>
            ({
                name: 'main',
                target: 'branch',
                enforcement: 'active',
                conditions: { ref_name: { include: [], exclude: [] } },
                bypass_actors: [],
                rules: [{ type }],
            }) as Ruleset
        expect(
            wantsMergeQueue({ rulesets: [rs('merge_queue')], retire: [] }),
        ).toBe(true)
        expect(
            wantsMergeQueue({ rulesets: [rs('deletion')], retire: [] }),
        ).toBe(false)
    })
})

describe('mergeQueueIneligible', () => {
    test('refuses a user-owned repo', () => {
        expect(
            mergeQueueIneligible({ owner: { type: 'User' }, private: false }),
        ).toMatch(/User.*organization/)
    })

    test('allows org repos, public or private (the plan is left to the API)', () => {
        expect(
            mergeQueueIneligible({
                owner: { type: 'Organization' },
                private: false,
            }),
        ).toBeNull()
        expect(
            mergeQueueIneligible({
                owner: { type: 'Organization' },
                private: true,
            }),
        ).toBeNull()
    })
})

describe('environment branch policies', () => {
    const missing: EnvPolicy = {
        exists: false,
        protectedBranches: false,
        customBranchPolicies: false,
        branches: [],
        tags: [],
    }
    const env = (over: Partial<EnvPolicy>): EnvPolicy => ({
        ...missing,
        exists: true,
        ...over,
    })
    const npm = envBranches(
        envConfig(REPOS['taraxvoid/voidflow'].environments.npm).tiers ?? [],
        'main',
    )

    test('voidflow publishes to npm from main, next and release/* only', () => {
        expect(npm).toEqual(['main', 'next', 'release/*'])
    })

    test('the main tier uses the actual default branch name, and tiers on one branch collapse', () => {
        expect(envBranches(['main'], 'trunk')).toEqual(['trunk'])
        expect(envBranches(['next', 'prerelease'], 'main')).toEqual(['next'])
    })

    test('an explicit list that matches is in sync', () => {
        expect(
            envDiff(env({ customBranchPolicies: true, branches: npm }), npm),
        ).toEqual([])
    })

    test('"protected branches only" is drift, since it reads classic protection rather than rulesets', () => {
        expect(envDiff(env({ protectedBranches: true }), ['main'])).toEqual([
            '- protected branches only',
            '+ selected branches',
            '+ branch main',
        ])
    })

    test('no policy at all says every branch may deploy', () => {
        expect(envDiff(env({}), ['main'])).toEqual([
            '- any branch may deploy',
            '+ selected branches',
            '+ branch main',
        ])
    })

    test('a missing environment is reported, extra branches and tag policies are dropped', () => {
        expect(envDiff(missing, ['main'])).toEqual([
            '+ environment (missing)',
            '+ branch main',
        ])
        expect(
            envDiff(
                env({
                    customBranchPolicies: true,
                    branches: ['main', 'feature/*'],
                    tags: ['v*'],
                }),
                ['main'],
            ),
        ).toEqual(['- branch feature/*', '- tag v*'])
    })
})

describe('environment reviewers', () => {
    const none = { reviewers: [], preventSelfReview: false }

    test('checkFleet accepts the object form next to the list form', () => {
        const environments = {
            npm: ['main'],
            prod: {
                tiers: ['main'],
                reviewers: ['taraxvoid', 'ravenflight/ops', 'mona-cat_octo'],
                preventSelfReview: false,
            },
            staging: { tiers: ['main'] },
            // Reviewers alone: PR branches keep deploying to preview.
            preview: { reviewers: ['taraxvoid'] },
        }
        expect(checkFleet({ 'a/b': { environments } })['a/b']).toMatchObject({
            environments,
        })
    })

    test('envConfig reads both forms', () => {
        expect(envConfig(['main'])).toEqual({ tiers: ['main'] })
        expect(envConfig({ tiers: ['main'], reviewers: [] })).toEqual({
            tiers: ['main'],
            reviewers: [],
        })
    })

    test('matching reviewers are in sync, whatever their case and order', () => {
        expect(
            reviewersDiff(
                { reviewers: ['TaraXVoid', 'o/ops'], preventSelfReview: false },
                { reviewers: ['o/ops', 'taraxvoid'], preventSelfReview: false },
            ),
        ).toEqual([])
    })

    test('added and removed reviewers and self-review show as drift', () => {
        expect(
            reviewersDiff(
                { reviewers: ['old'], preventSelfReview: false },
                { reviewers: ['new'], preventSelfReview: true },
            ),
        ).toEqual(['- reviewer old', '+ reviewer new', '+ prevent self-review'])
        expect(
            reviewersDiff(none, { reviewers: ['a'], preventSelfReview: false }),
        ).toEqual(['+ reviewer a'])
    })

    test('an empty list removes reviewers, and self-review is moot without them', () => {
        expect(
            reviewersDiff({ reviewers: ['a'], preventSelfReview: true }, none),
        ).toEqual(['- reviewer a'])
        expect(reviewersDiff(none, none)).toEqual([])
    })

    test('only private repos without Enterprise are plan-gated', () => {
        const org = { type: 'Organization' }
        const user = { type: 'User' }
        expect(reviewersIneligible({ owner: user, private: false })).toBeNull()
        expect(
            reviewersIneligible({ owner: org, private: false }, 'free'),
        ).toBeNull()
        expect(reviewersIneligible({ owner: user, private: true })).toContain(
            'personal account',
        )
        expect(reviewersIneligible({ owner: org, private: true }, 'team')).toBe(
            'private repo on the team plan; required reviewers need GitHub Enterprise',
        )
        expect(
            reviewersIneligible({ owner: org, private: true }, 'enterprise'),
        ).toBeNull()
        // An org plan only owners can read: left to the API.
        expect(reviewersIneligible({ owner: org, private: true })).toBeNull()
    })

    const raw: EnvResponse = {
        can_admins_bypass: false,
        deployment_branch_policy: null,
        protection_rules: [
            { type: 'wait_timer', wait_timer: 5 },
            {
                type: 'required_reviewers',
                prevent_self_review: false,
                reviewers: [
                    { type: 'User', reviewer: { id: 1, login: 'taraxvoid' } },
                    { type: 'Team', reviewer: { id: 2, slug: 'ops' } },
                ],
            },
        ],
    }

    test('haveReviewers names users by login and teams by the repo owner', () => {
        expect(haveReviewers(raw, 'org')).toEqual({
            reviewers: ['taraxvoid', 'org/ops'],
            preventSelfReview: false,
        })
        expect(haveReviewers(null, 'org')).toEqual(none)
    })

    test('without reviewers to set, the PUT keeps the existing protection', () => {
        expect(envPutBody(raw)).toEqual({
            wait_timer: 5,
            prevent_self_review: false,
            reviewers: [
                { type: 'User', id: 1 },
                { type: 'Team', id: 2 },
            ],
            can_admins_bypass: false,
            deployment_branch_policy: {
                protected_branches: false,
                custom_branch_policies: true,
            },
        })
    })

    test('with reviewers to set, the PUT replaces them and keeps the rest', () => {
        const body = envPutBody(raw, {
            ids: [{ type: 'User', id: 9 }],
            preventSelfReview: true,
        })
        expect(body.reviewers).toEqual([{ type: 'User', id: 9 }])
        expect(body.prevent_self_review).toBe(true)
        expect(body.wait_timer).toBe(5)
        const cleared = envPutBody(raw, { ids: [], preventSelfReview: true })
        expect(cleared.reviewers).toEqual([])
        expect(cleared.prevent_self_review).toBe(false)
    })

    test('an entry without tiers keeps the branch policy in the PUT', () => {
        const ids = {
            ids: [{ type: 'User' as const, id: 9 }],
            preventSelfReview: false,
        }
        const policy = {
            protected_branches: false,
            custom_branch_policies: true,
        }
        expect(
            envPutBody({ ...raw, deployment_branch_policy: policy }, ids, false)
                .deployment_branch_policy,
        ).toEqual(policy)
        // Open to every branch, or a new environment: stays open.
        expect(envPutBody(raw, ids, false).deployment_branch_policy).toBeNull()
        expect(envPutBody(null, ids, false).deployment_branch_policy).toBeNull()
    })
})

describe('agent tier', () => {
    const AVIARY = app(6028648)
    const cfg = tool({ tiers: ['main', 'agent'], bypass: { agent: [AVIARY] } })

    test('only the App may create or push agent/** branches', () => {
        const r = build('agent', cfg)
        expect(r.name).toBe('agent/** (agents)')
        // Nested, for crow's agent/crow/<slug>.
        expect(r.conditions.ref_name.include).toEqual(['refs/heads/agent/**/*'])
        expect(r.bypass_actors).toEqual([AVIARY])
        expect(r.rules.map((x) => x.type).sort()).toEqual([
            'creation',
            'update',
        ])
    })

    test('leaves deletion open and adds no PR or check rules', () => {
        const types = build('agent', cfg).rules.map((x) => x.type)
        for (const t of ['deletion', 'pull_request', 'required_status_checks'])
            expect(types).not.toContain(t)
    })

    test("main's bypass is not widened by the App", () => {
        expect(build('main', cfg).bypass_actors).not.toContainEqual(AVIARY)
    })

    test('checkFleet accepts the tier with an App in bypass.agent', () => {
        expect(checkFleet({ 'a/b': cfg })['a/b']).toEqual(cfg)
    })

    test('checkFleet refuses the tier without an App, and agent environments', () => {
        let msg = ''
        try {
            checkFleet({
                'a/b': { tiers: ['main', 'agent'] },
                'a/c': {
                    tiers: ['agent'],
                    bypass: {
                        agent: [
                            {
                                actor_id: 5,
                                actor_type: 'RepositoryRole',
                                bypass_mode: 'always',
                            },
                        ],
                    },
                },
                'a/d': { environments: { prod: ['main', 'agent'] } },
            })
        } catch (e) {
            msg = (e as Error).message
        }
        expect(msg).toContain('"a/b".bypass.agent: the agent tier needs')
        expect(msg).toContain('"a/c".bypass.agent: the agent tier needs')
        expect(msg).toContain(
            '"a/d".environments."prod"[1]: agent branches never deploy',
        )
    })
})
