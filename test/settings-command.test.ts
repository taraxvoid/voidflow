import { describe, expect, test } from 'bun:test'
import type { SettingsConfig, VoidflowConfig } from '../config/index.ts'
import type { Gh, GhResult } from '../scripts/init/gh.ts'
import { settingsCommand } from '../scripts/presets/settings.ts'

/** A gh where every setting reads `on`, with per-path overrides. */
function fake(opts: {
    on?: boolean
    permission?: string
    unavailable?: string
    override?: Record<string, GhResult>
}): Gh & { writes: string[] } {
    const on = opts.on ?? true
    const writes: string[] = []
    return {
        writes,
        available: async () => opts.unavailable ?? null,
        async rest(method, path) {
            const key = `${method} ${path}`
            if (opts.override?.[key]) return opts.override[key]
            if (method !== 'GET') {
                writes.push(key)
                return { status: 204, body: null }
            }
            switch (path.replace('repos/o/r', '')) {
                case '/vulnerability-alerts':
                    return { status: on ? 204 : 404, body: null }
                case '/automated-security-fixes':
                    return { status: 200, body: { enabled: on } }
                case '': {
                    const s = { status: on ? 'enabled' : 'disabled' }
                    return {
                        status: 200,
                        body: {
                            security_and_analysis: {
                                secret_scanning: s,
                                secret_scanning_push_protection: s,
                            },
                        },
                    }
                }
                case '/code-scanning/default-setup':
                    return {
                        status: 200,
                        body: { state: on ? 'configured' : 'not-configured' },
                    }
            }
            return { status: 404, body: { message: 'Not Found' } }
        },
        async graphql(query) {
            if (query.startsWith('mutation')) return {}
            const v = on ? 'COLLABORATORS_ONLY' : 'ALL'
            return {
                repository: {
                    id: 'R_1',
                    visibility: 'PRIVATE',
                    pullRequestCreationPolicy: v,
                    issueCreationPolicy: v,
                    viewerPermission: opts.permission ?? 'ADMIN',
                },
            }
        },
    }
}

const CFG: VoidflowConfig = { kind: 'node-tool' }
const run = (
    gh: Gh,
    mode: 'plan' | 'check' | 'apply',
    o: { ifAdmin?: boolean; cfg?: VoidflowConfig; env?: object } = {},
) =>
    settingsCommand(gh, 'o/r', o.cfg ?? CFG, {
        mode,
        ifAdmin: o.ifAdmin ?? false,
        env: { GH_TOKEN: 'x', ...o.env },
    })

describe('voidflow settings', () => {
    test('in sync: 0 in every mode, no writes', async () => {
        for (const mode of ['plan', 'check', 'apply'] as const) {
            const gh = fake({})
            const r = await run(gh, mode)
            expect(r.code).toBe(0)
            expect(gh.writes).toEqual([])
            expect(r.lines.at(-1)).toBe(
                mode === 'apply' ? '0 setting(s) changed' : 'in sync',
            )
        }
    })

    test('drift: check exits 1 with the apply hint, plan exits 0', async () => {
        const check = await run(fake({ on: false }), 'check')
        expect(check.code).toBe(1)
        expect(check.lines.at(-1)).toBe(
            '6 setting(s) differ (run `voidflow apply settings`)',
        )
        expect((await run(fake({ on: false }), 'plan')).code).toBe(0)
    })

    test('apply writes what differs and prints the reminders', async () => {
        const gh = fake({ on: false })
        const r = await run(gh, 'apply', {
            cfg: { kind: 'node-tool', settings: { skip: ['codeql'] } },
        })
        expect(r.code).toBe(0)
        expect(gh.writes).not.toContain(
            'PATCH repos/o/r/code-scanning/default-setup',
        )
        expect(r.lines).toContain('manual:')
        expect(r.lines.at(-1)).toBe('5 setting(s) changed')
    })

    test('disable: an on setting is drift, and apply turns it off', async () => {
        const repoBody = (autoMerge: boolean): GhResult => ({
            status: 200,
            body: {
                allow_auto_merge: autoMerge,
                security_and_analysis: {
                    secret_scanning: { status: 'enabled' },
                    secret_scanning_push_protection: { status: 'enabled' },
                },
            },
        })
        const cfg: VoidflowConfig = {
            kind: 'node-tool',
            settings: { disable: ['auto-merge'] },
        }
        const on = () => fake({ override: { 'GET repos/o/r': repoBody(true) } })
        const check = await run(on(), 'check', { cfg })
        expect(check.code).toBe(1)
        expect(check.lines.join('\n')).toMatch(/would-apply\s+auto-merge\s+off/)
        const gh = on()
        const apply = await run(gh, 'apply', { cfg })
        expect(apply.code).toBe(0)
        expect(gh.writes).toEqual(['PATCH repos/o/r'])
        const off = fake({ override: { 'GET repos/o/r': repoBody(false) } })
        expect((await run(off, 'check', { cfg })).code).toBe(0)
    })

    test('a false key turns pvr and ai-scan off', async () => {
        const state = (on: boolean): Record<string, GhResult> => ({
            'GET repos/o/r/private-vulnerability-reporting': {
                status: 200,
                body: { enabled: on },
            },
            'GET repos/o/r/code-scanning/ai-scan': {
                status: 200,
                body: {
                    pr_scan: 'disabled',
                    repository_scan: on ? 'enabled' : 'disabled',
                },
            },
        })
        const cfg: VoidflowConfig = {
            kind: 'node-tool',
            settings: { enable: ['ai-scan'], pvr: false, 'ai-scan': false },
        }
        const gh = fake({ override: state(true) })
        const r = await run(gh, 'apply', { cfg })
        expect(gh.writes).toEqual([
            'DELETE repos/o/r/private-vulnerability-reporting',
            'PATCH repos/o/r/code-scanning/ai-scan',
        ])
        expect(r.lines.join('\n')).not.toContain('AI applications')
        const off = fake({ override: state(false) })
        expect((await run(off, 'check', { cfg })).code).toBe(0)
    })

    test.each<SettingsConfig>([
        { enable: ['delete-branch-on-merge'] },
        { 'delete-branch-on-merge': true },
    ])('one setting is checked without its group: %j', async (settings) => {
        const cfg: VoidflowConfig = { kind: 'node-tool', settings }
        const r = await run(fake({}), 'check', { cfg })
        expect(r.code).toBe(1)
        expect(r.lines.join('\n')).toMatch(
            /would-apply\s+delete-branch-on-merge/,
        )
        expect(r.lines.join('\n')).not.toContain('auto-merge')
    })

    test('disable carves a setting out of an enabled group', async () => {
        const cfg: VoidflowConfig = {
            kind: 'node-tool',
            settings: { enable: ['agentic'], disable: ['auto-merge'] },
        }
        const r = await run(fake({}), 'check', { cfg })
        const out = r.lines.join('\n')
        expect(out).toMatch(/auto-merge\s+off/)
        expect(out).toMatch(/would-apply\s+update-branch/)
    })

    test('plan-gated skips warn and are not drift', async () => {
        const gh = fake({
            on: false,
            override: {
                'GET repos/o/r/code-scanning/default-setup': {
                    status: 403,
                    body: { message: 'Code Security must be enabled' },
                },
            },
        })
        const r = await run(gh, 'check', {
            cfg: {
                kind: 'node-tool',
                settings: {
                    skip: [
                        'pr-policy',
                        'issue-policy',
                        'dependabot-alerts',
                        'dependabot-security-updates',
                        'secret-scanning',
                    ],
                },
            },
        })
        expect(r.code).toBe(0)
        expect(r.lines.join('\n')).toContain('skipped-plan')
        expect(r.lines).toContain(
            'warning: 1 setting(s) skipped (see above); not counted as drift',
        )
    })

    test('without admin: exit 2 when named, a skip on a bare run', async () => {
        const named = await run(fake({ permission: 'WRITE' }), 'check')
        expect(named).toEqual({
            lines: ['settings need admin on o/r (GH_TOKEN has WRITE)'],
            code: 2,
        })
        const bare = await run(fake({ permission: 'WRITE' }), 'check', {
            ifAdmin: true,
        })
        expect(bare).toEqual({
            lines: [
                'settings not checked (GH_TOKEN lacks admin): partial check',
            ],
            code: 0,
        })
    })

    test('gh unavailable: exit 2 when named, a skip on a bare run', async () => {
        const gh = fake({ unavailable: 'gh is not installed' })
        expect((await run(gh, 'plan')).code).toBe(2)
        expect(await run(gh, 'plan', { ifAdmin: true })).toEqual({
            lines: [
                'settings not checked (gh is not installed): partial check',
            ],
            code: 0,
        })
    })

    test('a token missing a scope fails instead of reading as plan-gated', async () => {
        const gh = fake({
            override: {
                'GET repos/o/r/code-scanning/default-setup': {
                    status: 403,
                    body: {
                        message:
                            'Resource not accessible by personal access token',
                    },
                },
            },
        })
        const r = await run(gh, 'check')
        expect(r.code).toBe(2)
        expect(r.lines.join('\n')).toMatch(
            /failed\s+codeql\s+the credential lacks/,
        )
    })

    test('a failed read is 2; a failed write is 1', async () => {
        const read = fake({
            override: {
                'GET repos/o/r/automated-security-fixes': {
                    status: 500,
                    body: { message: 'boom' },
                },
            },
        })
        expect((await run(read, 'check')).code).toBe(2)
        const write = fake({
            on: false,
            override: {
                'PUT repos/o/r/vulnerability-alerts': {
                    status: 500,
                    body: { message: 'boom' },
                },
            },
        })
        const r = await run(write, 'apply')
        expect(r.code).toBe(1)
        expect(r.lines).not.toContain('manual:')
    })
})
