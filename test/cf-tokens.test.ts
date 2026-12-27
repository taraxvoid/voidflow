import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    accountVarChange,
    checkRepos,
    EXPIRY_VAR,
    expiresOn,
    expiryDrift,
    expiryStatus,
    fromWrangler,
    missingWorkerMessage,
    missingZoneMessage,
    nextExpiryRecord,
    type Policy,
    parseExpiryRecord,
    plan,
    policies,
    RENEW_DAYS,
    type RepoConfig,
    renderExpiryRecord,
    repoAccounts,
    resolveTarget,
    retireTargets,
    routeHost,
    sameToken,
    secretStatus,
    type Token,
    tokenName,
    unpinnedD1,
    unpinnedD1Message,
    WORKERS_ROUTES_WRITE,
    WORKERS_SCRIPTS_WRITE,
    wranglerWarnings,
    zoneOf,
} from '../cloudflare/tokens.ts'
import { toTokenRepos } from '../config/index.ts'
import { patchWranglerConfig } from '../scripts/lib/wrangler-config.ts'
import {
    adminCredential,
    READ_TOKEN_VAR,
    tokens,
    tryChildEnv,
} from '../scripts/presets/tokens.ts'

// A fleet like taraxvoid/infra's cf-tokens.ts (the real one lives there).
const REPOS: Record<string, RepoConfig> = {
    'taraxvoid/example_project': {
        account: 'c6a445a43a801403a8e33968be40c19c',
        envs: [{ env: 'prod' }],
        retire: ['example_project-deploy-token'],
    },
    'taraxvoid/taraxvoid.net': {
        account: 'c6a445a43a801403a8e33968be40c19c',
        envs: [{ env: 'prod' }, { env: 'preview', zones: [] }],
        retire: [],
    },
}
const example_project = REPOS['taraxvoid/example_project']
const prod = example_project.envs[0]
const ids = {
    scriptTag: 'tag123',
    zoneIds: { 'example_project.net': 'zone456' },
}
const acct = `com.cloudflare.api.account.${example_project.account}`
const now = new Date('2026-10-15T12:00:00Z')

const token = (over: Partial<Token> = {}): Token => ({
    id: 't1',
    name: tokenName('taraxvoid/example_project', 'prod'),
    policies: policies(example_project, prod, ids),
    expires_on: expiresOn(now),
    ...over,
})

describe('policies', () => {
    test('scope the editor groups to the one Worker by tag', () => {
        const [worker] = policies(example_project, prod, ids)
        expect(worker.resources).toEqual({
            [acct]: { 'com.cloudflare.edge.worker.script.tag123': '*' },
        })
    })

    test('grant routes write on the configured zones only, never zone.*', () => {
        const zone = policies(example_project, prod, ids)[1]
        expect(zone.permission_groups).toEqual([{ id: WORKERS_ROUTES_WRITE }])
        // Same shape the dashboard produces for "Specific zone".
        expect(zone.resources).toEqual({
            'com.cloudflare.api.account.zone.zone456': '*',
        })
        expect(JSON.stringify(zone)).not.toContain('zone.*')
    })

    test('no account-wide grant unless a fallback is recorded', () => {
        const wide = (ps: Policy[]) =>
            ps.filter((p) => p.resources[acct] === '*')
        expect(wide(policies(example_project, prod, ids))).toEqual([])
        const fb = wide(
            policies(
                example_project,
                {
                    ...prod,
                    fallback: { reason: 'custom-domain', since: '2026-10-15' },
                },
                ids,
            ),
        )
        expect(fb.map((p) => p.permission_groups)).toEqual([
            [{ id: WORKERS_SCRIPTS_WRITE }],
        ])
    })

    test('no token gets D1 Write', () => {
        const groups = policies(example_project, prod, ids).flatMap(
            (p) => p.permission_groups,
        )
        // Account > D1 > Write, granted only account-wide.
        expect(groups).not.toContainEqual({
            id: '09b2857d1c31407795e75e3fed8617a1',
        })
    })

    test('a zone without an id fails rather than widening', () => {
        expect(() =>
            policies(example_project, prod, { scriptTag: 't', zoneIds: {} }, [
                'example_project.net',
            ]),
        ).toThrow('example_project.net')
    })

    test('every env has a unique token name', () => {
        const names = Object.entries(REPOS).flatMap(([repo, cfg]) =>
            cfg.envs.map((e) => tokenName(repo, e.env)),
        )
        expect(new Set(names).size).toBe(names.length)
    })

    test('canonicalizes repository casing in token names', () => {
        expect(tokenName('TaraXVoid/Example_Project', 'prod')).toBe(
            'voidflow:taraxvoid/example_project:prod',
        )
    })
})

describe('accounts', () => {
    // dev/staging in one account, prod in another.
    const split: RepoConfig = {
        account: 'proddd',
        envs: [
            { env: 'dev', worker: 'api-dev', zones: [], account: 'devvv' },
            { env: 'prod', worker: 'api', zones: [] },
        ],
        retire: ['old-prod', { account: 'devvv', name: 'old-dev' }],
    }
    const ids0 = { scriptTag: 'tag', zoneIds: {} }

    test("an env's policies name its own account, else the repo's", () => {
        const [dev, prod] = split.envs.map(
            (e) => Object.keys(policies(split, e, ids0)[0].resources)[0],
        )
        expect(dev).toBe('com.cloudflare.api.account.devvv')
        expect(prod).toBe('com.cloudflare.api.account.proddd')
    })

    test("a fallback stays inside the env's account", () => {
        const dev = {
            ...split.envs[0],
            fallback: { reason: 'custom-domain', since: '2026-10-15' },
        }
        const wide = policies(split, dev, ids0).at(-1)
        expect(wide?.resources).toEqual({
            'com.cloudflare.api.account.devvv': '*',
        })
    })

    test("bare retire names resolve to the repo's account", () => {
        expect(retireTargets(split)).toEqual([
            { account: 'proddd', name: 'old-prod' },
            { account: 'devvv', name: 'old-dev' },
        ])
    })

    test('a repo touches each account once', () => {
        expect(repoAccounts(split).sort()).toEqual(['devvv', 'proddd'])
    })
})

describe('expiresOn', () => {
    test('ends the UTC day TTL days out', () => {
        expect(expiresOn(now, 90)).toBe('2027-01-13T23:59:59Z')
    })
})

describe('plan', () => {
    const want = policies(example_project, prod, ids)

    test('creates a missing token', () => {
        expect(plan(want, [], now).map((a) => a.kind)).toEqual(['create'])
    })

    test('is ok when only order and API-added fields differ', () => {
        const shuffled = token({
            policies: [...want].reverse().map((p, i) => ({
                ...p,
                id: `p${i}`,
                permission_groups: [...p.permission_groups]
                    .reverse()
                    .map((g) => ({ ...g, name: 'cosmetic' })),
            })),
        })
        expect(plan(want, [shuffled], now).map((a) => a.kind)).toEqual(['ok'])
    })

    test('updates in place when policies drift', () => {
        const narrower = token({ policies: [want[0]] })
        expect(plan(want, [narrower], now).map((a) => a.kind)).toEqual([
            'update',
        ])
    })

    test('rotates inside the renewal window, when expired, or without expiry', () => {
        const at = (days: number) =>
            new Date(now.getTime() + days * 86_400_000).toISOString()
        for (const expires_on of [at(RENEW_DAYS - 1), at(-1), null]) {
            const [a] = plan(want, [token({ expires_on })], now)
            expect(a.kind).toBe('rotate')
        }
        const later = token({ expires_on: at(RENEW_DAYS + 1) })
        expect(plan(want, [later], now)[0].kind).toBe('ok')
    })

    test('rotates on request', () => {
        expect(plan(want, [token()], now, { rotate: true })[0].kind).toBe(
            'rotate',
        )
    })

    // A token's value can't be read back, so a token whose GitHub secret is
    // gone (repo recreated, secret deleted) is useless: replace it.
    test('rotates when the GitHub secret is missing', () => {
        const [a] = plan(want, [token({ id: 'old' })], now, {
            secretMissing: true,
        })
        expect(a.kind).toBe('rotate')
        expect(a.kind === 'rotate' && a.reason).toBe('secret not set')
        expect(a.kind === 'rotate' && a.tokens.map((t) => t.id)).toEqual([
            'old',
        ])
    })

    test('still creates when both the token and the secret are missing', () => {
        expect(
            plan(want, [], now, { secretMissing: true }).map((a) => a.kind),
        ).toEqual(['create'])
    })

    test('a legacy-cased name is renamed even when policies match', () => {
        const legacy = token({
            name: 'voidflow:TaraXVoid/Example_Project:prod',
        })
        const [a] = plan(want, [legacy], now, {
            name: tokenName('taraxvoid/example_project', 'prod'),
        })
        expect(a.kind).toBe('update')
    })

    test('sameToken folds the repo case but keeps the env exact', () => {
        expect(
            sameToken('voidflow:Owner/Repo:prod', 'voidflow:owner/repo:prod'),
        ).toBe(true)
        expect(
            sameToken('voidflow:owner/repo:PROD', 'voidflow:owner/repo:prod'),
        ).toBe(false)
    })

    test('a rotation replaces the token it found', () => {
        const [a] = plan(want, [token({ id: 'old' })], now, { rotate: true })
        expect(a.kind === 'rotate' && a.tokens.map((t) => t.id)).toEqual([
            'old',
        ])
    })

    // Either duplicate may be the one in the GitHub secret (a stop between
    // create and secret write leaves the newer one unused), so neither is
    // kept: a fresh token goes into the secret, then both are deleted.
    test('rotates away duplicates instead of guessing which one is live', () => {
        const old = token({ id: 'old', expires_on: expiresOn(now, 30) })
        const fresh = token({ id: 'new' })
        const acts = plan(want, [old, fresh], now)
        expect(acts).toHaveLength(1)
        const [a] = acts
        expect(a.kind).toBe('rotate')
        expect(a.kind === 'rotate' && a.tokens.map((t) => t.id)).toEqual([
            'old',
            'new',
        ])
    })
})

describe('account variable', () => {
    const acct = 'a'.repeat(32)
    test('an unset or empty variable needs setting', () => {
        expect(accountVarChange(undefined, acct)).toBe('not set')
        expect(accountVarChange('', acct)).toBe('not set')
    })
    test('the repo account is no change; another one names it', () => {
        expect(accountVarChange(acct, acct)).toBeNull()
        expect(accountVarChange('b'.repeat(32), acct)).toBe(
            `is ${'b'.repeat(32)}`,
        )
    })
})

describe('recorded expiry', () => {
    const at = (days: number) =>
        new Date(now.getTime() + days * 86_400_000).toISOString()

    test('parses an object of env to date and rejects anything else', () => {
        expect(parseExpiryRecord('{"prod":"2027-01-13T23:59:59Z"}')).toEqual({
            prod: '2027-01-13T23:59:59Z',
        })
        for (const bad of ['nope', '[]', 'null', '{"prod":1}', '{"prod":"x"}'])
            expect(parseExpiryRecord(bad)).toBeInstanceOf(Error)
    })

    test('renders with sorted keys, so equal records compare equal', () => {
        expect(renderExpiryRecord({ prod: 'b', preview: 'a' })).toBe(
            renderExpiryRecord({ preview: 'a', prod: 'b' }),
        )
    })

    test('a run keeps the config envs, with what it knows over the record', () => {
        const next = nextExpiryRecord(
            ['prod', 'preview'],
            { prod: 'old', preview: 'kept', gone: 'x' },
            new Map([['prod', 'new']]),
        )
        expect(next).toEqual({ prod: 'new', preview: 'kept' })
    })

    test('due inside the renewal window or expired, missing without a record', () => {
        const s = expiryStatus(
            ['prod', 'preview', 'old', 'new'],
            {
                prod: at(RENEW_DAYS + 1),
                preview: at(RENEW_DAYS - 1),
                old: at(-1),
            },
            now,
        )
        expect(s.map((x) => [x.env, x.kind])).toEqual([
            ['prod', 'ok'],
            ['preview', 'due'],
            ['old', 'due'],
            ['new', 'missing'],
        ])
    })
})

describe('checkRepos', () => {
    const DEV = '189861042e47aa72c52e44fe4d18e723'
    const PROD = 'e632b9f816f9f2a62ed9571d352fd4ae'
    const good = {
        'example-org/site': {
            account: PROD,
            envs: [
                { env: 'dev', worker: 'site-dev', zones: [], account: DEV },
                { env: 'prod', worker: 'site', zones: ['example.com'] },
            ],
            retire: ['old', { account: DEV, name: 'old-dev' }],
        },
    }

    test('accepts a fleet and a split-account one', () => {
        expect(checkRepos(REPOS)).toBe(REPOS)
        expect(checkRepos(good)).toBe(good)
    })

    test('names every problem by its path', () => {
        const bad = {
            nope: { account: PROD, envs: [], retire: [] },
            'a/b': {
                account: 'not-hex',
                envs: [
                    {
                        env: 'prod',
                        worker: 3,
                        zones: 'example.com',
                        d1: 'yes',
                        account: 'x',
                        secret: 'org',
                        wranglr: 'wrangler.toml',
                    },
                    {
                        env: 'prod',
                        worker: 'w',
                        zones: [],
                        fallback: { reason: 'custom-domain' },
                    },
                    { env: 'a', secret: 'repo', secretReason: 'why' },
                    { env: 'b', secret: 'repo' },
                    { env: 'c', secretReason: 'why' },
                ],
                retire: [{ name: 'old' }],
            },
        }
        let msg = ''
        try {
            checkRepos(bad)
        } catch (e) {
            msg = (e as Error).message
        }
        for (const want of [
            '"nope": key is not owner/name',
            '"nope".envs: empty',
            '"a/b".account: not a 32-hex account id',
            '"a/b".envs[0].worker: not a name',
            "\"a/b\".envs[0].secret: 'env' or 'repo'",
            '"a/b".envs[0].wranglr: unknown field',
            '"a/b".envs[3].secret: a second \'repo\' env',
            '"a/b".envs[4].secretReason: only goes with',
            '"a/b".envs[0].zones: not a list of zone names',
            '"a/b".envs[0].d1: removed: no token gets D1 Write',
            '"a/b".envs[0].account: not a 32-hex account id',
            '"a/b".envs[1].env: duplicate "prod"',
            '"a/b".envs[1].fallback: needs reason and since',
            '"a/b".retire[0]: a name or { account, name }',
        ]) {
            expect(msg).toContain(want)
        }
    })

    test('rejects a config that is not an object of repos', () => {
        expect(() => checkRepos(undefined)).toThrow('not an object')
        expect(() => checkRepos([])).toThrow('not an object')
    })
})

describe('wrangler config', () => {
    // Shaped like example_project's real config.
    const single = {
        name: 'example_project',
        routes: [{ pattern: 'example_project.net', custom_domain: true }],
    }
    const multi = {
        name: 'site',
        routes: ['old.example.com/*'],
        env: {
            preview: { name: 'site-preview', workers_dev: true },
            prod: {
                name: 'site-prod',
                routes: [
                    { pattern: 'example.com', custom_domain: true },
                    { pattern: 'www.example.com', custom_domain: true },
                    { pattern: 'dl.example.com', custom_domain: true },
                    { pattern: 'other.biz', custom_domain: true },
                    { pattern: 'api.example.net/*', zone_name: 'example.net' },
                ],
            },
            staging: {},
        },
    }
    const zones = [
        'example.com',
        'other.biz',
        'example_project.net',
        'sub.other.biz',
    ]

    test('routeHost strips scheme, path, port and a leading wildcard', () => {
        expect(routeHost('*.example.com/api/*')).toBe('example.com')
        expect(routeHost('*example.com/*')).toBe('example.com')
        expect(routeHost('https://a.example.com:443/')).toBe('a.example.com')
        expect(routeHost('example.com')).toBe('example.com')
    })

    test('zoneOf picks the longest zone the host is in, never a lookalike', () => {
        expect(zoneOf('www.example.com', zones)).toBe('example.com')
        expect(zoneOf('a.sub.other.biz', zones)).toBe('sub.other.biz')
        expect(zoneOf('notexample.com', zones)).toBeUndefined()
    })

    test('top level when there is no env block named like the env', () => {
        expect(fromWrangler(single, 'prod')).toEqual({
            worker: 'example_project',
            hosts: ['example_project.net'],
            zones: [],
        })
    })

    test("an env block's name and routes, and a route's zone_name as is", () => {
        const t = fromWrangler(multi, 'prod')
        expect(t.worker).toBe('site-prod')
        expect(t.hosts).toEqual([
            'example.com',
            'www.example.com',
            'dl.example.com',
            'other.biz',
        ])
        expect(t.zones).toEqual(['example.net'])
    })

    test("like wrangler: no name is <name>-<env>, no routes inherits the top level's", () => {
        expect(fromWrangler(multi, 'staging')).toEqual({
            worker: 'site-staging',
            hosts: ['old.example.com'],
            zones: [],
            block: 'staging',
        })
    })

    test('wranglerEnv picks a block, and a missing one fails', () => {
        expect(fromWrangler(multi, 'live', 'prod').worker).toBe('site-prod')
        expect(fromWrangler(multi, 'live', 'prod').block).toBe('prod')
        expect(() => fromWrangler(multi, 'prod', 'nope')).toThrow('env.nope')
    })

    test("account_id comes from the env block, else the top level's", () => {
        const a = 'a'.repeat(32)
        const b = 'b'.repeat(32)
        const cfg = {
            name: 's',
            account_id: a,
            env: { preview: {}, other: { account_id: b } },
        }
        expect(fromWrangler(cfg, 'preview').account).toBe(a)
        expect(fromWrangler(cfg, 'other').account).toBe(b)
        expect(fromWrangler(single, 'prod').account).toBeUndefined()
    })

    test('resolveTarget maps routes to deduplicated account zones', () => {
        expect(resolveTarget({ env: 'prod' }, multi, zones)).toEqual({
            worker: 'site-prod',
            zones: ['example.com', 'example.net', 'other.biz'],
        })
    })

    test('a route outside every account zone fails instead of being dropped', () => {
        expect(() =>
            resolveTarget({ env: 'prod' }, single, ['example.com']),
        ).toThrow('example_project.net')
    })

    test("the env's own worker and zones win; zones: [] grants none", () => {
        expect(
            resolveTarget({ env: 'preview', zones: [] }, single, zones),
        ).toEqual({ worker: 'example_project', zones: [] })
        expect(
            resolveTarget(
                { env: 'x', worker: 'w', zones: ['a.org'] },
                undefined,
                [],
            ),
        ).toEqual({ worker: 'w', zones: ['a.org'] })
    })

    test('no zones at all points at Zone Read, not a missing zone', () => {
        expect(() => resolveTarget({ env: 'prod' }, single, [])).toThrow(
            'lacks Zone Read',
        )
        expect(() =>
            resolveTarget({ env: 'prod' }, single, ['example.com']),
        ).toThrow('Zone Read does not include it')
    })
})

describe('unpinned D1 bindings', () => {
    // Shaped like an Emdash site's: prod resolves its database by name,
    // the preview block pins its own, its previews do not.
    const config = {
        name: 'site',
        d1_databases: [{ binding: 'DB', database_name: 'site' }],
        env: {
            preview: {
                name: 'site-preview',
                d1_databases: [
                    { binding: 'DB', database_name: 'p', database_id: 'pid' },
                ],
                previews: {
                    d1_databases: [{ binding: 'DB', database_name: 'p' }],
                },
            },
        },
    }

    test('finds bindings with no database_id, by block, previews included', () => {
        expect(unpinnedD1(config, 'prod')).toEqual([
            { binding: 'DB', name: 'site', path: ['d1_databases', 0] },
        ])
        expect(unpinnedD1(config, 'preview')).toEqual([
            {
                binding: 'DB',
                name: 'p',
                path: ['env', 'preview', 'previews', 'd1_databases', 0],
            },
        ])
        // Bindings do not inherit: an env block without its own has none.
        expect(
            unpinnedD1({ ...config, env: { staging: {} } }, 'staging'),
        ).toEqual([])
        expect(unpinnedD1({ name: 'x' }, 'prod')).toEqual([])
    })

    test('says what to pin, and why the deploy would fail', () => {
        const [u] = unpinnedD1(config, 'prod')
        const bare = unpinnedD1Message(
            { env: 'prod' },
            'wrangler.jsonc',
            u,
            'id1',
        )
        expect(bare).toContain('Authentication error 10000')
        expect(bare).toContain('Pin "database_id": "id1"')
        expect(unpinnedD1Message({ env: 'prod' }, 'w', u, undefined)).toContain(
            'cf d1 create --name site',
        )
        expect(
            unpinnedD1Message({ env: 'prod' }, 'w', u, new Error('403')),
        ).toContain('the D1 list failed (403)')
        expect(
            unpinnedD1Message(
                { env: 'prod' },
                'w',
                { binding: 'DB', path: [] },
                undefined,
            ),
        ).toContain('or database_name')
    })

    test('patchWranglerConfig writes the id and keeps comments and indent', () => {
        const text = `{
    // the prod database
    "d1_databases": [
        {
            "binding": "DB",
            "database_name": "site"
        }
    ]
}
`
        const out = patchWranglerConfig(text, [
            { path: ['d1_databases', 0, 'database_id'], value: 'abc' },
        ])
        expect(out).toContain('// the prod database')
        expect(out).toContain(
            '"database_name": "site",\n            "database_id": "abc"\n',
        )
    })
})

describe('error messages', () => {
    const a = 'a'.repeat(32)

    test('an empty scripts list blames the permission before the Worker', () => {
        const m = missingWorkerMessage('site-preview', a, 0, 'preview')
        expect(m).toContain('lists no Workers')
        expect(m).toContain('Workers Metadata Read-Only')
        expect(m).toContain('wrangler deploy --env preview')
    })

    test('a Worker missing from a non-empty list names the deploy command', () => {
        const m = missingWorkerMessage('site-preview', a, 3, 'preview')
        expect(m).toContain('may not include it')
        expect(m).toContain('wrangler deploy --env preview')
        expect(m).toContain(`account_id ${a}`)
        expect(m).toContain('only Previews')
        expect(missingWorkerMessage('site', a, 3)).toContain(
            '(wrangler deploy, with',
        )
    })

    test('an unknown wrangler env guesses no deploy command', () => {
        const m = missingWorkerMessage('site-preview', a, 3, null)
        expect(m).not.toContain('(wrangler deploy,')
        expect(m).toContain('not the top-level one')
    })

    test('a missing zone hints at Zone Read either way', () => {
        expect(missingZoneMessage('x.com', a, [])).toContain('lacks Zone Read')
        expect(missingZoneMessage('x.com', a, ['y.com'])).toContain(
            'does not include it',
        )
    })
})

describe('wranglerWarnings', () => {
    const a = 'a'.repeat(32)
    const b = 'b'.repeat(32)
    const used = { worker: 'site', hosts: ['example.com'], zones: [] }
    const base = { env: 'preview', account: a, file: 'wrangler.jsonc', used }

    test('quiet when the account matches and there is no local copy', () => {
        expect(wranglerWarnings(base)).toEqual([])
        expect(
            wranglerWarnings({ ...base, used: { ...used, account: a } }),
        ).toEqual([])
    })

    test("an account_id other than the env's account", () => {
        const [w] = wranglerWarnings({
            ...base,
            used: { ...used, account: b },
        })
        expect(w).toContain(`account_id ${b}, not the env's account ${a}`)
    })

    test('a local copy that resolves to another Worker', () => {
        const [w] = wranglerWarnings({
            ...base,
            local: { ...used, worker: 'site-preview', block: 'preview' },
        })
        expect(w).toContain('Worker site-preview')
        expect(w).toContain('which the plan uses')
        expect(
            wranglerWarnings({ ...base, local: { ...used, block: 'x' } }),
        ).toEqual([])
    })

    test('a local copy that does not resolve', () => {
        const [w] = wranglerWarnings({
            ...base,
            local: new Error('wrangler config has no name'),
        })
        expect(w).toContain('does not resolve (wrangler config has no name)')
    })
})

describe('tryChildEnv', () => {
    test('drops both admin variables and sets the throwaway token', () => {
        const acct = '0123456789abcdef0123456789abcdef'
        expect(
            tryChildEnv(
                {
                    CF_TOKEN_ADMIN_Q: 's',
                    CF_TOKEN_ADMIN: 't',
                    GH_TOKEN: 'g',
                    GITHUB_TOKEN: 'h',
                    A: '1',
                },
                'CF_TOKEN_ADMIN_Q',
                'tok',
                acct,
            ),
        ).toEqual({
            GH_TOKEN: 'g',
            GITHUB_TOKEN: 'h',
            A: '1',
            CLOUDFLARE_API_TOKEN: 'tok',
            CLOUDFLARE_ACCOUNT_ID: acct,
        })
    })

    test('drops every credential wrangler or cf could use instead', () => {
        // Wrangler prefers a global API key and email to the token.
        expect(
            tryChildEnv(
                {
                    CLOUDFLARE_API_KEY: 'key',
                    CLOUDFLARE_EMAIL: 'me@example.com',
                    CF_API_KEY: 'key',
                    CF_EMAIL: 'me@example.com',
                    CF_API_TOKEN: 'wider',
                    CLOUDFLARE_API_TOKEN: 'wider',
                    CLOUDFLARE_AUTH_PROFILE: 'wider',
                    CLOUDFLARE_ACCOUNT_ID: 'other',
                },
                'CF_TOKEN_ADMIN',
                'tok',
                'acct',
            ),
        ).toEqual({
            CLOUDFLARE_API_TOKEN: 'tok',
            CLOUDFLARE_ACCOUNT_ID: 'acct',
        })
    })
})

// ---- three tiers ------------------------------------------------------------
// Pre-push (no Cloudflare credential), deploy preflight (the job's own token),
// scheduled reconciliation (a read-only token, in CI only).

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const readRepo = (p: string) => fs.readFileSync(path.join(repoRoot, p), 'utf8')
const tmp = (prefix: string) =>
    fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
function script(file: string, body: string) {
    fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}`)
    fs.chmodSync(file, 0o755)
}

const ACCT = 'c6a445a43a801403a8e33968be40c19c'
const REPO = 'taraxvoid/example'
const cfgFor = (envs: Array<Record<string, unknown>>): any => ({
    kind: 'site',
    cloudflare: { account: ACCT, envs },
})
function ctxFor(cfg: any, env: Record<string, string | undefined>): any {
    return {
        verb: 'check',
        file: path.join(repoRoot, 'voidflow.config.ts'),
        cfg,
        repo: REPO,
        env,
        prune: false,
        rotate: false,
        noColor: true,
        localWrangler: [],
        bare: false,
        applyHint: 'run `voidflow apply tokens`',
    }
}

/**
 * Run `fn` with a fake `gh` first on PATH (answering from `answers`, keyed by
 * its first two args, and failing like a missing resource otherwise), fetch
 * recording every Cloudflare call and answering from `cf`, and console output
 * captured.
 */
async function withFakes(
    answers: Record<string, string>,
    cf: (method: string, url: string) => unknown,
    fn: () => Promise<number>,
) {
    const dir = tmp('voidflow-gh-')
    const cases = Object.entries(answers)
        .map(([k, v]) => `  "${k}") cat <<'OUT'\n${v}\nOUT\n    ;;`)
        .join('\n')
    script(
        path.join(dir, 'gh'),
        `echo "$*" >> "${dir}/calls"\ncase "$1 $2" in\n${cases}\n  *) echo "HTTP 403: Resource not accessible by integration" >&2; exit 1 ;;\nesac\n`,
    )
    const calls: Array<{ method: string; url: string }> = []
    const oldFetch = globalThis.fetch
    const oldPath = process.env.PATH
    const oldLog = console.log
    const oldErr = console.error
    const lines: string[] = []
    process.env.PATH = `${dir}:${oldPath}`
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        calls.push({ method, url: String(url) })
        const result = cf(method, String(url))
        return new Response(
            JSON.stringify({ success: true, errors: [], result }),
        )
    }) as unknown as typeof fetch
    console.log = (...a: unknown[]) => lines.push(a.join(' '))
    console.error = (...a: unknown[]) => lines.push(a.join(' '))
    try {
        const code = await fn()
        const callsFile = path.join(dir, 'calls')
        const ghCalls = fs.existsSync(callsFile)
            ? fs.readFileSync(callsFile, 'utf8')
            : ''
        return { code, calls, out: lines.join('\n'), ghCalls }
    } finally {
        globalThis.fetch = oldFetch
        process.env.PATH = oldPath
        console.log = oldLog
        console.error = oldErr
    }
}

const noCloudflare = () => {
    throw new Error('no Cloudflare call expected')
}

describe('tier 1: pre-push, no Cloudflare credential', () => {
    const hooks: any = Bun.YAML.parse(readRepo('lefthook/base.yml'))
    const hook = hooks['pre-push'].commands['cf-tokens']

    test('runs check tokens --recorded with the Cloudflare tokens unset', () => {
        expect(hook.run).toContain('check tokens --recorded')
        for (const v of [
            'CF_TOKEN_ADMIN',
            READ_TOKEN_VAR,
            'CLOUDFLARE_API_TOKEN',
        ])
            expect(hook.run).toContain(`-u ${v}`)
        expect(hook.run).not.toContain('api.cloudflare.com')
    })

    test('is advisory: a check that finds work still exits 0', () => {
        const dir = tmp('voidflow-cf-hook-')
        Bun.spawnSync(['git', 'init', '-q', dir])
        fs.writeFileSync(
            path.join(dir, 'voidflow.config.ts'),
            "export default { kind: 'site', cloudflare: { account: 'x', adminTokenEnv: 'CF_TOKEN_ADMIN_Q', envs: [] } }\n",
        )
        fs.mkdirSync(path.join(dir, 'node_modules/.bin'), { recursive: true })
        script(
            path.join(dir, 'node_modules/.bin/voidflow'),
            'echo "args: $* admin=${CF_TOKEN_ADMIN:-unset} custom=${CF_TOKEN_ADMIN_Q:-unset}"\nexit 1\n',
        )
        const bin = path.join(dir, 'fakebin')
        fs.mkdirSync(bin)
        script(path.join(bin, 'gh'), 'exit 0\n')
        const proc = Bun.spawnSync(['bash', '-c', hook.run], {
            cwd: dir,
            env: {
                PATH: `${bin}:${process.env.PATH}`,
                HOME: dir,
                CF_TOKEN_ADMIN: 'must-not-reach-the-check',
                CF_TOKEN_ADMIN_Q: 'nor-this-one',
            },
        })
        const out = proc.stdout.toString()
        expect(proc.exitCode).toBe(0)
        expect(out).toContain('args: check tokens --recorded --no-color')
        expect(out).toContain('admin=unset custom=unset')
        expect(out).toContain('not blocking the push')
    })

    test('a secret written after the recorded token was minted means a stale record', () => {
        const expires = expiresOn(now)
        expect(secretStatus(expires, now.toISOString())).toBe('ok')
        expect(secretStatus(expires, undefined)).toBe('missing')
        expect(secretStatus(undefined, now.toISOString())).toBe('ok')
        const later = new Date(now.getTime() + 3 * 86_400_000).toISOString()
        expect(secretStatus(expires, later)).toBe('newer')
    })

    test('--recorded reads the record and secrets through gh and never calls Cloudflare', async () => {
        const fresh = new Date()
        const r = await withFakes(
            {
                // A record from an older apply, a secret written today.
                'variable get': JSON.stringify({ prod: expiresOn(now) }),
                'secret list': `CLOUDFLARE_API_TOKEN ${fresh.toISOString()}`,
            },
            noCloudflare,
            () =>
                tokens(
                    // Even with the admin token set, --recorded uses none.
                    ctxFor(cfgFor([{ env: 'prod' }]), {
                        CF_TOKEN_ADMIN: 'admin',
                    }),
                    { kind: 'expiry' },
                ),
        )
        expect(r.calls).toEqual([])
        expect(r.ghCalls).toContain(`variable get ${EXPIRY_VAR} -R ${REPO}`)
        expect(r.ghCalls).toContain(`secret list --env prod -R ${REPO}`)
        expect(r.out).toContain('the CLOUDFLARE_API_TOKEN secret changed after')
        expect(r.code).toBe(1)
    })
})

describe('tier 2: deploy preflight, the job token only', () => {
    const preflight = path.join(
        repoRoot,
        'actions/cloudflare-deploy/token-preflight.sh',
    )
    const future = '2099-01-01T00:00:00Z'
    const verify = (status: string, expires = future) =>
        JSON.stringify({
            success: true,
            errors: [],
            result: { id: 'abc', status, expires_on: expires },
        })
    const ok = JSON.stringify({ success: true, errors: [], result: {} })
    const denied = JSON.stringify({
        success: false,
        errors: [{ code: 10000, message: 'Authentication error' }],
    })

    function run(env: Record<string, string>) {
        const dir = tmp('voidflow-preflight-')
        const bin = path.join(dir, 'bin')
        fs.mkdirSync(bin)
        fs.writeFileSync(path.join(dir, 'verify.json'), env.VERIFY ?? '')
        fs.writeFileSync(path.join(dir, 'probe.json'), env.PROBE ?? ok)
        // Answers by path, and logs each call's arguments and URL.
        script(
            path.join(bin, 'curl'),
            `printf '%s\\n' "$*" >> "${dir}/args"
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w|-H|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  */tokens/verify) cp "${dir}/verify.json" "$out" ;;
  *) cp "${dir}/probe.json" "$out" ;;
esac
echo "$url" >> "${dir}/urls"
printf 200
`,
        )
        const proc = Bun.spawnSync(['bash', preflight], {
            env: {
                PATH: `${bin}:${process.env.PATH}`,
                RUNNER_TEMP: dir,
                CLOUDFLARE_API_TOKEN: 'cfat_secret-value',
                CLOUDFLARE_ACCOUNT_ID: ACCT,
                ...env,
            },
        })
        const read = (f: string) =>
            fs.existsSync(path.join(dir, f))
                ? fs.readFileSync(path.join(dir, f), 'utf8')
                : ''
        return {
            code: proc.exitCode,
            out: proc.stdout.toString() + proc.stderr.toString(),
            urls: read('urls').trim().split('\n').filter(Boolean),
            args: read('args'),
        }
    }

    test('an active token passes, verified under its account, then probed', () => {
        const r = run({ VERIFY: verify('active'), WORKER: 'site' })
        expect(r.code).toBe(0)
        expect(r.urls).toEqual([
            `https://api.cloudflare.com/client/v4/accounts/${ACCT}/tokens/verify`,
            `https://api.cloudflare.com/client/v4/accounts/${ACCT}/workers/scripts/site/settings`,
        ])
        // The token reaches curl through a header file, not its arguments.
        expect(r.args).not.toContain('secret-value')
    })

    for (const status of ['expired', 'disabled']) {
        test(`a ${status} token fails before the deploy`, () => {
            const r = run({ VERIFY: verify(status) })
            expect(r.code).toBe(1)
            expect(r.out).toContain(`token is ${status}`)
            expect(r.urls).toHaveLength(1)
        })
    }

    test('a token Cloudflare rejects fails', () => {
        const r = run({ VERIFY: denied })
        expect(r.code).toBe(1)
        expect(r.out).toContain('does not accept this token')
    })

    test('an active token scoped to another Worker fails the probe', () => {
        const r = run({
            VERIFY: verify('active'),
            PROBE: denied,
            WORKER: 'site',
        })
        expect(r.code).toBe(1)
        expect(r.out).toContain('cannot read Worker site')
    })

    test('warns inside the rotation window', () => {
        const soon = `${new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 19)}Z`
        const r = run({ VERIFY: verify('active', soon) })
        expect(r.code).toBe(0)
        expect(r.out).toContain('::warning')
        expect(r.out).toMatch(/expires in [45]d/)
    })

    test('a worker without an account id fails closed, before any call', () => {
        const r = run({
            VERIFY: verify('active'),
            CLOUDFLARE_ACCOUNT_ID: '',
            WORKER: 'site',
        })
        expect(r.code).toBe(1)
        expect(r.out).toContain('needs the account id')
        expect(r.urls).toEqual([])
    })

    test('a user-owned cfut_ token without an account verifies as a user token', () => {
        const r = run({
            VERIFY: verify('active'),
            CLOUDFLARE_ACCOUNT_ID: '',
            CLOUDFLARE_API_TOKEN: 'cfut_x',
        })
        expect(r.code).toBe(0)
        expect(r.urls).toEqual([
            'https://api.cloudflare.com/client/v4/user/tokens/verify',
        ])
    })

    test('both actions run it before anything uses the token', () => {
        for (const [file, first, run] of [
            [
                'actions/cloudflare-deploy/action.yml',
                'Deploy',
                '"$GITHUB_ACTION_PATH/token-preflight.sh"',
            ],
            [
                'actions/cloudflare-preview/action.yml',
                'Preview',
                '"$GITHUB_ACTION_PATH/../cloudflare-deploy/token-preflight.sh"',
            ],
        ]) {
            const action: any = Bun.YAML.parse(readRepo(file))
            const steps: any[] = action.runs.steps
            const names = steps.map((s) => s.name)
            const pre = names.indexOf('Verify Cloudflare token')
            expect(pre).toBeGreaterThanOrEqual(0)
            expect(pre).toBeLessThan(names.indexOf(first))
            expect(steps[pre].run).toBe(run)
            expect(steps[pre].env.CLOUDFLARE_API_TOKEN).toBe(
                '${{ inputs.cloudflare-api-token }}',
            )
        }
    })
})

describe('tier 3: scheduled reconciliation, read-only token in CI', () => {
    test('the admin token only outside CI, the read-only one only in CI', () => {
        const admin = { CF_TOKEN_ADMIN: 'a' }
        const read = { [READ_TOKEN_VAR]: 'r' }
        const ci = { GITHUB_ACTIONS: 'true' }
        expect(adminCredential('CF_TOKEN_ADMIN', admin, 'apply')).toEqual({
            var: 'CF_TOKEN_ADMIN',
            value: 'a',
            readOnly: false,
        })
        expect(
            adminCredential('CF_TOKEN_ADMIN', { ...admin, ...ci }, 'check'),
        ).toHaveProperty('error')
        expect(adminCredential('CF_TOKEN_ADMIN', read, 'check')).toHaveProperty(
            'error',
        )
        expect(
            adminCredential('CF_TOKEN_ADMIN', { ...read, ...ci }, 'check'),
        ).toEqual({ var: READ_TOKEN_VAR, value: 'r', readOnly: true })
        expect(
            adminCredential('CF_TOKEN_ADMIN', { ...read, ...ci }, 'apply'),
        ).toHaveProperty('error')
        expect(adminCredential('CF_TOKEN_ADMIN', ci, 'check')).toBeUndefined()
        // Any non-empty CI marker but false or 0 counts.
        expect(
            adminCredential('CF_TOKEN_ADMIN', { ...admin, CI: '1' }, 'check'),
        ).toHaveProperty('error')
        expect(
            adminCredential(
                'CF_TOKEN_ADMIN',
                { ...admin, CI: 'false' },
                'check',
            ),
        ).toHaveProperty('readOnly', false)
    })

    test('a record that disagrees with the live expiry is drift', () => {
        expect(
            expiryDrift(
                {
                    prod: '2027-01-13T23:59:59Z',
                    preview: '2027-01-01T00:00:00Z',
                },
                new Map([
                    ['prod', '2027-01-13T23:59:59.000Z'],
                    ['preview', '2027-02-01T00:00:00Z'],
                    ['new', '2027-03-01T00:00:00Z'],
                ]),
            ),
        ).toEqual([
            {
                env: 'preview',
                recorded: '2027-01-01T00:00:00Z',
                live: '2027-02-01T00:00:00Z',
            },
            { env: 'new', recorded: undefined, live: '2027-03-01T00:00:00Z' },
        ])
    })

    test('check reconciles the passed record with live expires_on, with GETs only', async () => {
        const cfg = cfgFor([
            { env: 'prod', worker: 'site', zones: ['example.net'] },
        ])
        const entry = toTokenRepos(cfg, REPO)[REPO]
        const want = policies(
            entry,
            entry.envs[0],
            { scriptTag: 'tag123', zoneIds: { 'example.net': 'zone456' } },
            ['example.net'],
        )
        const live = expiresOn(new Date())
        const cf = (_m: string, url: string) => {
            const p = new URL(url).pathname
            if (p.endsWith(`/accounts/${ACCT}/tokens`))
                return [{ id: 't1', name: tokenName(REPO, 'prod') }]
            if (p.endsWith(`/accounts/${ACCT}/tokens/t1`))
                return {
                    id: 't1',
                    name: tokenName(REPO, 'prod'),
                    policies: want,
                    expires_on: live,
                }
            if (p.endsWith('/zones'))
                return [{ id: 'zone456', name: 'example.net' }]
            if (p.endsWith('/workers/scripts'))
                return [{ id: 'site', tag: 'tag123' }]
            throw new Error(`unexpected ${url}`)
        }
        const r = await withFakes(
            // GITHUB_TOKEN cannot list secrets: every gh call gets a 403.
            {},
            cf,
            () =>
                tokens(
                    ctxFor(cfg, {
                        GITHUB_ACTIONS: 'true',
                        [READ_TOKEN_VAR]: 'read-only',
                        [EXPIRY_VAR]: JSON.stringify({
                            prod: '2026-01-01T23:59:59Z',
                        }),
                        CLOUDFLARE_ACCOUNT_ID: ACCT,
                    }),
                ),
        )
        expect(r.out).toContain(
            `${EXPIRY_VAR} records 2026-01-01T23:59:59Z, the live token expires ${live}`,
        )
        expect(r.calls.length).toBeGreaterThan(0)
        expect(r.calls.every((c) => c.method === 'GET')).toBe(true)
        expect(r.ghCalls).not.toContain('variable get')
        expect(r.code).toBe(1)
    })

    /** One prod env whose token is in sync, its wrangler config unpinned. */
    async function runUnpinned(
        env: Record<string, unknown>,
        ctx: (cfg: any, live: string) => any,
        gh: Record<string, string> = {},
        liveBindings: unknown[] = [],
    ) {
        const cfg = cfgFor([{ env: 'prod', zones: [], ...env }])
        const entry = toTokenRepos(cfg, REPO)[REPO]
        const want = policies(entry, entry.envs[0], {
            scriptTag: 'tag123',
            zoneIds: {},
        })
        const live = expiresOn(new Date())
        const cf = (_m: string, url: string) => {
            const p = new URL(url).pathname
            if (p.endsWith(`/accounts/${ACCT}/tokens`))
                return [{ id: 't1', name: tokenName(REPO, 'prod') }]
            if (p.endsWith(`/accounts/${ACCT}/tokens/t1`))
                return {
                    id: 't1',
                    name: tokenName(REPO, 'prod'),
                    policies: want,
                    expires_on: live,
                }
            if (p.endsWith('/zones')) return []
            if (p.endsWith('/workers/scripts'))
                return [{ id: 'site', tag: 'tag123' }]
            if (p.endsWith('/workers/scripts/site/settings'))
                return { bindings: liveBindings }
            if (p.endsWith('/d1/database'))
                return [{ uuid: 'db-uuid', name: 'site' }]
            throw new Error(`unexpected ${url}`)
        }
        return withFakes(
            {
                [`api repos/${REPO}/contents/wrangler.jsonc`]: JSON.stringify({
                    name: 'site',
                    d1_databases: [{ binding: 'DB', database_name: 'site' }],
                }),
                ...gh,
            },
            cf,
            () => tokens(ctx(cfg, live)),
        )
    }
    const ciCheck = (cfg: any, live: string) =>
        ctxFor(cfg, {
            GITHUB_ACTIONS: 'true',
            [READ_TOKEN_VAR]: 'read-only',
            [EXPIRY_VAR]: JSON.stringify({ prod: live }),
            CLOUDFLARE_ACCOUNT_ID: ACCT,
        })

    test('an unpinned D1 binding is drift, with the id to pin', async () => {
        const r = await runUnpinned({}, ciCheck)
        expect(r.out).toContain('binds D1 DB (site) with no database_id')
        expect(r.out).toContain('Pin "database_id": "db-uuid"')
        expect(r.out).toContain('1 change(s) pending')
        expect(r.calls.every((c) => c.method === 'GET')).toBe(true)
        expect(r.code).toBe(1)
    })

    const kvConfig = (config: object) => ({
        [`api repos/${REPO}/contents/wrangler.jsonc`]: JSON.stringify({
            name: 'site',
            ...config,
        }),
    })

    test('an unpinned KV binding is drift', async () => {
        const r = await runUnpinned(
            {},
            ciCheck,
            kvConfig({ kv_namespaces: [{ binding: 'CACHE' }] }),
        )
        expect(r.out).toContain('! prod: wrangler.jsonc binds KV CACHE')
        expect(r.out).toContain('1 change(s) pending')
        expect(r.code).toBe(1)
    })

    test('one the live Worker binds is only a note, except in previews', async () => {
        const live = [
            { type: 'kv_namespace', name: 'CACHE', namespace_id: 'ns1' },
        ]
        const kv = { kv_namespaces: [{ binding: 'CACHE' }] }
        const r = await runUnpinned({}, ciCheck, kvConfig(kv), live)
        expect(r.out).toContain('Pin "id": "ns1"')
        expect(r.code).toBe(0)
        const p = await runUnpinned(
            {},
            ciCheck,
            kvConfig({ previews: kv }),
            live,
        )
        expect(p.out).toContain('CACHE (previews) with no id')
        expect(p.code).toBe(1)
    })

    test('apply writes the id into the checkout, matched by binding', async () => {
        const dir = tmp('voidflow-d1-pin-')
        const file = path.join(dir, 'wrangler.jsonc')
        // The checkout lists another binding first, so its index differs.
        fs.writeFileSync(
            file,
            `{
    "name": "site",
    // keep me
    "d1_databases": [
        { "binding": "OTHER", "database_name": "o", "database_id": "oid" },
        { "binding": "DB", "database_name": "site" }
    ]
}
`,
        )
        const r = await runUnpinned(
            {},
            (cfg) => ({
                ...ctxFor(cfg, { CF_TOKEN_ADMIN: 'admin' }),
                verb: 'apply',
                file: path.join(dir, 'voidflow.config.ts'),
            }),
            {
                'secret list': `CLOUDFLARE_API_TOKEN ${new Date().toISOString()}`,
                'variable get': '',
                'variable set': '',
            },
        )
        expect(r.out).toContain('wrote 1 database_id(s) to wrangler.jsonc')
        const text = fs.readFileSync(file, 'utf8')
        expect(text).toContain('// keep me')
        const parsed = Bun.JSONC.parse(text) as any
        expect(parsed.d1_databases[1].database_id).toBe('db-uuid')
        expect(parsed.d1_databases[0].database_id).toBe('oid')
        expect(r.calls.every((c) => c.method === 'GET')).toBe(true)
    })

    const applyIn = (dir: string) => (cfg: any) => ({
        ...ctxFor(cfg, { CF_TOKEN_ADMIN: 'admin' }),
        verb: 'apply',
        file: path.join(dir, 'voidflow.config.ts'),
    })
    const applyGh = {
        'secret list': `CLOUDFLARE_API_TOKEN ${new Date().toISOString()}`,
        'variable get': '',
        'variable set': '',
    }

    test('apply writes live KV ids and adds an undeclared SESSION', async () => {
        const live = [
            { type: 'kv_namespace', name: 'CACHE', namespace_id: 'ns1' },
            { type: 'kv_namespace', name: 'SESSION', namespace_id: 'ns2' },
            { type: 'kv_namespace', name: 'OLD', namespace_id: 'ns3' },
        ]
        const kv = [{ binding: 'CACHE' }]
        const source = {
            name: 'site',
            kv_namespaces: kv,
            previews: { kv_namespaces: kv },
        }
        const dir = tmp('voidflow-kv-pin-')
        const file = path.join(dir, 'wrangler.jsonc')
        fs.writeFileSync(
            file,
            `// keep me\n${JSON.stringify(source, null, 4)}\n`,
        )
        const r = await runUnpinned(
            {},
            applyIn(dir),
            { ...applyGh, ...kvConfig(source) },
            live,
        )
        expect(r.out).toContain('wrote 2 KV id(s) to wrangler.jsonc')
        const text = fs.readFileSync(file, 'utf8')
        expect(text).toContain('// keep me')
        // Previews never get the live namespace, and OLD stays undeclared.
        expect(Bun.JSONC.parse(text)).toEqual({
            name: 'site',
            kv_namespaces: [
                { binding: 'CACHE', id: 'ns1' },
                { binding: 'SESSION', id: 'ns2' },
            ],
            previews: { kv_namespaces: kv },
        })
        expect(r.calls.every((c) => c.method === 'GET')).toBe(true)
    })

    test('apply creates the kv_namespaces list for SESSION', async () => {
        const dir = tmp('voidflow-kv-session-')
        const file = path.join(dir, 'wrangler.jsonc')
        fs.writeFileSync(file, '{\n    "name": "site"\n}\n')
        await runUnpinned({}, applyIn(dir), { ...applyGh, ...kvConfig({}) }, [
            { type: 'kv_namespace', name: 'SESSION', namespace_id: 'ns2' },
        ])
        expect(Bun.JSONC.parse(fs.readFileSync(file, 'utf8'))).toEqual({
            name: 'site',
            kv_namespaces: [{ binding: 'SESSION', id: 'ns2' }],
        })
    })

    test('an undeclared live SESSION is a note, not drift', async () => {
        const live = [
            { type: 'kv_namespace', name: 'SESSION', namespace_id: 'ns2' },
        ]
        const r = await runUnpinned({}, ciCheck, kvConfig({}), live)
        expect(r.out).toContain('~ prod: the live Worker binds KV SESSION')
        expect(r.code).toBe(0)
        const pinned = kvConfig({
            kv_namespaces: [{ binding: 'SESSION', id: 'ns2' }],
        })
        const q = await runUnpinned({}, ciCheck, pinned, live)
        expect(q.out).not.toContain('SESSION')
    })

    test('the drift workflow passes the read-only token, and no workflow carries the admin one', () => {
        const drift: any = Bun.YAML.parse(
            readRepo('.github/workflows/voidflow-drift.yml'),
        )
        expect(drift.on.workflow_call.secrets['cf-token-read'].required).toBe(
            false,
        )
        const check = drift.jobs.check.steps.find((s: any) => s.id === 'check')
        expect(check.env[READ_TOKEN_VAR]).toBe('${{ secrets.cf-token-read }}')
        for (const dir of ['.github/workflows', 'templates', 'actions']) {
            const files = fs.readdirSync(path.join(repoRoot, dir), {
                recursive: true,
            }) as string[]
            for (const f of files) {
                if (!/\.ya?ml$/.test(f)) continue
                expect(readRepo(path.join(dir, f))).not.toContain(
                    'CF_TOKEN_ADMIN',
                )
            }
        }
    })
})
