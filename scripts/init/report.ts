/**
 * What `voidflow init` and `voidflow add` print about files: status rows and
 * the diffs of conflicting ones. node: APIs only, so the CLI runs under Node
 * as well as Bun.
 */
import { join } from 'node:path'
import { capture } from '../lib/proc.ts'
import { type Paint, statusStyle } from './color.ts'
import { type FileAction, symlinkOnPath } from './files.ts'

export function row(
    paint: Paint,
    status: string,
    name: string,
    extra = '',
): string {
    const style = statusStyle(status)
    const label = status.padEnd(16)
    return `  ${style ? paint(style, label) : label}${extra ? `${name.padEnd(28)} ${extra}` : name}`
}

const CHANGES = new Set(['create', 'overwrite', 'merge'])

/**
 * One planned file. A row that would change a file reads "would ..." when the
 * run writes nothing (dry run, or blocked by a conflict), so it never claims a
 * change that did not happen.
 */
export function fileRow(
    paint: Paint,
    a: FileAction,
    writesNothing: boolean,
): string {
    const status =
        writesNothing && CHANGES.has(a.status) ? `would ${a.status}` : a.status
    const detail =
        a.detail ??
        (a.status === 'conflict'
            ? 'exists and differs from the voidflow template'
            : '')
    return row(
        paint,
        status,
        a.name,
        [a.target, detail].filter(Boolean).join('  '),
    )
}

/** A unified diff from the file at `path` to `content`, hunks only. */
async function diffHunks(path: string, content: string): Promise<string[]> {
    const r = await capture(
        [
            'git',
            'diff',
            '--no-index',
            '--no-ext-diff',
            '--no-textconv',
            '--text',
            '--no-color',
            '--',
            path,
            '-',
        ],
        content,
        { timeoutMs: 15_000 },
    )
    // 1 is "they differ".
    if (r.code > 1) throw new Error(r.err.trim() || `git diff exit ${r.code}`)
    const lines = r.out.replace(/\n$/, '').split('\n')
    const start = lines.findIndex((l) => l.startsWith('@@'))
    return start < 0 ? [] : lines.slice(start)
}

const diffStyle = (line: string) =>
    line.startsWith('@@')
        ? 'cyan'
        : line.startsWith('+')
          ? 'green'
          : line.startsWith('-')
            ? 'red'
            : null

/** The `--diff` section: how each conflicting file differs from voidflow's. */
export async function conflictDiffs(
    paint: Paint,
    dir: string,
    conflicts: FileAction[],
): Promise<string[]> {
    const out = ['diffs (- yours, + voidflow):']
    if (conflicts.length === 0) out.push('  no conflicting files')
    for (const a of conflicts) {
        out.push(
            paint('bold', `--- ${a.target}`),
            paint('bold', `+++ ${a.target} (voidflow)`),
        )
        // The file behind a link can be outside the repo.
        if (symlinkOnPath(dir, a.target)) {
            out.push(
                '  no diff: symlinked, and voidflow never writes through a link',
            )
            continue
        }
        let hunks: string[]
        try {
            hunks = await diffHunks(join(dir, a.target), a.content)
        } catch (e) {
            out.push(`  diff failed: ${(e as Error).message}`)
            continue
        }
        out.push(
            ...hunks.map((l) => {
                const style = diffStyle(l)
                return style ? paint(style, l) : l
            }),
        )
        if (hunks.length === 0)
            out.push(`  no diff: ${a.detail ?? 'same content'}`)
    }
    return out
}
