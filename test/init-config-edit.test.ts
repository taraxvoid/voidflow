import { describe, expect, test } from 'bun:test'
import { addSettings } from '../scripts/init/config-edit.ts'

const HEAD = `// voidflow settings for this repo

import type { VoidflowConfig } from '@taraxvoid/voidflow/config'

`
const lock = { enable: ['actions-lock'], skip: [] }

/** Whether `out` is `src` with text inserted only: every char kept, in order. */
function insertsOnly(src: string, out: string): boolean {
    let i = 0
    for (const c of out) if (c === src[i]) i++
    return i === src.length
}

describe('addSettings', () => {
    test('adds a settings key after the last property, comments kept', () => {
        const src = `${HEAD}export default {
    kind: 'node-tool',
    cloudflare: {
        envs: [
            { env: 'prod' },
            // repository secret because the preview job reads it from a PR.
            { env: 'preview', secret: 'repo', zones: [] },
        ],
    },
} satisfies VoidflowConfig
`
        const out = addSettings(src, lock)
        expect(out).toBe(
            src.replace(
                '    },\n} satisfies',
                "    },\n    settings: { enable: ['actions-lock'] },\n} satisfies",
            ),
        )
        expect(insertsOnly(src, out as string)).toBe(true)
    })

    test('adds the missing comma rather than touching the line', () => {
        const src = `export default {\n    kind: 'node-tool'\n}\n`
        expect(addSettings(src, lock)).toBe(
            "export default {\n    kind: 'node-tool',\n    settings: { enable: ['actions-lock'] },\n}\n",
        )
    })

    test('appends to an inline enable array', () => {
        const src = `export default {\n    kind: 'node-tool',\n    settings: { enable: ['pvr'] },\n}\n`
        expect(addSettings(src, lock)).toBe(
            `export default {\n    kind: 'node-tool',\n    settings: { enable: ['pvr', 'actions-lock'] },\n}\n`,
        )
    })

    test('appends to a multi-line array and adds a missing key', () => {
        const src = `export default {
    kind: 'node-tool',
    settings: {
        enable: [
            'pvr', // reporting
        ],
    },
}
`
        const out = addSettings(src, {
            enable: ['actions-lock'],
            skip: ['codeql'],
        })
        expect(out).toBe(`export default {
    kind: 'node-tool',
    settings: {
        enable: [
            'pvr', // reporting
            'actions-lock',
        ],
        skip: ['codeql'],
    },
}
`)
    })

    test('wraps a long settings key over several lines', () => {
        const src = `export default {\n    kind: 'node-tool',\n}\n`
        const out = addSettings(src, {
            enable: ['pvr', 'ai-scan', 'agentic', 'actions-relock'],
            skip: ['codeql'],
        })
        expect(out).toBe(`export default {
    kind: 'node-tool',
    settings: {
        enable: ['pvr', 'ai-scan', 'agentic', 'actions-relock'],
        skip: ['codeql'],
    },
}
`)
    })

    test('follows the file: double quotes and tabs', () => {
        const src = `export default {\n\tkind: "tool",\n}\n`
        expect(addSettings(src, lock)).toBe(
            `export default {\n\tkind: "tool",\n\tsettings: { enable: ["actions-lock"] },\n}\n`,
        )
    })

    test('nothing to add leaves the file as it is', () => {
        const src = `export default { kind: 'node-tool' }\n`
        expect(addSettings(src, { enable: [], skip: [] })).toBe(src)
    })

    for (const [why, src] of [
        ['a one-line object', `export default { kind: 'node-tool' }\n`],
        ['a spread', `const b = {}\nexport default {\n    ...b,\n}\n`],
        [
            'no default export object',
            `const c = { kind: 'node-tool' }\nexport default c\n`,
        ],
        [
            'settings built in code',
            `export default {\n    kind: 'node-tool',\n    settings: base,\n}\n`,
        ],
        [
            'an enable array that is not all strings',
            `export default {\n    settings: { enable: [g] },\n}\n`,
        ],
        [
            'a shorthand property',
            `export default {\n    kind: 'node-tool',\n    settings,\n}\n`,
        ],
        [
            'a template string with a substitution',
            'export default {\n    kind: `${k}`,\n}\n',
        ],
        [
            'an unclosed comment',
            `export default {\n    kind: 'node-tool', /*\n}\n`,
        ],
    ] as const)
        test(`declines ${why}`, () => {
            expect(addSettings(src, lock)).toBeNull()
        })

    test('declines an escaped key that names settings', () => {
        const src = `export default {\n    kind: 'node-tool',\n    'set\\u0074ings': { enable: ['pvr'] },\n}\n`
        expect(addSettings(src, lock)).toBeNull()
    })

    test('declines a repeated key', () => {
        const src = `export default {\n    kind: 'node-tool',\n    settings: { enable: ['pvr'] },\n    settings: { enable: [] },\n}\n`
        expect(addSettings(src, lock)).toBeNull()
    })

    test('keeps CRLF line endings on inserted lines', () => {
        const src = `export default {\r\n    kind: 'node-tool',\r\n}\r\n`
        const out = addSettings(src, lock) as string
        expect(out).toBe(
            `export default {\r\n    kind: 'node-tool',\r\n    settings: { enable: ['actions-lock'] },\r\n}\r\n`,
        )
    })
})
