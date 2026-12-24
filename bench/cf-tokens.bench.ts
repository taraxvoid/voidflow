/**
 * `voidflow plan tokens` validates the Cloudflare section, builds each env's
 * token policies and compares them with the tokens the account has.
 */
import type { Bench } from 'tinybench'
import {
    checkRepos,
    expiresOn,
    plan,
    policies,
    type RepoConfig,
    type Token,
    tokenName,
} from '../cloudflare/tokens.ts'

const ACCOUNT = 'c6a445a43a801403a8e33968be40c19c'
const NOW = new Date('2026-06-01T12:00:00Z')

const REPOS: Record<string, RepoConfig> = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [
        `acme/site-${i}`,
        {
            account: ACCOUNT,
            envs: [
                {
                    env: 'prod',
                    worker: `site-${i}`,
                    zones: ['acme.dev', 'acme.io'],
                },
                { env: 'preview', worker: `site-${i}-preview`, zones: [] },
                ...(i % 2
                    ? [
                          {
                              env: 'staging',
                              worker: `site-${i}-staging`,
                              zones: ['acme.dev'],
                              fallback: {
                                  reason: 'custom-domain',
                                  since: '2026-01-10',
                              },
                          },
                      ]
                    : []),
            ],
            retire: [`site-${i}-deploy-token`],
        },
    ]),
)

const IDS = {
    scriptTag: 'f00dfeedf00dfeedf00dfeedf00dfeed',
    zoneIds: {
        'acme.dev': '0123456789abcdef0123456789abcdef',
        'acme.io': 'fedcba9876543210fedcba9876543210',
    },
}

// The account's tokens, policies in the order and shape the API returns.
const HAVE = new Map<string, Token[]>()
for (const [repo, cfg] of Object.entries(REPOS)) {
    for (const env of cfg.envs) {
        const want = policies(cfg, env, IDS, env.zones)
        const name = tokenName(repo, env.env)
        HAVE.set(name, [
            {
                id: `id-${name}`,
                name,
                status: 'active',
                expires_on: expiresOn(new Date('2026-05-01T00:00:00Z')),
                policies: [...want].reverse().map((p, k) => ({
                    ...p,
                    id: `p${k}`,
                    permission_groups: [...p.permission_groups]
                        .reverse()
                        .map((g) => ({ ...g, name: 'Workers' })),
                })),
            },
        ])
    }
}

export function register(bench: Bench) {
    bench.add('cf-tokens: checkRepos + policies + plan', () => {
        let ok = 0
        for (const [repo, cfg] of Object.entries(checkRepos(REPOS))) {
            for (const env of cfg.envs) {
                const name = tokenName(repo, env.env)
                const want = policies(cfg, env, IDS, env.zones)
                for (const a of plan(want, HAVE.get(name) ?? [], NOW, { name }))
                    if (a.kind === 'ok') ok++
            }
        }
        return ok
    })
}
