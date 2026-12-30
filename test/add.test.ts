import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { ADDABLE, type Deps, main, pickKind } from '../scripts/add.ts'
import { differsByKind } from '../scripts/init/files.ts'
import type { Gh } from '../scripts/init/gh.ts'
import { main as init } from '../scripts/init.ts'

class Exit extends Error {
    constructor(readonly code: number) {
        super(`exit ${code}`)
    }
}

/** Reads only: a write fails the test. */
function fakeGh(ownerType = 'User'): Gh {
    return {
        available: async () => null,
        async rest(method, path) {
            if (method !== 'GET') throw new Error(`add wrote ${method} ${path}`)
            return path === 'users/o'
                ? { status: 200, body: { type: ownerType } }
                : { status: 404, body: null }
        },
        async graphql() {
            throw new Error('add used graphql')
        },
    }
}

const roots: string[] = []
afterEach(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function repo(files: Record<string, string> = {}, origin = true): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'voidflow-add-')))
    roots.push(dir)
    Bun.spawnSync(['git', 'init', '-q', dir])
    if (origin)
        Bun.spawnSync([
            'git',
            '-C',
            dir,
            'remote',
            'add',
            'origin',
            'https://github.com/o/r.git',
        ])
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true })
        writeFileSync(join(dir, name), text)
    }
    return dir
}

/** Every file in the repo, .git left out. */
const files = (dir: string) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => !e.isDirectory())
        .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
        .filter((f) => !f.startsWith('.git/'))
        .sort()

/** Each printed line's first two words: a row's status and name. */
const rows = (out: string) =>
    out.split('\n').map((l) => l.trim().split(/\s+/).slice(0, 2).join(' '))

async function captured(fn: () => Promise<unknown>) {
    const out: string[] = []
    const err: string[] = []
    const log = spyOn(console, 'log').mockImplementation(
        (...a) => void out.push(a.join(' ')),
    )
    const error = spyOn(console, 'error').mockImplementation(
        (...a) => void err.push(a.join(' ')),
    )
    const exit = spyOn(process, 'exit').mockImplementation(((c?: number) => {
        throw new Exit(c ?? 0)
    }) as never)
    let code = -1
    try {
        await fn()
    } catch (e) {
        if (!(e instanceof Exit)) throw e
        code = e.code
    } finally {
        log.mockRestore()
        error.mockRestore()
        exit.mockRestore()
    }
    return { code, out: out.join('\n'), err: err.join('\n') }
}

const add = (cwd: string, argv: string[], deps: Deps = {}) =>
    captured(() =>
        main(argv, 'voidflow add', {
            gh: fakeGh(),
            ghAw: async () => ({ code: 0, err: '' }),
            resolveSha: async () => 'deadbeef',
            cwd,
            ...deps,
        }),
    )

const TOOL = "export default { kind: 'node-tool' }\n"

describe('voidflow add', () => {
    test('security writes SECURITY.md and nothing else, with no --kind', async () => {
        const dir = repo()
        const r = await add(dir, ['security'])
        expect(r.code).toBe(0)
        expect(files(dir)).toEqual(['SECURITY.md'])
        const text = readFileSync(join(dir, 'SECURITY.md'), 'utf8')
        expect(text).toContain('github.com/o/r/security/advisories/new')
        expect(text).toContain('npx @taraxvoid/voidflow add security\n')
        expect(r.out).toMatch(/create\s+security\s+SECURITY\.md/)
        expect(r.out).toMatch(
            /voidflow init --preset settings --only pvr --apply$/m,
        )
        expect(r.out).not.toContain('mise install')
    })

    test('a path names its file too, and a repeat counts once', async () => {
        const dir = repo()
        const r = await add(dir, ['SECURITY.md', 'security', 'renovate'])
        expect(r.code).toBe(0)
        expect(files(dir)).toEqual(['SECURITY.md', 'renovate.json'])
    })

    test('the setting note follows voidflow.config.ts', async () => {
        const cfg = (settings: string) =>
            repo({
                'voidflow.config.ts': `export default { kind: 'node-tool', settings: ${settings} }\n`,
            })
        const out = async (settings: string) =>
            (await add(cfg(settings), ['security'])).out
        expect(await out('{}')).toMatch(
            /add 'pvr' to settings\.enable in voidflow\.config\.ts, then run: voidflow apply settings$/m,
        )
        expect(await out("{ enable: ['pvr'] }")).not.toContain('notes:')
        expect(await out("{ disable: ['pvr'] }")).toContain('turns pvr off')
    })

    test('--dry-run writes nothing', async () => {
        const dir = repo()
        const r = await add(dir, ['security', '--dry-run'])
        expect(r.code).toBe(0)
        expect(r.out).toMatch(/would create\s+security/)
        expect(files(dir)).toEqual([])
    })

    test('a file that differs is refused, shown by --diff, replaced by --force', async () => {
        const dir = repo({ 'SECURITY.md': 'mine\n' })
        const r = await add(dir, ['security', 'renovate'])
        expect(r.code).toBe(1)
        expect(r.out).toStartWith('refused: nothing was written, 1 ')
        expect(r.out).toContain('voidflow add security --diff\n')
        expect(files(dir)).toEqual(['SECURITY.md'])
        const diff = await add(dir, ['security', '--diff'])
        expect(diff.code).toBe(0)
        expect(diff.out).toContain('-mine')
        expect(readFileSync(join(dir, 'SECURITY.md'), 'utf8')).toBe('mine\n')
        const forced = await add(dir, ['security', '--force'])
        expect(forced.code).toBe(0)
        expect(forced.out).toMatch(/overwrite\s+security/)
        const again = await add(dir, ['security'])
        expect(again.out).toMatch(/unchanged\s+security/)
        expect((await add(dir, ['security', '--diff', '-f'])).code).toBe(2)
    })

    test('init and add agree on a file the other wrote', async () => {
        const dir = repo({ 'voidflow.config.ts': TOOL })
        await add(dir, ['security', 'bunfig', 'biome', 'renovate'])
        const only = ['--only', 'security,bunfig,biome,renovate']
        const r = await captured(() =>
            init(
                ['--kind', 'node-tool', '--preset', 'files', ...only, dir],
                'voidflow init',
                { gh: fakeGh() },
            ),
        )
        expect(r.code).toBe(0)
        for (const n of ['security', 'bunfig', 'biome', 'renovate'])
            expect(rows(r.out)).toContain(`unchanged ${n}`)
    })

    test('a kind-specific file reads the config, or asks for --kind', async () => {
        const bare = repo()
        const none = await add(bare, ['biome'])
        expect(none.code).toBe(2)
        expect(none.err).toContain('pass --kind site|node-tool|py-tool')
        expect(files(bare)).toEqual([])
        expect((await add(bare, ['biome', '--kind', 'site'])).code).toBe(0)

        const dir = repo({ 'voidflow.config.ts': TOOL })
        expect((await add(dir, ['ci'])).code).toBe(0)
        expect(
            readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8'),
        ).toContain('tool-ci.yml@v')
        const clash = await add(dir, ['biome', '--kind', 'site'])
        expect(clash.code).toBe(2)
        expect(clash.err).toContain('says node-tool')
    })

    test('pickKind takes the kind of a file only one kind has', () => {
        const get = (...names: string[]) =>
            ADDABLE.filter((i) => names.includes(i.name))
        expect(pickKind(get('playwright', 'biome'), undefined, undefined)).toBe(
            'site',
        )
        expect(pickKind(get('security'), undefined, undefined)).toBeNull()
        expect(pickKind(get('playwright'), 'node-tool', undefined)).toEqual({
            error: 'playwright (playwright.config.js) is only for kind site, not node-tool',
        })
        expect(
            pickKind(get('playwright', 'tsconfig'), undefined, undefined),
        ).toHaveProperty('error')
    })

    test('a pyproject.toml without a package.json means py-tool', async () => {
        const dir = repo({ 'pyproject.toml': '' })
        const r = await add(dir, ['lefthook', 'mise', 'codeowners', 'ci'])
        expect(r.code).toBe(0)
        const text = (d: string, f: string) => readFileSync(join(d, f), 'utf8')
        expect(text(dir, 'lefthook.yml')).toContain('lefthook/python.yml')
        expect(text(dir, 'lefthook.yml')).toContain(
            'voidflow add lefthook --kind py-tool\n',
        )
        expect(text(dir, 'mise.toml')).toContain('uv = ')
        expect(text(dir, '.github/CODEOWNERS')).toContain('/uv.lock ')
        expect(text(dir, '.github/workflows/ci.yml')).toContain('py-tool-ci')

        const both = repo({ 'pyproject.toml': '', 'package.json': '{}\n' })
        expect((await add(both, ['lefthook'])).code).toBe(0)
        expect(text(both, 'lefthook.yml')).toContain('lefthook/base.yml')

        const npm = await add(dir, ['bunfig'])
        expect(npm.code).toBe(2)
        expect(npm.err).toContain('is only for kind node-tool, site')
        expect(npm.err).toContain('pass --kind to choose another')
        expect((await add(dir, ['bunfig', '--kind', 'site'])).code).toBe(0)
    })

    test('pyproject says to relock when it adds the release-age gate', async () => {
        const dir = repo({ 'pyproject.toml': '[project]\nname = "x"\n' })
        expect((await add(dir, ['pyproject'])).out).toContain('uv lock')
        expect((await add(dir, ['pyproject'])).out).not.toContain('notes:')
    })

    test('from a subdirectory, files go to the repo root', async () => {
        const dir = repo({ 'src/a.ts': '' })
        await add(join(dir, 'src'), ['security'])
        expect(files(dir)).toEqual(['SECURITY.md', 'src/a.ts'])
        // A package with its own config is its own root.
        const mono = repo({
            'pkg/voidflow.config.ts': TOOL,
            'pkg/src/a.ts': '',
        })
        await add(join(mono, 'pkg/src'), ['bunfig'])
        expect(existsSync(join(mono, 'pkg/bunfig.toml'))).toBe(true)
    })

    test('without a GitHub repo, only the files that link to it fail', async () => {
        const dir = repo({}, false)
        const r = await add(dir, ['security'])
        expect(r.code).toBe(2)
        expect(r.err).toContain('pass --repo owner/name')
        expect(files(dir)).toEqual([])
        expect((await add(dir, ['bunfig'])).code).toBe(0)
        expect((await add(dir, ['security', '--repo', 'a/b'])).code).toBe(0)
    })

    test('a name that is not a file says where to go', async () => {
        const dir = repo()
        const err = async (...argv: string[]) => {
            const r = await add(dir, argv)
            expect(r.code).toBe(2)
            return r.err
        }
        expect(await err('nope')).toContain('unknown file "nope"')
        expect(await err('pvr')).toContain('(its file is security)')
        expect(await err('codeql')).toContain('voidflow apply settings')
        expect(await err('agentic')).toContain('voidflow init --only agentic')
        expect(await err()).toContain('usage: voidflow add <file>...')
        expect(files(dir)).toEqual([])
    })

    test('codeowners takes the repo owner, or needs --owner for an organization', async () => {
        const dir = repo()
        const org = { gh: fakeGh('Organization') }
        const r = await add(dir, ['codeowners'], org)
        expect(r.code).toBe(2)
        expect(r.err).toContain('pass --owner')
        await add(dir, ['codeowners'])
        expect(readFileSync(join(dir, '.github/CODEOWNERS'), 'utf8')).toContain(
            '/.github/ @o\n',
        )
    })

    test('actions-lock brings its policy, and leaves one that differs alone even with --force', async () => {
        const fresh = repo()
        const r = await add(fresh, ['actions-lock'])
        expect(r.code).toBe(0)
        expect(files(fresh)).toEqual([
            '.github/arbitre.yaml',
            '.github/workflows/verify-lockfile.yml',
            '.github/zizmor.yml',
        ])
        expect(r.out).toMatch(/after running: gh actions-lock$/m)

        const mine = repo({ '.github/zizmor.yml': 'rules: {}\n' })
        const kept = await add(mine, ['actions-lock', '--force'])
        expect(kept.code).toBe(0)
        expect(kept.out).toContain('run: voidflow add zizmor --diff')
        expect(readFileSync(join(mine, '.github/zizmor.yml'), 'utf8')).toBe(
            'rules: {}\n',
        )
        expect(
            existsSync(join(mine, '.github/workflows/verify-lockfile.yml')),
        ).toBe(true)
    })

    test('a workflow added next to a committed actions.lock says to relock it', async () => {
        const dir = repo({ '.github/workflows/actions.lock': '{}\n' })
        const r = await add(dir, ['drift'])
        expect(r.out).toMatch(
            /gh actions-lock \.github\/workflows\/voidflow-drift\.yml$/m,
        )
    })

    test('agent-dispatch is compiled; a failed compile exits 1', async () => {
        const calls: string[][] = []
        const ok = await add(repo(), ['agent-dispatch'], {
            ghAw: async (args) => (calls.push(args), { code: 0, err: '' }),
        })
        expect(ok.code).toBe(0)
        expect(calls).toEqual([['compile', 'agent-dispatch']])
        const bad = await add(repo(), ['agent-dispatch'], {
            ghAw: async () => ({ code: 1, err: 'no gh-aw' }),
        })
        expect(bad.code).toBe(1)
    })

    test('--pin-sha pins the release commit', async () => {
        const dir = repo({ 'voidflow.config.ts': TOOL })
        await add(dir, ['ci', '--pin-sha'])
        expect(
            readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8'),
        ).toContain('tool-ci.yml@deadbeef # v')
    })

    test('never writes through a symlink', async () => {
        const dir = repo()
        const outside = join(repo(), 'out')
        symlinkSync(outside, join(dir, 'SECURITY.md'))
        await expect(add(dir, ['security'])).rejects.toThrow('symlinked')
        expect(existsSync(outside)).toBe(false)
    })

    test('every file can be added alone', async () => {
        for (const item of ADDABLE) {
            const dir = repo()
            const kind = differsByKind(item)
                ? ['--kind', item.kinds[0] as string]
                : []
            const r = await add(dir, [item.name, ...kind])
            expect(r.code).toBe(0)
            const text = readFileSync(join(dir, item.target), 'utf8')
            expect(text).not.toMatch(/\{\{\w+\}\}|OWNER\/REPO|@OWNER/)
        }
    })

    test('a template that names the kind counts as differing by kind', () => {
        const root = resolve(import.meta.dir, '../templates/common')
        for (const item of ADDABLE.filter((i) => !differsByKind(i)))
            for (const t of item.templates) {
                const file = join(root, '..', t.replace('{lock}', ''))
                expect(readFileSync(file, 'utf8')).not.toContain('{{kind}}')
            }
    })
})
