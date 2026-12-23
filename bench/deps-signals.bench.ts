/**
 * `deps-signals` runs on every dependency PR of a deps-review repo: it diffs
 * package.json and every changed workflow between the base and the head.
 */
import type { Bench } from 'tinybench'
import {
    classifyChange,
    classifyFiles,
    diffManifest,
    diffPins,
    parseUses,
    workflowShape,
} from '../scripts/deps-signals.ts'
import { BUMPED_WORKFLOWS, PINNED_WORKFLOWS } from './fixtures.ts'

const deps = (n: number, major: number) =>
    Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
            i % 7 === 0 ? `@scope-${i % 5}/pkg-${i}` : `pkg-${i}`,
            `^${major + (i % 3)}.${i % 11}.${i % 5}`,
        ]),
    )

const BASE_MANIFEST = {
    name: 'acme-site',
    version: '1.0.0',
    type: 'module',
    scripts: { build: 'astro build', test: 'bun test' },
    dependencies: deps(40, 1),
    devDependencies: deps(60, 2),
    peerDependencies: { react: '^19.0.0' },
}

// A grouped weekly Renovate PR: every tenth dependency bumped.
const bump = (d: Record<string, string>) =>
    Object.fromEntries(
        Object.entries(d).map(([k, v], i) => [
            k,
            i % 10 === 0 ? v.replace(/\d+$/, (p) => String(Number(p) + 1)) : v,
        ]),
    )

const HEAD_MANIFEST = {
    ...BASE_MANIFEST,
    dependencies: bump(BASE_MANIFEST.dependencies),
    devDependencies: bump(BASE_MANIFEST.devDependencies),
}

const CHANGED_FILES = [
    'package.json',
    'bun.lock',
    ...PINNED_WORKFLOWS.map((f) => f.path),
]

export function register(bench: Bench) {
    bench
        .add('deps-signals: parseUses + diffPins over workflows', () => {
            let n = 0
            for (let i = 0; i < PINNED_WORKFLOWS.length; i++) {
                const base = parseUses(PINNED_WORKFLOWS[i].text)
                const head = parseUses(BUMPED_WORKFLOWS[i].text)
                n += diffPins(base.pins, head.pins).verify.length
            }
            return n
        })
        .add('deps-signals: workflowShape over workflows', () => {
            let same = 0
            for (let i = 0; i < PINNED_WORKFLOWS.length; i++) {
                if (
                    workflowShape(PINNED_WORKFLOWS[i].text) ===
                    workflowShape(BUMPED_WORKFLOWS[i].text)
                )
                    same++
            }
            return same
        })
        .add('deps-signals: diffManifest + classify', () => {
            const { changes, flags } = diffManifest(
                BASE_MANIFEST,
                HEAD_MANIFEST,
            )
            return (
                flags.length +
                classifyFiles(CHANGED_FILES).length +
                changes.flatMap(classifyChange).length
            )
        })
}
