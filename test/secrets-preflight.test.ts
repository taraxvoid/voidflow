import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
    missingSecrets,
    preflight,
} from '../actions/cloudflare-deploy/secrets-preflight.mjs'

const ACCOUNT = '0123456789abcdef0123456789abcdef'

function harness({
    config = {
        name: 'site-prod',
        secrets: { required: ['API_KEY', 'OTHER'] },
    } as Record<string, unknown>,
    status = 200,
    body = {
        success: true,
        result: [{ name: 'API_KEY' }, { name: 'OTHER' }],
    } as unknown,
    accountId = ACCOUNT,
    token = 'tok',
    env = 'prod',
    throws = false,
} = {}) {
    const logs: string[] = []
    const errors: string[] = []
    const calls: { url: string; auth: string | null }[] = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
        calls.push({
            url,
            auth: new Headers(init?.headers).get('Authorization'),
        })
        if (throws) throw new Error('offline')
        return new Response(JSON.stringify(body), { status })
    }) as unknown as typeof fetch
    const envs: unknown[] = []
    const run = () =>
        preflight({
            env,
            readConfig: (args: { env?: string }) => {
                envs.push(args.env)
                return config
            },
            token,
            accountId,
            fetchImpl,
            log: (m: string) => logs.push(m),
            fail: (m: string) => errors.push(m),
        })
    return { run, logs, errors, calls, envs }
}

describe('missingSecrets', () => {
    test('keeps required order and drops present names', () => {
        expect(missingSecrets(['A', 'B', 'C'], ['B'])).toEqual(['A', 'C'])
    })
})

describe('secrets preflight', () => {
    test('passes when every required secret is set', async () => {
        const h = harness()
        expect(await h.run()).toBe(0)
        expect(h.errors).toEqual([])
        expect(h.envs).toEqual(['prod'])
        expect(h.calls).toEqual([
            {
                url: `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/site-prod/secrets`,
                auth: 'Bearer tok',
            },
        ])
    })

    test('fails naming each missing secret and the fix', async () => {
        const h = harness({
            body: { success: true, result: [{ name: 'OTHER' }] },
        })
        expect(await h.run()).toBe(1)
        expect(h.errors).toHaveLength(1)
        expect(h.errors[0]).toContain('no secret API_KEY')
        expect(h.errors[0]).toContain('wrangler secret put API_KEY --env prod')
    })

    test('treats a Worker that does not exist yet as having no secrets', async () => {
        const h = harness({ status: 404, body: { success: false } })
        expect(await h.run()).toBe(1)
        expect(h.errors).toHaveLength(2)
    })

    test('passes with a notice when nothing is required', async () => {
        const h = harness({ config: { name: 'site-prod' } })
        expect(await h.run()).toBe(0)
        expect(h.calls).toEqual([])
        expect(h.logs[0]).toContain('no secrets.required at env.prod')
    })

    test('falls back to the config account_id', async () => {
        const h = harness({
            accountId: '',
            config: {
                name: 'w',
                account_id: 'fedcba9876543210fedcba9876543210',
                secrets: { required: ['API_KEY'] },
            },
        })
        expect(await h.run()).toBe(0)
        expect(h.calls[0].url).toContain(
            '/accounts/fedcba9876543210fedcba9876543210/',
        )
    })

    test('fails closed without an account id', async () => {
        const h = harness({
            accountId: '',
            config: { name: 'w', secrets: { required: ['A'] } },
        })
        expect(await h.run()).toBe(1)
        expect(h.calls).toEqual([])
    })

    test('fails closed when the list call is refused', async () => {
        const h = harness({
            status: 403,
            body: {
                success: false,
                errors: [{ code: 10000, message: 'Authentication error' }],
            },
        })
        expect(await h.run()).toBe(1)
        expect(h.errors[0]).toContain('HTTP 403, 10000 Authentication error')
    })

    test('fails closed when the API is unreachable', async () => {
        const h = harness({ throws: true })
        expect(await h.run()).toBe(1)
    })

    test('fails on an empty token without calling the API', async () => {
        const h = harness({ token: '' })
        expect(await h.run()).toBe(1)
        expect(h.calls).toEqual([])
    })

    test('omits --env in the fix for a top-level deploy', async () => {
        const h = harness({
            env: '',
            body: { success: true, result: [] },
            config: { name: 'w', secrets: { required: ['A'] } },
        })
        expect(await h.run()).toBe(1)
        expect(h.envs).toEqual([undefined])
        expect(h.errors[0]).toMatch(/wrangler secret put A$/)
    })
})

describe('cloudflare-deploy action', () => {
    const action = Bun.YAML.parse(
        readFileSync(
            new URL('../actions/cloudflare-deploy/action.yml', import.meta.url),
            'utf8',
        ),
    ) as any

    test('require-secrets is off by default', () => {
        expect(action.inputs['require-secrets'].default).toBe('false')
    })

    test('the check runs before the deploy, only when asked', () => {
        const steps = action.runs.steps
        const check = steps.findIndex(
            (s: any) => s.name === 'Check required Worker secrets',
        )
        const deploy = steps.findIndex((s: any) => s.id === 'deploy')
        expect(check).toBeGreaterThan(-1)
        expect(check).toBeLessThan(deploy)
        expect(steps[check].if).toContain("inputs.require-secrets == 'true'")
    })
})
