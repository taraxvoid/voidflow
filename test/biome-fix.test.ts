import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
    chmodSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { planFiles } from '../scripts/init/files.ts'
import type { RenderCtx } from '../scripts/init/render.ts'

const ROOT = join(import.meta.dir, '..')

type Step = { name?: string; id?: string; run?: string }
type Job = {
    if?: string
    permissions?: Record<string, string>
    steps: Step[]
}
const wf = Bun.YAML.parse(
    readFileSync(join(ROOT, 'templates/common/biome-fix.yml'), 'utf8'),
) as {
    on: Record<string, unknown>
    permissions: Record<string, string>
    jobs: Record<string, Job>
}
const fix = wf.jobs.fix as Job
const push = wf.jobs.push as Job
const script = (job: Job, name: string) => {
    const run = job.steps.find((s) => s.name === name)?.run
    if (!run) throw new Error(`no step ${name}`)
    return run
}

let dir: string
let repo: string
let tmp: string
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'biome-fix-'))
    repo = join(dir, 'repo')
    tmp = join(dir, 'tmp')
    mkdirSync(repo)
    mkdirSync(tmp)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function write(root: string, file: string, text: string) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
}
const read = (root: string, file: string) =>
    readFileSync(join(root, file), 'utf8')

const git = (...args: string[]) =>
    Bun.spawnSync(['git', '-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: repo,
    })

function commit(files: string[]) {
    git('init', '-q')
    for (const f of files) write(repo, f, 'before\n')
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x')
}

function bash(run: string, env: Record<string, string> = {}) {
    const r = Bun.spawnSync(['bash', '-c', run], {
        cwd: repo,
        env: { PATH: process.env.PATH, RUNNER_TEMP: tmp, ...env },
    })
    return { code: r.exitCode, out: `${r.stdout}${r.stderr}` }
}

describe('biome-fix.yml', () => {
    test('runs for same-repo Renovate PRs, with no secrets where the PR runs', () => {
        expect(Object.keys(wf.on)).toEqual(['pull_request'])
        expect(wf.permissions).toEqual({})
        expect(fix.if).toContain(
            'github.event.pull_request.head.repo.full_name == github.repository',
        )
        expect(fix.if).toContain("user.login == 'renovate[bot]'")
        expect(fix.permissions).toEqual({ contents: 'read' })
        expect(JSON.stringify(fix)).not.toContain('secrets.')
    })
})

describe('biome-fix.yml Fix step', () => {
    /** bun installs nothing; Biome writes `edits`, then exits `code`. */
    function run(edits: string[], code = 0) {
        commit(['bun.lock', 'src/a.ts', 'package.json', '.claude/x.json'])
        const bin = join(dir, 'bin')
        write(bin, 'bun', '#!/bin/sh\nexit 0\n')
        chmodSync(join(bin, 'bun'), 0o755)
        const biome = 'node_modules/.bin/biome'
        const writes = edits.map((f) => `echo after > '${f}'`).join('\n')
        write(repo, biome, `#!/bin/sh\n${writes}\nexit ${code}\n`)
        chmodSync(join(repo, biome), 0o755)
        const output = join(dir, 'output')
        writeFileSync(output, '')
        const r = bash(script(fix, 'Fix'), {
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_OUTPUT: output,
        })
        return { ...r, output: readFileSync(output, 'utf8') }
    }

    test('hands over only the files it may push', () => {
        const r = run(['src/a.ts', 'package.json', '.claude/x.json'])
        expect(r.code).toBe(0)
        expect(r.output).toBe('changed=true\n')
        const out = join(tmp, 'biome-fix')
        expect(read(out, 'src/a.ts')).toBe('after\n')
        expect(() => statSync(join(out, 'package.json'))).toThrow()
        expect(() => statSync(join(out, '.claude'))).toThrow()
    })

    test('still hands over its fixes when lint errors remain', () => {
        const r = run(['src/a.ts'], 1)
        expect(r.code).toBe(0)
        expect(r.output).toBe('changed=true\n')
    })

    test('fails when Biome fails and there is nothing to push', () => {
        const r = run([], 1)
        expect(r.code).toBe(1)
        expect(r.output).toBe('changed=false\n')
    })
})

describe('biome-fix.yml Take the files step', () => {
    const artifact = (file: string) =>
        write(join(tmp, 'biome-fix'), file, 'after\n')
    const take = () => bash(script(push, 'Take the files'))

    test('takes a tracked file and keeps it executable', () => {
        commit(['src/a.ts'])
        chmodSync(join(repo, 'src/a.ts'), 0o755)
        git('add', '-A')
        artifact('src/a.ts')
        expect(take().code).toBe(0)
        expect(read(repo, 'src/a.ts')).toBe('after\n')
        expect(statSync(join(repo, 'src/a.ts')).mode & 0o111).not.toBe(0)
    })

    for (const file of [
        '.github/workflows/ci.json',
        'src/.hidden.ts',
        'package.json',
        'web/package.json',
        'package-lock.json',
        'pnpm-lock.yaml',
        'run.sh',
    ])
        test(`refuses ${file}, even though the PR tracks it`, () => {
            commit([file])
            artifact(file)
            expect(take().code).toBe(1)
            expect(read(repo, file)).toBe('before\n')
        })

    test('refuses a file the PR does not track', () => {
        commit(['src/a.ts'])
        artifact('src/new.ts')
        expect(take().code).toBe(1)
        expect(() => statSync(join(repo, 'src/new.ts'))).toThrow()
    })

    test('refuses to write through a tracked symlink', () => {
        commit(['src/a.ts'])
        symlinkSync('a.ts', join(repo, 'src/link.ts'))
        git('add', '-A')
        artifact('src/link.ts')
        expect(take().code).toBe(1)
        expect(read(repo, 'src/a.ts')).toBe('before\n')
        expect(lstatSync(join(repo, 'src/link.ts')).isSymbolicLink()).toBe(true)
    })

    test('refuses an artifact holding a symlink', () => {
        commit(['src/a.ts'])
        mkdirSync(join(tmp, 'biome-fix/src'), { recursive: true })
        symlinkSync('/etc/hosts', join(tmp, 'biome-fix/src/a.ts'))
        expect(take().code).toBe(1)
        expect(read(repo, 'src/a.ts')).toBe('before\n')
    })
})

describe('init --enable-biome-fix', () => {
    test('is opt-in', () => {
        const ctx: RenderCtx = {
            version: '1.2.3',
            sha: 'a'.repeat(40),
            kind: 'site',
            repo: 'o/r',
            cronMinute: 7,
        }
        const sel = {
            kind: 'site' as const,
            skip: new Set<string>(),
            force: false,
            enablePvr: false,
        }
        const names = (extra: Record<string, unknown>) =>
            planFiles(dir, { ...sel, ...extra }, ctx).map((a) => a.name)
        expect(names({})).not.toContain('biome-fix')
        expect(names({ enableBiomeFix: true })).toContain('biome-fix')
    })
})
