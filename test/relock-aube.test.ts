import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { credentialNotes } from '../scripts/init/actions-lock.ts'
import { planFiles } from '../scripts/init/files.ts'
import type { Gh, GhResult } from '../scripts/init/gh.ts'
import type { RenderCtx } from '../scripts/init/render.ts'
import { main } from '../scripts/init.ts'

const ROOT = join(import.meta.dir, '..')
const text = readFileSync(
    join(ROOT, 'templates/common/relock-aube.yml'),
    'utf8',
)

type Step = {
    name?: string
    id?: string
    if?: string
    run?: string
    uses?: string
    env?: Record<string, string>
    with?: Record<string, unknown>
}
type Job = {
    if?: string
    needs?: string
    permissions?: Record<string, string>
    env?: Record<string, string>
    steps: Step[]
}
const wf = Bun.YAML.parse(text) as {
    on: Record<string, { paths?: string[] }>
    permissions: Record<string, string>
    jobs: Record<string, Job>
}
const relock = wf.jobs.relock as Job
const push = wf.jobs.push as Job

class Exit extends Error {
    constructor(readonly code: number) {
        super(`exit ${code}`)
    }
}

let dir: string
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relock-aube-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('relock-aube.yml', () => {
    test('runs on pull_request, never pull_request_target', () => {
        expect(Object.keys(wf.on)).toEqual(['pull_request'])
        expect(wf.on.pull_request?.paths).toContain('**/package.json')
        expect(wf.permissions).toEqual({})
    })

    test('relock only for same-repo Renovate PRs, with a read-only token and no secrets', () => {
        expect(relock.if).toContain(
            'github.event.pull_request.head.repo.full_name == github.repository',
        )
        expect(relock.if).toContain(
            "github.event.pull_request.user.login == 'renovate[bot]'",
        )
        expect(relock.permissions).toEqual({ contents: 'read' })
        const yaml = JSON.stringify(relock)
        expect(yaml).not.toContain('secrets.')
        expect(yaml).not.toContain('create-github-app-token')
    })

    test('aube runs lockfile-only, without scripts or pnpmfile, and mise without a cache', () => {
        const run = relock.steps.find((s) => s.id === 'relock')?.run ?? ''
        expect(run).toContain(
            'aube install --lockfile-only --fix-lockfile --ignore-scripts --ignore-pnpmfile',
        )
        const mise = relock.steps.find((s) => s.uses?.startsWith('jdx/'))
        expect(mise?.with).toEqual({ install_args: 'aube', cache: false })
    })

    test('push holds the App token, runs nothing from the PR and takes only a lockfile', () => {
        expect(push.needs).toBe('relock')
        expect(push.if).toContain("needs.relock.outputs.changed == 'true'")
        expect(push.if).toContain(
            'github.event.pull_request.head.ref != github.event.repository.default_branch',
        )
        expect(push.permissions).toEqual({ contents: 'read' })
        const runs = push.steps.map((s) => s.run ?? '').join('\n')
        expect(runs).not.toMatch(
            /^\s*(aube|mise|pnpm|npm|npx|bun|bunx|node)(\s|$)/m,
        )
        const take = push.steps.find((s) => s.name === 'Take the lockfile')
        expect(take?.run).toContain('pnpm-lock.yaml | aube-lock.yaml) ;;')
        const token = push.steps.find((s) => s.id === 'app-token')
        expect(token?.with?.['permission-contents']).toBe('write')
        expect(token?.with).not.toHaveProperty('permission-workflows')
        // The token comes after every step that touches the artifact.
        const at = (s?: Step) => push.steps.indexOf(s as Step)
        expect(at(token)).toBeGreaterThan(at(take))
    })

    test('checkouts keep no credentials, and every action is pinned by commit', () => {
        for (const job of [relock, push]) {
            const co = job.steps.find((s) =>
                s.uses?.startsWith('actions/checkout'),
            )
            expect(co?.with?.['persist-credentials']).toBe(false)
            expect(co?.with?.ref).toBe(
                '${{ github.event.pull_request.head.sha }}',
            )
        }
        for (const line of text.split('\n').filter((l) => /uses: /.test(l)))
            expect(line).toMatch(/uses: [\w./-]+@[0-9a-f]{40} # v\d/)
    })

    test('no expression lands in a run script', () => {
        for (const job of [relock, push])
            for (const s of job.steps) expect(s.run ?? '').not.toContain('${{')
    })
})

/** Runs the Relock step's script in `dir` with a stub aube on PATH. */
function relockScript(files: Record<string, string>) {
    for (const [name, body] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true })
        writeFileSync(join(dir, name), body)
    }
    const git = (...a: string[]) =>
        Bun.spawnSync(['git', '-C', dir, ...a], { stderr: 'pipe' })
    git('init', '-q')
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init')
    const bin = join(dir, '.bin')
    mkdirSync(bin)
    // Stands in for a relock that moves the lockfile.
    writeFileSync(
        join(bin, 'aube'),
        '#!/bin/sh\necho "$@" > .aube-args\nfor f in pnpm-lock.yaml aube-lock.yaml packages/a/pnpm-lock.yaml; do [ -f "$f" ] && echo "# relocked" >> "$f"; done\nexit 0\n',
    )
    chmodSync(join(bin, 'aube'), 0o755)
    const output = join(dir, '.output')
    writeFileSync(output, '')
    const run = relock.steps.find((s) => s.id === 'relock')?.run ?? ''
    const r = Bun.spawnSync(['bash', '-c', run], {
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output },
        stdout: 'pipe',
        stderr: 'pipe',
    })
    return {
        code: r.exitCode,
        out: r.stdout.toString(),
        output: readFileSync(output, 'utf8'),
        ranAube: existsSync(join(dir, '.aube-args')),
    }
}

describe('relock-aube.yml Relock step', () => {
    test('relocks pnpm-lock.yaml and reports the change', () => {
        const r = relockScript({
            'package.json': '{}\n',
            'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
        })
        expect(r.code).toBe(0)
        expect(r.output).toContain('lockfile=pnpm-lock.yaml')
        expect(r.output).toContain('changed=true')
    })

    test('takes aube-lock.yaml when that is the lockfile', () => {
        const r = relockScript({
            'package.json': '{}\n',
            'aube-lock.yaml': "lockfileVersion: '9.0'\n",
        })
        expect(r.code).toBe(0)
        expect(r.output).toContain('lockfile=aube-lock.yaml')
    })

    test('fails when aube changed a nested lockfile, which push would drop', () => {
        const r = relockScript({
            'package.json': '{}\n',
            'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
            'packages/a/pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
        })
        expect(r.code).toBe(1)
        expect(r.out).toContain('packages/a/pnpm-lock.yaml')
        expect(r.out).toContain('::error::aube changed lockfiles other than')
        expect(r.output).not.toContain('changed=')
    })

    test('refuses a repo with a pnpmfile before running aube', () => {
        for (const files of <Record<string, string>[]>[
            { '.pnpmfile.cjs': 'module.exports = {}\n' },
            { '.pnpmfile.mjs': 'export const hooks = {}\n' },
        ]) {
            rmSync(dir, { recursive: true, force: true })
            mkdirSync(dir)
            const r = relockScript({
                'package.json': '{}\n',
                'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
                ...files,
            })
            expect(r.code).toBe(1)
            expect(r.out).toContain('has a pnpmfile')
            expect(r.ranAube).toBe(false)
        }
    })

    test('refuses a lockfile that records a pnpmfile elsewhere (pnpmfilePath)', () => {
        const r = relockScript({
            'package.json': '{}\n',
            'pnpm-lock.yaml':
                "lockfileVersion: '9.0'\n\npnpmfileChecksum: sha256-x\n",
        })
        expect(r.code).toBe(1)
        expect(r.ranAube).toBe(false)
    })

    test('fails without a lockfile, or with both', () => {
        expect(relockScript({ 'package.json': '{}\n' }).code).toBe(1)
        rmSync(dir, { recursive: true, force: true })
        mkdirSync(dir)
        const both = relockScript({
            'package.json': '{}\n',
            'pnpm-lock.yaml': 'a: 1\n',
            'aube-lock.yaml': 'a: 1\n',
        })
        expect(both.code).toBe(1)
        expect(both.ranAube).toBe(false)
    })
})

describe('relock-aube.yml Take the lockfile step', () => {
    test('replaces a lockfile committed as a symlink, never writing through it', () => {
        const tmp = join(dir, 'tmp')
        const repo = join(dir, 'repo')
        mkdirSync(join(tmp, 'relock'), { recursive: true })
        mkdirSync(repo)
        writeFileSync(join(tmp, 'relock/pnpm-lock.yaml'), 'relocked\n')
        writeFileSync(join(repo, 'target'), 'untouched\n')
        symlinkSync('target', join(repo, 'pnpm-lock.yaml'))
        const take = push.steps.find((s) => s.name === 'Take the lockfile')
        const r = Bun.spawnSync(['bash', '-c', take?.run ?? 'exit 1'], {
            cwd: repo,
            env: {
                PATH: process.env.PATH,
                RUNNER_TEMP: tmp,
                LOCKFILE: 'pnpm-lock.yaml',
            },
        })
        expect(r.exitCode).toBe(0)
        expect(readFileSync(join(repo, 'target'), 'utf8')).toBe('untouched\n')
        const lock = join(repo, 'pnpm-lock.yaml')
        expect(lstatSync(lock).isSymbolicLink()).toBe(false)
        expect(readFileSync(lock, 'utf8')).toBe('relocked\n')
    })
})

describe('init --enable-aube-relock', () => {
    const ctx: RenderCtx = {
        version: '1.2.3',
        sha: 'a'.repeat(40),
        kind: 'site',
        repo: 'o/r',
        cronMinute: 7,
    }
    const base = {
        kind: 'site' as const,
        skip: new Set<string>(),
        force: false,
        enablePvr: false,
    }

    test('is opt-in and brings nothing else along', () => {
        const names = (extra: Record<string, unknown>) =>
            planFiles(dir, { ...base, ...extra }, ctx).map((a) => a.name)
        expect(names({})).not.toContain('aube-relock')
        const on = names({ enableAubeRelock: true })
        expect(on).toContain('aube-relock')
        expect(on).not.toContain('actions-lock')
        const item = planFiles(
            dir,
            { ...base, enableAubeRelock: true },
            ctx,
        ).find((a) => a.name === 'aube-relock')
        expect(item?.target).toBe('.github/workflows/relock-aube.yml')
        expect(item?.content).toStartWith('# Written by voidflow v1.2.3')
    })

    test('credential notes ask for Contents only', () => {
        const [note] = credentialNotes(
            'o/r',
            { variable: false, secret: true },
            'relock-aube',
        )
        expect(note).toStartWith(
            'relock-aube needs a GitHub App with Contents read and write',
        )
        expect(note).toContain('the push job fails')
    })

    async function run(argv: string[], routes: Record<string, GhResult> = {}) {
        Bun.spawnSync(['git', 'init', '-q', dir])
        Bun.spawnSync([
            'git',
            '-C',
            dir,
            'remote',
            'add',
            'origin',
            'https://github.com/o/r.git',
        ])
        const out: string[] = []
        const log = spyOn(console, 'log').mockImplementation(
            (...a) => void out.push(a.join(' ')),
        )
        const error = spyOn(console, 'error').mockImplementation(() => {})
        // main ends in process.exit: unmocked, it ends the whole bun test run
        // with code 0, and every test after this one silently never runs.
        const exit = spyOn(process, 'exit').mockImplementation(((
            c?: number,
        ) => {
            throw new Exit(c ?? 0)
        }) as never)
        const gh: Gh = {
            available: async () => null,
            rest: async (method, path) =>
                routes[`${method} ${path}`] ?? {
                    status: 404,
                    body: { message: 'Not Found' },
                },
            graphql: async () => ({}),
        }
        let code = -1
        try {
            await main([...argv, dir], 'voidflow init', {
                gh,
                resolveSha: async () => 'deadbeef',
            })
        } catch (e) {
            if (!(e instanceof Exit)) throw e
            code = e.code
        } finally {
            log.mockRestore()
            error.mockRestore()
            exit.mockRestore()
        }
        return { code, out: out.join('\n') }
    }

    test('dry run plans the workflow and notes the App, packageManager and lockFileMaintenance', async () => {
        const { code, out } = await run([
            '--kind',
            'site',
            '--preset',
            'files',
            '--enable-aube-relock',
        ])
        expect(code).toBe(0)
        expect(out).toMatch(/would create\s+aube-relock/)
        expect(out).toContain('relock-aube needs a GitHub App with Contents')
        expect(out).toContain('packageManager does not name aube')
        expect(out).toContain('lockFileMaintenance')
        expect(existsSync(join(dir, '.github/workflows/relock-aube.yml'))).toBe(
            false,
        )
    })

    test('a skipped actions-relock is noted once', async () => {
        const { code, out } = await run([
            '--kind',
            'site',
            '--preset',
            'files',
            '--enable-actions-relock',
            '--skip',
            'actions-relock',
        ])
        expect(code).toBe(0)
        expect(out.split('relock-actions.yml was not written')).toHaveLength(2)
    })

    test('an aube repo with the App set gets no setup notes', async () => {
        writeFileSync(
            join(dir, 'package.json'),
            '{"name":"x","packageManager":"aube@2.11.3"}\n',
        )
        const { code, out } = await run(
            ['--kind', 'site', '--preset', 'files', '--only', 'aube-relock'],
            {
                'GET repos/o/r/actions/variables/RELEASE_BOT_CLIENT_ID': {
                    status: 200,
                    body: {},
                },
                'GET repos/o/r/actions/secrets/RELEASE_BOT_APP_PRIVATE_KEY': {
                    status: 200,
                    body: {},
                },
            },
        )
        expect(code).toBe(0)
        expect(out).toMatch(/would create\s+aube-relock/)
        expect(out).not.toContain('needs a GitHub App')
        expect(out).not.toContain('does not name aube')
    })
})

describe('renovate preset', () => {
    test('ignores the relock commits, so Renovate keeps rebasing its branches', async () => {
        const preset = await Bun.file(join(ROOT, 'default.json')).json()
        expect(preset.gitIgnoredAuthors).toEqual([
            '41898282+github-actions[bot]@users.noreply.github.com',
        ])
        // The address both relock workflows commit as.
        for (const t of ['relock-aube.yml', 'relock-actions.yml'])
            expect(
                readFileSync(join(ROOT, 'templates/common', t), 'utf8'),
            ).toContain(
                'git config user.email "41898282+github-actions[bot]@users.noreply.github.com"',
            )
    })
})
