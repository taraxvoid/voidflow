/**
 * The first `bun install` after writing package.json. It pins the voidflow that
 * is running, which may be newer than the release-age gate in bunfig.toml
 * allows, so this one install exempts voidflow. Later installs take the
 * version from bun.lock and need no exemption.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { packageRoot } from '../lib/package-root.ts'

function excludes(path: string): string[] {
    try {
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
    const own = join(dir, 'bunfig.toml')
    // The flag replaces bunfig.toml's list, so repeat what is there.
    const listed = excludes(
        existsSync(own)
            ? own
            : join(packageRoot(), 'templates/common/bunfig.toml'),
    )
    const names = [...new Set(['@taraxvoid/voidflow', ...listed])]
    return `bun install --minimum-release-age-excludes='${names.join(',')}'`
}
