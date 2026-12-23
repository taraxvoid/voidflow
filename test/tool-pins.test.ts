import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'

// The justfile is the source of truth for tool pins. Renovate bumps every copy
// in one grouped PR (renovate.json); this catches a copy it can't see.
const read = (p: string) =>
    readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const justfile = read('justfile')
const pin = (name: string) =>
    justfile.match(new RegExp(`^${name}_version := "([^"]+)"`, 'm'))![1]
const workflows = readdirSync(new URL('../.github/workflows', import.meta.url))
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => [f, read(`.github/workflows/${f}`)] as const)

describe('tool pins match the justfile', () => {
    test('arbitre: every workflow pin is annotated for Renovate and matches', () => {
        const want = pin('arbitre')
        let seen = 0
        for (const [f, text] of workflows) {
            if (!text.includes('arbitre_')) continue
            const pins = [
                ...text.matchAll(
                    /VERSION: (\S+) # renovate: datasource=github-releases depName=jdx\/arbitre/g,
                ),
            ]
            expect(pins.length, f).toBeGreaterThan(0)
            for (const [, v] of pins) expect(v, f).toBe(want)
            expect(text, `${f} hardcodes an arbitre version`).not.toMatch(
                /arbitre_\d/,
            )
            seen += pins.length
        }
        expect(seen).toBeGreaterThanOrEqual(3)
    })

    test('arbitre: mise.toml matches', () => {
        expect(
            (
                (Bun.TOML.parse(read('mise.toml')) as any).tools as Record<
                    string,
                    string
                >
            ).arbitre,
        ).toBe(pin('arbitre'))
    })

    test('zizmor: every pin matches', () => {
        const want = pin('zizmor')
        const all = workflows.flatMap(([f, text]) => [
            ...[...text.matchAll(/zizmor@(\S+)/g)].map(([, v]) => [f, v]),
            ...[
                ...text.matchAll(
                    /version: (\S+) # renovate: .*zizmorcore\/zizmor/g,
                ),
            ].map(([, v]) => [f, v]),
        ])
        expect(all.length).toBeGreaterThanOrEqual(3)
        for (const [f, v] of all) expect(v, f).toBe(want)
    })
})
