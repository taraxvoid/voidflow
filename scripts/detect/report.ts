/** The Detect loop's report: outcomes grouped by what made the decision. */
import {
    type DispatchRecord,
    type Judged,
    type RepoFacts,
    unrecorded,
} from './outcomes.ts'
import { RESEARCH_WINDOW_DAYS, type ResearchPrecision } from './research.ts'

export type JudgedRepo = { facts: RepoFacts; judged: Judged[] }

type Ratio = { n: number; of: number }
type Spread = { median: number; p90: number; n: number }

export type Group = {
    persona: string | null
    engine: string | null
    model: string | null
    prompt_ref: string | null
    runs: number
    /** Runs that neither opened a pull request nor asked for help. */
    noResult: number
    mergedWithoutRework: Ratio
    /** Of the merged ones, how many a revert could still change. */
    provisional: number
    escapes: number
    needsYouCorrect: Ratio
    /** Every run's credits; runs that recorded none are in `unpriced`. */
    credits: number
    unpriced: number
    /**
     * Mean over issues closed as completed by this group's pull request,
     * counting every run on them, whichever group ran it. Leaves out issues
     * with an unpriced run, or a dispatch with no record in the window; `n`
     * is how many are left.
     */
    costPerIssue: { credits: number; n: number } | null
    /** Hours. */
    labelToPull: Spread | null
    pullToDecision: Spread | null
}

const HOUR = 3_600_000

/** Median and p90 by nearest rank; null for nothing. */
export function spread(values: number[]): Spread | null {
    if (values.length === 0) return null
    const s = [...values].sort((a, b) => a - b)
    const rank = (p: number) => s[Math.ceil(p * s.length) - 1]
    return { median: rank(0.5), p90: rank(0.9), n: s.length }
}

const key = (r: DispatchRecord) =>
    JSON.stringify([r.persona, r.engine, r.model, r.prompt_ref])

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0)

export function group(repos: JudgedRepo[]): Group[] {
    const byKey = new Map<string, Array<Judged & { repo: JudgedRepo }>>()
    for (const repo of repos)
        for (const j of repo.judged) {
            const k = key(j.record)
            byKey.set(k, [...(byKey.get(k) ?? []), { ...j, repo }])
        }
    return [...byKey.values()].map(summarize).sort((a, b) => b.runs - a.runs)
}

function summarize(runs: Array<Judged & { repo: JudgedRepo }>): Group {
    const { persona, engine, model, prompt_ref } = runs[0].record
    const toPull: number[] = []
    const toDecision: number[] = []
    const costs: number[] = []
    const decided = runs.filter(
        (r) => r.record.pr !== null && !r.superseded && r.outcome,
    )
    for (const { record: r, repo, superseded } of runs) {
        const pull = r.pr === null ? undefined : repo.facts.pulls.get(r.pr)
        if (!pull || superseded) continue
        const issue = repo.facts.issues.get(r.issue)
        const opened = Date.parse(pull.createdAt)
        // The label that led to the pull request, not a later re-dispatch.
        const label = issue?.dispatchedAt.findLast(
            (at) => Date.parse(at) <= opened,
        )
        if (label) toPull.push((opened - Date.parse(label)) / HOUR)
        const end = pull.mergedAt ?? pull.closedAt
        if (end) toDecision.push((Date.parse(end) - opened) / HOUR)
        if (!issue?.completed || issue.closedBy !== pull.number) continue
        const records = repo.judged.map((j) => j.record)
        const credits = records
            .filter((j) => j.issue === r.issue)
            .map((j) => j.ai_credits)
        if (
            credits.every((c) => c !== null) &&
            unrecorded(issue, records).length === 0
        )
            costs.push(sum(credits))
    }
    const asked = runs.filter(
        (r) => r.record.verdict === 'needs-you' && r.outcome,
    )
    const count = (list: Judged[], ...outcomes: string[]) =>
        list.filter((j) => outcomes.includes(j.outcome ?? '')).length
    const priced = runs.flatMap((r) => r.record.ai_credits ?? [])
    return {
        persona,
        engine,
        model,
        prompt_ref,
        runs: runs.length,
        noResult: runs.filter((r) => r.record.verdict === 'none').length,
        mergedWithoutRework: {
            n: count(decided, 'merged-unchanged'),
            of: decided.length,
        },
        provisional: decided.filter((r) => r.provisional).length,
        escapes: count(decided, 'reverted', 'broke-main'),
        needsYouCorrect: {
            n: count(asked, 'needs-you-correct'),
            of: asked.length,
        },
        credits: sum(priced),
        unpriced: runs.length - priced.length,
        costPerIssue: costs.length
            ? { credits: sum(costs) / costs.length, n: costs.length }
            : null,
        labelToPull: spread(toPull),
        pullToDecision: spread(toDecision),
    }
}

// ---- Markdown ---------------------------------------------------------------

/** Text from a record or GitHub, safe inside a table cell. */
const cell = (s: string | null) =>
    s === null
        ? 'not recorded'
        : s
              .slice(0, 200)
              .replace(/[\r\n]+/g, ' ')
              .replace(/[&\\`|<>[\]*_@]/g, (c) => `&#${c.charCodeAt(0)};`)

const ratio = ({ n, of }: Ratio) =>
    of === 0 ? 'none yet' : `${n}/${of} (${Math.round((100 * n) / of)}%)`

function hours(h: number): string {
    if (h < 1) return `${Math.round(h * 60)}m`
    return h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`
}
const times = (s: Spread | null) =>
    s ? `${hours(s.median)} / ${hours(s.p90)}` : 'none yet'

/** `owner/repo/path@<sha>` with the commit cut to seven digits. */
const shortRef = (ref: string | null) =>
    ref?.replace(/@([0-9a-f]{7})[0-9a-f]{33}$/, '@$1') ?? null

const table = (head: string[], rows: string[][]) =>
    [head, head.map(() => '---'), ...rows]
        .map((r) => `| ${r.join(' | ')} |`)
        .join('\n')

const groupTable = (groups: Group[]) =>
    table(
        [
            'Persona',
            'Engine',
            'Model',
            'Prompt',
            'Runs',
            'Merged without rework',
            'Escapes',
            'needs-you correct',
            'Credits per issue closed',
            'Label to PR',
            'PR to decision',
        ],
        groups.map((g) => [
            cell(g.persona),
            cell(g.engine),
            cell(g.model),
            cell(shortRef(g.prompt_ref)),
            `${g.runs}${g.noResult ? ` (${g.noResult} with no result)` : ''}`,
            `${ratio(g.mergedWithoutRework)}${g.provisional ? `, ${g.provisional} provisional` : ''}`,
            String(g.escapes),
            ratio(g.needsYouCorrect),
            g.costPerIssue
                ? `${g.costPerIssue.credits.toFixed(0)} over ${g.costPerIssue.n}`
                : 'none yet',
            times(g.labelToPull),
            times(g.pullToDecision),
        ]),
    )

function outcomeText({ record, outcome, superseded }: Judged): string {
    if (superseded) return 'counted under a later run'
    if (outcome) return outcome
    return record.verdict === 'none' ? '' : 'not settled'
}

const runTable = (judged: Judged[]) =>
    table(
        ['When', 'Issue', 'PR', 'Engine', 'Verdict', 'Outcome'],
        [...judged]
            .sort((a, b) => Date.parse(b.record.at) - Date.parse(a.record.at))
            .map((j) => [
                j.record.at.slice(0, 10),
                `${j.record.repo}#${j.record.issue}`,
                j.record.pr === null ? '' : `${j.record.repo}#${j.record.pr}`,
                cell(j.record.engine),
                j.record.verdict,
                outcomeText(j),
            ]),
    )

export function render(opts: {
    repos: JudgedRepo[]
    notes: string[]
    research?: ResearchPrecision
    since: Date
    now: Date
}): string {
    const { repos, notes, research, since, now } = opts
    const day = (d: Date) => d.toISOString().slice(0, 10)
    const out: string[] = []
    if (repos.length) {
        const groups = group(repos)
        out.push(
            `## Dispatch, ${day(since)} to ${day(now)}`,
            `Read from ${repos.map((r) => cell(r.facts.repo)).join(', ')}.`,
        )
        if (groups.length === 0) out.push('No dispatch records in this window.')
        else
            out.push(
                groupTable(groups),
                'Times are median / p90. One credit is $0.01. Provisional means merged less than 14 days ago, so a revert could still change it.',
            )
        const unpriced = sum(groups.map((g) => g.unpriced))
        if (unpriced)
            out.push(
                `Runs that recorded no credits: ${unpriced}. Issues they worked on are left out of the cost.`,
            )
        if (groups.length)
            out.push('### Runs', runTable(repos.flatMap((r) => r.judged)))
    }
    if (research) {
        const { done, expired, rejected, undated } = research
        out.push(
            `## Research precision, last ${RESEARCH_WINDOW_DAYS} days`,
            `${ratio({ n: done, of: done + expired + rejected })}: ${done} done, ${expired} expired, ${rejected} rejected after being filed.`,
        )
        if (undated.length)
            out.push(`Not counted, no date: ${undated.join(', ')}.`)
    }
    if (notes.length)
        out.push('## Not counted', notes.map((n) => `- ${cell(n)}`).join('\n'))
    return out.join('\n\n')
}
