/**
 * The Detect loop's reading half: gather one repo's dispatch records and the
 * facts that decide their outcomes, through read-only GitHub API calls. Needs
 * contents, pull requests, issues, checks and actions read on the repo (actions
 * tells a push workflow from a scheduled one).
 */
import { capture } from '../lib/proc.ts'
import {
    type DispatchRecord,
    type Issue,
    type MainCommit,
    type Pull,
    parseRecord,
    type RepoFacts,
    type RevertingPull,
    unrecorded,
} from './outcomes.ts'

/** Runs `gh` with these arguments and resolves its stdout. */
export type Gh = (args: string[]) => Promise<string>

export const gh: Gh = async (args) => {
    const r = await capture(['gh', ...args], undefined, { timeoutMs: 60_000 })
    if (r.code !== 0)
        throw new Error(
            `gh ${args.slice(0, 2).join(' ')} failed: ${r.err.trim() || `exit ${r.code}`}`,
        )
    return r.out
}

const CHECK = 'agent-ledger'
const BRANCH = 'agent/crow/'
const READY = 'ready-for-agent'
const DAY = 86_400_000
/** History read before `since`, to see whether main was green going in. */
const LOOKBACK = 7 * DAY
/** Commits tried per dispatch with no pull request: the label raced a push. */
const CANDIDATES = 3

type Page<T> = {
    nodes: T[]
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
}
const PAGE = 'pageInfo{hasNextPage endCursor}'

type Actor = { __typename: string } | null
const isPerson = (a: Actor) => a?.__typename === 'User'

type CommitNode = {
    oid: string
    author: { email: string | null; user: { login: string } | null } | null
    committer: { email: string | null } | null
    parents: { totalCount: number }
}

/** Not a bot's commit, and not a merge made with "Update branch". */
export function isHumanCommit(c: CommitNode): boolean {
    const login = c.author?.user?.login ?? ''
    const email = c.author?.email ?? ''
    if (login.endsWith('[bot]') || email.includes('[bot]@')) return false
    return !(
        c.parents.totalCount > 1 && c.committer?.email === 'noreply@github.com'
    )
}

type SuiteNode = {
    conclusion: string | null
    app: { slug: string } | null
    workflowRun: { event: string } | null
}

/**
 * What a commit's push workflows say. Scheduled runs and other apps also
 * attach to the default branch's head, and do not judge the merge. An
 * incomplete list can show red, but not green.
 */
export function ciState(
    suites: SuiteNode[],
    complete = true,
): MainCommit['ci'] {
    const push = suites.filter(
        (s) =>
            s.app?.slug === 'github-actions' &&
            (s.workflowRun === null || s.workflowRun.event === 'push'),
    )
    if (
        push.some((s) =>
            ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE'].includes(
                s.conclusion ?? '',
            ),
        )
    )
        return 'red'
    return complete && push.some((s) => s.conclusion === 'SUCCESS')
        ? 'green'
        : null
}

const HISTORY = `query($owner:String!,$name:String!,$after:String,$since:GitTimestamp!){
 repository(owner:$owner,name:$name){defaultBranchRef{target{...on Commit{
  history(first:50,after:$after,since:$since){${PAGE} nodes{
   oid committedDate message parents(first:1){nodes{oid}}
   checkSuites(first:100){pageInfo{hasNextPage} nodes{conclusion app{slug} workflowRun{event}}}}}}}}}}`

const PULLS = `query($owner:String!,$name:String!,$after:String){
 repository(owner:$owner,name:$name){
  pullRequests(first:50,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){${PAGE} nodes{
   number headRefName isCrossRepository updatedAt mergedAt body}}}}`

const PULL = `query($owner:String!,$name:String!,$number:Int!,$after:String){
 repository(owner:$owner,name:$name){pullRequest(number:$number){
  createdAt closedAt mergedAt mergeCommit{oid}
  timelineItems(first:100,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){pageInfo{hasNextPage} nodes{
   ...on HeadRefForcePushedEvent{beforeCommit{oid}}}}
  commits(first:100,after:$after){${PAGE} nodes{commit{
   oid author{email user{login}} committer{email} parents{totalCount}}}}}}}`

const ISSUES = `query($owner:String!,$name:String!,$after:String){
 repository(owner:$owner,name:$name){
  issues(first:50,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){${PAGE} nodes{
   number updatedAt closedAt stateReason
   userContentEdits(first:100){pageInfo{hasNextPage} nodes{editedAt editor{__typename}}}
   timelineItems(last:100,itemTypes:[LABELED_EVENT,SUB_ISSUE_ADDED_EVENT,CLOSED_EVENT]){
    pageInfo{hasPreviousPage} nodes{__typename
    ...on LabeledEvent{createdAt label{name}}
    ...on SubIssueAddedEvent{createdAt actor{__typename}}
    ...on ClosedEvent{createdAt closer{
     ...on PullRequest{number repository{nameWithOwner}}}}}}}}}}`

type More = { hasNextPage: boolean }

type HistoryNode = {
    oid: string
    committedDate: string
    message: string
    parents: { nodes: Array<{ oid: string }> }
    checkSuites: { pageInfo: More; nodes: SuiteNode[] }
}
type PullNode = {
    number: number
    headRefName: string
    isCrossRepository: boolean
    updatedAt: string
    mergedAt: string | null
    body: string
}
type PullDetail = {
    createdAt: string
    closedAt: string | null
    mergedAt: string | null
    mergeCommit: { oid: string } | null
    timelineItems: {
        pageInfo: More
        nodes: Array<{ beforeCommit: { oid: string } | null }>
    }
    commits: Page<{ commit: CommitNode }>
}
type IssueNode = {
    number: number
    updatedAt: string
    closedAt: string | null
    stateReason: string | null
    userContentEdits: {
        pageInfo: More
        nodes: Array<{ editedAt: string; editor: Actor }>
    } | null
    timelineItems: {
        pageInfo: { hasPreviousPage: boolean }
        nodes: Array<
            | {
                  __typename: 'LabeledEvent'
                  createdAt: string
                  label: { name: string }
              }
            | {
                  __typename: 'SubIssueAddedEvent'
                  createdAt: string
                  actor: Actor
              }
            | {
                  __typename: 'ClosedEvent'
                  createdAt: string
                  /** Empty when a commit or project closed it. */
                  closer: {
                      number?: number
                      repository?: { nameWithOwner: string }
                  } | null
              }
        >
    }
}

type CheckRun = {
    id: number
    app: { slug: string } | null
    output: { text: string | null }
}

/** The first-parent chain from the newest commit, oldest first. */
function firstParents(nodes: HistoryNode[]): MainCommit[] {
    const byOid = new Map(nodes.map((n) => [n.oid, n]))
    const chain: MainCommit[] = []
    for (
        let n: HistoryNode | undefined = nodes[0];
        n;
        n = byOid.get(n.parents.nodes[0]?.oid ?? '')
    )
        chain.push({
            oid: n.oid,
            at: n.committedDate,
            message: n.message,
            ci: ciState(
                n.checkSuites.nodes,
                !n.checkSuites.pageInfo.hasNextPage,
            ),
        })
    return chain.reverse()
}

function toIssue(repo: string, n: IssueNode): Issue {
    const events = n.timelineItems.nodes
    const closer = events
        .flatMap((e) => (e.__typename === 'ClosedEvent' ? [e] : []))
        .at(-1)?.closer
    return {
        number: n.number,
        closedAt: n.closedAt,
        completed: n.closedAt !== null && n.stateReason === 'COMPLETED',
        closedBy:
            closer?.repository?.nameWithOwner.toLowerCase() ===
            repo.toLowerCase()
                ? (closer.number ?? null)
                : null,
        dispatchedAt: events
            .flatMap((e) =>
                e.__typename === 'LabeledEvent' && e.label.name === READY
                    ? [e.createdAt]
                    : [],
            )
            .sort(),
        changedAt: [
            ...(n.userContentEdits?.nodes ?? [])
                .filter((e) => isPerson(e.editor))
                .map((e) => e.editedAt),
            ...events.flatMap((e) =>
                e.__typename === 'SubIssueAddedEvent' && isPerson(e.actor)
                    ? [e.createdAt]
                    : [],
            ),
        ].sort(),
    }
}

/** Follow a connection to its end, or until `more` says a page was enough. */
async function pages<T>(
    load: (after: string | null) => Promise<Page<T>>,
    more: (last: T) => boolean = () => true,
    after: string | null = null,
): Promise<T[]> {
    const { nodes, pageInfo } = await load(after)
    const last = nodes.at(-1)
    if (!pageInfo.hasNextPage || !last || !more(last)) return nodes
    return [...nodes, ...(await pages(load, more, pageInfo.endCursor))]
}

export type Collected = {
    facts: RepoFacts
    /** Records and dispatches the report can't count, and why. */
    notes: string[]
}

/** Everything `judge` needs about `repo`, for dispatches since `since`. */
export async function collect(
    repo: string,
    since: Date,
    run: Gh = gh,
): Promise<Collected> {
    const [owner, name] = repo.split('/')
    const notes: string[] = []

    async function query<T>(
        q: string,
        vars: Record<string, string | number | null>,
    ): Promise<T> {
        const args = ['api', 'graphql', '-f', `query=${q}`]
        const fields: [string, string | number | null][] = [
            ['owner', owner],
            ['name', name],
            ...Object.entries(vars),
        ]
        for (const [k, v] of fields)
            if (typeof v === 'number') args.push('-F', `${k}=${v}`)
            else if (typeof v === 'string') args.push('-f', `${k}=${v}`)
        const { data } = JSON.parse(await run(args)) as {
            data: { repository: T | null } | null
        }
        if (!data?.repository) throw new Error('not found, or no access')
        return data.repository
    }
    const recent = (n: { updatedAt: string }) =>
        Date.parse(n.updatedAt) >= since.getTime()

    const [history, pullNodes, issueNodes] = await Promise.all([
        pages<HistoryNode>(async (after) => {
            const r = await query<{
                defaultBranchRef: {
                    target: { history: Page<HistoryNode> }
                } | null
            }>(HISTORY, {
                after,
                since: new Date(since.getTime() - LOOKBACK).toISOString(),
            })
            if (!r.defaultBranchRef) throw new Error('no default branch')
            return r.defaultBranchRef.target.history
        }),
        pages<PullNode>(
            async (after) =>
                (
                    await query<{ pullRequests: Page<PullNode> }>(PULLS, {
                        after,
                    })
                ).pullRequests,
            recent,
        ),
        pages<IssueNode>(
            async (after) =>
                (await query<{ issues: Page<IssueNode> }>(ISSUES, { after }))
                    .issues,
            recent,
        ),
    ])
    const main = firstParents(history)
    const issues = new Map(issueNodes.map((n) => [n.number, toIssue(repo, n)]))
    for (const n of issueNodes) {
        const first = n.timelineItems.nodes[0]
        if (
            n.timelineItems.pageInfo.hasPreviousPage &&
            Date.parse(first?.createdAt ?? '') >= since.getTime()
        )
            notes.push(
                `${repo}#${n.number}: only its last 100 events were read, so earlier dispatches are missing`,
            )
        if (
            n.userContentEdits?.pageInfo.hasNextPage &&
            issues.get(n.number)?.dispatchedAt.length
        )
            notes.push(
                `${repo}#${n.number}: only 100 of its edits were read, so a needs-you outcome may be wrong`,
            )
    }

    // ---- records --------------------------------------------------------

    const read = new Map<string, DispatchRecord[]>()
    /** The dispatch records on one commit; each commit is read once. */
    async function recordsAt(sha: string): Promise<DispatchRecord[]> {
        const seen = read.get(sha)
        if (seen) return seen
        const checks = await pages<CheckRun>(async (after) => {
            const page = Number(after ?? 1)
            const { check_runs: nodes } = JSON.parse(
                await run([
                    'api',
                    `repos/${repo}/commits/${sha}/check-runs?check_name=${CHECK}&filter=all&per_page=100&page=${page}`,
                ]),
            ) as { check_runs: CheckRun[] }
            return {
                nodes,
                pageInfo: {
                    hasNextPage: nodes.length === 100,
                    endCursor: String(page + 1),
                },
            }
        })
        const found: DispatchRecord[] = []
        for (const c of checks)
            try {
                if (c.app?.slug !== 'github-actions')
                    throw new Error('GitHub Actions did not write it')
                const r = parseRecord(c.output.text, { repo, sha })
                if (r) found.push(r)
            } catch (e) {
                notes.push(
                    `${repo}: skipped record ${c.id} on ${sha.slice(0, 7)}: ${(e as Error).message}`,
                )
            }
        read.set(sha, found)
        return found
    }

    const pulls = new Map<number, Pull>()
    const records: DispatchRecord[] = []
    for (const { number } of pullNodes.filter(
        (p) => !p.isCrossRepository && p.headRefName.startsWith(BRANCH),
    )) {
        const details: PullDetail[] = []
        const commits = (
            await pages<{ commit: CommitNode }>(async (after) => {
                const r = await query<{ pullRequest: PullDetail }>(PULL, {
                    number,
                    after,
                })
                details.push(r.pullRequest)
                return r.pullRequest.commits
            })
        ).map((n) => n.commit)
        const [detail] = details
        pulls.set(number, {
            number,
            createdAt: detail.createdAt,
            closedAt: detail.closedAt,
            mergedAt: detail.mergedAt,
            mergeSha: detail.mergeCommit?.oid ?? null,
            commits: commits.map((c) => ({
                oid: c.oid,
                human: isHumanCommit(c),
            })),
        })
        if (detail.timelineItems.pageInfo.hasNextPage)
            notes.push(
                `${repo}#${number}: only its first 100 force-pushes were read, so records may be missing`,
            )
        // A force-push drops the head a record was written on.
        const heads = new Set([
            ...commits.map((c) => c.oid),
            ...detail.timelineItems.nodes.flatMap((e) =>
                e.beforeCommit ? [e.beforeCommit.oid] : [],
            ),
        ])
        for (const sha of heads)
            records.push(
                ...(await recordsAt(sha)).filter((r) => r.pr === number),
            )
    }

    // A run with no pull request leaves its record on the default-branch
    // commit it started from, so look where main was when the label went on.
    for (const issue of issues.values())
        for (const at of issue.dispatchedAt) {
            if (Date.parse(at) < since.getTime()) continue
            let shas = main
                .filter((c) => Date.parse(c.at) <= Date.parse(at))
                .slice(-CANDIDATES)
                .map((c) => c.oid)
            if (shas.length === 0) {
                const older = JSON.parse(
                    await run([
                        'api',
                        `repos/${repo}/commits?until=${at}&per_page=${CANDIDATES}`,
                    ]),
                ) as Array<{ sha: string }>
                shas = older.map((c) => c.sha)
            }
            for (const sha of shas)
                records.push(
                    ...(await recordsAt(sha)).filter(
                        (r) => r.pr === null && r.issue === issue.number,
                    ),
                )
        }

    const inWindow = records.filter((r) => Date.parse(r.at) >= since.getTime())
    for (const issue of issues.values())
        for (const at of unrecorded(issue, inWindow))
            if (Date.parse(at) >= since.getTime())
                notes.push(
                    `${repo}#${issue.number}: dispatched ${at.slice(0, 10)}, no record (still running, stopped by a gate or threat detection, or failed early)`,
                )
    return {
        facts: {
            repo,
            records: inWindow,
            pulls,
            issues,
            main,
            merged: pullNodes.flatMap(({ mergedAt, body }): RevertingPull[] =>
                mergedAt ? [{ mergedAt, body }] : [],
            ),
        },
        notes,
    }
}
