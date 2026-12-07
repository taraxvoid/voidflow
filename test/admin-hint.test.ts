import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
    fnoxDecl,
    missingAdminMessage,
    shellQuote,
} from '../scripts/presets/admin-hint.ts'

const site = readFileSync('templates/site/fnox.toml', 'utf8').replaceAll(
    '{{repo}}',
    'o/r',
)

describe('fnoxDecl', () => {
    test('reads the key and proxy rule from the site template', () => {
        expect(fnoxDecl(site, 'CF_TOKEN_ADMIN')).toEqual({
            kind: 'declared',
            key: 'voidflow-cf-token-admin:o/r',
            proxied: true,
        })
    })
    test("reads voidflow's own fnox.toml", () => {
        expect(
            fnoxDecl(readFileSync('fnox.toml', 'utf8'), 'CF_TOKEN_ADMIN'),
        ).toMatchObject({ kind: 'declared', proxied: true })
    })
    test('a renamed admin variable is undeclared', () => {
        expect(fnoxDecl(site, 'CF_ADMIN')).toEqual({ kind: 'undeclared' })
        expect(fnoxDecl(site, '__proto__')).toEqual({ kind: 'undeclared' })
    })
    test('a secret without a proxy rule is not proxied', () => {
        const text =
            '[secrets]\nCF_TOKEN_ADMIN = { provider = "p", value = "k" }\n'
        expect(fnoxDecl(text, 'CF_TOKEN_ADMIN')).toEqual({
            kind: 'declared',
            key: 'k',
            proxied: false,
        })
    })
    test('no file and a broken file', () => {
        expect(fnoxDecl(undefined, 'X')).toEqual({ kind: 'absent' })
        expect(fnoxDecl('[secrets\n', 'X')).toEqual({ kind: 'invalid' })
    })
})

describe('shellQuote', () => {
    test('quotes only what needs it', () => {
        expect(shellQuote('tokens')).toBe('tokens')
        expect(shellQuote('--local-wrangler')).toBe('--local-wrangler')
        expect(shellQuote('a b')).toBe("'a b'")
        expect(shellQuote("it's")).toBe("'it'\\''s'")
    })
})

const msg = (
    args: string[],
    fnox = fnoxDecl(site, 'CF_TOKEN_ADMIN'),
    ci = false,
) => missingAdminMessage({ adminVar: 'CF_TOKEN_ADMIN', args, ci, fnox })

describe('missingAdminMessage', () => {
    test('declared in fnox.toml: the exact proxy and store commands', () => {
        const m = msg(['apply', 'tokens', '--rotate'])
        expect(m).toContain(
            '  fnox proxy run -- bun run voidflow apply tokens --rotate',
        )
        expect(m).toContain(
            '  fnox set -k voidflow-cf-token-admin:o/r CF_TOKEN_ADMIN',
        )
        expect(m).not.toContain('--recorded')
        expect(m).not.toContain('CONTRIBUTING')
    })
    test('plan also offers --recorded', () => {
        expect(msg(['plan', 'tokens'])).toContain(
            '`voidflow check tokens --recorded`',
        )
    })
    test('try keeps the command after --, quoted', () => {
        expect(
            msg(['try', 'tokens', 'prod', '--', 'sh', '-c', 'echo hi']),
        ).toContain(
            "fnox proxy run -- bun run voidflow try tokens prod -- sh -c 'echo hi'",
        )
    })
    test('no fnox.toml: the init command that writes one', () => {
        expect(msg(['plan', 'tokens'], { kind: 'absent' })).toContain(
            'bun run voidflow init --kind site --only fnox --apply',
        )
    })
    test('declared without a proxy rule says so', () => {
        expect(
            msg(['plan', 'tokens'], {
                kind: 'declared',
                key: 'k',
                proxied: false,
            }),
        ).toContain('no [[proxy.rules]] entry')
    })
    test('CI: read-only token for checks, never the admin token for apply', () => {
        expect(msg(['check', 'tokens'], { kind: 'absent' }, true)).toContain(
            'VOIDFLOW_CF_TOKEN_READ',
        )
        expect(msg(['apply', 'tokens'], { kind: 'absent' }, true)).toContain(
            'never goes in CI',
        )
    })
})
