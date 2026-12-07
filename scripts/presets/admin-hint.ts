/**
 * What to tell someone whose token verb found no Cloudflare credential: the
 * command to run, read from the repo's fnox.toml when it has one, instead of
 * a pointer to docs they have to translate into one.
 */
import { parse } from 'smol-toml'
import { READ_TOKEN_VAR } from '../../config/index.ts'

const FNOX_DOCS =
    'https://github.com/taraxvoid/voidflow/blob/main/docs/config.md#keeping-the-admin-token-out-of-voidflow'
const TIERS_DOCS =
    'https://github.com/taraxvoid/voidflow/blob/main/docs/config.md#token-checks-in-three-tiers'

/** What a fnox.toml says about the admin variable. */
export type FnoxDecl =
    | { kind: 'absent' }
    | { kind: 'invalid' }
    | { kind: 'undeclared' }
    | { kind: 'declared'; key?: string; proxied: boolean }

type Table = Record<string, unknown>
const table = (v: unknown): Table | undefined =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
        ? (v as Table)
        : undefined

/** Reads `adminVar` out of a fnox.toml's text (undefined: no file). */
export function fnoxDecl(text: string | undefined, adminVar: string): FnoxDecl {
    if (text === undefined) return { kind: 'absent' }
    let doc: Table
    try {
        doc = parse(text) as Table
    } catch {
        return { kind: 'invalid' }
    }
    // Own keys only: an adminTokenEnv like `__proto__` must not read the
    // prototype as a declared secret.
    const secrets = new Map(Object.entries(table(doc.secrets) ?? {}))
    const secret = table(secrets.get(adminVar))
    if (!secret) return { kind: 'undeclared' }
    const rules = table(doc.proxy)?.rules
    const proxied =
        Array.isArray(rules) && rules.some((r) => table(r)?.secret === adminVar)
    return {
        kind: 'declared',
        key: typeof secret.value === 'string' ? secret.value : undefined,
        proxied,
    }
}

/** Quotes one argument for a POSIX shell, only when it needs it. */
export function shellQuote(arg: string): string {
    return /^[\w@%+=:,./-]+$/.test(arg)
        ? arg
        : `'${arg.replaceAll("'", `'\\''`)}'`
}

export type MissingAdmin = {
    adminVar: string
    /** The voidflow arguments this run got, verb first (process.argv.slice(2)). */
    args: string[]
    ci: boolean
    fnox: FnoxDecl
}

/**
 * The message for a token verb run with neither the admin token nor the
 * read-only one: commands to run, specific to this repo's fnox.toml.
 */
export function missingAdminMessage(m: MissingAdmin): string {
    const { adminVar, args, ci, fnox } = m
    const verb = args[0]
    const writes = verb === 'apply' || verb === 'try'
    const recorded =
        '`voidflow check tokens --recorded` checks the recorded expiry with no Cloudflare token.'
    if (ci) {
        return writes
            ? `${adminVar} is not set, and it never goes in CI: \`voidflow ${verb} tokens\` runs on a maintainer's machine. See ${TIERS_DOCS}`
            : `${READ_TOKEN_VAR} is not set: in CI, pass a read-only Cloudflare token as ${READ_TOKEN_VAR} (Account API Tokens Read, Workers Scripts Read, Zone Read), or use ${recorded} See ${TIERS_DOCS}`
    }
    const voidflow = ['bun', 'run', 'voidflow', ...args].map(shellQuote)
    const lines = [`${adminVar} is not set.`]
    switch (fnox.kind) {
        case 'declared':
            if (!fnox.proxied) {
                lines.push(
                    `fnox.toml declares ${adminVar} but no [[proxy.rules]] entry injects it, so \`fnox proxy run\` can't supply it. Add the rule from ${FNOX_DOCS}`,
                )
                break
            }
            lines.push(
                "fnox.toml declares it: run the command behind fnox's proxy, which supplies it only on Cloudflare API calls:",
                `  fnox proxy run -- ${voidflow.join(' ')}`,
                'If fnox has no value for it yet, store it once first (hidden input):',
                `  fnox set ${fnox.key ? `-k ${shellQuote(fnox.key)} ` : ''}${adminVar}`,
            )
            break
        case 'undeclared':
            lines.push(
                `fnox.toml has no ${adminVar} secret. Declare it with a proxy rule (${FNOX_DOCS}), or export ${adminVar} from another secret manager.`,
            )
            break
        case 'invalid':
            lines.push(
                `fnox.toml does not parse; \`fnox proxy rules\` shows why. Then run the command behind \`fnox proxy run --\` (${FNOX_DOCS}).`,
            )
            break
        case 'absent':
            lines.push(
                'It is an account-owned Cloudflare token (Account API Tokens Edit, Workers Scripts Read, Zone Read). To keep it out of voidflow behind fnox, write a fnox.toml that declares it, then rerun this for the next step:',
                '  bun run voidflow init --kind site --only fnox --apply',
                `Or export ${adminVar} from another secret manager. See ${FNOX_DOCS}`,
            )
            break
    }
    if (!writes) lines.push(`Or: ${recorded}`)
    return lines.join('\n')
}
