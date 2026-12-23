/**
 * `voidflow init` renders every template, and `voidflow pins` scans the
 * caller's workflows and lefthook config for voidflow refs.
 */
import type { Bench } from 'tinybench'
import { render } from '../scripts/init/render.ts'
import { lefthookPins, pinDrift, usesPins } from '../scripts/presets/pins.ts'
import { TEMPLATES } from './fixtures.ts'

const CTX = {
    version: '1.16.0',
    sha: 'a'.repeat(40),
    kind: 'site',
    repo: 'acme/site',
    cronMinute: 17,
    owner: '@acme',
    config: { kind: 'site', settings: { enable: ['pvr'] } },
} as const

// What a caller repo holds after init: the rendered templates.
const RENDERED = TEMPLATES.map((t) => ({
    path: t.path,
    text: render(t.text, { ...CTX, config: { ...CTX.config } }),
}))
const YAML = RENDERED.filter((f) => /\.ya?ml$/.test(f.path))
const LEFTHOOK = RENDERED.filter((f) => f.path.endsWith('lefthook.yml'))

export function register(bench: Bench) {
    bench
        .add('init: render every template', () => {
            let size = 0
            for (const t of TEMPLATES)
                size += render(t.text, {
                    ...CTX,
                    config: { ...CTX.config },
                }).length
            return size
        })
        .add('init: find and check voidflow pins', () => {
            let drift = 0
            for (const f of YAML)
                for (const pin of usesPins(f.path, f.text))
                    if (pinDrift(pin, 'v1.17.0')) drift++
            for (const f of LEFTHOOK)
                for (const pin of lefthookPins(f.path, f.text))
                    if (pinDrift(pin, 'v1.17.0')) drift++
            return drift
        })
}
