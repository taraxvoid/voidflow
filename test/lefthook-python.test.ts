import { afterEach, describe, expect, test } from 'bun:test'
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const path = (f: string) =>
    new URL(`../lefthook/${f}`, import.meta.url).pathname
const config = path('python.yml')
const hooks: any = Bun.YAML.parse(readFileSync(config, 'utf8'))
const base: any = Bun.YAML.parse(readFileSync(path('base.yml'), 'utf8'))
const hasLefthook = Bun.which('lefthook') !== null

const dirs: string[] = []
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// A hook's exported GIT_DIR would point these git calls at the calling repo.
const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
)

/** A repo with `files` staged and stubs in .venv/bin that log their calls. */
function repo(files: string[], tools: Record<string, number> | null) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lefthook-python-')))
    dirs.push(dir)
    for (const f of ['.gitignore', ...files]) {
        mkdirSync(dirname(join(dir, f)), { recursive: true })
        writeFileSync(join(dir, f), f === '.gitignore' ? '.venv/\nlog\n' : '')
    }
    if (tools) mkdirSync(join(dir, '.venv/bin'), { recursive: true })
    for (const [tool, code] of Object.entries(tools ?? {})) {
        const bin = join(dir, '.venv/bin', tool)
        writeFileSync(
            bin,
            `#!/bin/sh\necho "${tool} $*" >> ${dir}/log\nexit ${code}\n`,
        )
        chmodSync(bin, 0o755)
    }
    for (const args of [
        ['init', '-q', '-b', 'main'],
        ['add', '.'],
    ])
        Bun.spawnSync(['git', ...args], { cwd: dir, env })
    return dir
}

const log = (dir: string) => {
    try {
        return readFileSync(join(dir, 'log'), 'utf8').trim().split('\n')
    } catch {
        return []
    }
}

async function preCommit(dir: string) {
    const proc = Bun.spawn(['lefthook', 'run', 'pre-commit'], {
        cwd: dir,
        env: { ...env, LEFTHOOK_CONFIG: config },
        stdout: 'pipe',
        stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ])
    return { code, out: out + err }
}

describe('lefthook/python.yml', () => {
    test('never needs a package.json or node_modules', () => {
        const runs = Object.values<any>(hooks)
            .flatMap((h) => Object.values<any>(h.commands))
            .map((c) => c.run)
            .join('\n')
        expect(runs).not.toMatch(/node_modules|package\.json|\{pm\}/)
    })

    test('the commit-msg hint is identical to base.yml', () => {
        expect(hooks['commit-msg']).toEqual(base['commit-msg'])
    })

    test('the pre-push guards are identical to base.yml, up to the install check', () => {
        const guards = (h: any) =>
            h['pre-push'].commands.sync.run.split('if [ ! -d ')[0]
        expect(guards(hooks)).toBe(guards(base))
        const news = (h: any) =>
            h['pre-push'].commands.test.run.split('unset $(git rev-parse')[0]
        expect(news(hooks)).toBe(news(base))
        expect(hooks['pre-push'].commands.test.tags).toEqual(['ci'])
    })

    test.skipIf(!hasLefthook)('is a valid lefthook config', () => {
        const r = Bun.spawnSync(['lefthook', 'validate'], {
            env: { ...process.env, LEFTHOOK_CONFIG: config },
        })
        expect(r.exitCode).toBe(0)
    })
})

describe.skipIf(!hasLefthook)('lefthook/python.yml pre-commit', () => {
    test('without .venv it says what to run and runs nothing else', async () => {
        const dir = repo(['a.py'], null)
        const r = await preCommit(dir)
        expect(r.code).not.toBe(0)
        expect(r.out).toContain("Run 'uv sync'")
    })

    test('lints, formats, then type checks; ruff gets the staged files', async () => {
        const dir = repo(['a.py', 'src/pkg/b.py', 'README.md'], {
            ruff: 0,
            ty: 0,
        })
        expect((await preCommit(dir)).code).toBe(0)
        expect(log(dir)).toEqual([
            'ruff check --fix --force-exclude a.py src/pkg/b.py',
            'ruff format --force-exclude a.py src/pkg/b.py',
            'ty check',
        ])
    })

    test('a commit without Python files runs no Python tool', async () => {
        const dir = repo(['README.md'], { ruff: 0, ty: 0 })
        expect((await preCommit(dir)).code).toBe(0)
        expect(log(dir)).toEqual([])
    })

    test('a finding blocks the commit; a missing tool does not', async () => {
        expect((await preCommit(repo(['a.py'], { ruff: 1 }))).code).not.toBe(0)
        const none = await preCommit(repo(['a.py'], {}))
        expect(none.code).toBe(0)
        expect(none.out).toContain('ruff is not installed')
        expect(none.out).toContain('ty is not installed')
    })
})

describe('lefthook/python.yml pre-push tests', () => {
    const run = (dir: string) => {
        const git = (...args: string[]) =>
            Bun.spawnSync(
                ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
                { cwd: dir, env },
            )
                .stdout.toString()
                .trim()
        git('commit', '-q', '--no-verify', '-m', 'x')
        const head = git('rev-parse', 'HEAD')
        return Bun.spawnSync(
            [
                'sh',
                '-c',
                hooks['pre-push'].commands.test.run.replaceAll('{1}', 'origin'),
            ],
            {
                cwd: dir,
                env,
                stdin: Buffer.from(
                    `refs/heads/x ${head} refs/heads/x ${'0'.repeat(40)}\n`,
                ),
            },
        ).exitCode
    }

    test.each([
        ['passing', 0, 0],
        ['failing', 1, 1],
        ['no', 5, 0],
    ])('%s tests: pytest exits %d, the hook %d', (_name, pytest, code) => {
        const dir = repo(['a.py'], { pytest })
        expect(run(dir)).toBe(code)
        expect(log(dir)).toEqual(['pytest'])
    })

    test('no pytest: skipped', () => {
        expect(run(repo(['a.py'], {}))).toBe(0)
    })
})
