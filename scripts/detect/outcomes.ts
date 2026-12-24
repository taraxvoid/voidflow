/**
 * The Detect loop's pure half (specs/agentic-dev-loop.md, section 1): parse an
 * `agent-ledger` record, and decide what became of it from facts about the
 * repo. No network and no clock here; collect.ts gathers the facts.
 */

export type Verdict = 'pr-opened' | 'needs-you' | 'none'

/** One dispatch run, as rookery's `ledger` job recorded it. */
export type DispatchRecord = {
    repo: string
    issue: number
    pr: number | null
    head_sha: string
    verdict: Verdict
    persona: string | null
    engine: string | null
    model: string | null
    prompt_ref: string | null
    /** AWF AI Credits (1 is $0.01); null when the run could not price itself. */
    ai_credits: number | null
    run_id: number
    at: string
}

export type PullCommit = {
    oid: string
    /** Written by a person: not a bot, and not GitHub's "Update branch". */
    human: boolean
}

export type Pull = {
    number: number
    createdAt: string
    closedAt: string | null
    mergedAt: string | null
    mergeSha: string | null
    /** Oldest first. */
    commits: PullCommit[]
}

export type Issue = {
    number: number
    closedAt: string | null
    completed: boolean
    /** The pull request in this repo that closed it. */
    closedBy: number | null
    /** When `ready-for-agent` was added, oldest first. */
    dispatchedAt: string[]
    /** When a person edited the body, or split off a sub-issue. */
    changedAt: string[]
}

/** A default-branch commit; `ci` is its push workflows' combined result. */
export type MainCommit = {
    oid: string
    at: string
    message: string
    ci: 'red' | 'green' | null
}

export type RevertingPull = { mergedAt: string; body: string }

export type RepoFacts = {
    repo: string
    records: DispatchRecord[]
    pulls: Map<number, Pull>
    issues: Map<number, Issue>
    /** The default branch's first-parent history, oldest first. */
    main: MainCommit[]
    /** Merged pull requests whose body may say what they revert. */
    merged: RevertingPull[]
}

export type Outcome =
    | 'merged-unchanged'
    | 'merged-reworked'
    | 'closed-unmerged'
    | 'reverted'
    | 'broke-main'
    | 'needs-you-correct'
    | 'needs-you-wasted'

export type Judged = {
    record: DispatchRecord
    /** Null while the subject is open, or when the facts settle nothing. */
    outcome: Outcome | null
    /** Merged so recently that a revert could still change the outcome. */
    provisional: boolean
    /** A later record covers the same pull request; count that one. */
    superseded: boolean
}

const DAY = 86_400_000
export const REVERT_WINDOW = 14 * DAY
export const BROKE_MAIN_WINDOW = DAY

const ms = (iso: string) => Date.parse(iso)

/** Whether `s` is a real YYYY-MM-DD day; Date.parse reads Feb 31 as Mar 3. */
export function isDay(s: string): boolean {
    const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? ms(s) : Number.NaN
    return !Number.isNaN(t) && new Date(t).toISOString().startsWith(s)
}

const VERDICTS: readonly string[] = ['pr-opened', 'needs-you', 'none']

const isInt = (v: unknown): v is number => Number.isSafeInteger(v)
const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null)

/**
 * The dispatch record in a check run's `output.text`. Null for another kind
 * of record; throws saying what is wrong with one that can't be trusted: the
 * record must name the repo and commit it was found on.
 */
export function parseRecord(
    raw: string | null,
    found: { repo: string; sha: string },
): DispatchRecord | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(raw ?? '')
    } catch {
        throw new Error('output.text is not JSON')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('output.text is not a JSON object')
    const r = parsed as Record<string, unknown>
    if (r.schema !== 2)
        throw new Error(`schema ${JSON.stringify(r.schema)}, not 2`)
    if (r.kind !== 'dispatch') return null
    if (
        String(r.repo).toLowerCase() !== found.repo.toLowerCase() ||
        r.head_sha !== found.sha
    )
        throw new Error('it names another repo or commit')
    const { issue, run_id, verdict, at } = r
    const pr = r.pr ?? null
    if (!isInt(issue) || !isInt(run_id) || !(pr === null || isInt(pr)))
        throw new Error('issue, pr or run_id is not a number')
    if (typeof verdict !== 'string' || !VERDICTS.includes(verdict))
        throw new Error(`unknown verdict ${JSON.stringify(verdict)}`)
    if ((verdict === 'pr-opened') !== (pr !== null))
        throw new Error(`verdict ${verdict} with pr ${pr}`)
    if (typeof at !== 'string' || Number.isNaN(ms(at)))
        throw new Error('at is not a date')
    return {
        repo: found.repo,
        issue,
        pr,
        head_sha: found.sha,
        verdict: verdict as Verdict,
        persona: text(r.persona),
        engine: text(r.engine),
        model: text(r.model),
        prompt_ref: text(r.prompt_ref),
        ai_credits:
            typeof r.ai_credits === 'number' && r.ai_credits >= 0
                ? r.ai_credits
                : null,
        run_id,
        at,
    }
}

/** When the issue was dispatched with no record before the next dispatch. */
export function unrecorded(issue: Issue, records: DispatchRecord[]): string[] {
    const { number, dispatchedAt } = issue
    return dispatchedAt.filter((at, i) => {
        const end = ms(dispatchedAt[i + 1] ?? '9999-01-01')
        return !records.some(
            (r) => r.issue === number && ms(r.at) >= ms(at) && ms(r.at) < end,
        )
    })
}

/** One record per run, the newest (a re-run job writes a second), oldest first. */
export function dedupe(records: DispatchRecord[]): DispatchRecord[] {
    const byRun = new Map<string, DispatchRecord>()
    for (const r of [...records].sort((a, b) => ms(a.at) - ms(b.at)))
        byRun.set(`${r.repo}#${r.run_id}`, r)
    return [...byRun.values()].sort((a, b) => ms(a.at) - ms(b.at))
}

/** Whether `message` says it reverts this merge, in git's words or GitHub's. */
export function revertsMerge(
    message: string,
    repo: string,
    pull: { number: number; mergeSha: string | null },
): boolean {
    const { number, mergeSha } = pull
    for (const [, sha] of message.matchAll(
        /\breverts commit ([0-9a-f]{7,40})\b/gi,
    ))
        if (mergeSha?.startsWith(sha.toLowerCase())) return true
    for (const [, slug, n] of message.matchAll(
        /\breverts ([\w./-]*)#(\d+)\b/gi,
    ))
        if (
            Number(n) === number &&
            (!slug || slug.toLowerCase() === repo.toLowerCase())
        )
            return true
    return false
}

/**
 * The commit each red stretch of the default branch is first blamed on: the
 * oldest one after the last green, since commits CI never judged (cancelled,
 * skipped) could have broken it before the run that showed it. Maps it to when
 * the red commit landed. A stretch with no green before it blames nobody.
 */
export function firstSuspects(main: MainCommit[]): Map<string, string> {
    const blamed = new Map<string, string>()
    let suspect: MainCommit | undefined
    let state: 'unknown' | 'green' | 'red' = 'unknown'
    for (const c of main) {
        if (c.ci === 'green') {
            state = 'green'
            suspect = undefined
            continue
        }
        if (state !== 'green') continue
        suspect ??= c
        if (c.ci === 'red') {
            blamed.set(suspect.oid, c.at)
            state = 'red'
        }
    }
    return blamed
}

/** Whether a person pushed to the pull request after the run's own commits. */
function reworked(record: DispatchRecord, pull: Pull): boolean {
    // After a rebase the recorded head is gone; judge every commit then.
    const head = pull.commits.findIndex((c) => c.oid === record.head_sha)
    return pull.commits.slice(head + 1).some((c) => c.human)
}

function pullOutcome(
    record: DispatchRecord,
    pull: Pull,
    facts: RepoFacts,
    blamed: Map<string, string>,
): Outcome | null {
    if (!pull.mergedAt) return pull.closedAt ? 'closed-unmerged' : null
    const merged = ms(pull.mergedAt)
    const inRevertWindow = (at: string) =>
        ms(at) >= merged && ms(at) - merged <= REVERT_WINDOW
    if (
        facts.main.some(
            (c) =>
                c.oid !== pull.mergeSha &&
                inRevertWindow(c.at) &&
                revertsMerge(c.message, facts.repo, pull),
        ) ||
        facts.merged.some(
            (p) =>
                inRevertWindow(p.mergedAt) &&
                revertsMerge(p.body, facts.repo, pull),
        )
    )
        return 'reverted'
    const redAt = pull.mergeSha ? blamed.get(pull.mergeSha) : undefined
    if (redAt && ms(redAt) - merged <= BROKE_MAIN_WINDOW) return 'broke-main'
    return reworked(record, pull) ? 'merged-reworked' : 'merged-unchanged'
}

/** `later` is the issue's newer runs, oldest first, with their outcomes. */
function needsYouOutcome(
    record: DispatchRecord,
    issue: Issue | undefined,
    later: Judged[],
    pulls: Map<number, Pull>,
): Outcome | null {
    if (!issue) return null
    const success = later.find(
        ({ record: r }) => r.pr !== null && pulls.get(r.pr)?.mergedAt,
    )
    const end = success ? ms(success.record.at) : Number.POSITIVE_INFINITY
    const changed = issue.changedAt.some(
        (at) => ms(at) > ms(record.at) && ms(at) < end,
    )
    if (changed) return 'needs-you-correct'
    if (!success)
        // Finished with no run's help: a person did the work.
        return issue.completed &&
            issue.closedAt &&
            ms(issue.closedAt) > ms(record.at)
            ? 'needs-you-correct'
            : null
    return success === later[0] && success.outcome === 'merged-unchanged'
        ? 'needs-you-wasted'
        : null
}

/** Every record of one repo with its outcome as of `now`, oldest first. */
export function judge(facts: RepoFacts, now: Date): Judged[] {
    const blamed = firstSuspects(facts.main)
    const records = dedupe(facts.records)
    const lastForPull = new Map<number, DispatchRecord>()
    for (const r of records) if (r.pr !== null) lastForPull.set(r.pr, r)

    const judged: Judged[] = records.map((record) => {
        const pull = record.pr === null ? undefined : facts.pulls.get(record.pr)
        const outcome = pull ? pullOutcome(record, pull, facts, blamed) : null
        return {
            record,
            outcome,
            provisional:
                (outcome === 'merged-unchanged' ||
                    outcome === 'merged-reworked') &&
                now.getTime() - ms(pull?.mergedAt ?? '') < REVERT_WINDOW,
            superseded:
                record.pr !== null && lastForPull.get(record.pr) !== record,
        }
    })
    judged.forEach((j, i) => {
        if (j.record.verdict !== 'needs-you') return
        const later = judged
            .slice(i + 1)
            .filter((l) => l.record.issue === j.record.issue)
        j.outcome = needsYouOutcome(
            j.record,
            facts.issues.get(j.record.issue),
            later,
            facts.pulls,
        )
    })
    return judged
}
