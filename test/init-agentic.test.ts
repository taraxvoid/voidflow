import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Gh, GhResult } from '../scripts/init/gh.ts'
import { main } from '../scripts/init.ts'

class Exit extends Error {
    constructor(readonly code: number) {
        super(`exit ${code}`)
    }
}

/** A private repo's fork PR switches: forks run workflows, without approval. */
const FORKS_RUN = {
    run_workflows_from_fork_pull_requests: true,
    // A GitHub setting name, not a credential.
    // nosemgrep
    send_write_tokens_to_workflows: false,
    send_secrets_and_variables: false,
    require_approval_for_fork_pr_workflows: false,
}

/** Stateful fake: the agentic knobs start off; writes turn them on. */
function fakeGh(
    opts: { visibility?: string; privateForks?: Record<string, boolean> } = {},
) {
    let privateForks = opts.privateForks ?? FORKS_RUN
    const forkWrites: unknown[] = []
    const repoFlags: Record<string, unknown> = {}
    const labels = new Set<string>()
    /** Issue and PR numbers to their labels. */
    const issues = new Map<number, Set<string>>()
    let perms = {
        default_workflow_permissions: 'write',
        can_approve_pull_request_reviews: true,
    }
    let forkPolicy = { approval_policy: 'first_time_contributors' }
    const writes: string[] = []
    const gh: Gh = {
        available: async () => null,
        async rest(method, path, body): Promise<GhResult> {
            if (method !== 'GET') writes.push(`${method} ${path}`)
            if (path === 'repos/o/r') {
                if (method === 'PATCH') Object.assign(repoFlags, body)
                return { status: 200, body: { ...repoFlags } }
            }
            if (path === 'repos/o/r/actions/permissions/workflow') {
                if (method === 'PUT') perms = body as typeof perms
                return { status: 200, body: perms }
            }
            if (
                path ===
                'repos/o/r/actions/permissions/fork-pr-workflows-private-repos'
            ) {
                if (method === 'PUT') {
                    forkWrites.push(body)
                    privateForks = body as typeof privateForks
                }
                return { status: 200, body: privateForks }
            }
            if (
                path ===
                    'repos/o/r/actions/permissions/fork-pr-contributor-approval' &&
                opts.visibility &&
                opts.visibility !== 'PUBLIC'
            ) {
                return {
                    status: 422,
                    body: {
                        message: 'Validation Failed',
                        errors: 'Fork PR approval is not allowed for private repositories.',
                    },
                }
            }
            if (
                path ===
                'repos/o/r/actions/permissions/fork-pr-contributor-approval'
            ) {
                if (method === 'PUT') forkPolicy = body as typeof forkPolicy
                return { status: 200, body: forkPolicy }
            }
            if (path === 'repos/o/r/labels' && method === 'POST') {
                labels.add((body as { name: string }).name)
                return { status: 201, body: body }
            }
            const q = /^repos\/o\/r\/issues\?labels=([^&]+)&.*page=(\d+)$/.exec(
                path,
            )
            if (q) {
                const want = decodeURIComponent(q[1] as string)
                const all = [...issues]
                    .filter(([, ls]) => ls.has(want))
                    .map(([number]) => ({ number }))
                const page = Number(q[2])
                return {
                    status: 200,
                    body: all.slice((page - 1) * 100, page * 100),
                }
            }
            const il = /^repos\/o\/r\/issues\/(\d+)\/labels$/.exec(path)
            if (il && method === 'POST') {
                for (const l of (body as { labels: string[] }).labels)
                    issues.get(Number(il[1]))?.add(l)
                return { status: 200, body: [] }
            }
            const m = /^repos\/o\/r\/labels\/(.+)$/.exec(path)
            if (m) {
                if (method === 'DELETE') {
                    labels.delete(decodeURIComponent(m[1]))
                    for (const ls of issues.values())
                        ls.delete(decodeURIComponent(m[1]))
                    return { status: 204, body: {} }
                }
                if (method === 'PATCH') {
                    const old = decodeURIComponent(m[1])
                    if (!labels.has(old))
                        return { status: 404, body: { message: 'Not Found' } }
                    labels.delete(old)
                    labels.add((body as { new_name: string }).new_name)
                    return { status: 200, body }
                }
                return labels.has(decodeURIComponent(m[1]))
                    ? { status: 200, body: {} }
                    : { status: 404, body: { message: 'Not Found' } }
            }
            return { status: 404, body: { message: 'Not Found' } }
        },
        graphql: async () => ({
            repository: {
                id: 'R_1',
                visibility: opts.visibility ?? 'PUBLIC',
                pullRequestCreationPolicy: 'COLLABORATORS_ONLY',
                issueCreationPolicy: 'COLLABORATORS_ONLY',
                viewerPermission: 'ADMIN',
            },
        }),
    }
    return { gh, writes, labels, issues, repoFlags, forkWrites }
}

const roots: string[] = []
afterEach(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'voidflow-init-ag-'))
    roots.push(dir)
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
    return dir
}

/**
 * Tests were written when init applied by default. `--dry-run` marks a plan-only
 * run (the default now); anything else gets `--apply`.
 */
const asArgv = (argv: string[]) =>
    argv.includes('--dry-run')
        ? argv.filter((a) => a !== '--dry-run')
        : [...argv, '--apply']

async function run(
    argv: string[],
    gh: Gh,
    ghAw?: (
        args: string[],
        dir: string,
    ) => Promise<{ code: number; err: string }>,
) {
    const out: string[] = []
    const log = spyOn(console, 'log').mockImplementation(
        (...a) => void out.push(a.join(' ')),
    )
    const exit = spyOn(process, 'exit').mockImplementation(((c?: number) => {
        throw new Exit(c ?? 0)
    }) as never)
    let code = -1
    try {
        await main(asArgv(argv), 'voidflow init', {
            gh,
            ghAw,
            resolveSha: async () => 'sha',
        })
    } catch (e) {
        if (!(e instanceof Exit)) throw e
        code = e.code
    } finally {
        log.mockRestore()
        exit.mockRestore()
    }
    return { code, out: out.join('\n') }
}

const ARGV = ['--preset', 'settings', '--enable-agentic']

describe('init --enable-agentic', () => {
    test('is off by default', async () => {
        const f = fakeGh()
        const r = await run(['--preset', 'settings', repo()], f.gh)
        expect(r.out).not.toContain('auto-merge')
        expect(f.labels.size).toBe(0)
    })

    test('--dry-run lists every piece and writes none of them', async () => {
        const f = fakeGh()
        const r = await run([...ARGV, '--dry-run', repo()], f.gh)
        for (const n of [
            'auto-merge',
            'update-branch',
            'delete-branch-on-merge',
            'actions-permissions',
            'fork-pr-approval',
            'label-low-risk',
            'label-needs-you',
        ])
            expect(r.out).toMatch(new RegExp(`would-apply\\s+${n}`))
        expect(f.writes.filter((w) => w.includes('labels'))).toEqual([])
        expect(f.repoFlags).not.toHaveProperty('allow_auto_merge')
    })

    test('applies once, then a re-run is unchanged', async () => {
        const f = fakeGh()
        const dir = repo()
        await run([...ARGV, dir], f.gh)
        expect(f.repoFlags).toMatchObject({
            allow_auto_merge: true,
            allow_update_branch: true,
            delete_branch_on_merge: true,
        })
        expect([...f.labels].sort()).toEqual(['low-risk', 'needs-you'])
        const again = await run([...ARGV, dir], f.gh)
        for (const n of [
            'auto-merge',
            'actions-permissions',
            'fork-pr-approval',
            'label-low-risk',
        ])
            expect(again.out).toMatch(new RegExp(`unchanged\\s+${n}`))
    })

    test('private repo: forks that run nothing already meet fork-pr-approval', async () => {
        const f = fakeGh({
            visibility: 'PRIVATE',
            privateForks: {
                ...FORKS_RUN,
                run_workflows_from_fork_pull_requests: false,
            },
        })
        const r = await run([...ARGV, '--dry-run', repo()], f.gh)
        expect(r.out).toMatch(/unchanged\s+fork-pr-approval/)
        expect(r.out).not.toContain('422')
    })

    test('private repo: fork-pr-approval turns on approval, keeps the rest', async () => {
        const f = fakeGh({ visibility: 'PRIVATE' })
        const dir = repo()
        await run([...ARGV, dir], f.gh)
        expect(f.forkWrites).toEqual([
            { ...FORKS_RUN, require_approval_for_fork_pr_workflows: true },
        ])
        const again = await run([...ARGV, dir], f.gh)
        expect(again.out).toMatch(/unchanged\s+fork-pr-approval/)
    })

    test('renames the old deps: labels in place', async () => {
        const f = fakeGh()
        f.labels.add('deps:low-risk')
        f.labels.add('deps:needs-you')
        const r = await run([...ARGV, repo()], f.gh)
        expect(r.out).toMatch(/applied\s+label-low-risk/)
        expect([...f.labels].sort()).toEqual(['low-risk', 'needs-you'])
        expect(f.writes.filter((w) => w.startsWith('DELETE'))).toEqual([])
        expect(f.writes.filter((w) => w.includes('/labels'))).toEqual([
            'PATCH repos/o/r/labels/deps%3Alow-risk',
            'PATCH repos/o/r/labels/deps%3Aneeds-you',
        ])
    })

    test('moves issues off an old deps: label when the new one exists too', async () => {
        const f = fakeGh()
        f.labels.add('deps:low-risk')
        f.labels.add('low-risk')
        f.issues.set(1, new Set(['deps:low-risk']))
        f.issues.set(2, new Set(['deps:low-risk', 'low-risk']))
        f.issues.set(3, new Set(['bug']))
        const dir = repo()
        const r = await run([...ARGV, dir], f.gh)
        expect(r.out).toMatch(/applied\s+label-low-risk/)
        expect(f.labels.has('deps:low-risk')).toBe(false)
        expect([...(f.issues.get(1) ?? [])]).toEqual(['low-risk'])
        expect([...(f.issues.get(2) ?? [])]).toEqual(['low-risk'])
        expect([...(f.issues.get(3) ?? [])]).toEqual(['bug'])
        const again = await run([...ARGV, dir], f.gh)
        expect(again.out).toMatch(/unchanged\s+label-low-risk/)
    })

    test('prints the Anthropic variables and the Copilot token as manual steps', async () => {
        const r = await run([...ARGV, '--dry-run', repo()], fakeGh().gh)
        const lines = r.out.split('\n')
        const anthropic = lines.find((l) => l.includes('ANTHROPIC_')) ?? ''
        for (const v of [
            'FEDERATION_RULE_ID',
            'ORGANIZATION_ID',
            'SERVICE_ACCOUNT_ID',
            'WORKSPACE_ID',
        ])
            expect(anthropic).toContain(`ANTHROPIC_${v}`)
        expect(anthropic).toContain('settings/variables/actions')
        // Only agent dispatch uses Copilot now, and Dependabot never starts it.
        const copilot = lines.find((l) => l.includes('COPILOT_GITHUB_TOKEN'))
        expect(copilot).toContain('settings/secrets/actions')
        expect(r.out).not.toContain('settings/secrets/dependabot')
    })

    test('shadow writes agentic.yml with the locks job only', async () => {
        const dir = repo()
        const calls: string[][] = []
        const aw = async (args: string[]) => (
            calls.push(args), { code: 0, err: '' }
        )
        await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            aw,
        )
        const text = readFileSync(
            join(dir, '.github/workflows/agentic.yml'),
            'utf8',
        )
        expect(text).toMatch(/agentic-locks\.yml@v\d+\.\d+\.\d+\n/)
        expect(text).not.toContain('deps-review-gate')
        expect(readFileSync(join(dir, 'renovate.json'), 'utf8')).not.toContain(
            'deps-review-automerge',
        )
        expect(calls).toEqual([
            [
                'add',
                'taraxvoid/voidflow/agentic@v' + calls[0][1].split('@v')[1],
            ],
            ['compile', 'agent-dispatch'],
        ])
    })

    test("writes rookery's agent dispatch caller, importing at voidflow's rookery pin, and compiles it", async () => {
        const dir = repo()
        const calls: string[][] = []
        const aw = async (args: string[]) => (
            calls.push(args), { code: 0, err: '' }
        )
        const r = await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            aw,
        )
        expect(r.out).toMatch(
            /applied\s+agent-dispatch\s+gh aw compile agent-dispatch/,
        )
        const text = readFileSync(
            join(dir, '.github/workflows/agent-dispatch.md'),
            'utf8',
        )
        const own = readFileSync(
            join(import.meta.dir, '../.github/workflows/sync-labels.yml'),
            'utf8',
        )
        const [, sha, ref] = own.match(
            /sync-labels-reusable\.yml@([0-9a-f]{40}) # (\S+)/,
        )!
        // Frontmatter first, marker inside it, so gh-aw still parses it.
        expect(text).toMatch(/^---\n# Written by voidflow v/)
        const front = Bun.YAML.parse(text.split('\n---\n')[0].slice(4)) as {
            imports: string[]
            on: { label_command: { name: string } }
        }
        expect(front.imports).toEqual([
            `taraxvoid/rookery/.github/workflows/shared/agent-dispatch.md@${sha}`,
        ])
        expect(text).toContain(`@${sha} # ${ref}\n`)
        expect(front.on.label_command.name).toBe('ready-for-agent')
        expect(text).not.toContain('shared/agent-dispatch.md\n')
        expect(text).not.toContain('flocks/<name>')
        // The App's client ID isn't secret: a variable, the key a secret.
        expect(text).toMatch(/^ {4}client-id: \$\{\{ vars\.\w+ \}\}$/m)
        expect(text).toMatch(/^ {4}private-key: \$\{\{ secrets\.\w+ \}\}$/m)
        expect(calls).toContainEqual(['compile', 'agent-dispatch'])

        // Unchanged Markdown with its lock in place: not compiled again.
        writeFileSync(
            join(dir, '.github/workflows/agent-dispatch.lock.yml'),
            'x\n',
        )
        writeFileSync(join(dir, '.github/workflows/deps-review.md'), 'x\n')
        calls.length = 0
        const again = await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            aw,
        )
        expect(again.out).toMatch(/unchanged\s+agent-dispatch/)
        expect(calls).toEqual([])
    })

    test('compiles the dispatch when deps-review is left out', async () => {
        const dir = repo()
        const calls: string[][] = []
        const aw = async (args: string[]) => (
            calls.push(args), { code: 0, err: '' }
        )
        const r = await run(
            [
                '--kind',
                'node-tool',
                '--enable-agentic',
                '--only',
                'agent-dispatch',
                dir,
            ],
            fakeGh().gh,
            aw,
        )
        expect(existsSync(join(dir, '.github/workflows/agentic.yml'))).toBe(
            false,
        )
        expect(r.out).toMatch(/applied\s+agent-dispatch/)
        expect(calls).toEqual([['compile', 'agent-dispatch']])
    })

    test('a failed compile fails the run with the command to retry', async () => {
        const dir = repo()
        const aw = async (args: string[]) =>
            args[0] === 'compile'
                ? { code: 1, err: 'unknown command "aw"\n' }
                : { code: 0, err: '' }
        const r = await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            aw,
        )
        expect(r.code).toBe(1)
        expect(r.out).toMatch(
            /failed\s+agent-dispatch\s+unknown command "aw"; install gh-aw and run: gh aw compile agent-dispatch/,
        )
    })

    test('prints the App setup as a manual step, linking rookery at the pin', async () => {
        const r = await run([...ARGV, '--dry-run', repo()], fakeGh().gh)
        expect(r.out).toMatch(
            /flock's GitHub App.*https:\/\/github\.com\/taraxvoid\/rookery\/blob\/[0-9a-f]{40}\/docs\/agent-dispatch\.md#the-flocks-github-app/,
        )
    })

    test("writes rookery's label sync caller, pinned like voidflow's own", async () => {
        const dir = repo()
        const aw = async () => ({ code: 0, err: '' })
        await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            aw,
        )
        const text = readFileSync(
            join(dir, '.github/workflows/sync-labels.yml'),
            'utf8',
        )
        const own = readFileSync(
            join(import.meta.dir, '../.github/workflows/sync-labels.yml'),
            'utf8',
        )
        const pin = own.match(/sync-labels-reusable\.yml@[0-9a-f]{40} # \S+/)
        expect(pin).not.toBeNull()
        expect(text).toContain(pin![0])
        expect(text).toContain('paths: [.github/workflows/sync-labels.yml]')
        expect(text).not.toMatch(/^\s+pull_request/m)
    })

    test('no label sync caller or rookery templates without --enable-agentic', async () => {
        const dir = repo()
        await run(['--kind', 'node-tool', dir], fakeGh().gh)
        for (const f of [
            '.github/workflows/sync-labels.yml',
            '.github/workflows/agent-dispatch.md',
            '.github/pull_request_template.md',
            '.github/ISSUE_TEMPLATE/agent-task.yml',
        ])
            expect(existsSync(join(dir, f)), f).toBe(false)
    })

    test("writes rookery's PR template and agent-task form, unmarked", async () => {
        const dir = repo()
        const aw = async () => ({ code: 0, err: '' })
        await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            aw,
        )
        const vendor = (p: string) =>
            readFileSync(
                join(import.meta.dir, '../vendor/rookery/.github', p),
                'utf8',
            )
        expect(
            readFileSync(join(dir, '.github/pull_request_template.md'), 'utf8'),
        ).toBe(vendor('PULL_REQUEST_TEMPLATE.md'))
        const task = readFileSync(
            join(dir, '.github/ISSUE_TEMPLATE/agent-task.yml'),
            'utf8',
        )
        expect(task).not.toContain('Written by voidflow')
        expect(task).not.toMatch(/^\s+CONVENTIONS\.md/m)
        expect(task).toMatch(
            /\[rookery's CONVENTIONS\.md\]\(https:\/\/github\.com\/taraxvoid\/rookery\/blob\/[0-9a-f]{40}\/CONVENTIONS\.md#what-makes-an-issue-ready-for-agent\)/,
        )
        expect(Bun.YAML.parse(task)).toMatchObject({
            labels: ['ready-for-agent'],
        })
    })

    test('keeps an edited agent-task form and an existing PR template', async () => {
        const dir = repo()
        const aw = async () => ({ code: 0, err: '' })
        mkdirSync(join(dir, '.github/ISSUE_TEMPLATE'), { recursive: true })
        mkdirSync(join(dir, '.github/PULL_REQUEST_TEMPLATE'), {
            recursive: true,
        })
        writeFileSync(join(dir, '.github/PULL_REQUEST_TEMPLATE/bug.md'), 'x\n')
        writeFileSync(
            join(dir, '.github/ISSUE_TEMPLATE/agent-task.yml'),
            'mine\n',
        )
        const r = await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            aw,
        )
        expect(r.out).toMatch(/unchanged\s+pr-template/)
        expect(existsSync(join(dir, '.github/pull_request_template.md'))).toBe(
            false,
        )
        expect(
            readFileSync(
                join(dir, '.github/ISSUE_TEMPLATE/agent-task.yml'),
                'utf8',
            ),
        ).toBe('mine\n')
    })

    test('an empty PULL_REQUEST_TEMPLATE/ directory does not stop the PR template', async () => {
        const dir = repo()
        const aw = async () => ({ code: 0, err: '' })
        mkdirSync(join(dir, '.github/PULL_REQUEST_TEMPLATE'), {
            recursive: true,
        })
        writeFileSync(join(dir, '.github/PULL_REQUEST_TEMPLATE/notes.txt'), '')
        await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            aw,
        )
        expect(existsSync(join(dir, '.github/pull_request_template.md'))).toBe(
            true,
        )
    })

    test('gate adds the gate job and the Renovate automerge preset', async () => {
        const dir = repo()
        const aw = async () => ({ code: 0, err: '' })
        await run(
            [
                '--kind',
                'node-tool',
                '--enable-agentic',
                '--agentic-stage',
                'gate',
                dir,
            ],
            fakeGh().gh,
            aw,
        )
        expect(
            readFileSync(join(dir, '.github/workflows/agentic.yml'), 'utf8'),
        ).toMatch(/deps-review-gate\.yml@v\d+\.\d+\.\d+\n/)
        expect(readFileSync(join(dir, 'renovate.json'), 'utf8')).toContain(
            'github>taraxvoid/voidflow:deps-review-automerge',
        )
    })

    test('moving a shadow repo to gate merges renovate.json, no --force', async () => {
        const dir = repo()
        // Like the real `gh aw add`, leave the workflow Markdown behind.
        const aw = async (_args: string[], at: string) => {
            mkdirSync(join(at, '.github/workflows'), { recursive: true })
            writeFileSync(join(at, '.github/workflows/deps-review.md'), '')
            return { code: 0, err: '' }
        }
        await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            aw,
        )
        const r = await run(
            [
                '--kind',
                'node-tool',
                '--enable-agentic',
                '--agentic-stage',
                'gate',
                dir,
            ],
            fakeGh().gh,
            aw,
        )
        expect(r.out).toMatch(/merge\s+renovate/)
        expect(r.out).not.toContain('conflict')
        expect(readFileSync(join(dir, 'renovate.json'), 'utf8')).toContain(
            'deps-review-automerge',
        )
        const again = await run(
            [
                '--kind',
                'node-tool',
                '--enable-agentic',
                '--agentic-stage',
                'gate',
                dir,
            ],
            fakeGh().gh,
            aw,
        )
        expect(again.out).toMatch(/unchanged\s+renovate/)
        expect(again.out).toMatch(/unchanged\s+deps-review/)
    })

    test('a failing gh aw add is reported with the manual command', async () => {
        const dir = repo()
        const r = await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
            async () => ({ code: 1, err: 'unknown command "aw"\n' }),
        )
        expect(r.out).toMatch(/failed\s+deps-review/)
        expect(r.out).toContain('gh aw add taraxvoid/voidflow/agentic@v')
        expect(r.code).toBe(1)
    })

    test('--dry-run plans deps-review without running gh aw', async () => {
        const dir = repo()
        let ran = false
        const r = await run(
            ['--kind', 'node-tool', '--enable-agentic', '--dry-run', dir],
            fakeGh().gh,
            async () => ((ran = true), { code: 0, err: '' }),
        )
        expect(ran).toBe(false)
        expect(r.out).toMatch(/would-apply\s+deps-review/)
        expect(r.out).toContain('deps-review is deprecated')
        expect(existsSync(join(dir, '.github/workflows/agentic.yml'))).toBe(
            false,
        )
    })

    test('an unknown --agentic-stage exits 2', async () => {
        const r = await run(
            ['--kind', 'node-tool', '--agentic-stage', 'nope', repo()],
            fakeGh().gh,
        )
        expect(r.code).toBe(2)
    })

    test('--skip agentic also skips the deps-review install', async () => {
        const calls: string[][] = []
        const r = await run(
            [
                '--kind',
                'node-tool',
                '--enable-agentic',
                '--skip',
                'agentic',
                repo(),
            ],
            fakeGh().gh,
            async (args) => (calls.push(args), { code: 0, err: '' }),
        )
        // The dispatch caller is still written, so it is still compiled.
        expect(calls).toEqual([['compile', 'agent-dispatch']])
        expect(r.out).toContain('deps-review was not installed')
    })

    test('file conflicts say deps-review was not installed', async () => {
        const dir = repo()
        writeFileSync(join(dir, 'mise.toml'), '[tools]\n')
        const r = await run(
            ['--kind', 'node-tool', '--enable-agentic', dir],
            fakeGh().gh,
        )
        expect(r.out).toContain('deps-review was not installed (file conflicts')
    })

    test('gate merges the preset into a customised renovate.json', async () => {
        const dir = repo()
        writeFileSync(
            join(dir, 'renovate.json'),
            '{\n  "extends": ["config:recommended"],\n  "labels": ["deps"]\n}\n',
        )
        const r = await run(
            [
                '--kind',
                'node-tool',
                '--enable-agentic',
                '--agentic-stage',
                'gate',
                dir,
            ],
            fakeGh().gh,
            async () => ({ code: 0, err: '' }),
        )
        expect(r.out).toMatch(/merge\s+renovate/)
        const j = JSON.parse(readFileSync(join(dir, 'renovate.json'), 'utf8'))
        expect(j.labels).toEqual(['deps'])
        expect(j.extends).toEqual([
            'config:recommended',
            'github>taraxvoid/voidflow:deps-review-automerge',
        ])
    })

    test('names the gh-aw version agentic-locks compiles with', async () => {
        const r = await run(
            ['--kind', 'node-tool', '--enable-agentic', '--dry-run', repo()],
            fakeGh().gh,
        )
        expect(r.out).toMatch(/gh extension install github\/gh-aw --pin v\d/)
    })
})
