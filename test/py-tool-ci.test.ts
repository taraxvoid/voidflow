import { afterEach, describe, expect, test } from 'bun:test'
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const read = (p: string) =>
    readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const load = (f: string): any => Bun.YAML.parse(read(`.github/workflows/${f}`))
const wf = load('py-tool-ci.yml')
const tool = load('tool-ci.yml')
const job = wf.jobs.validate
const steps: any[] = job.steps
const step = (name: string) => steps.find((s) => s.name === name)
const toolStep = (name: string) =>
    tool.jobs.validate.steps.find((s: any) => s.name === name)

describe('py-tool-ci.yml shares its shape with tool-ci.yml', () => {
    test('same concurrency, permissions and job, so the check is "Validate" too', () => {
        expect(wf.concurrency).toEqual(tool.concurrency)
        expect(wf.permissions).toEqual(tool.permissions)
        const { steps: _a, ...mine } = job
        const { steps: _b, ...theirs } = tool.jobs.validate
        expect(mine).toEqual(theirs)
    })

    test('is reusable only, with the same runner input', () => {
        expect(Object.keys(wf.on)).toEqual(['workflow_call'])
        expect(wf.on.workflow_call.inputs).toEqual({
            runner: tool.on.workflow_call.inputs.runner,
        })
    })

    test.each([
        'Secrets Scan',
        'Lint CI workflows',
        'Audit CI workflows',
        'Keep SARIF',
    ])('"%s" is identical', (name) => {
        expect(step(name)).toBeDefined()
        expect(step(name)).toEqual(toolStep(name))
    })

    test('checkout and the SARIF artifact come first and last, as there', () => {
        expect(steps[0]).toEqual(tool.jobs.validate.steps[0])
        expect(steps.at(-1).name).toBe('Keep SARIF')
    })

    test('every action is pinned to a version tag', () => {
        for (const s of steps.filter((s) => s.uses))
            expect(s.uses).toMatch(/@v\d+\.\d+\.\d+$/)
    })
})

const dirs: string[] = []
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Runs a step's script where .venv/bin holds stubs exiting with `tools`. */
async function runStep(name: string, tools: Record<string, number>) {
    const dir = mkdtempSync(join(tmpdir(), 'py-tool-ci-'))
    dirs.push(dir)
    mkdirSync(join(dir, '.venv/bin'), { recursive: true })
    for (const [tool, code] of Object.entries(tools)) {
        const path = join(dir, '.venv/bin', tool)
        writeFileSync(path, `#!/bin/sh\necho "${tool} $*"\nexit ${code}\n`)
        chmodSync(path, 0o755)
    }
    const output = join(dir, 'output')
    const proc = Bun.spawn(['bash', '-e', '-c', step(name).run], {
        cwd: dir,
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: output },
        stdout: 'pipe',
        stderr: 'pipe',
    })
    const out = await new Response(proc.stdout).text()
    return {
        code: await proc.exited,
        out,
        outputs: existsSync(output) ? readFileSync(output, 'utf8') : '',
    }
}

describe('py-tool-ci.yml Python steps', () => {
    test('installs from the lockfile, failing on a stale one', () => {
        expect(step('Install Python dependencies').run).toBe('uv sync --locked')
    })

    test('a tool the environment lacks is skipped with a notice', async () => {
        const r = await runStep('Detect Python tools', { ruff: 0, pytest: 0 })
        expect(r.code).toBe(0)
        expect(r.outputs).toBe('ruff=true\npytest=true\n')
        expect(r.out).toContain('::notice::Skipping ty')
    })

    test.each([
        ['Lint', 'ruff', '.venv/bin/ruff check'],
        ['Format', 'ruff', '.venv/bin/ruff format --check'],
        ['Typecheck', 'ty', '.venv/bin/ty check'],
        ['Test', 'pytest', '.venv/bin/pytest'],
    ])('%s runs only when %s is installed', (name, tool, command) => {
        expect(step(name).if).toBe(`steps.tools.outputs.${tool} == 'true'`)
        expect(step(name).run).toContain(command)
    })

    test.each([
        ['passes', 0, 0],
        ['fails on a failed test', 1, 1],
        ['passes when there are no tests yet', 5, 0],
        ['fails on a usage error', 4, 4],
    ])('Test %s (pytest exits %d)', async (_name, pytest, code) => {
        expect((await runStep('Test', { pytest })).code).toBe(code)
    })
})

describe('relock-actions.yml', () => {
    test('relocks and commits every hand-written workflow', () => {
        const all = readdirSync(
            new URL('../.github/workflows', import.meta.url),
        )
            .filter((f) => f.endsWith('.yml') && !f.endsWith('.lock.yml'))
            .map((f) => `.github/workflows/${f}`)
            .sort()
        const relock = load('relock-actions.yml').jobs
        const runs = Object.values<any>(relock)
            .flatMap((j) => j.steps)
            .map((s) => s.run ?? '')
        for (const [name, pattern] of [
            ['gh actions-lock', /gh actions-lock \\\n([\s\S]*)/],
            ['git add', /git add \\\n([\s\S]*?)\n\s*git commit/],
        ] as const) {
            const list = runs.map((r) => pattern.exec(r)?.[1]).find(Boolean)
            const files = [...(list ?? '').matchAll(/\S+\.yml/g)]
                .map(([f]) => f)
                .sort()
            expect(files, name).toEqual(all)
        }
    })
})
