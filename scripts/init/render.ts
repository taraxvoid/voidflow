/**
 * Template rendering and the "Written by voidflow" marker for `voidflow init`.
 * node: APIs only, so the CLI runs under Node as well as Bun.
 */
import { basename, extname } from 'node:path'
import type { Kind } from '../../config/index.ts'
import { configSource } from '../../config/source.ts'
import { capture } from '../lib/proc.ts'
import { json } from '../lib/template-format.ts'

export type { Kind }

export type RenderCtx = {
    version: string
    sha: string | null
    kind: Kind
    repo: string | null
    cronMinute: number
    /** Agentic rollout stage; shadow when unset. */
    stage?: 'shadow' | 'gate'
    /** The repo opts in to actions.lock; picks the zizmor policy. */
    actionsLock?: boolean
    /** `@user`, `@org` or `@org/team` for CODEOWNERS; null renders a placeholder. */
    owner?: string | null
    /** voidflow.config.ts's default export; unset renders `{ kind }`. */
    config?: Record<string, unknown>
    /** Set by `voidflow add`: its arguments for this file, for the marker. */
    addArgs?: string
    /** The wrangler command the deploy job runs; `deploy` when unset. */
    deployCommand?: string
}

/**
 * The default export's literal in the voidflow.config.ts template, swapped
 * whole for the config init writes (so the template stays valid TypeScript).
 */
export const CONFIG_LITERAL = "{ kind: '{{kind}}' }"

/**
 * Fill the init-time placeholders. A null sha pins the tag instead. The
 * config literal goes in last and verbatim, so its values never meet a
 * placeholder or a `$` replacement pattern.
 */
export function render(template: string, ctx: RenderCtx): string {
    const head = `export default ${CONFIG_LITERAL}`
    const parts = template.split(head)
    if (parts.length === 1) return fill(template, ctx)
    const literal = `export default ${configSource(ctx.config ?? { kind: ctx.kind })}`
    return parts.map((p) => fill(p, ctx)).join(literal)
}

function fill(template: string, ctx: RenderCtx): string {
    const pinned =
        ctx.sha === null
            ? template.replaceAll('@{{sha}} # v{{version}}', '@v{{version}}')
            : template
    return pinned
        .replaceAll('{{version}}', ctx.version)
        .replaceAll('{{sha}}', ctx.sha ?? '')
        .replaceAll('{{kind}}', ctx.kind)
        .replaceAll('{{cron_minute}}', String(ctx.cronMinute))
        .replaceAll('{{repo}}', ctx.repo ?? 'OWNER/REPO')
        .replaceAll('{{owner}}', ctx.owner ?? '@OWNER')
        .replaceAll('{{deploy_command}}', ctx.deployCommand ?? 'deploy')
}

function markerLines(ctx: RenderCtx): [string, string] {
    return [
        `Written by voidflow v${ctx.version}: https://www.npmjs.com/package/@taraxvoid/voidflow`,
        ctx.addArgs === undefined
            ? `Set up a repo the same way: npx @taraxvoid/voidflow init --kind ${ctx.kind} --apply`
            : `Add this file the same way: npx @taraxvoid/voidflow add ${ctx.addArgs}`,
    ]
}

const HASH = new Set(['.yml', '.yaml', '.toml'])
const SLASH = new Set(['.ts', '.js'])

/** Add the marker to `content` for the file at `target`, by file type. */
export function withMarker(
    target: string,
    content: string,
    ctx: RenderCtx,
): string {
    const name = basename(target)
    const ext = extname(name)
    const lines = markerLines(ctx)
    const prefixed = (p: string) =>
        `${lines.map((l) => p + l).join('\n')}\n${content}`
    if (name === 'renovate.json') {
        const parsed = JSON.parse(content)
        return json({ ...parsed, description: lines })
    }
    // biome.json takes no comments: Biome 2.5 rejects them in a .json file.
    if (name === 'tsconfig.json') return prefixed('// ')
    if (ext === '.json') return content
    if (
        HASH.has(ext) ||
        name === '.gitignore' ||
        name === 'gitignore' ||
        name === 'CODEOWNERS'
    )
        return prefixed('# ')
    if (SLASH.has(ext)) return prefixed('// ')
    // A gh-aw workflow must open with its frontmatter, and its body is the
    // agent's prompt: the marker goes in as YAML comments.
    const front = /^---(\r?\n)/.exec(content)
    if (ext === '.md' && front) {
        const eol = front[1]
        return `---${eol}${lines.map((l) => `# ${l}${eol}`).join('')}${content.slice(front[0].length)}`
    }
    if (ext === '.md') return `<!--\n${lines.join('\n')}\n-->\n\n${content}`
    return content
}

const STEP_PIN =
    /^(\s*(?:- )?uses: (?!\S*\/\.github\/workflows\/)[^\s@#]+@)[0-9a-f]{40} # (v\S+)$/gm

/**
 * Action pins as `gh actions-lock` leaves them: `@<sha> # vX.Y.Z` becomes
 * `@vX.Y.Z`, with the SHA kept in actions.lock. It does not touch calls to
 * reusable workflows, so neither does this.
 */
export function lockPins(text: string): string {
    return text.replace(STEP_PIN, '$1$2')
}

const MARKER_VERSION = /Written by voidflow v\S+: /g
const MARKER_COMMAND =
    /(?:Set up a repo|Add this file) the same way: npx @taraxvoid\/voidflow [^\r\n"]*/g

/**
 * True when `a` and `b` differ at most in the marker: the version, and whether
 * `init` or `add` wrote the file.
 */
export function sameIgnoringMarkerVersion(a: string, b: string): boolean {
    const norm = (s: string) =>
        s
            .replace(MARKER_VERSION, 'Written by voidflow v0: ')
            .replace(MARKER_COMMAND, 'the same way')
    return norm(a) === norm(b)
}

/**
 * The commit SHA that tag v<version> points at in the voidflow repo, or null
 * on any failure (offline, unknown tag, git missing).
 */
export async function resolveSha(
    version: string,
    opts: { run?: typeof capture; timeoutMs?: number } = {},
): Promise<string | null> {
    const run = opts.run ?? capture
    const timeoutMs = opts.timeoutMs ?? 10_000
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const ref = `refs/tags/v${version}`
        const ls = run(
            [
                'git',
                'ls-remote',
                'https://github.com/taraxvoid/voidflow',
                ref,
                `${ref}^{}`,
            ],
            undefined,
            { timeoutMs, env: { GIT_TERMINAL_PROMPT: '0' } },
        )
        // Backstop for runners that ignore timeoutMs; capture itself kills the child.
        const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs)
        })
        const res = await Promise.race([ls, timeout])
        if (res === null) {
            ls.catch(() => {})
            return null
        }
        const { code, out } = res
        if (code !== 0) return null
        const rows = out
            .split('\n')
            .map((l) => l.split(/\s+/))
            .filter(
                ([sha, name]) =>
                    /^[0-9a-f]{40}$/.test(sha ?? '') &&
                    (name === ref || name === `${ref}^{}`),
            )
        const peeled = rows.find(([, name]) => name === `${ref}^{}`)
        return (peeled ?? rows[0])?.[0] ?? null
    } catch {
        return null
    } finally {
        clearTimeout(timer)
    }
}
