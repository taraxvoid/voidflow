import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { firstInstallCommand } from '../scripts/init/install.ts'

const command = (bunfig?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'install-'))
    if (bunfig !== undefined) writeFileSync(join(dir, 'bunfig.toml'), bunfig)
    try {
        return firstInstallCommand(dir)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}
const flag = (names: string) =>
    `bun install --minimum-release-age-excludes='${names}'`

describe('firstInstallCommand', () => {
    test('without a bunfig.toml, keeps the excludes init would write', () => {
        expect(command()).toBe(
            flag(
                '@taraxvoid/voidflow,@playwright/test,playwright,playwright-core',
            ),
        )
    })

    test("keeps the repo's own excludes, without repeating voidflow", () => {
        expect(
            command(
                '[install]\nminimumReleaseAgeExcludes = ["a", "@taraxvoid/voidflow"]\n',
            ),
        ).toBe(flag('@taraxvoid/voidflow,a'))
    })

    test('exempts voidflow when bunfig.toml lists nothing or is invalid', () => {
        expect(command('[install]\n')).toBe(flag('@taraxvoid/voidflow'))
        expect(command('[install\n')).toBe(flag('@taraxvoid/voidflow'))
    })
})
