/**
 * The part of a bare `voidflow plan|check` that looks for pull request jobs
 * able to reach a production Cloudflare token. It reads the checkout's
 * workflow files, so it needs no credential, and works without the
 * `cloudflare` section the tokens preset needs.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { PresetCtx } from '../presets/context.ts'
import { gitRoot } from '../presets/pins.ts'
import { capture } from './proc.ts'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj =>
    typeof v === 'object' && v !== null && !Array.isArray(v)

const WORKFLOWS = '.github/workflows'
const DOCS =
    'https://github.com/taraxvoid/voidflow/blob/main/CONTRIBUTING.md#where-the-secret-goes'
const USES_TOKEN =
    /\bsecrets\s*(?:\.\s*CLOUDFLARE_API_TOKEN\b|\[\s*'CLOUDFLARE_API_TOKEN'\s*\])/i

export type TokenFinding = { file: string; job?: string; message: string }

const usesToken = (v: unknown) => USES_TOKEN.test(JSON.stringify(v ?? null))

/** `expr` split on `op` outside parentheses and quotes. */
function split(expr: string, op: '||' | '&&'): string[] {
    const out: string[] = []
    let depth = 0
    let quoted = false
    let from = 0
    for (let i = 0; i < expr.length; i++) {
        const c = expr[i]
        if (c === "'") quoted = !quoted
        if (quoted) continue
        if (c === '(') depth++
        else if (c === ')') depth--
        else if (depth === 0 && expr.startsWith(op, i)) {
            out.push(expr.slice(from, i))
            from = i + op.length
            i++
        }
    }
    return [...out, expr.slice(from)].map((s) => s.trim())
}

/**
 * Whether a job's `if` can never hold for `event`. Reads comparisons of
 * `github.event_name` and, for `pull_request` (whose ref is
 * `refs/pull/<n>/merge`), of `github.ref` with a branch or tag. Anything else
 * counts as possibly true, so an unread condition is flagged, not passed.
 */
export function excludesEvent(condition: unknown, event: string): boolean {
    if (condition === false) return true
    if (typeof condition !== 'string') return false
    const expr = condition.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
    const never = (e: string): boolean => {
        const or = split(e, '||')
        if (or.length > 1) return or.every(never)
        const and = split(e, '&&')
        if (and.length > 1) return and.some(never)
        const one = and[0]
        if (one.startsWith('(') && one.endsWith(')'))
            return never(one.slice(1, -1).trim())
        if (one === 'false') return true
        const m = /^github\.(event_name|ref)\s*(==|!=)\s*'([^']*)'$/.exec(one)
        if (!m) return false
        const [, key, op, value] = m
        if (key === 'event_name') return (op === '==') !== (value === event)
        return (
            event === 'pull_request' &&
            op === '==' &&
            /^refs\/(heads|tags)\//.test(value)
        )
    }
    return never(expr.trim())
}

/** The pull request events a workflow runs on. */
function prEvents(workflow: Obj): string[] {
    const on = workflow.on
    const names =
        typeof on === 'string'
            ? [on]
            : Array.isArray(on)
              ? on
              : isObj(on)
                ? Object.keys(on)
                : []
    return ['pull_request', 'pull_request_target'].filter((e) =>
        names.includes(e),
    )
}

/** Whether a `wrangler preview` command names no other Worker or config. */
const previewsTopLevel = (command: string) =>
    !/(^|\s)(--env|-e|--config|-c|--worker-name)(=|\s|$)/.test(command)

/** Whether one of a job's steps puts a Preview under the top-level Worker. */
function previewsProd(job: Obj, workflow: Obj): boolean {
    const steps = Array.isArray(job.steps) ? job.steps.filter(isObj) : []
    return steps.some((step) => {
        const uses = typeof step.uses === 'string' ? step.uses : ''
        const inputs = isObj(step.with) ? step.with : {}
        if (/^taraxvoid\/voidflow\/actions\/cloudflare-preview@/.test(uses))
            return !inputs.env
        // Wrangler reads its environment from this variable too.
        if (
            [workflow, job, step].some(
                (s) => isObj(s.env) && 'CLOUDFLARE_ENV' in s.env,
            )
        )
            return false
        const command = inputs.command
        if (typeof command === 'string' && /^\s*preview(\s|$)/.test(command))
            return previewsTopLevel(command)
        if (typeof step.run !== 'string') return false
        return step.run
            .replace(/\\\r?\n/g, ' ')
            .split('\n')
            .filter((l) => !l.trimStart().startsWith('#'))
            .some((l) => {
                const m = /\bwrangler(?:@\S+)?\s+preview(?:\s[^;&|]*|$)/.exec(l)
                return m !== null && previewsTopLevel(m[0])
            })
    })
}

/**
 * Findings for a repo's workflow files (name to text). `repoSecret` is set
 * when the config says the token is a repository secret on purpose, with a
 * reason; jobs then need no environment.
 */
export function workflowTokenFindings(
    files: Record<string, string>,
    repoSecret = false,
): { findings: TokenFinding[]; usesToken: boolean } {
    const findings: TokenFinding[] = []
    const parsed: Record<string, Obj> = {}
    for (const [file, text] of Object.entries(files)) {
        try {
            const v = parseYaml(text)
            if (isObj(v)) parsed[file] = v
        } catch (e) {
            findings.push({
                file,
                message: `not checked: ${(e as Error).message.split('\n')[0]}`,
            })
        }
    }

    const seen = new Set<string>()
    const add = (file: string, job: string, message: string) => {
        const key = JSON.stringify([file, job, message])
        if (seen.has(key)) return
        seen.add(key)
        findings.push({ file, job, message })
    }
    const scan = (file: string, event: string, callers: string[]) => {
        const workflow = parsed[file]
        if (!workflow || callers.includes(file) || !isObj(workflow.jobs)) return
        for (const [id, job] of Object.entries(workflow.jobs)) {
            if (!isObj(job) || excludesEvent(job.if, event)) continue
            if (
                !job.environment &&
                !repoSecret &&
                (usesToken(job) || usesToken(workflow.env))
            )
                add(
                    file,
                    id,
                    'runs on pull requests and uses CLOUDFLARE_API_TOKEN with no `environment:`, so it reads a repository-wide token. Set `environment: preview` and keep the token in that environment',
                )
            if (previewsProd(job, workflow))
                add(
                    file,
                    id,
                    'deploys Previews under the top-level (production) Worker, so its token can deploy production. Add an env.preview block to the wrangler config and pass `env: preview` (`wrangler preview --env preview`)',
                )
            // A local reusable workflow's jobs run on the same event.
            const local = /^\.\/\.github\/workflows\/([^/]+)$/.exec(
                typeof job.uses === 'string' ? job.uses : '',
            )
            if (local) scan(local[1], event, [...callers, file])
        }
    }
    for (const [file, workflow] of Object.entries(parsed))
        for (const event of prEvents(workflow)) scan(file, event, [])

    return { findings, usesToken: Object.values(parsed).some(usesToken) }
}

/** The repo's workflow files, by name. */
function readWorkflows(root: string): Record<string, string> {
    const dir = join(root, WORKFLOWS)
    if (!existsSync(dir)) return {}
    return Object.fromEntries(
        readdirSync(dir)
            .filter((n) => /\.ya?ml$/.test(n))
            .sort()
            .map((n) => [n, readFileSync(join(dir, n), 'utf8')]),
    )
}

/**
 * Whether the repo has a repository-wide CLOUDFLARE_API_TOKEN; undefined when
 * the GitHub CLI cannot list the secrets (that takes admin).
 */
async function hasRepoToken(repo: string): Promise<boolean | undefined> {
    const list = ['secret', 'list', '-R', repo, '--json', 'name']
    try {
        const { code, out } = await capture(['gh', ...list, '-q', '.[].name'])
        if (code !== 0) return undefined
        return out.split('\n').includes('CLOUDFLARE_API_TOKEN')
    } catch {
        return undefined
    }
}

/** Print the findings; 1 under `check` when there are any, else 0. */
export async function workflowTokens(
    ctx: PresetCtx,
    repoToken: typeof hasRepoToken = hasRepoToken,
): Promise<number> {
    const cf = ctx.cfg.cloudflare
    const shared = cf?.envs.find((e) => e.secret === 'repo')
    const { findings, usesToken: used } = workflowTokenFindings(
        readWorkflows(gitRoot(dirname(ctx.file))),
        Boolean(shared?.secretReason),
    )
    const lines = findings.map(
        (f) =>
            `! ${WORKFLOWS}/${f.file}${f.job ? ` job ${f.job}` : ''}: ${f.message}`,
    )
    if (shared && !shared.secretReason)
        lines.push(
            `! ${shared.env}: secret: 'repo' lets every job read the token. Move it to the ${shared.env} environment, or say why not in secretReason`,
        )
    let unread = false
    // With a cloudflare section the tokens preset reports a leftover one.
    if (!cf) {
        if (used)
            lines.push(
                '! token scope not checked: a workflow uses CLOUDFLARE_API_TOKEN, but voidflow.config.ts has no cloudflare section',
            )
        const found = await repoToken(ctx.repo)
        if (found)
            lines.push(
                '! repository-wide secret CLOUDFLARE_API_TOKEN: every job can read it, pull request jobs included. Move it to an environment secret',
            )
        unread = found === undefined
    }
    for (const l of lines) console.log(`  ${l}`)
    if (unread)
        console.log(
            '  ? repository secrets not read (that takes admin on the repo), so a repository-wide CLOUDFLARE_API_TOKEN would not show here',
        )
    console.log(
        lines.length > 0
            ? `${lines.length} Cloudflare token finding(s), see ${DOCS}`
            : 'no Cloudflare token findings in the workflows',
    )
    return ctx.verb === 'check' && lines.length > 0 ? 1 : 0
}
