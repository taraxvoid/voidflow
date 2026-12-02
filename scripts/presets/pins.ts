/**
 * `voidflow plan|check|apply pins`: the voidflow version a repo calls in CI
 * and in its git hooks, against the voidflow it has installed. A caller names
 * voidflow in three places: `@taraxvoid/voidflow` in package.json, the
 * `uses: taraxvoid/voidflow/...@<ref>` lines in `.github/workflows` and
 * `.github/actions`, and the lefthook remote's `ref:`. Renovate's voidflow
 * group moves all three together; a bump through the package manager moves
 * only the first, and CI keeps calling the old release.
 *
 * A `uses:` ref is a release tag (`@vX.Y.Z`) or a commit with the tag in a
 * comment (`@<sha> # vX.Y.Z`, from `init --pin-sha`); for the latter the
 * comment is what is compared, offline. `apply` rewrites the refs, looking the
 * tag's commit up on GitHub for a commit pin.
 *
 * Exit: 0 in sync or applied, 1 drift under check or a failed write, 2 when
 * the installed version cannot be read.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import {
    colorEnabled,
    type Paint,
    painter,
    statusStyle,
} from '../init/color.ts'
import { type Gh, ghCli } from '../init/gh.ts'
import { packageRoot } from '../lib/package-root.ts'
import type { PresetCtx, Verb } from './context.ts'

const REPO = 'taraxvoid/voidflow'

/** One place a repo names a voidflow release. */
export type Pin = {
    /** Path from the repo root. */
    file: string
    /** 1-based line of the ref. */
    line: number
    kind: 'uses' | 'lefthook'
    /** What is called: the action or workflow path, or `lefthook`. */
    what: string
    /** The ref; empty for a lefthook remote without one. */
    ref: string
    /** The `# vX.Y.Z` after a `uses:` ref, if any. */
    comment?: string
}

const SHA = /^[0-9a-f]{40}$/

// A `uses:` line (not a comment) calling voidflow. Groups: everything up to
// the `@`, the path after the repo, the ref, a closing quote, and an
// optional `# comment` with its first word.
const USES =
    /^(\s*(?:-\s+)?uses:\s*['"]?taraxvoid\/voidflow(\/[^@\s'"]*)?@)([^\s'"#]+)(['"]?)(\s*#\s*(\S+))?/

/** The voidflow `uses:` refs in one workflow or action file. */
export function usesPins(file: string, text: string): Pin[] {
    const pins: Pin[] = []
    text.split('\n').forEach((l, i) => {
        const m = USES.exec(l)
        if (!m) return
        pins.push({
            file,
            line: i + 1,
            kind: 'uses',
            what: (m[2] ?? '').replace(/^\//, '') || REPO,
            ref: m[3],
            ...(m[6] ? { comment: m[6] } : {}),
        })
    })
    return pins
}

const indent = (l: string) => l.length - l.trimStart().length
const ITEM = /^\s*-\s/
const VOIDFLOW_URL =
    /^\s*(?:-\s+)?git_url:\s*['"]?https:\/\/github\.com\/taraxvoid\/voidflow(?:\.git)?['"]?\s*(?:#.*)?$/
const REF = /^(\s*(?:-\s+)?ref:\s*['"]?)([^\s'"#]+)/

/**
 * The lefthook remotes that point at voidflow. A remote without a `ref:`
 * follows the default branch; it shows with an empty ref.
 */
export function lefthookPins(file: string, text: string): Pin[] {
    const lines = text.split('\n')
    const pins: Pin[] = []
    lines.forEach((l, i) => {
        if (!VOIDFLOW_URL.test(l)) return
        // The list item holding this git_url: from its `- ` line up to the
        // next line (not blank or a comment) at that depth or shallower.
        let start = i
        while (start > 0 && !ITEM.test(lines[start])) start--
        if (!ITEM.test(lines[start])) start = i
        const depth = indent(lines[start])
        let end = start + 1
        for (; end < lines.length; end++) {
            const n = lines[end]
            const blank = n.trim() === '' || n.trimStart().startsWith('#')
            if (!blank && indent(n) <= depth) break
        }
        // The item's own keys sit at `- ` plus two; deeper refs belong to
        // something nested.
        const at = lines
            .slice(start, end)
            .findIndex((n, k) =>
                k === 0 ? REF.test(n) : REF.test(n) && indent(n) === depth + 2,
            )
        pins.push({
            file,
            line: at === -1 ? i + 1 : start + at + 1,
            kind: 'lefthook',
            what: 'lefthook',
            ref: at === -1 ? '' : (REF.exec(lines[start + at]) as string[])[2],
        })
    })
    return pins
}

function walk(dir: string, keep: (name: string) => boolean): string[] {
    if (!existsSync(dir)) return []
    const out: string[] = []
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) out.push(...walk(p, keep))
        else if (keep(e.name)) out.push(p)
    }
    return out.sort()
}

const LEFTHOOK = [
    'lefthook.yml',
    'lefthook.yaml',
    '.lefthook.yml',
    '.lefthook.yaml',
]

/** Every voidflow pin in the repo at `root`. */
export function findPins(root: string): Pin[] {
    const files = [
        ...walk(join(root, '.github', 'workflows'), (n) => /\.ya?ml$/.test(n)),
        ...walk(join(root, '.github', 'actions'), (n) =>
            /^action\.ya?ml$/.test(n),
        ),
    ]
    const pins = files.flatMap((f) =>
        usesPins(relative(root, f), readFileSync(f, 'utf8')),
    )
    for (const name of LEFTHOOK) {
        const f = join(root, name)
        if (existsSync(f))
            pins.push(...lefthookPins(name, readFileSync(f, 'utf8')))
    }
    return pins
}

/** Why a pin differs from `want` (a `vX.Y.Z` tag), or null when it matches. */
export function pinDrift(pin: Pin, want: string): string | null {
    if (pin.kind === 'lefthook' && pin.ref === '')
        return 'no ref (follows the default branch)'
    if (pin.kind === 'uses' && SHA.test(pin.ref)) {
        if (!pin.comment) return 'commit pin without a `# vX.Y.Z` comment'
        return pin.comment === want ? null : pin.comment
    }
    return pin.ref === want ? null : pin.ref
}

/** The line rewritten to `want`; `sha` is the tag's commit, for a commit pin. */
export function rewriteLine(
    line: string,
    pin: Pin,
    want: string,
    sha?: string,
): string {
    if (pin.kind === 'lefthook') {
        if (!REF.test(line)) throw new Error('no `ref:` to rewrite')
        return line.replace(REF, (_, head) => `${head}${want}`)
    }
    const m = USES.exec(line)
    if (!m) throw new Error('no `uses:` to rewrite')
    const rest = line.slice(m[0].length)
    if (SHA.test(pin.ref)) {
        if (!sha) throw new Error(`no commit for ${want}`)
        return `${m[1]}${sha}${m[4]} # ${want}${rest}`
    }
    return `${m[1]}${want}${m[4]}${m[5] ?? ''}${rest}`
}

/** The commit a voidflow release tag points at. */
export async function tagCommit(gh: Gh, tag: string): Promise<string> {
    const r = await gh.rest('GET', `repos/${REPO}/commits/${tag}`)
    const sha = (r.body as { sha?: unknown } | null)?.sha
    if (r.status !== 200 || typeof sha !== 'string' || !SHA.test(sha))
        throw new Error(
            `cannot look up ${REPO}@${tag} (HTTP ${r.status}); is ${tag} released?`,
        )
    return sha
}

/** The git root at or above `dir` (`dir` itself outside a repo). */
export function gitRoot(dir: string): string {
    for (let d = dir; ; d = dirname(d)) {
        if (existsSync(join(d, '.git'))) return d
        if (dirname(d) === d) return dir
    }
}

/** One run's output lines and exit code. */
export async function pinsCommand(
    root: string,
    version: string,
    opts: {
        mode: Verb
        gh?: Gh
        /** How to apply a plan. Default: run `voidflow apply pins`. */
        applyHint?: string
        paint?: Paint
    },
): Promise<{ lines: string[]; code: 0 | 1 | 2 }> {
    const paint = opts.paint ?? painter(false)
    const want = `v${version}`
    const pins = findPins(root)
    if (pins.length === 0)
        return {
            lines: [
                `no voidflow pins in .github or lefthook (installed ${want})`,
            ],
            code: 0,
        }
    const checked = pins.map((pin) => ({ pin, why: pinDrift(pin, want) }))
    const drifted = checked.filter((d) => d.why !== null)

    const lines: string[] = []
    const row = (status: string, pin: Pin, detail: string) => {
        const style = statusStyle(status)
        const label = status.padEnd(16)
        lines.push(
            `  ${style ? paint(style, label) : label}${`${pin.file}:${pin.line}`.padEnd(36)} ${pin.what}: ${detail}`,
        )
    }

    if (opts.mode !== 'apply' || drifted.length === 0) {
        for (const { pin, why } of checked) {
            if (why === null) row('unchanged', pin, want)
            else row('would-apply', pin, `${why} -> ${want}`)
        }
        const hint = opts.applyHint ?? 'run `voidflow apply pins`'
        lines.push(
            drifted.length === 0
                ? `in sync with the installed voidflow ${want}`
                : `${drifted.length} pin(s) differ from the installed voidflow ${want} (${hint})`,
        )
        return {
            lines,
            code: opts.mode === 'check' && drifted.length > 0 ? 1 : 0,
        }
    }

    let sha: string | undefined
    let failed = 0
    const byFile = new Map<string, typeof drifted>()
    for (const d of drifted)
        byFile.set(d.pin.file, [...(byFile.get(d.pin.file) ?? []), d])
    for (const [file, ds] of byFile) {
        const path = join(root, file)
        const text = readFileSync(path, 'utf8').split('\n')
        let changed = false
        for (const { pin, why } of ds) {
            try {
                if (pin.kind === 'lefthook' && pin.ref === '')
                    throw new Error(`add \`ref: ${want}\` to this remote`)
                if (pin.kind === 'uses' && SHA.test(pin.ref))
                    sha ??= await tagCommit(opts.gh ?? ghCli(), want)
                text[pin.line - 1] = rewriteLine(
                    text[pin.line - 1],
                    pin,
                    want,
                    sha,
                )
                changed = true
                row('applied', pin, `${why} -> ${want}`)
            } catch (e) {
                failed++
                row('failed', pin, (e as Error).message)
            }
        }
        if (changed) writeFileSync(path, text.join('\n'))
    }
    lines.push(
        failed > 0
            ? `${failed} pin(s) failed`
            : `${drifted.length} pin(s) moved to ${want}`,
    )
    return { lines, code: failed > 0 ? 1 : 0 }
}

/** Plan, check or apply the repo's voidflow pins; returns the exit code. */
export async function pins(
    ctx: PresetCtx,
    deps: { gh?: Gh; version?: string } = {},
): Promise<number> {
    let version: string | undefined = deps.version
    try {
        version ??= JSON.parse(
            readFileSync(join(packageRoot(), 'package.json'), 'utf8'),
        ).version
    } catch (e) {
        console.log(
            `pins: cannot read the installed voidflow version: ${(e as Error).message}`,
        )
        return 2
    }
    if (typeof version !== 'string' || version === '') {
        console.log('pins: the installed voidflow has no version')
        return 2
    }
    const { lines, code } = await pinsCommand(
        gitRoot(dirname(ctx.file)),
        version,
        {
            mode: ctx.verb,
            gh: deps.gh,
            applyHint: ctx.applyHint,
            paint: painter(colorEnabled(ctx.noColor)),
        },
    )
    console.log(lines.join('\n'))
    return code
}
