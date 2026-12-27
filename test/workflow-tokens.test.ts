import { afterEach, describe, expect, test } from 'bun:test'
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    excludesEvent,
    workflowTokenFindings,
    workflowTokens,
} from '../scripts/lib/workflow-tokens.ts'

const PREVIEW = 'taraxvoid/voidflow/actions/cloudflare-preview@v1.20.0'
const SECRET_REF = '${{ secrets.CLOUDFLARE_API_TOKEN }}'

const SAFE = `
on: [pull_request]
jobs:
  preview:
    environment: preview
    steps:
      - uses: ${PREVIEW}
        with:
          env: preview
          cloudflare-api-token: ${SECRET_REF}
`
const UNSAFE = SAFE.replace('    environment: preview\n', '').replace(
    '          env: preview\n',
    '',
)

const messages = (text: string, repoSecret = false) =>
    workflowTokenFindings({ 'ci.yml': text }, repoSecret).findings.map(
        (f) => `${f.job}: ${f.message}`,
    )
/** A pull request workflow with one job. */
const job = (body: object, extra: object = {}) =>
    JSON.stringify({ on: 'pull_request', jobs: { j: body }, ...extra })
const runs = (run: string) => job({ environment: 'x', steps: [{ run }] })

describe('workflowTokenFindings', () => {
    test('the documented preview job passes, the unsafe one is flagged twice', () => {
        expect(messages(SAFE)).toEqual([])
        const m = messages(UNSAFE)
        expect(m).toHaveLength(2)
        expect(m[0]).toContain('preview: runs on pull requests')
        expect(m[1]).toContain('top-level (production) Worker')
    })

    test('a stated repository secret needs no environment', () => {
        expect(messages(UNSAFE, true)).toHaveLength(1)
    })

    test('the token counts in either spelling, and from workflow env', () => {
        for (const t of [SECRET_REF, "${{ secrets['CLOUDFLARE_API_TOKEN'] }}"])
            expect(messages(job({ env: { T: t } }))).toHaveLength(1)
        expect(messages(job({}, { env: { T: SECRET_REF } }))).toHaveLength(1)
        expect(messages(job({ env: { T: '${{ secrets.OTHER }}' } }))).toEqual(
            [],
        )
    })

    test('a workflow or job that never runs on pull requests passes', () => {
        const steps = [{ run: 'x', env: { T: SECRET_REF } }]
        expect(
            messages(
                JSON.stringify({ on: { push: null }, jobs: { j: { steps } } }),
            ),
        ).toEqual([])
        expect(
            messages(job({ if: "github.event_name == 'push'", steps })),
        ).toEqual([])
    })

    test('wrangler preview is flagged unless it names an env, config or Worker', () => {
        for (const c of [
            'bunx wrangler preview',
            'npx wrangler@4 preview --name x && echo --env y',
            'wrangler preview \\\n  --name x',
        ])
            expect(messages(runs(c))).toHaveLength(1)
        for (const c of [
            'wrangler preview --env preview',
            'wrangler preview \\\n  -e preview',
            'wrangler preview --config p.jsonc',
            '# wrangler preview',
            'wrangler deploy --dry-run',
        ])
            expect(messages(runs(c))).toEqual([])
    })

    test('follows local reusable workflows, cycles included', () => {
        const { findings } = workflowTokenFindings({
            'ci.yml': job({
                uses: './.github/workflows/deploy.yml',
                secrets: 'inherit',
            }),
            'deploy.yml': JSON.stringify({
                on: 'workflow_call',
                jobs: {
                    d: { steps: [{ env: { T: SECRET_REF } }] },
                    again: { uses: './.github/workflows/deploy.yml' },
                },
            }),
        })
        expect(findings.map((f) => `${f.file} ${f.job}`)).toEqual([
            'deploy.yml d',
        ])
    })

    test('a file that does not parse is a finding, not a pass', () => {
        expect(messages('a: [')[0]).toContain('not checked')
    })

    test('the site template passes', () => {
        const ci = readFileSync(
            new URL('../templates/site/ci.yml', import.meta.url),
            'utf8',
        )
        expect(messages(ci)).toEqual([])
    })
})

describe('excludesEvent', () => {
    test('reads event and ref comparisons through && and ||', () => {
        for (const c of [
            "github.event_name == 'push' && vars.X != ''",
            "${{ github.ref == 'refs/heads/main' }}",
            "github.event_name != 'pull_request'",
            "(github.event_name == 'push' || github.event_name == 'schedule') && x",
            false,
        ])
            expect({ c, never: excludesEvent(c, 'pull_request') }).toEqual({
                c,
                never: true,
            })
    })

    test('anything else may run', () => {
        for (const c of [
            undefined,
            'always()',
            "github.event_name == 'pull_request'",
            "github.event_name == 'push' || inputs.force",
            "!(github.event_name == 'push')",
            "(github.event_name == 'push') || (inputs.force)",
            "contains('a || b', github.ref)",
        ])
            expect({ c, never: excludesEvent(c, 'pull_request') }).toEqual({
                c,
                never: false,
            })
    })

    test('a pull_request_target run has the base branch as its ref', () => {
        expect(
            excludesEvent(
                "github.ref == 'refs/heads/main'",
                'pull_request_target',
            ),
        ).toBe(false)
    })
})

const roots: string[] = []
afterEach(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

async function check(
    workflow: string,
    cloudflare?: object,
    repoToken = false,
    verb: 'plan' | 'check' = 'check',
) {
    const root = mkdtempSync(join(tmpdir(), 'voidflow-wft-'))
    roots.push(root)
    mkdirSync(join(root, '.git'))
    mkdirSync(join(root, '.github/workflows'), { recursive: true })
    writeFileSync(join(root, '.github/workflows/ci.yml'), workflow)
    const lines: string[] = []
    const log = console.log
    console.log = (m: string) => lines.push(m)
    try {
        const code = await workflowTokens(
            {
                verb,
                file: join(root, 'voidflow.config.ts'),
                repo: 'o/n',
                cfg: { kind: 'site', cloudflare },
            } as any,
            async () => repoToken,
        )
        return { code, out: lines.join('\n') }
    } finally {
        console.log = log
    }
}

describe('workflowTokens', () => {
    const cf = (env: object = {}) => ({ envs: [{ env: 'preview', ...env }] })

    test('check fails on the unsafe job, plan only reports it', async () => {
        const r = await check(UNSAFE, cf())
        expect(r.code).toBe(1)
        expect(r.out).toContain('.github/workflows/ci.yml job preview')
        const p = await check(UNSAFE, cf(), false, 'plan')
        expect(p).toEqual({ code: 0, out: r.out })
        expect((await check(SAFE, cf())).code).toBe(0)
    })

    test('without a cloudflare section, using the token is a finding', async () => {
        const r = await check(SAFE)
        expect(r.code).toBe(1)
        expect(r.out).toContain('token scope not checked')
        expect((await check('on: push')).code).toBe(0)
    })

    test('without a cloudflare section, a repository-wide secret is a finding', async () => {
        const r = await check('on: push', undefined, true)
        expect(r.code).toBe(1)
        expect(r.out).toContain('repository-wide secret CLOUDFLARE_API_TOKEN')
    })

    test("secret: 'repo' needs a reason", async () => {
        const bare = await check(SAFE, cf({ secret: 'repo' }))
        expect(bare.code).toBe(1)
        expect(bare.out).toContain('secretReason')
        const stated = cf({ secret: 'repo', secretReason: 'one-off' })
        expect((await check(SAFE, stated)).code).toBe(0)
    })
})
