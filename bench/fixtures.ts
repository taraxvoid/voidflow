/**
 * Inputs the benchmarks share: this repo's own workflows and templates, read
 * once at load time so file I/O stays out of the measured functions.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))

export type TextFile = { path: string; text: string }

function readAll(dir: string, keep: (name: string) => boolean): TextFile[] {
    const out: TextFile[] = []
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) out.push(...readAll(p, keep))
        else if (keep(e.name))
            out.push({ path: relative(ROOT, p), text: readFileSync(p, 'utf8') })
    }
    return out.sort((a, b) => a.path.localeCompare(b.path))
}

/** `.github/workflows/*.yml`: about 2,900 lines of real workflow YAML. */
export const WORKFLOWS = readAll(join(ROOT, '.github', 'workflows'), (n) =>
    /\.ya?ml$/.test(n),
)

/** Every file `voidflow init` renders, as they sit in `templates/`. */
export const TEMPLATES = readAll(join(ROOT, 'templates'), () => true)

const fakeSha = (seed: string) => {
    let h = 0
    for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0
    return h.toString(16).padStart(8, '0').repeat(5)
}

/**
 * Each workflow as a Renovate-pinned repo has it (every `uses: x@vN` becomes
 * `uses: x@<sha> # vN`, the form deps-signals checks), before and after a
 * Renovate bump of every action's patch version.
 */
export const WORKFLOW_BUMPS = WORKFLOWS.map((f) => {
    const base = f.text.replace(
        /^([ \t]*-?[ \t]*uses:[ \t]*)([^\s@#'"]+)@(v[\w.]+)[ \t]*$/gm,
        (_, head, action, tag) =>
            `${head}${action}@${fakeSha(action + tag)} # ${tag}`,
    )
    const head = base.replace(
        /@[0-9a-f]{40} # (v[\d.]*?)(\d+)$/gm,
        (_, pre, last) => {
            const tag = `${pre}${Number(last) + 1}`
            return `@${fakeSha(tag)} # ${tag}`
        },
    )
    return { path: f.path, base, head }
})
