/**
 * Notes `voidflow init` and `voidflow add` share. node: APIs only, so the CLI
 * runs under Node as well as Bun.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
    enabledGroups,
    SETTING_GROUPS,
    type SettingsConfig,
    statedSettings,
} from '../../config/settings.ts'
import { CONFIG_FILE } from '../lib/repo-config.ts'
import { FILE_ITEMS, type FileAction } from './files.ts'

/**
 * What to turn on for the files in `actions` that rely on a setting `cfg`
 * (the config's settings section) does not already ask for.
 */
export function settingNotes(
    actions: FileAction[],
    cfg: SettingsConfig | undefined,
    hasConfig: boolean,
): string[] {
    const groups: ReadonlySet<string> = enabledGroups(cfg?.enable)
    const { on, off } = statedSettings(cfg)
    return actions.flatMap((a) => {
        const relies = FILE_ITEMS.find((i) => i.name === a.name)?.relies
        if (!relies) return []
        const { on: name, why } = relies
        if (off.has(name))
            return [
                `${why}, but ${CONFIG_FILE} turns ${name} off; move it from settings.disable to settings.enable (or drop the false), then run: voidflow apply settings`,
            ]
        if (
            on.has(name) ||
            groups.has(name) ||
            groups.has(SETTING_GROUPS[name] ?? '')
        )
            return []
        return [
            hasConfig
                ? `${why}; to turn that on, add '${name}' to settings.enable in ${CONFIG_FILE}, then run: voidflow apply settings`
                : `${why}; to turn that on, run: voidflow init --preset settings --only ${name} --apply`,
        ]
    })
}

/** Whether package.json's `packageManager` names aube. */
function usesAube(dir: string): boolean {
    try {
        // The repo init is setting up, which the person running it chose.
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        return (
            typeof pkg?.packageManager === 'string' &&
            pkg.packageManager.startsWith('aube@')
        )
    } catch {
        return false
    }
}

/** What relock-aube.yml needs from the repo besides its GitHub App. */
export function aubeNotes(dir: string): string[] {
    return [
        ...(usesAube(dir)
            ? []
            : [
                  "package.json's packageManager does not name aube; relock-aube relocks with aube, so it fits only an aube repo (with aube pinned in mise.toml)",
              ]),
        "relock-aube relocks Renovate's PRs, but Renovate's lockFileMaintenance still runs pnpm and fails in an aube repo; turn it off in renovate.json (lockFileMaintenance.enabled: false) and run `aube update` by hand instead",
    ]
}
