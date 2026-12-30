import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkVoidflowConfig } from '../config/index.ts'
import type { SettingsConfig } from '../config/settings.ts'
import { configSource } from '../config/source.ts'
import {
    disableConflicts,
    mergeSettings,
    withSettings,
} from '../scripts/init/config-settings.ts'

describe('configSource', () => {
    test('the minimal file prints as the template always has', () => {
        expect(configSource({ kind: 'node-tool' })).toBe(
            "{ kind: 'node-tool' }",
        )
    })

    test('nested objects go one entry per line; flat values stay inline', () => {
        expect(
            configSource({ kind: 'site', settings: { enable: ['agentic'] } }),
        ).toBe(
            "{\n    kind: 'site',\n    settings: { enable: ['agentic'] },\n}",
        )
    })

    test('a value too wide for 80 columns breaks', () => {
        const checks = Array.from({ length: 6 }, (_, i) => `check number ${i}`)
        const text = configSource({ kind: 'node-tool', rulesets: { checks } })
        expect(text).toContain(
            "        checks: [\n            'check number 0',",
        )
        expect(text.split('\n').every((l) => l.length <= 80)).toBe(true)
    })

    test('quotes keys that are not identifiers and escapes strings', () => {
        expect(configSource({ 'a-b': "it's \\ here" })).toBe(
            "{ 'a-b': 'it\\'s \\\\ here' }",
        )
    })

    test('a full config round-trips through the validator', async () => {
        const cfg = {
            kind: 'site',
            rulesets: {
                checks: ['validate / Validate'],
                bypass: {
                    main: [
                        {
                            actor_id: 13473,
                            actor_type: 'Integration',
                            bypass_mode: 'always',
                        },
                    ],
                },
            },
            cloudflare: {
                account: '0123456789abcdef0123456789abcdef',
                envs: [{ env: 'prod' }, { env: 'preview', zones: [] }],
                retire: ['old-token'],
            },
            settings: { enable: ['agentic'], skip: ['codeql'] },
        }
        const dir = mkdtempSync(join(tmpdir(), 'voidflow-source-'))
        const file = join(dir, 'voidflow.config.ts')
        writeFileSync(file, `export default ${configSource(cfg)}\n`)
        const back = (await import(file)).default
        rmSync(dir, { recursive: true, force: true })
        expect(back).toEqual(cfg)
        expect(checkVoidflowConfig(back)).toEqual(cfg as never)
    })
})

describe('mergeSettings', () => {
    test('nothing in, nothing to record', () => {
        expect(mergeSettings(undefined, [], ['ci'])).toEqual({ added: [] })
    })

    test('flags add to the file, in group and table order', () => {
        expect(
            mergeSettings({ enable: ['agentic'] }, ['pvr'], ['codeql']),
        ).toEqual({
            settings: { enable: ['pvr', 'agentic'], skip: ['codeql'] },
            added: ['settings.enable + pvr', 'settings.skip + codeql'],
        })
    })

    test('relock records itself, not the lock it implies', () => {
        expect(
            mergeSettings(undefined, ['actions-lock', 'actions-relock'], [])
                .settings,
        ).toEqual({ enable: ['actions-relock'] })
    })

    test('file names in --skip and skips of disabled groups are dropped', () => {
        expect(
            mergeSettings(undefined, [], ['codeowners', 'label-low-risk']),
        ).toEqual({ added: [] })
    })

    test('the file alone adds nothing', () => {
        const file = { enable: ['pvr' as const], skip: ['codeql'] }
        expect(mergeSettings(file, ['pvr'], ['codeql'])).toEqual({
            settings: file,
            added: [],
        })
    })
    test("the file's disables are kept", () => {
        expect(
            mergeSettings({ disable: ['auto-merge'] }, ['pvr'], []).settings,
        ).toEqual({ enable: ['pvr'], disable: ['auto-merge'] })
    })

    test("the file's keys are kept, and a --skip of one is not recorded", () => {
        const file = { pvr: false, codeql: true } as const
        expect(mergeSettings(file, ['agentic'], ['codeql']).settings).toEqual({
            enable: ['agentic'],
            pvr: false,
            codeql: true,
        })
    })

    test('a single setting is added once, and not when its group is on', () => {
        expect(mergeSettings(undefined, ['auto-merge'], [])).toEqual({
            settings: { enable: ['auto-merge'] },
            added: ['settings.enable + auto-merge'],
        })
        for (const file of [
            { enable: ['agentic'] },
            { enable: ['auto-merge'] },
            { 'auto-merge': true },
        ] as const)
            expect(
                mergeSettings(file as SettingsConfig, ['auto-merge'], []).added,
            ).toEqual([])
    })

    test('a false key conflicts only with the flag named after it', () => {
        const file = { pvr: false, 'auto-merge': false } as const
        expect(disableConflicts(file, ['pvr', 'agentic'])).toEqual(['pvr'])
    })

    test('a disabled setting conflicts only with the flag named after it', () => {
        const file = { disable: ['auto-merge', 'pvr'] }
        expect(disableConflicts(file, ['agentic'])).toEqual([])
        expect(disableConflicts(file, ['agentic', 'pvr'])).toEqual(['pvr'])
    })

    test('single settings in enable are kept, and a --skip of one is not recorded', () => {
        const file: SettingsConfig = { enable: ['auto-merge', 'codeql'] }
        expect(mergeSettings(file, ['pvr'], ['codeql'])).toEqual({
            settings: { enable: ['pvr', 'auto-merge', 'codeql'] },
            added: ['settings.enable + pvr'],
        })
    })
})

describe('withSettings', () => {
    test('replaces in place, appends when new, drops when undefined', () => {
        const s = { enable: ['pvr' as const] }
        expect(
            Object.keys(
                withSettings(
                    { kind: 'node-tool', settings: {}, rulesets: {} },
                    s,
                ),
            ),
        ).toEqual(['kind', 'settings', 'rulesets'])
        expect(withSettings({ kind: 'node-tool' }, s)).toEqual({
            kind: 'node-tool',
            settings: s,
        })
        expect(
            withSettings({ kind: 'node-tool', settings: s }, undefined),
        ).toEqual({
            kind: 'node-tool',
        })
    })
})
