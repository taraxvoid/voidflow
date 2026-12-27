import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
    preflight,
    provisions,
} from '../actions/cloudflare-deploy/bindings-preflight.mjs'

const ACCOUNT = '0123456789abcdef0123456789abcdef'
const SESSION = { kv_namespaces: [{ binding: 'SESSION' }] }

/** Run the preflight; `api` answers by path suffix, with 403 for the rest. */
async function run(
    config: Record<string, unknown>,
    api: Record<string, { status?: number; result?: unknown }> = {},
    command = 'deploy --env prod',
) {
    const logs: string[] = []
    const errors: string[] = []
    const calls: string[] = []
    const code = await preflight({
        command,
        readConfig: () => ({ name: 'site', main: 'worker.js', ...config }),
        token: 'tok',
        accountId: ACCOUNT,
        fetchImpl: (async (url: string) => {
            const path = url.split(`/accounts/${ACCOUNT}/`)[1]
            calls.push(path)
            const { status = 200, result } = api[path] ?? { status: 403 }
            return new Response(
                JSON.stringify({ success: status === 200, result }),
                { status },
            )
        }) as unknown as typeof fetch,
        log: (m) => logs.push(m),
        fail: (m) => errors.push(m),
    })
    return { code, logs, errors, calls }
}

const settings = (bindings: unknown[]) => ({
    'workers/scripts/site/settings': { result: { bindings } },
})

describe('bindings preflight', () => {
    test('fails naming an unpinned binding the token cannot provision', async () => {
        const r = await run(SESSION, settings([]))
        expect(r.code).toBe(1)
        expect(r.errors).toHaveLength(1)
        expect(r.errors[0]).toContain('KV binding SESSION of Worker site')
        expect(r.errors[0]).toContain("Astro's Cloudflare adapter")
        expect(r.calls).toEqual([
            'workers/scripts/site/settings',
            'storage/kv/namespaces',
        ])
    })

    test('fails on a first deploy too, when the Worker does not exist', async () => {
        const r = await run(SESSION, {
            'workers/scripts/site/settings': { status: 404 },
        })
        expect(r.code).toBe(1)
    })

    test('makes no call when every binding is pinned', async () => {
        const r = await run({
            kv_namespaces: [{ binding: 'A', id: 'x' }],
            d1_databases: [{ binding: 'DB', database_id: 'y' }],
            r2_buckets: [{ binding: 'R', bucket_name: 'z' }],
        })
        expect(r).toEqual({ code: 0, logs: [], errors: [], calls: [] })
    })

    test('passes a binding the live Worker already has', async () => {
        const r = await run(
            SESSION,
            settings([{ type: 'kv_namespace', name: 'SESSION' }]),
        )
        expect(r.code).toBe(0)
        expect(r.calls).toHaveLength(1)
    })

    test('a D1 binding is inherited only when it names no database', async () => {
        const live = settings([{ type: 'd1', name: 'DB' }])
        const bare = await run({ d1_databases: [{ binding: 'DB' }] }, live)
        expect(bare.code).toBe(0)
        const named = await run(
            { d1_databases: [{ binding: 'DB', database_name: 'site' }] },
            live,
        )
        expect(named.code).toBe(1)
        expect(named.errors[0]).toContain('has no database_id')
    })

    test('an R2 binding is inherited only in the same jurisdiction', async () => {
        const live = settings([{ type: 'r2_bucket', name: 'R' }])
        const r2 = (entry: object) =>
            run({ r2_buckets: [{ binding: 'R', ...entry }] }, live)
        expect((await r2({})).code).toBe(0)
        expect((await r2({ jurisdiction: 'eu' })).code).toBe(1)
    })

    test('leaves a token that can reach the resource type to provision', async () => {
        const r = await run(SESSION, {
            ...settings([]),
            'storage/kv/namespaces': { result: [] },
        })
        expect(r.code).toBe(0)
    })

    test('says so, and passes, when it cannot read the Worker', async () => {
        const r = await run(SESSION)
        expect(r.code).toBe(0)
        expect(r.logs[0]).toContain('bindings not checked')
    })

    test('skips assets-only Workers and commands that provision nothing', async () => {
        expect((await run({ ...SESSION, main: undefined })).calls).toEqual([])
        expect((await run(SESSION, {}, 'preview --env x')).calls).toEqual([])
        expect(provisions('versions upload')).toBe(true)
        expect(provisions('versions deploy')).toBe(false)
        expect(provisions('deploy --dry-run')).toBe(false)
    })

    test('the action runs it before the deploy, whatever require-secrets says', () => {
        const { steps } = (
            Bun.YAML.parse(
                readFileSync(
                    new URL(
                        '../actions/cloudflare-deploy/action.yml',
                        import.meta.url,
                    ),
                    'utf8',
                ),
            ) as any
        ).runs
        const at = steps.findIndex((s: any) =>
            s.run?.includes('bindings-preflight.mjs'),
        )
        expect(at).toBeGreaterThan(
            steps.findIndex((s: any) => s.id === 'resolve-command'),
        )
        expect(at).toBeLessThan(steps.findIndex((s: any) => s.id === 'deploy'))
        expect(steps[at].if).not.toContain('require-secrets')
    })
})
