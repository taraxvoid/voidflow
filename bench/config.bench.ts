/**
 * `voidflow validate` and `voidflow plan rulesets` run in CI on every PR and
 * in the drift workflow: validate the config, build the wanted rulesets and
 * diff them against what GitHub returns.
 */
import type { Bench } from 'tinybench'
import { checkVoidflowConfig, toFleet } from '../config/index.ts'
import { desired, diff, normalise, type Ruleset } from '../rulesets/index.ts'
import REPO_CONFIG from '../voidflow.config.ts'

const SITE_CONFIG = {
    kind: 'site',
    rulesets: {
        tiers: ['main', 'maintenance', 'agent'],
        checks: ['validate / Validate', 'e2e / Playwright', 'lighthouse'],
        bypass: {
            agent: [
                {
                    actor_id: 123456,
                    actor_type: 'Integration',
                    bypass_mode: 'always',
                },
            ],
        },
        environments: { prod: ['main'], preview: ['main', 'maintenance'] },
    },
    cloudflare: {
        account: 'c6a445a43a801403a8e33968be40c19c',
        envs: [{ env: 'prod' }, { env: 'preview', zones: [] }],
    },
    settings: { enable: ['pvr', 'agentic'], 'ai-scan': false },
}

const CONFIGS: Array<[string, unknown]> = [
    ['taraxvoid/voidflow', REPO_CONFIG],
    ['acme/site', SITE_CONFIG],
]

// GitHub returns rulesets with arrays in its own order and extra fields.
const asGitHubReturns = (r: Ruleset): Ruleset =>
    structuredClone({
        ...r,
        bypass_actors: [...r.bypass_actors].reverse(),
        rules: [...r.rules].reverse().map((rule) =>
            rule.type === 'pull_request'
                ? {
                      ...rule,
                      parameters: {
                          ...rule.parameters,
                          dismissal_restriction: {},
                      },
                  }
                : rule,
        ),
    })

// What GitHub has, by repo and ruleset name, as the plan looks it up.
const HAVE = new Map(
    CONFIGS.flatMap(([repo, cfg]) =>
        desired(repo, toFleet(checkVoidflowConfig(cfg), repo)).map(
            ({ ruleset }) =>
                [`${repo} ${ruleset.name}`, asGitHubReturns(ruleset)] as const,
        ),
    ),
)

export function register(bench: Bench) {
    bench
        .add('config: checkVoidflowConfig', () => {
            let n = 0
            for (const [, cfg] of CONFIGS)
                n += Object.keys(checkVoidflowConfig(cfg)).length
            return n
        })
        .add('config: plan rulesets (desired + normalise + diff)', () => {
            let lines = 0
            for (const [repo, cfg] of CONFIGS) {
                const fleet = toFleet(checkVoidflowConfig(cfg), repo)
                for (const { ruleset } of desired(repo, fleet)) {
                    const have = HAVE.get(`${repo} ${ruleset.name}`)
                    lines += diff(
                        have && normalise(have),
                        normalise(ruleset),
                    ).length
                }
            }
            return lines
        })
}
