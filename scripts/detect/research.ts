/**
 * Research precision: how many of the research chore's `act` entries were
 * worth acting on, from the statuses in voidlife's research/ledger.md.
 */

import { isDay } from './outcomes.ts'

const DAY = 86_400_000
export const RESEARCH_WINDOW_DAYS = 60

export type ResearchPrecision = {
    done: number
    expired: number
    /** Rejected after being handed off as an issue. */
    rejected: number
    /** Counted statuses with no real date, so outside any window. */
    undated: string[]
}

const DATE = /\b(\d{4}-\d{2}-\d{2})\b/

/**
 * Count entries that ended within the window before `now`. A `done` or
 * `expired` status carries its date. A `reject` does not, and only one that
 * was an act first counts: it has an `issue:` on its status line, and its date
 * is the newest one on an `answer`, `update` or `feedback` line.
 */
export function researchPrecision(
    ledger: string,
    now: Date,
    days = RESEARCH_WINDOW_DAYS,
): ResearchPrecision {
    const out: ResearchPrecision = {
        done: 0,
        expired: 0,
        rejected: 0,
        undated: [],
    }
    for (const block of ledger.split(/^### (?=L-\d+)/m).slice(1)) {
        const id = /^L-\d+/.exec(block)?.[0] ?? ''
        const status = /^- status: *(.*)$/m.exec(block)?.[1] ?? ''
        const word = /^\w+/.exec(status)?.[0]
        if (word !== 'done' && word !== 'expired' && word !== 'reject') continue
        if (word === 'reject' && !/\|\s*issue:/.test(status)) continue
        let date = DATE.exec(status.split('|')[0])?.[1]
        if (!date && word === 'reject')
            date = [
                ...block.matchAll(
                    /^- (?:answer|update|feedback)[^\n]*?\((\d{4}-\d{2}-\d{2})/gm,
                ),
            ]
                .map((m) => m[1])
                .sort()
                .at(-1)
        if (!date || !isDay(date)) {
            out.undated.push(id)
            continue
        }
        const age = now.getTime() - Date.parse(date)
        if (age < 0 || age > days * DAY) continue
        if (word === 'reject') out.rejected++
        else if (word === 'done') out.done++
        else out.expired++
    }
    return out
}
