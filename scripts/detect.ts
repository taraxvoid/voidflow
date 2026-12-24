/**
 * `voidflow detect`: whether agent decisions were right, from the
 * `agent-ledger` check runs dispatch leaves behind (specs/agentic-dev-loop.md,
 * section 1). Read-only.
 */
import { readFileSync } from 'node:fs'
import { collect } from './detect/collect.ts'
import { judge } from './detect/outcomes.ts'
import { group, type JudgedRepo, render } from './detect/report.ts'
import { type ResearchPrecision, researchPrecision } from './detect/research.ts'
import { parseOrExit } from './lib/args.ts'

const usage = `usage: voidflow detect [--repo owner/name]... [flags]

  --repo owner/name         read this repo's dispatch records; repeatable
  --config <file>           JSON with the repos to read: { "repos": ["owner/name"] }
  --since <date>            count runs from this day (YYYY-MM-DD; default: 90 days ago)
  --research-ledger <file>  also report research precision from this ledger
  --json                    print the groups and every run as JSON

Reads GitHub through gh and changes nothing. The token needs contents, pull
requests, issues, checks and actions read on each repo. Prints Markdown. Exit 1 when a
repo could not be read (the rest are still reported), 2 on a usage error.`

const SLUG = /^[\w.-]+\/[\w.-]+$/
const DAY = 86_400_000

function fail(msg: string): never {
    console.error(`voidflow detect: ${msg}\n\n${usage}`)
    process.exit(2)
}

/** `use` on the text of a file named by `flag`, or a usage error. */
function fromFile<T>(flag: string, file: string, use: (text: string) => T): T {
    try {
        // The path is this command's own argument.
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        return use(readFileSync(file, 'utf8'))
    } catch (e) {
        fail(`${flag} ${file}: ${(e as Error).message}`)
    }
}

function configRepos(text: string): unknown[] {
    const repos = (JSON.parse(text) as { repos?: unknown } | null)?.repos
    if (!Array.isArray(repos)) throw new Error('no "repos" list')
    return repos
}

export async function main(argv: string[]): Promise<void> {
    const { values } = parseOrExit(
        argv,
        {
            options: {
                repo: { type: 'string', multiple: true },
                config: { type: 'string' },
                since: { type: 'string' },
                'research-ledger': { type: 'string' },
                json: { type: 'boolean' },
            },
        },
        usage,
    )
    const now = new Date()
    const slugs = [
        ...(values.config
            ? fromFile('--config', values.config, configRepos)
            : []),
        ...(values.repo ?? []),
    ].map((r) =>
        typeof r === 'string' && SLUG.test(r)
            ? r
            : fail(`not an owner/name repo: ${JSON.stringify(r)}`),
    )
    const ledger = values['research-ledger']
    if (slugs.length === 0 && !ledger)
        fail('nothing to read: pass --repo, --config or --research-ledger')
    if (
        values.since !== undefined &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(values.since) ||
            Number.isNaN(Date.parse(values.since)))
    )
        fail(`--since is not a YYYY-MM-DD date: ${values.since}`)
    const since = values.since
        ? new Date(values.since)
        : new Date(now.getTime() - 90 * DAY)
    const research: ResearchPrecision | undefined = ledger
        ? fromFile('--research-ledger', ledger, (t) =>
              researchPrecision(t, now),
          )
        : undefined

    const repos: JudgedRepo[] = []
    const notes: string[] = []
    for (const slug of new Set(slugs))
        try {
            const c = await collect(slug, since)
            repos.push({ facts: c.facts, judged: judge(c.facts, now) })
            notes.push(...c.notes)
        } catch (e) {
            console.error(`voidflow detect: ${slug}: ${(e as Error).message}`)
            notes.push(`${slug}: could not be read`)
            process.exitCode = 1
        }

    console.log(
        values.json
            ? JSON.stringify(
                  {
                      since: since.toISOString(),
                      at: now.toISOString(),
                      groups: group(repos),
                      runs: repos.flatMap((r) => r.judged),
                      research,
                      notes,
                  },
                  null,
                  2,
              )
            : render({ repos, notes, research, since, now }),
    )
}
