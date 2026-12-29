/**
 * The first `bun install` after writing package.json. It pins the voidflow that
 * is running, which may be newer than the release-age gate in bunfig.toml
 * allows, so this one install exempts voidflow. Later installs take the
 * version from bun.lock and need no exemption.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'smol-toml'

function excludes(path: string): string[] {
    try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const { install } = parse(readFileSync(path, 'utf8')) as {
            install?: { minimumReleaseAgeExcludes?: unknown }
        }
        const list = install?.minimumReleaseAgeExcludes
        return Array.isArray(list)
            ? list.filter((n) => typeof n === 'string')
            : []
    } catch {
        return []
    }
}

export function firstInstallCommand(dir: string): string {
    // The flag replaces bunfig.toml's list, so repeat what is there.
    const listed = excludes(join(dir, 'bunfig.toml'))
    const names = [...new Set(['@taraxvoid/voidflow', ...listed])]
    return `bun install --minimum-release-age-excludes='${names.join(',')}'`
}
