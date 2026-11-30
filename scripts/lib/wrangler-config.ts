import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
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

/** Whether a wrangler config binds a D1 database at its top level (the prod Worker). */
export function bindsD1(config: Record<string, unknown> | null): boolean {
    const d1 = config?.d1_databases
    return Array.isArray(d1) && d1.length > 0
}
