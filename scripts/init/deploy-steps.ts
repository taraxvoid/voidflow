/**
 * What init knows about a site's deploy: the deploy job's settings for the
 * ci.yml template, and the `next:` lines it prints while voidflow.config.ts
 * has no cloudflare section. node: APIs only, so the CLI runs under Node as
 * well as Bun.
 */
import {
    bindsD1,
    prodWorker,
    readRootWrangler,
} from '../lib/wrangler-config.ts'

export const DEPLOY_DOCS =
    'https://github.com/taraxvoid/voidflow/blob/main/docs/init.md#deploys'

const HEX = new Set('0123456789abcdef')
const isAccountId = (s: string | undefined): s is string =>
    s !== undefined && s.length === 32 && [...s].every((c) => HEX.has(c))

/** The wrangler command that deploys the prod Worker. */
export const deployCommand = (wrangler: Record<string, unknown> | null) =>
    prodWorker(wrangler)?.viaEnv ? 'deploy --env prod' : 'deploy'

/** The deploy job's settings for the repo at `dir`: the prod Worker's wrangler command. */
export function deployCtx(dir: string): { deployCommand: string } {
    return { deployCommand: deployCommand(readRootWrangler(dir)) }
}

/** Steps for `wrangler`, the repo's root wrangler config (null when none). */
export function deploySteps(
    wrangler: Record<string, unknown> | null,
    repo: string | null = null,
): string[] {
    const prodAccount = prodWorker(wrangler)?.account
    const account = isAccountId(prodAccount) ? prodAccount : '<account id>'
    const key = `voidflow-cf-token-admin:${repo ?? '<owner/name>'}`
    return [
        '  deploys (the deploy job in ci.yml is skipped until these are done):',
        ...(wrangler === null
            ? [
                  '    add a wrangler.jsonc for the Worker (name, routes, bindings)',
              ]
            : []),
        `    deploy the Worker once with your own login if it does not exist yet: bunx wrangler ${deployCommand(wrangler)}`,
        '    add to voidflow.config.ts:',
        `      cloudflare: { account: '${account}', envs: [{ env: 'prod' }] },`,
        ...(bindsD1(wrangler)
            ? [
                  "    pin each D1 binding's database_id in the wrangler config: the token gets no D1 grant, so the Worker migrates through its binding",
              ]
            : []),
        '    store the Cloudflare admin token once (fnox.toml declares it; permissions in the docs below):',
        `      fnox set -k "${key}" CF_TOKEN_ADMIN`,
        '    mint the deploy token; this sets the CLOUDFLARE_API_TOKEN secret (environment prod)',
        '    and the repo CLOUDFLARE_ACCOUNT_ID variable the deploy job reads:',
        '      fnox proxy run -- bun run voidflow plan tokens',
        '      fnox proxy run -- bun run voidflow apply tokens',
        `    (see ${DEPLOY_DOCS})`,
    ]
}
