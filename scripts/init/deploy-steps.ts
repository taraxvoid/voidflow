/**
 * The `next:` lines a site's init prints while its voidflow.config.ts has no
 * cloudflare section: how to get the ci.yml deploy job from skipped to
 * deploying. node: APIs only, so the CLI runs under Node as well as Bun.
 */
import { bindsD1 } from '../lib/wrangler-config.ts'

export const DEPLOY_DOCS =
    'https://github.com/taraxvoid/voidflow/blob/main/docs/init.md#deploys'

const ACCOUNT_ID = /^[0-9a-f]{32}$/

/** Steps for `wrangler`, the repo's root wrangler config (null when none). */
export function deploySteps(
    wrangler: Record<string, unknown> | null,
    repo: string | null = null,
): string[] {
    const account =
        typeof wrangler?.account_id === 'string' &&
        ACCOUNT_ID.test(wrangler.account_id)
            ? wrangler.account_id
            : '<account id>'
    const prod = bindsD1(wrangler)
        ? "{ env: 'prod', d1: true }"
        : "{ env: 'prod' }"
    const key = `voidflow-cf-token-admin:${repo ?? '<owner/name>'}`
    return [
        '  deploys (the deploy job in ci.yml is skipped until these are done):',
        ...(wrangler === null
            ? [
                  '    add a wrangler.jsonc for the Worker (name, routes, bindings)',
              ]
            : []),
        '    deploy the Worker once with your own login if it does not exist yet: bunx wrangler deploy',
        '    add to voidflow.config.ts:',
        `      cloudflare: { account: '${account}', envs: [${prod}] },`,
        '    store the Cloudflare admin token once (fnox.toml declares it; permissions in the docs below):',
        `      fnox set -k "${key}" CF_TOKEN_ADMIN`,
        '    mint the deploy token; this sets the CLOUDFLARE_API_TOKEN secret (environment prod)',
        '    and the CLOUDFLARE_ACCOUNT_ID variable the deploy job reads:',
        '      fnox proxy run -- bun run voidflow plan tokens',
        '      fnox proxy run -- bun run voidflow apply tokens',
        `    (see ${DEPLOY_DOCS})`,
    ]
}
