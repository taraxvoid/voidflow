import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
    applyEdits,
    modify,
    type ParseError,
    parse as parseJsonc,
    printParseErrorCode,
} from 'jsonc-parser'
import { parse as parseToml } from 'smol-toml'

/**
 * A wrangler config as wrangler reads it: TOML for `.toml` paths, JSONC
 * (comments and trailing commas allowed) otherwise. Plain parsers with no
 * Bun global, so the built bin works under Node. Malformed input throws
 * instead of yielding a partial value (jsonc-parser recovers by default).
 */
export function parseWranglerConfig(path: string, text: string): unknown {
    if (path.endsWith('.toml')) return parseToml(text)
    const errors: ParseError[] = []
    const value = parseJsonc(text, errors, { allowTrailingComma: true })
    if (errors.length > 0) {
        const e = errors[0]
        throw new Error(
            `${path}: ${printParseErrorCode(e.error)} at offset ${e.offset}`,
        )
    }
    return value
}

/** The wrangler config files at a repo's root, in the order wrangler picks them. */
export const WRANGLER_FILES = [
    'wrangler.jsonc',
    'wrangler.json',
    'wrangler.toml',
] as const

/**
 * The first wrangler config at `dir`'s root, parsed; null when there is none,
 * or it does not parse to an object (the token plan reports that later).
 */
export function readRootWrangler(dir: string): Record<string, unknown> | null {
    for (const file of WRANGLER_FILES) {
        const path = join(dir, file)
        if (!existsSync(path)) continue
        try {
            const v = parseWranglerConfig(path, readFileSync(path, 'utf8'))
            return typeof v === 'object' && v !== null && !Array.isArray(v)
                ? (v as Record<string, unknown>)
                : null
        } catch {
            return null
        }
    }
    return null
}

const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The prod Worker in a wrangler config, as the token plan resolves env
 * `prod`: the `env.prod` block when there is one (`viaEnv`, so a deploy
 * needs `--env prod`), else the top level. Bindings do not inherit into an
 * env block, so `config` is the block alone; `account` falls back to the top
 * level, as wrangler's does.
 */
export function prodWorker(wrangler: Record<string, unknown> | null): {
    config: Record<string, unknown>
    viaEnv: boolean
    account: string | undefined
} | null {
    if (wrangler === null) return null
    const env = isObject(wrangler.env) ? wrangler.env.prod : undefined
    const block = isObject(env) ? env : null
    const account = block?.account_id ?? wrangler.account_id
    return {
        config: block ?? wrangler,
        viaEnv: block !== null,
        account: typeof account === 'string' ? account : undefined,
    }
}

/** Whether the prod Worker (see prodWorker) binds a D1 database. */
export function bindsD1(wrangler: Record<string, unknown> | null): boolean {
    const d1 = prodWorker(wrangler)?.config.d1_databases
    return Array.isArray(d1) && d1.length > 0
}

/**
 * `text`, a JSONC wrangler config, with each `value` set at its `path`, as
 * wrangler writes provisioned ids back. A last segment of -1 appends to the
 * list, creating it if needed. Comments and layout stay; the indent follows
 * the file's own.
 */
export function patchWranglerConfig(
    text: string,
    edits: Array<{ path: Array<string | number>; value: unknown }>,
): string {
    const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? '    '
    const options = {
        formattingOptions: {
            insertSpaces: !indent.startsWith('\t'),
            tabSize: indent.startsWith('\t') ? 1 : indent.length,
            eol: text.includes('\r\n') ? '\r\n' : '\n',
        },
    }
    let out = text
    for (const { path, value } of edits)
        out = applyEdits(out, modify(out, path, value, options))
    return out
}
