#!/usr/bin/env node
// Bindings preflight for actions/cloudflare-deploy: fail before wrangler
// deploys when it would have to provision a KV namespace, D1 database or R2
// bucket that the job's token cannot reach. Such a binding has no resource id
// in the config the deploy uses, which can be the build's output rather than
// the repo's own file (Astro's Cloudflare adapter adds a SESSION KV binding
// with no id).
//
// It fails only where the deploy would:
//   1. Read the config the command deploys, with the caller's own wrangler, as
//      secrets-preflight.mjs does. Every binding pinned: done, no API call.
//   2. A binding the live Worker already has is inherited, not provisioned
//      (GET .../workers/scripts/<name>/settings). A D1 binding with a
//      database_name is not: wrangler looks the name up through the D1 API.
//   3. For the rest, list that resource type with the job's token. Only a
//      refusal (401, 403) fails; a token that can list may provision.
//
// Anything it cannot tell (no wrangler, an unreadable config, an API error)
// is left to the deploy itself, with a notice.
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (optional: falls back to
// the config's account_id), COMMAND, WORKING_DIRECTORY.

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { commandTarget, loadWrangler } from './secrets-preflight.mjs'

const API = 'https://api.cloudflare.com/client/v4'
const TITLE = 'title=Cloudflare bindings preflight'

/** What each provisionable binding needs pinned, and where wrangler looks it up. */
const KINDS = [
    {
        field: 'kv_namespaces',
        type: 'kv_namespace',
        label: 'KV',
        id: 'id',
        list: 'storage/kv/namespaces',
    },
    {
        field: 'd1_databases',
        type: 'd1',
        label: 'D1',
        id: 'database_id',
        list: 'd1/database',
    },
    {
        field: 'r2_buckets',
        type: 'r2_bucket',
        label: 'R2',
        id: 'bucket_name',
        list: 'r2/buckets',
    },
]

/** The config's bindings with no resource id, as `{ kind, binding, entry }`. */
export function unpinnedBindings(config) {
    return KINDS.flatMap((kind) =>
        (config[kind.field] ?? [])
            .filter((entry) => !entry[kind.id])
            .map((entry) => ({ kind, binding: entry.binding, entry })),
    )
}

/** Whether the deploy keeps the live Worker's own binding instead of provisioning. */
export function inherits({ kind, binding, entry }, live) {
    if (kind.type === 'd1' && (entry.database_name || entry.jurisdiction))
        return false
    return live.some(
        (b) =>
            b.type === kind.type &&
            b.name === binding &&
            (kind.type !== 'r2_bucket' ||
                (b.jurisdiction ?? '') === (entry.jurisdiction ?? '')),
    )
}

/** Whether a wrangler command uploads the Worker, so provisions its bindings. */
export function provisions(command) {
    const words = command.trim().split(/\s+/)
    if (words.some((w) => /^--(dry-run|dispatch-namespace)(=|$)/.test(w)))
        return false
    return (
        words[0] === 'deploy' ||
        (words[0] === 'versions' && words[1] === 'upload')
    )
}

/** Returns the exit code. Same options as secrets-preflight's `preflight`. */
export async function preflight({
    command,
    readConfig,
    token,
    accountId,
    fetchImpl = fetch,
    log = console.log,
    fail = (msg) => console.error(`::error ${TITLE}::${msg}`),
}) {
    if (!provisions(command)) return 0
    const { env, config: configPath, name } = commandTarget(command)
    const unchecked = (why) => {
        log(`::notice ${TITLE}::bindings not checked: ${why}`)
        return 0
    }
    let config
    try {
        config = readConfig(
            { env: env || undefined, config: configPath || undefined },
            { useRedirectIfAvailable: true },
        )
    } catch (err) {
        return unchecked(
            `could not read the wrangler config (${err?.message ?? err})`,
        )
    }
    // wrangler provisions nothing for an assets-only Worker.
    const unpinned = config.main ? unpinnedBindings(config) : []
    if (unpinned.length === 0) return 0

    const account = accountId || config.account_id
    const worker = name || config.name
    if (!account || !worker)
        return unchecked(
            `no ${account ? 'Worker name' : 'account id'} to look the unpinned ones up with (${unpinned.map((u) => u.binding).join(', ')})`,
        )
    const get = async (path) => {
        const res = await fetchImpl(`${API}/accounts/${account}/${path}`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(20_000),
        })
        return { status: res.status, body: await res.json().catch(() => ({})) }
    }

    try {
        const settings = await get(
            `workers/scripts/${encodeURIComponent(worker)}/settings`,
        )
        // 404: the first deploy, so there is nothing to inherit.
        if (settings.status !== 404 && !settings.body?.success)
            return unchecked(
                `could not read Worker ${worker} (HTTP ${settings.status})`,
            )
        const live = settings.body?.result?.bindings ?? []
        const refused = new Map()
        let failed = false
        for (const u of unpinned) {
            if (inherits(u, live)) continue
            const { kind, binding } = u
            if (!refused.has(kind)) {
                const { status } = await get(kind.list)
                refused.set(kind, status === 401 || status === 403)
            }
            if (!refused.get(kind)) continue
            failed = true
            fail(
                `${kind.label} binding ${binding} of Worker ${worker} has no ${kind.id}, so wrangler would look up or create the resource, and this token has no ${kind.label} access. Create it with your own login and set ${kind.id} on the ${binding} binding in the wrangler config${binding === 'SESSION' && kind.type === 'kv_namespace' ? " (Astro's Cloudflare adapter adds SESSION when the config does not declare it)" : ''}. See https://github.com/taraxvoid/voidflow/blob/main/CONTRIBUTING.md#kv`,
            )
        }
        return failed ? 1 : 0
    } catch {
        return unchecked('could not reach the Cloudflare API')
    }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const dir = resolve(process.env.WORKING_DIRECTORY || '.')
    const wrangler = await loadWrangler(dir)
    if (!wrangler?.unstable_readConfig) {
        console.log(
            `::notice ${TITLE}::bindings not checked: the repo's own wrangler is not installed in ${dir}`,
        )
        process.exit(0)
    }
    process.chdir(dir)
    process.exitCode = await preflight({
        command: process.env.COMMAND ?? '',
        readConfig: wrangler.unstable_readConfig,
        token: process.env.CLOUDFLARE_API_TOKEN ?? '',
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
    })
}
