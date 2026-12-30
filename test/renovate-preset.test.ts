import { describe, expect, test } from 'bun:test'

const preset = await Bun.file(
    new URL('../default.json', import.meta.url).pathname,
).json()

describe('renovate preset (default.json)', () => {
    test('gates every update on a 3-day release age, our own package too', () => {
        expect(preset.minimumReleaseAge).toBe('3 days')
        const own = preset.packageRules.find((r: any) =>
            r.matchPackageNames?.includes('@taraxvoid/voidflow'),
        )
        expect(own.minimumReleaseAge).toBeUndefined()
    })

    test('our own package bumps skip the schedule and win over grouping rules', () => {
        const rules = preset.packageRules
        const idx = rules.findIndex((r: any) =>
            r.matchPackageNames?.includes('@taraxvoid/voidflow'),
        )
        expect(idx).toBe(rules.length - 1)
        expect(rules[idx].schedule).toEqual(['at any time'])
        expect(rules[idx].groupName).toBe('voidflow')
    })

    test('node minors and patches skip the schedule but keep the release age', () => {
        const rules = preset.packageRules.filter((r: any) =>
            r.matchDatasources?.includes('node-version'),
        )
        expect(rules).toHaveLength(1)
        expect(rules[0].matchUpdateTypes).toEqual(['minor', 'patch'])
        expect(rules[0].schedule).toEqual(['at any time'])
        expect(rules[0].minimumReleaseAge).toBeUndefined()
        const own = preset.packageRules.find((r: any) =>
            r.matchPackageNames?.includes('@taraxvoid/voidflow'),
        )
        expect(rules[0].prPriority).toBeLessThan(own.prPriority)
        expect(rules[0].prPriority).toBeGreaterThan(0)
    })

    test('never edits gh-aw compiled *.lock.yml workflows', () => {
        const rules = preset.packageRules
        const idx = rules.findIndex((r: any) =>
            r.matchFileNames?.includes('.github/workflows/*.lock.yml'),
        )
        expect(rules[idx].enabled).toBe(false)
        // A later rule setting `enabled` would switch them back on.
        for (const r of rules.slice(idx + 1)) expect(r.enabled).toBeUndefined()
    })

    test('bumps the biome.json $schema in the same PR as Biome', () => {
        // Built-in preset: reports the $schema version as @biomejs/biome.
        expect(preset.extends).toContain('customManagers:biomeVersions')
        const groups = preset.packageRules.filter((r: any) =>
            r.matchPackageNames?.includes('@biomejs/**'),
        )
        expect(groups).toHaveLength(1)
        expect(groups[0].groupName).toBe('biome')
        // Custom manager deps have no depType, so the rule must not need one.
        expect(groups[0].matchDepTypes).toBeUndefined()
        expect(groups[0].matchManagers).toBeUndefined()
    })

    test('groups minor and patch dev dependencies, npm and uv alike', () => {
        const group = preset.packageRules.find(
            (r: any) => r.groupName === 'dev dependencies',
        )
        expect(group.matchDepTypes).toEqual([
            'devDependencies',
            'dependency-groups',
        ])
    })

    test('uses conventional chore(deps) commits', () => {
        expect(preset.semanticCommits).toBe('enabled')
        expect(preset.semanticCommitType).toBe('chore')
        expect(preset.semanticCommitScope).toBe('deps')
    })

    test('custom manager regexes compile and capture the pinned versions', () => {
        const [pkg, lefthook, just] = preset.customManagers.map(
            (m: any) => new RegExp(m.matchStrings[0]),
        )
        expect(
            'bunx --package @taraxvoid/voidflow@0.9.0 unlighthouse-runner'.match(
                pkg,
            )?.groups?.currentValue,
        ).toBe('0.9.0')
        expect(
            'git_url: https://github.com/taraxvoid/voidflow\n    ref: v0.10.0'.match(
                lefthook,
            )?.groups?.currentValue,
        ).toBe('v0.10.0')
        expect(
            '# renovate: datasource=pypi depName=check-jsonschema\ncheck_jsonschema_version := "0.38.0"'.match(
                just,
            )?.groups?.currentValue,
        ).toBe('0.38.0')
    })
})
