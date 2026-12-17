#!/usr/bin/env node
// Secrets preflight for actions/cloudflare-deploy (input require-secrets):
// fail before wrangler deploys when the Worker lacks a secret its wrangler
// config lists under secrets.required. Wrangler checks that list only in
// local dev, so without this a Worker can ship without, say, its API key and
// fail at request time.
//
//   1. Read the wrangler config the deploy command (COMMAND, the resolved
//      wrangler subcommand) targets, with the caller's own wrangler
//      (unstable_readConfig) from WORKING_DIRECTORY: the command's --env,
//      --config and --name, and the build-generated redirect at
//      .wrangler/deploy/config.json, the way deploy reads them. That gives the
//      Worker name, secrets.required and account_id.
//   2. GET /accounts/<account>/workers/scripts/<name>/secrets with the job's
//      token (the deploy token can read its own Worker) and compare names.
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (optional: falls back to
// the config's account_id), COMMAND, WORKING_DIRECTORY.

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

const FLAGS = new Map([
    ['--env', 'env'],
    ['-e', 'env'],
    ['--config', 'config'],
    ['-c', 'config'],
    ['--name', 'name'],
])

/**
 * The --env, --config and --name a wrangler command passes (each '' when
 * absent), in the `--flag value` and `--flag=value` forms. Split on
 * whitespace: the action passes the command to wrangler the same way.
 */
export function commandTarget(command) {
    const found = new Map()
    let pending = null
    for (const word of command.trim().split(/\s+/)) {
        if (pending) {
            found.set(pending, word)
            pending = null
            continue
        }
        const eq = word.indexOf('=')
        const key = FLAGS.get(eq === -1 ? word : word.slice(0, eq))
        if (!key) continue
        if (eq === -1) pending = key
        else found.set(key, word.slice(eq + 1))
    }
    return {
        env: found.get('env') ?? '',
        config: found.get('config') ?? '',
        name: found.get('name') ?? '',
    }
}

/** Loads the caller's wrangler from `dir`; null when it is not installed. */
export function loadWrangler(dir) {
    let url
    try {
        const req = createRequire(resolve(dir, 'package.json'))
        url = pathToFileURL(req.resolve('wrangler')).href
    } catch {
        return Promise.resolve(null)
    }
    // eslint-disable-next-line no-unsanitized/method -- node resolved this from the repo's own node_modules
    return import(url).catch(() => null)
}

/**
 * Returns the exit code. `command` is the wrangler subcommand the deploy
 * runs; `readConfig` is wrangler's unstable_readConfig; `log` and `fail`
 * print a line (fail as a workflow error).
 */
export async function preflight({
    command,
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
    const { env, config: configPath, name } = commandTarget(command)
    let config
    try {
        // deploy follows the build-generated .wrangler/deploy/config.json
        // redirect unless --config is given; readConfig does only when asked.
        config = readConfig(
            { env: env || undefined, config: configPath || undefined },
            { useRedirectIfAvailable: true },
        )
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
    const worker = name || config.name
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
    const flag = [
        env && ` --env ${env}`,
        configPath && ` --config ${configPath}`,
        name && ` --name ${name}`,
    ].join('')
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
        command: process.env.COMMAND ?? '',
        readConfig: wrangler.unstable_readConfig,
        token: process.env.CLOUDFLARE_API_TOKEN ?? '',
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
    })
}
