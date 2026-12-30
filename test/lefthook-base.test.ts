import { describe, expect, test } from 'bun:test'
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const config = new URL('../lefthook/base.yml', import.meta.url).pathname
const hasLefthook = Bun.which('lefthook') !== null

describe('lefthook/base.yml', () => {
    test.skipIf(!hasLefthook)('is a valid lefthook config', async () => {
        const proc = Bun.spawn(['lefthook', 'validate'], {
            env: { ...process.env, LEFTHOOK_CONFIG: config },
            stdout: 'pipe',
            stderr: 'pipe',
        })
        const code = await proc.exited
        expect(code).toBe(0)
    })

    test('exists', () => {
        expect(existsSync(config)).toBe(true)
    })

    test('defines the three hooks every site gets', async () => {
        const text = await Bun.file(config).text()
        for (const hook of ['pre-commit:', 'commit-msg:', 'pre-push:']) {
            expect(text).toContain(`\n${hook}`)
        }
    })

    test('only the pre-push test run is tagged ci; the guards run in the sandbox too', async () => {
        const parsed: any = Bun.YAML.parse(await Bun.file(config).text())
        const cmds = parsed['pre-push'].commands
        expect(cmds.test.tags).toContain('ci')
        expect(cmds.test.run).not.toContain('git fetch')
        for (const name of ['sync', 'voidflow-sync']) {
            expect(cmds[name].tags ?? []).not.toContain('ci')
        }
        expect(cmds.sync.run).not.toContain('{pm} run')
        expect(cmds.sync.priority).toBeLessThan(cmds.test.priority)
    })

    test('pre-commit unit step prefers test:unit:precommit when a site defines it', async () => {
        const text = await Bun.file(config).text()
        expect(text).toContain('grep -q \'"test:unit:precommit"\' package.json')
        expect(text).toContain('{pm} run test:unit:precommit')
        expect(text).toContain('{pm} run --if-present test:unit')
    })

    test('pre-commit typecheck step prefers check:precommit when a site defines it', async () => {
        const text = await Bun.file(config).text()
        expect(text).toContain('grep -q \'"check:precommit"\' package.json')
        expect(text).toContain('{pm} run check:precommit')
        expect(text).toContain('{pm} run --if-present check\n')
    })

    test('picks the package manager from the lockfile instead of hardcoding bun', async () => {
        const text = await Bun.file(config).text()
        expect(text).toContain(
            'then echo aube; elif [ -f pnpm-lock.yaml ]; then echo pnpm; else echo bun',
        )
        expect(text).toContain("grep -q 'packageManager.*aube@' package.json")
        expect(text).not.toMatch(/\bbun run\b/)
    })

    test('audit step only runs when the site defines an audit script', async () => {
        const text = await Bun.file(config).text()
        expect(text).toContain('grep -q \'"audit"\' package.json')
        expect(text).not.toContain('--if-present audit')
    })
})

const hooks: any = Bun.YAML.parse(readFileSync(config, 'utf8'))
const unitRun: string = hooks['pre-commit'].commands.unit.run
const syncRun: string = hooks['pre-push'].commands.sync.run
const testRun: string = hooks['pre-push'].commands.test.run
const voidflowRun: string = hooks['pre-push'].commands['voidflow-sync'].run

// Runs a hook snippet in a temp repo with git's hook env exported, `{pm}`
// swapped for a stub that records its env and whether git still finds the
// repo from cwd.
async function runHook(
    snippet: string,
    stdin = '',
    withVoidflowConfig = false,
) {
    // realpath so `git rev-parse --show-toplevel` compares equal on macOS (/private/var)
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'voidflow-lefthook-')))
    const repo = join(root, 'repo')
    const bin = join(root, 'bin')
    mkdirSync(bin)
    mkdirSync(repo)
    // Clean env: if bun test itself runs inside a git hook, an inherited
    // GIT_DIR would point this init at the wrong repo.
    const cleanEnv = { PATH: process.env.PATH, HOME: root }
    Bun.spawnSync(['git', 'init', '-q', repo], { env: cleanEnv })
    // A real commit, so pre-push's "is this commit new to the remote" check
    // (`git rev-list ... --not --remotes`) can resolve the pushed sha.
    Bun.spawnSync(
        [
            'git',
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@t',
            'commit',
            '-q',
            '--allow-empty',
            '--no-verify',
            '-m',
            'x',
        ],
        { cwd: repo, env: cleanEnv },
    )
    const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], {
        cwd: repo,
        env: cleanEnv,
    })
        .stdout.toString()
        .trim()
    mkdirSync(join(repo, 'node_modules'))
    writeFileSync(
        join(repo, 'package.json'),
        JSON.stringify({
            scripts: {
                'test:unit': 'x',
                'test:push': 'x',
                ...(withVoidflowConfig ? { 'try:deploy': 'x' } : {}),
            },
        }),
    )
    if (withVoidflowConfig)
        writeFileSync(join(repo, 'voidflow.config.ts'), 'export {}')
    const out = join(root, 'out')
    writeFileSync(
        join(bin, 'stubpm'),
        `#!/bin/sh\nenv > ${JSON.stringify(out + '.env')}\ngit rev-parse --show-toplevel > ${JSON.stringify(out + '.top')} 2>&1\n`,
    )
    chmodSync(join(bin, 'stubpm'), 0o755)
    const script = snippet.replaceAll('{pm}', 'stubpm').replaceAll('{1}', '')
    const proc = Bun.spawn(['sh', '-c', script], {
        cwd: repo,
        env: {
            PATH: `${bin}:${process.env.PATH}`,
            HOME: root,
            GIT_DIR: join(repo, '.git'),
            GIT_INDEX_FILE: join(repo, '.git', 'index'),
            GIT_WORK_TREE: repo,
        },
        stdin: new Blob([stdin.replaceAll('{head}', head)]),
        stdout: 'pipe',
        stderr: 'pipe',
    })
    const code = await proc.exited
    return {
        code,
        repo,
        env: existsSync(out + '.env') ? readFileSync(out + '.env', 'utf8') : '',
        top: existsSync(out + '.top')
            ? readFileSync(out + '.top', 'utf8').trim()
            : '',
    }
}

describe('git env cleanup before tests', () => {
    // A pushed branch with a new commit, so pre-push test doesn't take the
    // "nothing new to push" exit. `{1}` (remote) is empty, so no fetch.
    // `{head}` is the temp repo's real commit (see runHook).
    const pushStdin = `refs/heads/x {head} refs/heads/x ${'0'.repeat(40)}\n`

    test.each([
        ['pre-commit unit', unitRun, ''],
        ['pre-push test', testRun, pushStdin],
    ])(
        '%s: test script sees no GIT_* vars and git still finds the repo',
        async (_name, run, stdin) => {
            const r = await runHook(run, stdin)
            expect(r.code).toBe(0)
            expect(r.env).not.toMatch(/^GIT_DIR=/m)
            expect(r.env).not.toMatch(/^GIT_INDEX_FILE=/m)
            expect(r.env).not.toMatch(/^GIT_WORK_TREE=/m)
            expect(r.top).toBe(r.repo)
        },
    )

    test("uses git's own list of repo-local vars", () => {
        for (const run of [unitRun, testRun]) {
            expect(run).toContain('unset $(git rev-parse --local-env-vars)')
        }
    })

    test('pre-push test unsets only after the new-commit check, which needs the repo env', () => {
        expect(testRun.indexOf('unset $(git rev-parse')).toBeGreaterThan(
            testRun.indexOf('git rev-list'),
        )
        expect(testRun.indexOf('unset $(git rev-parse')).toBeLessThan(
            testRun.indexOf('{pm} run --if-present test:push'),
        )
        expect(syncRun).not.toContain('unset $(git rev-parse')
    })
})

describe('lefthook/base.yml voidflow sync', () => {
    test('skips the entire hook when check:voidflow is not defined', async () => {
        const r = await runHook(
            voidflowRun,
            `refs/heads/main {head} refs/heads/main ${'0'.repeat(40)}\n`,
            true,
        )
        expect(r.code).toBe(0)
        expect(r.env).toBe('')
    })
})

describe('lefthook/base.yml voidflow sync on config changes', () => {
    const ZERO = '0'.repeat(40)
    const env = () => ({ PATH: process.env.PATH, HOME: tmpdir() })
    const git = (cwd: string, ...args: string[]) => {
        const proc = Bun.spawnSync(
            ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
            { cwd, env: env() },
        )
        if (proc.exitCode !== 0)
            throw new Error(`git ${args.join(' ')}: ${proc.stderr}`)
        return proc.stdout.toString().trim()
    }

    /**
     * A clone with voidflow.config.ts already on origin/main, a check:voidflow
     * script, and a voidflow bin that logs its args and exits `validateCode`
     * for validate.
     */
    const setup = (validateCode = 0) => {
        const root = mkdtempSync(join(tmpdir(), 'voidflow-sync-'))
        const remote = join(root, 'remote.git')
        const repo = join(root, 'repo')
        git(root, 'init', '-q', '--bare', '-b', 'main', remote)
        git(root, 'init', '-q', '-b', 'main', repo)
        writeFileSync(
            join(repo, 'voidflow.config.ts'),
            "export default { kind: 'node-tool' }\n",
        )
        writeFileSync(
            join(repo, 'package.json'),
            JSON.stringify({ scripts: { 'check:voidflow': 'voidflow check' } }),
        )
        git(repo, 'add', '.')
        git(repo, 'commit', '-q', '--no-verify', '-m', 'config')
        git(repo, 'remote', 'add', 'origin', remote)
        git(repo, 'push', '-q', '--no-verify', 'origin', 'main')
        const bin = join(repo, 'node_modules', '.bin')
        mkdirSync(bin, { recursive: true })
        const log = join(root, 'vf.log')
        writeFileSync(
            join(bin, 'voidflow'),
            `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\n[ "$1" = validate ] && exit ${validateCode}\nexit 0\n`,
        )
        chmodSync(join(bin, 'voidflow'), 0o755)
        return { repo, log, pushed: git(repo, 'rev-parse', 'HEAD') }
    }

    const run = async (repo: string, stdin: string) => {
        const script = voidflowRun
            .replaceAll('{1}', 'origin')
            .replaceAll('{pm}', 'echo PM')
        const proc = Bun.spawn(['sh', '-c', script], {
            cwd: repo,
            env: env(),
            stdin: new Blob([stdin]),
            stdout: 'pipe',
            stderr: 'pipe',
        })
        const code = await proc.exited
        return { code, out: await new Response(proc.stdout).text() }
    }
    const logged = (log: string) =>
        existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []

    test('a push that changes the config validates, then plans, on any branch', async () => {
        const { repo, log, pushed } = setup()
        writeFileSync(
            join(repo, 'voidflow.config.ts'),
            "export default { kind: 'site' }\n",
        )
        git(repo, 'commit', '-q', '-am', 'change', '--no-verify')
        const head = git(repo, 'rev-parse', 'HEAD')
        const r = await run(
            repo,
            `refs/heads/feature ${head} refs/heads/feature ${ZERO}\n`,
        )
        expect(r.code).toBe(0)
        expect(logged(log)).toEqual(['validate', 'plan'])
        expect(r.out).toContain('PM run --if-present try:deploy')
        void pushed
    })

    test('an invalid config blocks the push and skips the plan', async () => {
        const { repo, log, pushed } = setup(2)
        writeFileSync(
            join(repo, 'voidflow.config.ts'),
            "export default { kind: 'x' }\n",
        )
        git(repo, 'commit', '-q', '-am', 'bad', '--no-verify')
        const head = git(repo, 'rev-parse', 'HEAD')
        const r = await run(
            repo,
            `refs/heads/main ${head} refs/heads/main ${pushed}\n`,
        )
        expect(r.code).toBe(1)
        expect(logged(log)).toEqual(['validate'])
    })

    test('a pushed commit that is not checked out is a note, not checked against the working tree', async () => {
        const { repo, log, pushed } = setup()
        writeFileSync(
            join(repo, 'voidflow.config.ts'),
            "export default { kind: 'site' }\n",
        )
        git(repo, 'commit', '-q', '-am', 'change', '--no-verify')
        const changed = git(repo, 'rev-parse', 'HEAD')
        git(repo, 'checkout', '-q', pushed)
        const r = await run(
            repo,
            `refs/heads/feature ${changed} refs/heads/feature ${ZERO}\n`,
        )
        expect(r.code).toBe(0)
        expect(r.out).toContain('not checked out')
        expect(logged(log)).toEqual([])
    })

    test('uncommitted edits to the config skip the check', async () => {
        const { repo, log, pushed } = setup()
        writeFileSync(
            join(repo, 'voidflow.config.ts'),
            "export default { kind: 'site' }\n",
        )
        git(repo, 'commit', '-q', '-am', 'change', '--no-verify')
        const head = git(repo, 'rev-parse', 'HEAD')
        writeFileSync(
            join(repo, 'voidflow.config.ts'),
            "export default { kind: 'x' }\n",
        )
        const r = await run(
            repo,
            `refs/heads/main ${head} refs/heads/main ${pushed}\n`,
        )
        expect(r.code).toBe(0)
        expect(r.out).toContain('uncommitted changes')
        expect(logged(log)).toEqual([])
    })

    test('a push that leaves the config alone runs nothing', async () => {
        const { repo, log, pushed } = setup()
        git(repo, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'other')
        const head = git(repo, 'rev-parse', 'HEAD')
        const r = await run(
            repo,
            `refs/heads/main ${head} refs/heads/main ${pushed}\n`,
        )
        expect(r.code).toBe(0)
        expect(logged(log)).toEqual([])
        expect(r.out).not.toContain('try:deploy')
    })
})

describe('lefthook/base.yml pre-push new-commit detection', () => {
    const ZERO = '0'.repeat(40)
    // Clean env: if bun test itself runs inside a git hook, an inherited
    // GIT_DIR would point these git calls at the wrong repo.
    const env = () => ({ PATH: process.env.PATH, HOME: tmpdir() })

    // The hook's scripts with lefthook's {1} (remote name) filled in and {pm}
    // made an echo, so the test sees whether test:push would run.
    const fill = (run: string) =>
        run.replaceAll('{1}', 'origin').replaceAll('{pm}', 'echo PM')
    const scripts = [fill(syncRun), fill(testRun)]

    const git = (cwd: string, ...args: string[]) => {
        const proc = Bun.spawnSync(
            ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
            { cwd, env: env() },
        )
        if (proc.exitCode !== 0)
            throw new Error(`git ${args.join(' ')}: ${proc.stderr}`)
        return proc.stdout.toString().trim()
    }

    // A clone with one commit already on origin/main, plus node_modules so
    // the hook gets past its install check.
    const setup = () => {
        const root = mkdtempSync(join(tmpdir(), 'prepush-'))
        const remote = join(root, 'remote.git')
        const repo = join(root, 'repo')
        git(root, 'init', '-q', '--bare', '-b', 'main', remote)
        git(root, 'init', '-q', '-b', 'main', repo)
        git(
            repo,
            'commit',
            '-q',
            '--allow-empty',
            '--no-verify',
            '-m',
            'pushed',
        )
        git(repo, 'remote', 'add', 'origin', remote)
        git(repo, 'push', '-q', '--no-verify', 'origin', 'main')
        mkdirSync(join(repo, 'node_modules'))
        return { repo, pushed: git(repo, 'rev-parse', 'HEAD') }
    }

    // Runs sync then test, like lefthook's priority order, stopping when
    // sync fails.
    const run = async (repo: string, stdin: string) => {
        let out = ''
        for (const script of scripts) {
            const proc = Bun.spawn(['sh', '-c', script], {
                cwd: repo,
                env: env(),
                stdin: new Blob([stdin]),
                stdout: 'pipe',
                stderr: 'pipe',
            })
            const code = await proc.exited
            out += await new Response(proc.stdout).text()
            if (code !== 0) return { code, out }
        }
        return { code: 0, out }
    }

    test('skips checks for a branch delete', async () => {
        const { repo, pushed } = setup()
        const { code, out } = await run(
            repo,
            `(delete) ${ZERO} refs/heads/old ${pushed}\n`,
        )
        expect(code).toBe(0)
        expect(out).toContain('no new commits to push')
        expect(out).not.toContain('PM run')
    })

    test('skips checks for a new branch at an already-pushed commit', async () => {
        const { repo, pushed } = setup()
        const { out } = await run(
            repo,
            `refs/heads/feature ${pushed} refs/heads/feature ${ZERO}\n`,
        )
        expect(out).toContain('no new commits to push')
        expect(out).not.toContain('PM run')
    })

    test('skips checks for a tag on an already-pushed commit', async () => {
        const { repo, pushed } = setup()
        const { out } = await run(
            repo,
            `refs/tags/v1 ${pushed} refs/tags/v1 ${ZERO}\n`,
        )
        expect(out).toContain('no new commits to push')
        expect(out).not.toContain('PM run')
    })

    test('runs checks when a commit is not on the remote yet', async () => {
        const { repo, pushed } = setup()
        git(repo, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'new')
        const head = git(repo, 'rev-parse', 'HEAD')
        const { code, out } = await run(
            repo,
            `refs/heads/main ${head} refs/heads/main ${pushed}\n`,
        )
        expect(code).toBe(0)
        expect(out).toContain('PM run --if-present test:push')
    })

    test('runs checks when a tag push also carries a new commit', async () => {
        const { repo, pushed } = setup()
        git(repo, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'new')
        const head = git(repo, 'rev-parse', 'HEAD')
        const stdin = `refs/tags/v1 ${pushed} refs/tags/v1 ${ZERO}\nrefs/heads/main ${head} refs/heads/main ${pushed}\n`
        const { out } = await run(repo, stdin)
        expect(out).toContain('PM run --if-present test:push')
    })

    test('sync blocks the push when the remote branch is ahead', async () => {
        const { repo, pushed } = setup()
        git(
            repo,
            'commit',
            '-q',
            '--allow-empty',
            '--no-verify',
            '-m',
            'remote',
        )
        git(repo, 'push', '-q', '--no-verify', 'origin', 'main')
        git(repo, 'reset', '-q', '--hard', pushed)
        git(repo, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'local')
        const head = git(repo, 'rev-parse', 'HEAD')
        const { code, out } = await run(
            repo,
            `refs/heads/main ${head} refs/heads/main ${pushed}\n`,
        )
        expect(code).toBe(1)
        expect(out).toContain('remote has commits not in local branch')
        expect(out).not.toContain('PM run')
    })
})

describe('lefthook/base.yml voidflow pins on pre-commit', () => {
    const cmd = hooks['pre-commit'].commands['voidflow-pins']
    // The pins step in a temp dir, with a stub bin exiting `code`.
    const run = (code: number | null, config = true) => {
        const dir = mkdtempSync(join(tmpdir(), 'voidflow-pins-hook-'))
        if (config) writeFileSync(join(dir, 'voidflow.config.ts'), '')
        if (code !== null) {
            mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
            const vf = join(dir, 'node_modules', '.bin', 'voidflow')
            writeFileSync(vf, `#!/bin/sh\necho "voidflow $*"\nexit ${code}\n`)
            chmodSync(vf, 0o755)
        }
        const p = Bun.spawnSync(['sh', '-c', cmd.run], {
            cwd: dir,
            env: { PATH: process.env.PATH },
        })
        return { code: p.exitCode, out: p.stdout.toString() }
    }

    test('runs on dependency, lefthook and workflow changes', () => {
        for (const f of [
            'package.json',
            'pnpm-lock.yaml',
            'bun.lock',
            'lefthook.yml',
            '.github/workflows/',
            '.github/actions/',
        ])
            expect(cmd.glob).toContain(f)
    })

    test('blocks on drift only', () => {
        const drift = run(1)
        expect(drift.code).toBe(1)
        expect(drift.out).toContain('voidflow check pins')
        expect(drift.out).toContain('apply pins')
        expect(run(0).code).toBe(0)
        // 2: an older voidflow without the preset, or a check that could not finish.
        expect(run(2).code).toBe(0)
    })

    test('skips without voidflow.config.ts or an installed bin', () => {
        expect(run(1, false)).toEqual({ code: 0, out: '' })
        expect(run(null)).toEqual({ code: 0, out: '' })
    })
})
