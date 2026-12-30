import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
    ageGateNote,
    planPyproject,
    pythonSteps,
} from '../scripts/init/python.ts'
import { main } from '../scripts/init.ts'

const GATE = '[tool.uv]\nexclude-newer = "3 days"\n'
const PROJECT = '[project]\nname = "x"\nversion = "0.1.0"\n'

const dirs: string[] = []
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function repo(files: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'voidflow-py-'))
    dirs.push(dir)
    Bun.spawnSync(['git', 'init', '-q', dir])
    for (const [name, text] of Object.entries(files))
        writeFileSync(join(dir, name), text)
    return dir
}

const plan = (dir: string) =>
    planPyproject(dir, join(dir, 'pyproject.toml'), GATE)

describe('planPyproject', () => {
    test('creates a project uv can lock, named after the directory', () => {
        const dir = repo()
        const a = plan(dir)
        expect(a.status).toBe('create')
        const toml: any = Bun.TOML.parse(a.content)
        expect(toml.project.name).toBe(basename(dir))
        expect(toml.project.version).toBe('0.1.0')
        expect(toml.tool.uv['exclude-newer']).toBe('3 days')
    })

    test('appends [tool.uv], keeping every existing byte', () => {
        const mine = `# mine\n${PROJECT}\n[tool.ruff]   # odd   spacing\nline-length=100`
        const a = plan(repo({ 'pyproject.toml': mine }))
        expect(a.status).toBe('merge')
        expect(a.content).toBe(`${mine}\n\n${GATE}`)
    })

    test('keeps CRLF line endings', () => {
        const mine = PROJECT.replaceAll('\n', '\r\n')
        const a = plan(repo({ 'pyproject.toml': mine }))
        expect(a.content).toBe(`${mine}\r\n${GATE.replaceAll('\n', '\r\n')}`)
    })

    test.each([
        ['a [tool.uv] table', `${PROJECT}[tool.uv]\npackage = true\n`],
        [
            'only a [tool.uv.sources] table',
            `${PROJECT}[tool.uv.sources]\nfoo = { path = "../foo" }\n`,
        ],
        ['an inline tool table', `tool = { ruff = {} }\n${PROJECT}`],
    ])('%s is left alone, with a note', (_name, text) => {
        const dir = repo({ 'pyproject.toml': text })
        const a = plan(dir)
        expect(a.status).toBe('unchanged')
        expect(a.content).toBe(text)
        expect(ageGateNote(dir, a)).toMatch(/: exclude-newer = "3 days"$/)
    })

    test('its own output is unchanged, with nothing to note', () => {
        const dir = repo({ 'pyproject.toml': `${PROJECT}\n${GATE}` })
        const a = plan(dir)
        expect(a.status).toBe('unchanged')
        expect(ageGateNote(dir, a)).toBeNull()
    })

    test('invalid TOML is a conflict', () => {
        const a = plan(repo({ 'pyproject.toml': '[project\n' }))
        expect(a.status).toBe('conflict')
        expect(a.detail).toContain('not valid TOML')
    })

    // uv ignores [tool.uv] when there is a uv.toml.
    test('a uv.toml is where the gate goes', () => {
        const without = repo({
            'pyproject.toml': PROJECT,
            'uv.toml': 'offline = false\n',
        })
        expect(plan(without).status).toBe('unchanged')
        expect(ageGateNote(without, plan(without))).toContain('add to uv.toml')
        const gated = repo({
            'pyproject.toml': PROJECT,
            'uv.toml': 'exclude-newer = "1 week"\n',
        })
        expect(ageGateNote(gated, plan(gated))).toBeNull()
    })
})

describe('pythonSteps', () => {
    const add = (pyproject: string) =>
        pythonSteps(repo({ 'pyproject.toml': pyproject })).find((s) =>
            s.startsWith('uv add'),
        )

    test('adds all three to a new project, then locks and installs the hooks', () => {
        expect(pythonSteps(repo()).slice(0, 3)).toEqual([
            'uv add --dev ruff ty pytest',
            'uv lock',
            'lefthook install',
        ])
    })

    test('adds only what a plain uv sync does not install', () => {
        const groups = (rest: string) =>
            `${PROJECT}[dependency-groups]\n${rest}`
        expect(
            add(groups('dev = ["ruff>=0.17", "ty", "PyTest[x]~=9.0"]')),
        ).toBe(undefined)
        expect(
            add(
                groups(
                    'dev = ["ruff", {include-group = "Test_Deps"}]\ntest-deps = ["pytest", {include-group = "dev"}]',
                ),
            ),
        ).toBe('uv add --dev ty')
        // CI syncs only the default groups.
        expect(add(groups('lint = ["ruff", "ty", "pytest"]'))).toBe(
            'uv add --dev ruff ty pytest',
        )
        expect(
            add(
                `${groups('lint = ["ruff", "ty", "pytest"]')}\n[tool.uv]\ndefault-groups = ["lint"]`,
            ),
        ).toBeUndefined()
        expect(
            add(`${PROJECT}[tool.uv]\ndev-dependencies = ["ruff", "ty"]`),
        ).toBe('uv add --dev pytest')
        expect(add(`${PROJECT}dependencies = ["pytest-cov", "ty"]`)).toBe(
            'uv add --dev ruff pytest',
        )
    })
})

class Exit extends Error {
    constructor(readonly code: number) {
        super(`exit ${code}`)
    }
}

async function init(...argv: string[]) {
    const out: string[] = []
    const err: string[] = []
    const spies = [
        spyOn(console, 'log').mockImplementation(
            (...a) => void out.push(a.join(' ')),
        ),
        spyOn(console, 'error').mockImplementation(
            (...a) => void err.push(a.join(' ')),
        ),
        spyOn(process, 'exit').mockImplementation(((c?: number) => {
            throw new Exit(c ?? 0)
        }) as never),
    ]
    let code = -1
    try {
        await main(
            ['--preset', 'files', '--owner', '@o', ...argv],
            'voidflow init',
            { gh: { available: async () => 'offline' } as never },
        )
    } catch (e) {
        if (!(e instanceof Exit)) throw e
        code = e.code
    } finally {
        for (const s of spies) s.mockRestore()
    }
    return { code, out: out.join('\n'), err: err.join('\n') }
}

/** Every file in the repo, .git left out. */
const files = (dir: string) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => !e.isDirectory())
        .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
        .filter((f) => !f.startsWith('.git/'))
        .sort()

describe('voidflow init --kind py-tool', () => {
    test('writes the Python files and none of the npm ones', async () => {
        const dir = repo({ 'pyproject.toml': PROJECT })
        const r = await init('--kind', 'py-tool', '--apply', dir)
        expect(r.code).toBe(0)
        expect(files(dir)).toEqual([
            '.github/CODEOWNERS',
            '.github/arbitre.yaml',
            '.github/workflows/ci.yml',
            '.github/zizmor.yml',
            '.gitignore',
            '.gitleaks.toml',
            'lefthook.yml',
            'mise.toml',
            'pyproject.toml',
            'renovate.json',
            'voidflow.config.ts',
        ])
        const text = (f: string) => readFileSync(join(dir, f), 'utf8')
        expect(text('.github/workflows/ci.yml')).toContain('/py-tool-ci.yml@v')
        expect(text('lefthook.yml')).toContain('- lefthook/python.yml\n')
        expect(text('mise.toml')).toMatch(/^uv = "\d/m)
        expect(text('mise.toml')).not.toMatch(/^bun/m)
        expect(text('.gitignore')).toContain('.venv/\n')
        expect(text('.gitignore')).not.toContain('node_modules')
        expect(text('.github/CODEOWNERS')).toContain('/uv.lock @o\n')
        expect(text('.github/CODEOWNERS')).not.toContain('package.json')
        expect(text('voidflow.config.ts')).toContain("{ kind: 'py-tool' }")
        expect(text('pyproject.toml')).toContain('exclude-newer = "3 days"')
        expect(r.out).toContain(
            'next:\n  mise install\n  uv add --dev ruff ty pytest\n  uv lock\n  lefthook install\n',
        )
        expect(r.out).toContain('    npx @taraxvoid/voidflow plan\n')
        expect(r.out).not.toContain('bun ')

        const again = await init('--kind', 'py-tool', dir)
        expect(again.code).toBe(0)
        expect(again.out).not.toMatch(/would (create|merge|overwrite)/)
    })

    test('the npm-only opt-ins are refused', async () => {
        const dir = repo()
        for (const flag of ['--enable-aube-relock', '--enable-biome-fix']) {
            const r = await init('--kind', 'py-tool', flag, dir)
            expect(r.code).toBe(2)
            expect(r.err).toContain(`${flag} does not apply to --kind py-tool`)
        }
    })

    test('a [tool.uv] without the gate gets a note, not an edit', async () => {
        const mine = `${PROJECT}[tool.uv]\npackage = true\n`
        const dir = repo({ 'pyproject.toml': mine })
        const r = await init('--kind', 'py-tool', '--apply', dir)
        expect(r.code).toBe(0)
        expect(readFileSync(join(dir, 'pyproject.toml'), 'utf8')).toBe(mine)
        expect(r.out).toContain('sets no exclude-newer')
    })
})

describe("the deprecated kind 'tool'", () => {
    test('--kind tool still works as node-tool, with a warning', async () => {
        const dir = repo()
        const r = await init('--kind', 'tool', '--apply', dir)
        expect(r.code).toBe(0)
        expect(r.err).toBe('--kind tool is deprecated, use --kind node-tool')
        expect(readFileSync(join(dir, 'voidflow.config.ts'), 'utf8')).toContain(
            "{ kind: 'node-tool' }",
        )
        expect(existsSync(join(dir, 'tsconfig.json'))).toBe(true)
    })

    test('a config that says tool loads, with a warning, and keeps its text', async () => {
        const mine = "export default { kind: 'tool' }\n"
        const dir = repo({ 'voidflow.config.ts': mine })
        const r = await init('--kind', 'node-tool', '--apply', dir)
        expect(r.code).toBe(0)
        expect(r.err).toContain("kind 'tool' is deprecated, use 'node-tool'")
        expect(readFileSync(join(dir, 'voidflow.config.ts'), 'utf8')).toBe(mine)
    })
})
