import { describe, expect, test } from 'bun:test'
import {
    ciState,
    collect,
    type Gh,
    isHumanCommit,
} from '../scripts/detect/collect.ts'
import {
    type DispatchRecord,
    dedupe,
    firstSuspects,
    type Issue,
    isDay,
    judge,
    type MainCommit,
    type Pull,
    parseRecord,
    type RepoFacts,
    revertsMerge,
} from '../scripts/detect/outcomes.ts'
import { group, render, spread } from '../scripts/detect/report.ts'
import { researchPrecision } from '../scripts/detect/research.ts'

const REPO = 'taraxvoid/example'
const NOW = new Date('2027-02-01T00:00:00Z')
const sha = (n: number) => n.toString(16).padStart(40, '0')
/** 2027-01-<day>T<hour>. */
const at = (day: number, hour = 0) =>
    new Date(Date.UTC(2027, 0, day, hour)).toISOString()

let runId = 0
const record = (r: Partial<DispatchRecord> = {}): DispatchRecord => ({
    repo: REPO,
    issue: 1,
    pr: 10,
    head_sha: sha(100),
    verdict: 'pr-opened',
    persona: 'crow',
    engine: 'claude',
    model: 'm',
    prompt_ref: `taraxvoid/rookery/x.md@${sha(7)}`,
    ai_credits: 100,
    run_id: ++runId,
    at: at(2),
    ...r,
})
const pull = (p: Partial<Pull> = {}): Pull => ({
    number: 10,
    createdAt: at(2),
    closedAt: at(3),
    mergedAt: at(3),
    mergeSha: sha(200),
    commits: [{ oid: sha(100), human: false }],
    ...p,
})
const issue = (i: Partial<Issue> = {}): Issue => ({
    number: 1,
    closedAt: null,
    completed: false,
    closedBy: null,
    dispatchedAt: [at(1)],
    changedAt: [],
    ...i,
})
const commit = (
    oid: string,
    when: string,
    ci: MainCommit['ci'] = 'green',
    message = '',
): MainCommit => ({ oid, at: when, ci, message })

const facts = (f: {
    records: DispatchRecord[]
    pulls?: Pull[]
    issues?: Issue[]
    main?: MainCommit[]
    merged?: RepoFacts['merged']
}): RepoFacts => ({
    repo: REPO,
    records: f.records,
    pulls: new Map((f.pulls ?? []).map((p) => [p.number, p])),
    issues: new Map((f.issues ?? []).map((i) => [i.number, i])),
    main: f.main ?? [],
    merged: f.merged ?? [],
})
const outcomes = (f: Parameters<typeof facts>[0], now = NOW) =>
    judge(facts(f), now).map((j) => j.outcome)

describe('parseRecord', () => {
    const found = { repo: REPO, sha: sha(1) }
    const raw = (over: Record<string, unknown> = {}) =>
        JSON.stringify({
            schema: 2,
            kind: 'dispatch',
            repo: REPO,
            issue: 1,
            pr: null,
            head_sha: sha(1),
            verdict: 'needs-you',
            persona: 'crow',
            engine: 'copilot',
            model: null,
            ai_credits: 12.5,
            run_id: 5,
            at: at(2),
            something_new: true,
            ...over,
        })

    test('reads a record, ignoring unknown fields', () => {
        expect(parseRecord(raw(), found)).toEqual({
            repo: REPO,
            issue: 1,
            pr: null,
            head_sha: sha(1),
            verdict: 'needs-you',
            persona: 'crow',
            engine: 'copilot',
            model: null,
            prompt_ref: null,
            ai_credits: 12.5,
            run_id: 5,
            at: at(2),
        })
    })

    test('leaves other kinds alone', () => {
        expect(parseRecord(raw({ kind: 'review' }), found)).toBeNull()
    })

    test.each([
        ['not JSON', 'nope'],
        ['no text', null],
        ['an array', '[]'],
        ['null', 'null'],
        ['another schema', raw({ schema: 3 })],
        ['another repo', raw({ repo: 'x/y' })],
        ['another commit', raw({ head_sha: sha(2) })],
        ['an unknown verdict', raw({ verdict: 'great' })],
        ['a PR verdict with no PR', raw({ verdict: 'pr-opened' })],
        ['a PR with another verdict', raw({ pr: 3 })],
        ['a bad date', raw({ at: 'soon' })],
        ['a bad issue', raw({ issue: '1' })],
    ])('refuses %s', (_, text) => {
        expect(() => parseRecord(text, found)).toThrow()
    })
})

test('isDay takes real calendar days only', () => {
    expect(isDay('2028-02-29')).toBe(true)
    for (const s of ['2027-02-31', '2027-99-99', '2027-2-1', 'soon'])
        expect(isDay(s)).toBe(false)
})

test('dedupe keeps the newest record of a re-run job', () => {
    const a = record({ run_id: 9_001, at: at(2) })
    const b = record({ run_id: 9_001, at: at(3) })
    expect(dedupe([b, a])).toEqual([b])
})

describe('revertsMerge', () => {
    const p = { number: 10, mergeSha: sha(0xabcdef) }
    test.each([
        [`This reverts commit ${sha(0xabcdef)}.`, true],
        [`Reverts ${REPO}#10`, true],
        ['Reverts #10', true],
        ['Reverts #100', false],
        ['Reverts other/repo#10', false],
        [`This reverts commit ${sha(5)}.`, false],
        ['Follow-up to #10', false],
    ])('%s: %p', (message, expected) => {
        expect(revertsMerge(message, REPO, p)).toBe(expected)
    })
})

describe('firstSuspects', () => {
    const blame = (...ci: Array<MainCommit['ci']>) =>
        [
            ...firstSuspects(
                ci.map((c, i) => commit(sha(i), at(1, i), c)),
            ).keys(),
        ].map((s) => Number.parseInt(s, 16))

    test('blames the commit that turned main red, once per stretch', () => {
        expect(blame('green', 'red', 'red', 'green', 'red')).toEqual([1, 4])
    })
    test('blames the first commit CI never judged', () => {
        expect(blame('green', null, null, 'red')).toEqual([1])
    })
    test('blames nobody when main was never seen green', () => {
        expect(blame(null, 'red', 'red')).toEqual([])
    })
    test('clears unjudged commits once main is green', () => {
        expect(blame('green', null, 'green', 'red')).toEqual([3])
    })
})

describe('pull request outcomes', () => {
    const one = (p: Partial<Pull>, f: Partial<Parameters<typeof facts>[0]>) =>
        outcomes({ records: [record()], pulls: [pull(p)], ...f })[0]

    test('open, closed and merged', () => {
        expect(one({ closedAt: null, mergedAt: null }, {})).toBeNull()
        expect(one({ mergedAt: null }, {})).toBe('closed-unmerged')
        expect(one({}, {})).toBe('merged-unchanged')
    })

    test('a person pushing after the run is rework, a bot is not', () => {
        const [own, bot, person] = [
            { oid: sha(100), human: false },
            { oid: sha(101), human: false },
            { oid: sha(102), human: true },
        ]
        expect(one({ commits: [own, bot] }, {})).toBe('merged-unchanged')
        expect(one({ commits: [own, person] }, {})).toBe('merged-reworked')
        // Rebased: the recorded head is gone, so every commit is judged.
        expect(one({ commits: [bot, person] }, {})).toBe('merged-reworked')
    })

    test('a revert on main within 14 days', () => {
        const revert = (day: number) => ({
            main: [commit(sha(201), at(day), 'green', `Revert\n\nReverts #10`)],
        })
        expect(one({}, revert(16))).toBe('reverted')
        expect(one({}, revert(18))).toBe('merged-unchanged')
    })

    test('a revert named only in the reverting pull request', () => {
        expect(
            one(
                {},
                { merged: [{ mergedAt: at(4), body: `Reverts ${REPO}#10` }] },
            ),
        ).toBe('reverted')
    })

    test('main going red within a day of the merge it is blamed on', () => {
        const main = (day: number, hour: number) => ({
            main: [
                commit(sha(199), at(2)),
                commit(sha(200), at(3), null),
                commit(sha(201), at(day, hour), 'red'),
            ],
        })
        expect(one({}, main(3, 20))).toBe('broke-main')
        expect(one({}, main(4, 1))).toBe('merged-unchanged')
    })

    test('is provisional until the revert window closes', () => {
        const f = facts({ records: [record()], pulls: [pull()] })
        expect(judge(f, new Date(at(10)))[0].provisional).toBe(true)
        expect(judge(f, NOW)[0].provisional).toBe(false)
    })

    test('several records on one pull request count once, as the last', () => {
        const f = facts({
            records: [
                record({ head_sha: sha(100), at: at(2) }),
                record({ head_sha: sha(101), at: at(2, 5) }),
            ],
            pulls: [
                pull({
                    commits: [
                        { oid: sha(100), human: false },
                        { oid: sha(101), human: true },
                    ],
                }),
            ],
        })
        const judged = judge(f, NOW)
        expect(judged.map((j) => j.superseded)).toEqual([true, false])
        const [g] = group([{ facts: f, judged }])
        expect(g.runs).toBe(2)
        expect(g.mergedWithoutRework).toEqual({ n: 1, of: 1 })
    })
})

describe('needs-you outcomes', () => {
    const asked = record({ pr: null, verdict: 'needs-you', at: at(2) })
    const retry = record({ at: at(6) })
    const merged = pull({ createdAt: at(6), mergedAt: at(7), closedAt: at(7) })
    const first = (f: Partial<Parameters<typeof facts>[0]>) =>
        outcomes({ records: [asked], issues: [issue()], ...f })[0]

    test('waits while nothing has happened', () => {
        expect(first({})).toBeNull()
    })
    test('was right when a person then changed the issue', () => {
        expect(first({ issues: [issue({ changedAt: [at(4)] })] })).toBe(
            'needs-you-correct',
        )
        expect(first({ issues: [issue({ changedAt: [at(1)] })] })).toBeNull()
    })
    test('was right when the work got done without a run', () => {
        expect(
            first({ issues: [issue({ closedAt: at(5), completed: true })] }),
        ).toBe('needs-you-correct')
        expect(
            first({ issues: [issue({ closedAt: at(5), completed: false })] }),
        ).toBeNull()
    })
    test('was wasted when the same issue then just worked', () => {
        expect(first({ records: [asked, retry], pulls: [merged] })).toBe(
            'needs-you-wasted',
        )
    })
    test('an edit after the successful retry changes nothing', () => {
        expect(
            first({
                records: [asked, retry],
                pulls: [merged],
                issues: [issue({ changedAt: [at(8)] })],
            }),
        ).toBe('needs-you-wasted')
    })
    test('is not settled by a retry that needed rework', () => {
        expect(
            first({
                records: [asked, retry],
                pulls: [
                    { ...merged, commits: [{ oid: sha(300), human: true }] },
                ],
            }),
        ).toBeNull()
    })
})

describe('report', () => {
    test('spread is by nearest rank', () => {
        expect(spread([])).toBeNull()
        expect(spread([3, 1, 2, 4])).toEqual({ median: 2, p90: 4, n: 4 })
    })

    test('cost counts every run on an issue, and skips unpriced ones', () => {
        const f = facts({
            records: [
                record({
                    issue: 1,
                    pr: null,
                    verdict: 'none',
                    engine: 'pi',
                    at: at(1, 5),
                    ai_credits: 40,
                }),
                record({ issue: 1, pr: 10, at: at(2) }),
                record({ issue: 2, pr: 11, at: at(2), ai_credits: null }),
            ],
            pulls: [pull(), pull({ number: 11 })],
            issues: [
                issue({ closedAt: at(3), completed: true, closedBy: 10 }),
                issue({
                    number: 2,
                    closedAt: at(3),
                    completed: true,
                    closedBy: 11,
                }),
            ],
        })
        const [claude, pi] = group([{ facts: f, judged: judge(f, NOW) }])
        expect(claude.engine).toBe('claude')
        expect(claude.costPerIssue).toEqual({ credits: 140, n: 1 })
        expect(claude.unpriced).toBe(1)
        expect(claude.labelToPull).toEqual({ median: 24, p90: 24, n: 2 })
        expect(pi).toMatchObject({ runs: 1, noResult: 1, costPerIssue: null })
    })

    test('cost goes to the pull request that closed the issue, once', () => {
        const f = facts({
            records: [
                record({ pr: 10, engine: 'pi', at: at(1, 5) }),
                record({ pr: 11, at: at(2) }),
            ],
            pulls: [pull(), pull({ number: 11 })],
            issues: [issue({ completed: true, closedBy: 11 })],
        })
        const costs = group([{ facts: f, judged: judge(f, NOW) }]).map((g) => [
            g.engine,
            g.costPerIssue,
        ])
        expect(costs).toEqual([
            ['pi', null],
            ['claude', { credits: 200, n: 1 }],
        ])
    })

    test('a dispatch with no record in the window leaves the cost out', () => {
        const f = facts({
            records: [record({ at: at(5) })],
            pulls: [pull({ createdAt: at(5) })],
            issues: [
                issue({
                    completed: true,
                    closedBy: 10,
                    dispatchedAt: [at(1), at(4)],
                }),
            ],
        })
        const [g] = group([{ facts: f, judged: judge(f, NOW) }])
        expect(g.costPerIssue).toBeNull()
    })

    test('label to PR starts at the label that led to the PR', () => {
        const f = facts({
            records: [record({ at: at(2) }), record({ at: at(4, 1) })],
            pulls: [pull()],
            issues: [issue({ dispatchedAt: [at(1), at(4)] })],
        })
        const [g] = group([{ facts: f, judged: judge(f, NOW) }])
        expect(g.labelToPull).toEqual({ median: 24, p90: 24, n: 1 })
    })

    test('record text cannot break out of a table cell', () => {
        const f = facts({
            records: [record({ engine: 'a|b\n<img> [x](y) @me' })],
            pulls: [pull()],
        })
        const md = render({
            repos: [{ facts: f, judged: judge(f, NOW) }],
            notes: [],
            since: new Date(at(1)),
            now: NOW,
        })
        expect(md).toContain('a&#124;b &#60;img&#62; &#91;x&#93;(y) &#64;me')
        expect(md).not.toContain('<img>')
        expect(md).toContain(`@${sha(7).slice(0, 7)} |`.replace('@', '&#64;'))
    })
})

describe('researchPrecision', () => {
    const entry = (n: number, ...lines: string[]) =>
        [`### L-${n} Title`, ...lines, ''].join('\n')

    test('counts acts that ended inside the window', () => {
        const ledger = [
            '# Ledger\n- status: done 2027-01-20 (not an entry)\n',
            entry(1, '- status: done 2027-01-20 | lens: x'),
            entry(2, '- status: done 2026-10-01 | lens: x'),
            entry(3, '- status: expired 2027-01-10 | lens: x'),
            entry(
                4,
                '- status: reject | issue: a/b#1 | lens: x',
                '- feedback (2027-01-15): no',
            ),
            entry(5, '- status: reject | lens: x | seen: 2027-01-15'),
            entry(6, '- status: reject | issue: a/b#2 | lens: x'),
            entry(8, '- status: done 2027-99-99 | lens: x'),
            entry(7, '- status: act | issue: a/b#3 | lens: x'),
        ].join('\n')
        expect(researchPrecision(ledger, NOW)).toEqual({
            done: 1,
            expired: 1,
            rejected: 1,
            undated: ['L-6', 'L-8'],
        })
    })
})

describe('collect', () => {
    test("isHumanCommit: bots and GitHub's update-branch merges are not", () => {
        const c = (over: object) => ({
            oid: sha(1),
            author: { email: 'a@example.com', user: { login: 'a' } },
            committer: { email: 'a@example.com' },
            parents: { totalCount: 1 },
            ...over,
        })
        const web = { committer: { email: 'noreply@github.com' } }
        expect(isHumanCommit(c({}))).toBe(true)
        // Accepting a review suggestion is a person's change.
        expect(isHumanCommit(c(web))).toBe(true)
        expect(isHumanCommit(c({ ...web, parents: { totalCount: 2 } }))).toBe(
            false,
        )
        expect(
            isHumanCommit(
                c({
                    author: {
                        email: '1+x[bot]@users.noreply.github.com',
                        user: null,
                    },
                }),
            ),
        ).toBe(false)
    })

    test('ciState reads push workflows only', () => {
        const suite = (
            conclusion: string | null,
            event: string | null = 'push',
            slug = 'github-actions',
        ) => ({
            conclusion,
            app: { slug },
            workflowRun: event ? { event } : null,
        })
        expect(ciState([suite('SUCCESS'), suite('FAILURE')])).toBe('red')
        expect(ciState([suite('SUCCESS'), suite('CANCELLED')])).toBe('green')
        expect(ciState([suite('SUCCESS'), suite('FAILURE', 'schedule')])).toBe(
            'green',
        )
        expect(ciState([suite('FAILURE', null, 'netlify')])).toBeNull()
        expect(ciState([suite('CANCELLED')])).toBeNull()
        // A list cut short may be missing a failure.
        expect(ciState([suite('SUCCESS')], false)).toBeNull()
        expect(ciState([suite('FAILURE')], false)).toBe('red')
    })

    /** A fake `gh` over one small repo; fails on any call it does not know. */
    function fakeGh(checks: Record<string, unknown[]>, cut = false) {
        const calls: string[] = []
        const page = (nodes: unknown[], next?: string) => ({
            nodes,
            pageInfo: { hasNextPage: !!next, endCursor: next ?? null },
        })
        const history = (oid: number, parent: number, when: string) => ({
            oid: sha(oid),
            committedDate: when,
            message: '',
            parents: { nodes: [{ oid: sha(parent) }] },
            checkSuites: { pageInfo: { hasNextPage: false }, nodes: [] },
        })
        const run: Gh = async (args) => {
            const checkSha = /commits\/([0-9a-f]{40})\/check-runs/.exec(
                args[1],
            )?.[1]
            if (checkSha) {
                const n = Number(/&page=(\d+)/.exec(args[1])?.[1])
                calls.push(`${checkSha} ${n}`)
                return JSON.stringify({
                    check_runs: (checks[checkSha] ?? []).slice(
                        (n - 1) * 100,
                        n * 100,
                    ),
                })
            }
            const q = args.find((a) => a.startsWith('query=')) ?? ''
            const after = args.find((a) => a.startsWith('after='))
            const repository = q.includes('history(')
                ? {
                      defaultBranchRef: {
                          target: {
                              // Two pages; 9 is a merged side branch.
                              history: after
                                  ? page([history(1, 0, at(1))])
                                  : page(
                                        [
                                            history(3, 2, at(20)),
                                            history(9, 1, at(5)),
                                            history(2, 1, at(4)),
                                        ],
                                        'c1',
                                    ),
                          },
                      },
                  }
                : q.includes('pullRequests(')
                  ? {
                        pullRequests: page([
                            {
                                number: 10,
                                headRefName: 'agent/crow/1-x',
                                isCrossRepository: false,
                                updatedAt: at(8),
                                mergedAt: at(8),
                                body: '',
                            },
                            {
                                number: 11,
                                headRefName: 'agent/crow/1-x',
                                isCrossRepository: true,
                                updatedAt: at(8),
                                mergedAt: null,
                                body: '',
                            },
                        ]),
                    }
                  : q.includes('pullRequest(')
                    ? {
                          pullRequest: {
                              createdAt: at(7),
                              closedAt: at(8),
                              mergedAt: at(8),
                              mergeCommit: { oid: sha(3) },
                              timelineItems: {
                                  pageInfo: { hasNextPage: false },
                                  nodes: [
                                      { beforeCommit: { oid: sha(100) } },
                                      { beforeCommit: null },
                                  ],
                              },
                              commits: page([
                                  {
                                      commit: {
                                          oid: sha(101),
                                          author: {
                                              email: 'x[bot]@users.noreply.github.com',
                                              user: null,
                                          },
                                          committer: null,
                                          parents: { totalCount: 1 },
                                      },
                                  },
                              ]),
                          },
                      }
                    : q.includes('issues(')
                      ? {
                            issues: page([
                                {
                                    number: 1,
                                    updatedAt: at(8),
                                    closedAt: at(8),
                                    stateReason: 'COMPLETED',
                                    userContentEdits: {
                                        pageInfo: { hasNextPage: cut },
                                        nodes: [
                                            {
                                                editedAt: at(6, 1),
                                                editor: { __typename: 'User' },
                                            },
                                            {
                                                editedAt: at(6, 2),
                                                editor: { __typename: 'Bot' },
                                            },
                                        ],
                                    },
                                    timelineItems: {
                                        pageInfo: { hasPreviousPage: cut },
                                        nodes: [
                                            ...[at(5, 1), at(7), at(9)].map(
                                                (createdAt) => ({
                                                    __typename: 'LabeledEvent',
                                                    createdAt,
                                                    label: {
                                                        name: 'ready-for-agent',
                                                    },
                                                }),
                                            ),
                                            {
                                                __typename: 'LabeledEvent',
                                                createdAt: at(5),
                                                label: { name: 'bug' },
                                            },
                                            {
                                                __typename: 'ClosedEvent',
                                                createdAt: at(8),
                                                closer: {
                                                    number: 10,
                                                    repository: {
                                                        nameWithOwner: REPO,
                                                    },
                                                },
                                            },
                                        ],
                                    },
                                },
                            ]),
                        }
                      : undefined
            if (!repository) throw new Error(`unexpected call: ${args}`)
            return JSON.stringify({ data: { repository } })
        }
        return { run, calls }
    }
    const check = (r: DispatchRecord, slug = 'github-actions') => ({
        id: r.run_id,
        app: { slug },
        output: {
            text: JSON.stringify({ schema: 2, kind: 'dispatch', ...r }),
        },
    })

    test('finds records on rebased heads and on main, and judges them', async () => {
        const asked = record({
            pr: null,
            verdict: 'needs-you',
            head_sha: sha(2),
            at: at(5, 2),
        })
        const opened = record({ head_sha: sha(100), at: at(7, 1) })
        const { run, calls } = fakeGh({
            [sha(2)]: [
                check(asked),
                // Another issue's record on the same commit is not this one's.
                check(
                    record({
                        issue: 77,
                        pr: null,
                        verdict: 'none',
                        head_sha: sha(2),
                    }),
                ),
                check(asked, 'some-app'),
            ],
            [sha(100)]: [check(opened)],
        })
        const { facts: f, notes } = await collect(REPO, new Date(at(1)), run)

        // The side branch is not on main's first-parent line.
        expect(f.main.map((c) => c.oid)).toEqual([sha(1), sha(2), sha(3)])
        expect([...f.pulls.keys()]).toEqual([10])
        expect(f.issues.get(1)?.changedAt).toEqual([at(6, 1)])
        expect(f.issues.get(1)?.closedBy).toBe(10)
        expect(new Set(calls).size).toBe(calls.length)

        const judged = judge(f, NOW)
        expect(judged.map((j) => [j.record.run_id, j.outcome])).toEqual([
            [asked.run_id, 'needs-you-correct'],
            [opened.run_id, 'merged-unchanged'],
        ])
        expect(notes).toHaveLength(2)
        expect(notes[0]).toContain('GitHub Actions did not write it')
        expect(notes[1]).toContain('#1: dispatched 2027-01-09, no record')
    })

    test('reads every page of check runs', async () => {
        const last = record({ head_sha: sha(100), at: at(7, 1) })
        const { run } = fakeGh({
            [sha(100)]: [
                ...Array.from({ length: 100 }, () =>
                    check(record({ issue: 77, pr: 78, head_sha: sha(100) })),
                ),
                check(last),
            ],
        })
        const { facts: f } = await collect(REPO, new Date(at(1)), run)
        expect(f.records.map((r) => r.run_id)).toEqual([last.run_id])
    })

    test('notes an issue whose history was cut short', async () => {
        const { run } = fakeGh({}, true)
        const { notes } = await collect(REPO, new Date(at(1)), run)
        expect(notes[0]).toContain('#1: only its last 100 events were read')
        expect(notes[1]).toContain('#1: only 100 of its edits were read')
    })

    test('says when the repo cannot be read', () => {
        const run: Gh = async () =>
            JSON.stringify({ data: { repository: null } })
        expect(collect(REPO, new Date(at(1)), run)).rejects.toThrow(
            'not found, or no access',
        )
    })
})
