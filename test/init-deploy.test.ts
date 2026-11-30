import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lockedPin } from '../scripts/build-templates.ts'
import { deployCtx, deploySteps } from '../scripts/init/deploy-steps.ts'
import { type RenderCtx, render } from '../scripts/init/render.ts'
import { bindsD1, readRootWrangler } from '../scripts/lib/wrangler-config.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ctx: RenderCtx = {
    version: '1.2.3',
    sha: 'abc',
    kind: 'site',
    repo: 'o/r',
    cronMinute: 7,
}

type Job = {
    if?: string
    needs?: string
    environment?: string
    steps?: { uses?: string; with?: Record<string, string> }[]
}

const siteCi = (c: RenderCtx) =>
    Bun.YAML.parse(
        render(readFileSync(join(ROOT, 'templates/site/ci.yml'), 'utf8'), c),
    ) as { jobs: Record<string, Job> }

describe('site ci.yml deploy job', () => {
    test('deploys prod after validate, only on a push to main with the account variable set', () => {
        const deploy = siteCi(ctx).jobs.deploy
        expect(deploy.needs).toBe('validate')
        expect(deploy.environment).toBe('prod')
        expect(deploy.if).toBe(
            "github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.CLOUDFLARE_ACCOUNT_ID != ''",
        )
        const names = (deploy.steps ?? []).map(
            (s) => (s as { name?: string }).name ?? s.uses,
        )
        const build = names.indexOf('Build')
        const deployAt = names.findIndex((n) =>
            n?.includes('/cloudflare-deploy@'),
        )
        expect(build).toBeGreaterThanOrEqual(0)
        expect(deployAt).toBeGreaterThan(build)
        const step = deploy.steps?.find((s) =>
            s.uses?.startsWith('taraxvoid/voidflow/actions/cloudflare-deploy@'),
        )
        expect(step?.with).toMatchObject({
            env: 'prod',
            command: 'deploy',
            'migrate-d1': 'false',
        })
    })

    test('a repo whose prod Worker binds D1 in env.prod migrates and deploys --env prod', () => {
        const d = mkdtempSync(join(tmpdir(), 'vf-deploy-'))
        writeFileSync(
            join(d, 'wrangler.jsonc'),
            '{ "name": "w", "env": { "prod": { "name": "w-prod", "d1_databases": [{ "binding": "DB" }] } } }\n',
        )
        const deploy = siteCi({ ...ctx, ...deployCtx(d, undefined) }).jobs
            .deploy
        const step = deploy.steps?.find((s) => s.with?.['migrate-d1'])
        expect(step?.with).toMatchObject({
            'migrate-d1': 'true',
            command: 'deploy --env prod',
        })
    })

    test("the config's prod d1 turns migrations on without a wrangler binding", () => {
        const d = mkdtempSync(join(tmpdir(), 'vf-deploy-'))
        expect(
            deployCtx(d, {
                kind: 'site',
                cloudflare: {
                    account: 'a'.repeat(32),
                    envs: [{ env: 'prod', d1: true }],
                },
            }),
        ).toEqual({ d1: true, deployCommand: 'deploy' })
    })

    test('third-party actions are SHA-pinned, voidflow ones follow the voidflow pin', () => {
        const uses = (siteCi({ ...ctx, sha: null }).jobs.deploy.steps ?? [])
            .map((s) => s.uses)
            .filter((u): u is string => u !== undefined)
        for (const u of uses) {
            if (u.startsWith('taraxvoid/voidflow/'))
                expect(u).toEndWith('@v1.2.3')
            else expect(u).toMatch(/@[0-9a-f]{40}$/)
        }
    })
})

describe('lockedPin', () => {
    const lock = `actions:
    'a/b@v1.0.0':
        ref: 'v1.0.0'
        commit: 'sha1-${'1'.repeat(40)}'
    'a/b@v2.0.0':
        ref: 'v2.0.0'
        commit: 'sha1-${'2'.repeat(40)}'
    'a/bc@v9.0.0':
        ref: 'v9.0.0'
        commit: 'sha1-${'9'.repeat(40)}'
`
    test('takes the last locked version of exactly that action', () => {
        expect(lockedPin(lock, 'a/b')).toBe(`a/b@${'2'.repeat(40)} # v2.0.0`)
    })
    test('throws for an action not in the lock', () => {
        expect(() => lockedPin(lock, 'x/y')).toThrow(/x\/y/)
    })
})

describe('readRootWrangler and bindsD1', () => {
    const dir = () => mkdtempSync(join(tmpdir(), 'vf-wrangler-'))

    test('no wrangler config is null and binds nothing', () => {
        const d = dir()
        expect(readRootWrangler(d)).toBeNull()
        expect(bindsD1(null)).toBe(false)
    })

    test('reads JSONC and sees a D1 binding', () => {
        const d = dir()
        writeFileSync(
            join(d, 'wrangler.jsonc'),
            '{ // w\n "name": "w", "d1_databases": [{ "binding": "DB" }], }\n',
        )
        expect(bindsD1(readRootWrangler(d))).toBe(true)
    })

    test('an empty d1_databases or an unparseable file binds nothing', () => {
        const d = dir()
        writeFileSync(
            join(d, 'wrangler.toml'),
            'name = "w"\nd1_databases = []\n',
        )
        expect(bindsD1(readRootWrangler(d))).toBe(false)
        writeFileSync(join(d, 'wrangler.jsonc'), '{ "name": ')
        expect(readRootWrangler(d)).toBeNull()
    })
})

describe('deploySteps', () => {
    test('fills the account and D1 from the wrangler config, and the repo', () => {
        const text = deploySteps(
            {
                account_id: 'c'.repeat(32),
                d1_databases: [{ binding: 'DB' }],
            },
            'o/r',
        ).join('\n')
        expect(text).toContain(
            `cloudflare: { account: '${'c'.repeat(32)}', envs: [{ env: 'prod', d1: true }] },`,
        )
        expect(text).toContain(
            'fnox set -k "voidflow-cf-token-admin:o/r" CF_TOKEN_ADMIN',
        )
        expect(text).toContain('voidflow apply tokens')
        expect(text).toContain('docs/init.md#deploys')
        expect(text).not.toContain('add a wrangler.jsonc')
    })

    test("an env.prod block's account and D1 win, and the first deploy names --env prod", () => {
        const text = deploySteps({
            account_id: 'c'.repeat(32),
            d1_databases: [{ binding: 'TOP' }],
            env: { prod: { account_id: 'd'.repeat(32) } },
        }).join('\n')
        expect(text).toContain(
            `account: '${'d'.repeat(32)}', envs: [{ env: 'prod' }]`,
        )
        expect(text).toContain('bunx wrangler deploy --env prod')
        expect(text).not.toContain('db:migrate:prod')
    })

    test('placeholders without a wrangler config', () => {
        const text = deploySteps(null).join('\n')
        expect(text).toContain(
            "account: '<account id>', envs: [{ env: 'prod' }]",
        )
        expect(text).toContain('voidflow-cf-token-admin:<owner/name>')
        expect(text).toContain('add a wrangler.jsonc')
    })
})
