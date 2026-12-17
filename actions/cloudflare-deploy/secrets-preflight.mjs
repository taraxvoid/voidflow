#!/usr/bin/env node
// Secrets preflight for actions/cloudflare-deploy (input require-secrets):
// fail before wrangler deploys when the Worker lacks a secret its wrangler
// config lists under secrets.required. Wrangler checks that list only in
// local dev, so without this a Worker can ship without, say, its API key and
// fail at request time.
//
//   1. Read the wrangler config for ENV_NAME with the caller's own wrangler
//      (unstable_readConfig), from WORKING_DIRECTORY. That resolves the env's
//      Worker name, secrets.required and account_id the way deploy does.
//   2. GET /accounts/<account>/workers/scripts/<name>/secrets with the job's
//      token (the deploy token can read its own Worker) and compare names.
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (optional: falls back to
// the config's account_id), ENV_NAME, WORKING_DIRECTORY.

import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const API = 'https://api.cloudflare.com/client/v4'
const TITLE = 'title=Cloudflare secrets preflight'

/** Names in `required` that are not in `present`, in `required` order. */
export function missingSecrets(required, present) {
    const have = new Set(present)
    return required.filter((name) => !have.has(name))
}

/** Loads the caller's wrangler from `dir`; null when it is not installed. */
export async function loadWrangler(dir) {
    try {
        const req = createRequire(resolve(dir, 'package.json'))
        return await import(pathToFileURL(req.resolve('wrangler')).href)
    } catch {
        return null
    }
}

/**
 * Returns the exit code. `readConfig` is wrangler's unstable_readConfig;
 * `log` and `fail` print a line (fail as a workflow error).
 */
export async function preflight({
    env,
    readConfig,
    token,
    accountId,
    fetchImpl = fetch,
    log = console.log,
    fail = (msg) => console.error(`::error ${TITLE}::${msg}`),
}) {
    if (!token) {
        fail('cloudflare-api-token is empty.')
        return 1
    }
    let config
    try {
        config = readConfig({ env: env || undefined })
    } catch (err) {
        fail(`could not read the wrangler config: ${err?.message ?? err}`)
        return 1
    }
    const required = config.secrets?.required ?? []
    const where = env ? `env.${env}` : 'the top level'
    if (required.length === 0) {
        log(
            `::notice ${TITLE}::require-secrets is on but the wrangler config declares no secrets.required at ${where}; nothing to check.`,
        )
        return 0
    }
    const account = accountId || config.account_id
    if (!account) {
        fail(
            'no account id: pass cloudflare-account-id or set account_id in the wrangler config.',
        )
        return 1
    }
    const worker = config.name
    if (!worker) {
        fail(`the wrangler config gives no Worker name for ${where}.`)
        return 1
    }

    const path = `/accounts/${account}/workers/scripts/${encodeURIComponent(worker)}/secrets`
    let status
    let body
    try {
        const res = await fetchImpl(`${API}${path}`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(20_000),
        })
        status = res.status
        body = await res.json().catch(() => ({}))
    } catch {
        fail('could not reach the Cloudflare API to list the Worker secrets.')
        return 1
    }
    if (status === 404) {
        // First deploy: the Worker does not exist yet, so it has no secrets.
        body = { success: true, result: [] }
    }
    if (!body?.success || !Array.isArray(body.result)) {
        const errors = (body?.errors ?? [])
            .map((e) => `${e.code} ${e.message}`)
            .join('; ')
        fail(
            `could not list the secrets of Worker ${worker} (GET /accounts/<account>/workers/scripts/${worker}/secrets: HTTP ${status}${errors ? `, ${errors}` : ''}).`,
        )
        return 1
    }

    const missing = missingSecrets(
        required,
        body.result.map((s) => s.name),
    )
    const flag = env ? ` --env ${env}` : ''
    for (const name of missing) {
        fail(
            `Worker ${worker} has no secret ${name}, which the wrangler config requires. Set it with: wrangler secret put ${name}${flag}`,
        )
    }
    if (missing.length > 0) return 1
    log(`Worker ${worker} has all ${required.length} required secrets.`)
    return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const dir = resolve(process.env.WORKING_DIRECTORY || '.')
    const wrangler = await loadWrangler(dir)
    if (!wrangler?.unstable_readConfig) {
        console.error(
            `::error ${TITLE}::require-secrets reads the wrangler config with the repo's own wrangler, but none with unstable_readConfig is installed in ${dir}. Install wrangler as a dev dependency before this step.`,
        )
        process.exit(1)
    }
    process.chdir(dir)
    process.exitCode = await preflight({
        env: process.env.ENV_NAME ?? '',
        readConfig: wrangler.unstable_readConfig,
        token: process.env.CLOUDFLARE_API_TOKEN ?? '',
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
    })
}
