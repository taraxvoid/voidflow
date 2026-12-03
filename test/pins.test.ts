import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Gh } from '../scripts/init/gh.ts'
import {
    lefthookPins,
    pinDrift,
    pinsCommand,
    rewriteLine,
    usesPins,
} from '../scripts/presets/pins.ts'

const OLD = 'c428f167ad4298194bb57e2bf3fd5a6411775665'
const NEW = '9c3f47287f12afcc55183336a7791aecc8bc601f'

describe('usesPins', () => {
    test('finds tag and commit pins, skips comments and other repos', () => {
        const text = [
            'jobs:',
            '  ci:',
            `    uses: taraxvoid/voidflow/.github/workflows/site-ci.yml@${OLD} # v1.9.0`,
            '  deploy:',
            '    steps:',
            '      - uses: taraxvoid/voidflow/actions/cloudflare-deploy@v1.9.0',
            "      - uses: 'taraxvoid/voidflow/actions/cloudflare-preview@v1.9.0'",
            '      - uses: actions/checkout@v7.0.1',
            '      # uses: taraxvoid/voidflow/.github/workflows/x.yml@<sha> # vX.Y.Z',
            '      - uses: taraxvoid/voidflow-fork/actions/x@v1.0.0',
        ].join('\n')
        expect(usesPins('ci.yml', text)).toEqual([
            {
                file: 'ci.yml',
                line: 3,
                kind: 'uses',
                what: '.github/workflows/site-ci.yml',
                ref: OLD,
                comment: 'v1.9.0',
            },
            {
                file: 'ci.yml',
                line: 6,
                kind: 'uses',
                what: 'actions/cloudflare-deploy',
                ref: 'v1.9.0',
            },
            {
                file: 'ci.yml',
                line: 7,
                kind: 'uses',
                what: 'actions/cloudflare-preview',
                ref: 'v1.9.0',
            },
        ])
    })
})

describe('lefthookPins', () => {
    test('reads the ref of the voidflow remote, not of others', () => {
        const text = [
            'remotes:',
            '    - git_url: https://github.com/someone/else',
            '      ref: v9.9.9',
            '    - git_url: https://github.com/taraxvoid/voidflow',
            '      ref: v1.9.0',
            '      configs:',
            '          - lefthook/base.yml',
        ].join('\n')
        expect(lefthookPins('lefthook.yml', text)).toEqual([
            {
                file: 'lefthook.yml',
                line: 5,
                kind: 'lefthook',
                what: 'lefthook',
                ref: 'v1.9.0',
            },
        ])
    })

    test('finds a ref written before git_url', () => {
        const text = [
            'remotes:',
            '  - ref: v1.9.0',
            '    git_url: https://github.com/taraxvoid/voidflow.git',
        ].join('\n')
        expect(lefthookPins('lefthook.yml', text)[0]).toMatchObject({
            line: 2,
            ref: 'v1.9.0',
        })
    })

    test('a remote without a ref has an empty one', () => {
        const text = [
            'remotes:',
            '  - git_url: https://github.com/taraxvoid/voidflow',
            '    configs: [lefthook/base.yml]',
            '  - git_url: https://github.com/someone/else',
            '    ref: v2.0.0',
        ].join('\n')
        expect(lefthookPins('lefthook.yml', text)).toEqual([
            {
                file: 'lefthook.yml',
                line: 2,
                kind: 'lefthook',
                what: 'lefthook',
                ref: '',
            },
        ])
    })
})

describe('pinDrift', () => {
    const uses = { file: 'f', line: 1, kind: 'uses', what: 'x' } as const
    test('a tag pin compares its ref, a commit pin its comment', () => {
        expect(pinDrift({ ...uses, ref: 'v1.10.0' }, 'v1.10.0')).toBeNull()
        expect(pinDrift({ ...uses, ref: 'v1.9.0' }, 'v1.10.0')).toBe('v1.9.0')
        expect(pinDrift({ ...uses, ref: 'main' }, 'v1.10.0')).toBe('main')
        expect(
            pinDrift({ ...uses, ref: NEW, comment: 'v1.10.0' }, 'v1.10.0'),
        ).toBeNull()
        expect(
            pinDrift({ ...uses, ref: OLD, comment: 'v1.9.0' }, 'v1.10.0'),
        ).toBe('v1.9.0')
        expect(pinDrift({ ...uses, ref: OLD }, 'v1.10.0')).toContain(
            'without a `# vX.Y.Z` comment',
        )
    })
})

describe('rewriteLine', () => {
    test('moves a tag, a commit and its comment, or a lefthook ref', () => {
        const tag = '      - uses: taraxvoid/voidflow/actions/x@v1.9.0'
        expect(rewriteLine(tag, usesPins('f', tag)[0], 'v1.10.0')).toBe(
            '      - uses: taraxvoid/voidflow/actions/x@v1.10.0',
        )
        const sha = `    uses: taraxvoid/voidflow/.github/workflows/site-ci.yml@${OLD} # v1.9.0`
        expect(rewriteLine(sha, usesPins('f', sha)[0], 'v1.10.0', NEW)).toBe(
            `    uses: taraxvoid/voidflow/.github/workflows/site-ci.yml@${NEW} # v1.10.0`,
        )
        const bare = `    uses: taraxvoid/voidflow/actions/x@${OLD}`
        expect(rewriteLine(bare, usesPins('f', bare)[0], 'v1.10.0', NEW)).toBe(
            `    uses: taraxvoid/voidflow/actions/x@${NEW} # v1.10.0`,
        )
        const ref = '      ref: v1.9.0 # bump with the package'
        expect(
            rewriteLine(
                ref,
                {
                    file: 'l',
                    line: 1,
                    kind: 'lefthook',
                    what: 'lefthook',
                    ref: 'v1.9.0',
                },
                'v1.10.0',
            ),
        ).toBe('      ref: v1.10.0 # bump with the package')
    })
})

function repo(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'voidflow-pins-'))
    mkdirSync(join(root, '.git'))
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
    }
    return root
}

function fakeGh(sha = NEW): Gh & { calls: string[] } {
    const calls: string[] = []
    return {
        calls,
        available: async () => null,
        graphql: async () => ({}),
        async rest(method, path) {
            calls.push(`${method} ${path}`)
            return { status: 200, body: { sha } }
        },
    }
}

const CALLER = {
    '.github/workflows/ci.yml': [
        'jobs:',
        '  ci:',
        `    uses: taraxvoid/voidflow/.github/workflows/site-ci.yml@${OLD} # v1.9.0`,
        '  deploy:',
        '    steps:',
        `      - uses: taraxvoid/voidflow/actions/cloudflare-deploy@${OLD} # v1.9.0`,
        '',
    ].join('\n'),
    '.github/actions/setup/action.yml': [
        'runs:',
        '  steps:',
        '    - uses: taraxvoid/voidflow/actions/x@v1.9.0',
        '',
    ].join('\n'),
    'lefthook.yml': [
        'remotes:',
        '    - git_url: https://github.com/taraxvoid/voidflow',
        '      ref: v1.9.0',
        '',
    ].join('\n'),
}

describe('pinsCommand', () => {
    test('check: drift is exit 1 and names each stale pin', async () => {
        const root = repo(CALLER)
        const { lines, code } = await pinsCommand(root, '1.10.0', {
            mode: 'check',
        })
        expect(code).toBe(1)
        const out = lines.join('\n')
        expect(out).toContain('.github/workflows/ci.yml:3')
        expect(out).toContain('.github/workflows/ci.yml:6')
        expect(out).toContain('.github/actions/setup/action.yml:3')
        expect(out).toContain('lefthook.yml:3')
        expect(out).toContain(
            '4 pin(s) differ from the installed voidflow v1.10.0',
        )
    })

    test('plan reports drift but exits 0', async () => {
        const { code } = await pinsCommand(repo(CALLER), '1.10.0', {
            mode: 'plan',
        })
        expect(code).toBe(0)
    })

    test('in sync, and a repo with no pins, are exit 0', async () => {
        const synced = await pinsCommand(repo(CALLER), '1.9.0', {
            mode: 'check',
        })
        expect(synced.code).toBe(0)
        expect(synced.lines.at(-1)).toBe(
            'in sync with the installed voidflow v1.9.0',
        )
        const none = await pinsCommand(repo({}), '1.9.0', { mode: 'check' })
        expect(none.code).toBe(0)
    })

    test('apply rewrites every pin, looking the commit up once', async () => {
        const root = repo(CALLER)
        const gh = fakeGh()
        const { code } = await pinsCommand(root, '1.10.0', {
            mode: 'apply',
            gh,
        })
        expect(code).toBe(0)
        expect(gh.calls).toEqual([
            'GET repos/taraxvoid/voidflow/commits/v1.10.0',
        ])
        const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')
        expect(ci).not.toContain(OLD)
        expect(ci).toContain(`site-ci.yml@${NEW} # v1.10.0`)
        expect(ci).toContain(`cloudflare-deploy@${NEW} # v1.10.0`)
        expect(ci.endsWith('\n')).toBe(true)
        expect(
            readFileSync(
                join(root, '.github/actions/setup/action.yml'),
                'utf8',
            ),
        ).toContain('actions/x@v1.10.0')
        expect(readFileSync(join(root, 'lefthook.yml'), 'utf8')).toContain(
            'ref: v1.10.0',
        )
        const after = await pinsCommand(root, '1.10.0', { mode: 'check' })
        expect(after.code).toBe(0)
    })

    test('apply fails a commit pin when the tag cannot be looked up, and still moves the rest', async () => {
        const root = repo(CALLER)
        const gh: Gh = {
            available: async () => null,
            graphql: async () => ({}),
            rest: async () => ({ status: 404, body: null }),
        }
        const { lines, code } = await pinsCommand(root, '1.10.0', {
            mode: 'apply',
            gh,
        })
        expect(code).toBe(1)
        expect(lines.join('\n')).toContain('is v1.10.0 released?')
        expect(readFileSync(join(root, 'lefthook.yml'), 'utf8')).toContain(
            'ref: v1.10.0',
        )
        expect(
            readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'),
        ).toContain(OLD)
    })
})
