/**
 * `voidflow init` and a repo's voidflow.config.ts `settings`: what the file
 * asks for plus what this run's flags add, so the settings half runs both
 * and the file can record them for `voidflow check`.
 */
import {
    type EnableName,
    enabledGroups,
    GROUPS,
    SETTING_GROUPS,
    type SettingsConfig,
    settingGroup,
    statedSettings,
} from '../../config/settings.ts'

export type MergedSettings = {
    /** The section to write; undefined when there is nothing to record. */
    settings?: SettingsConfig
    /** What the flags added to the file, e.g. `settings.enable + agentic`; empty when nothing. */
    added: string[]
}

/**
 * The file's settings plus the flags': `flags` are the groups the run's
 * `--enable-*` flags name and the single settings `--only` does, `skip` its `--skip` names (file names are ignored).
 * Lists come out in GROUPS and table order, single settings in `enable` after
 * the groups; a skip whose group is not enabled is dropped, since the file
 * would not validate with it.
 */
export function mergeSettings(
    file: SettingsConfig | undefined,
    flags: readonly EnableName[],
    skip: readonly string[],
): MergedSettings {
    const fileEnable = new Set<EnableName>(file?.enable ?? [])
    const flagEnable = new Set<EnableName>(flags)
    // Recording actions-lock beside actions-relock says nothing new.
    if (flagEnable.has('actions-relock')) flagEnable.delete('actions-lock')
    const groups = GROUPS.filter((g) => fileEnable.has(g) || flagEnable.has(g))
    const isSingle = (n: EnableName) =>
        !(GROUPS as readonly string[]).includes(n)
    // A flag's setting that the file already asks for says nothing new.
    const asked: ReadonlySet<string> = enabledGroups(groups)
    const { on: statedOn } = statedSettings(file)
    const singles = [
        ...[...fileEnable].filter(isSingle),
        ...[...flagEnable].filter(
            (n) =>
                isSingle(n) &&
                !statedOn.has(n) &&
                !asked.has(settingGroup(n) ?? ''),
        ),
    ]
    const enable: EnableName[] = [...groups, ...singles]
    const on = enabledGroups(enable)
    const fileSkip = new Set(file?.skip ?? [])
    const flagSkip = new Set(
        skip.filter((n) => Object.hasOwn(SETTING_GROUPS, n)),
    )
    // Settings stated on or off are kept as the file has them, and a --skip of
    // one is for this run only: the file can't both state and skip it.
    const stated = Object.fromEntries(
        Object.entries(file ?? {}).filter(([n]) =>
            Object.hasOwn(SETTING_GROUPS, n),
        ),
    )
    const skips = Object.keys(SETTING_GROUPS).filter((n) => {
        if (Object.hasOwn(stated, n) || (singles as string[]).includes(n))
            return false
        if (!fileSkip.has(n) && !flagSkip.has(n)) return false
        const g = SETTING_GROUPS[n]
        return g === 'baseline' || on.has(g)
    })
    // Kept as the file has them; init refuses a flag that names a disabled
    // setting (disableConflicts) before merging.
    const disables = [...(file?.disable ?? [])]
    const added = [
        ...enable
            .filter((g) => !fileEnable.has(g))
            .map((g) => `settings.enable + ${g}`),
        ...skips
            .filter((n) => !fileSkip.has(n))
            .map((n) => `settings.skip + ${n}`),
    ]
    if (
        enable.length === 0 &&
        skips.length === 0 &&
        disables.length === 0 &&
        Object.keys(stated).length === 0
    )
        return { added }
    return {
        settings: {
            ...(enable.length > 0 ? { enable } : {}),
            ...(skips.length > 0 ? { skip: skips } : {}),
            ...(disables.length > 0 ? { disable: disables } : {}),
            ...stated,
        },
        added,
    }
}

/**
 * The file's off settings that `flags` name: init stops rather than contradict
 * them. An off setting overrides its group, so it conflicts only with the flag
 * named after it (`pvr`, `ai-scan`).
 */
export function disableConflicts(
    file: SettingsConfig | undefined,
    flags: readonly EnableName[],
): string[] {
    const { off } = statedSettings(file)
    return flags.filter((f) => off.has(f))
}

/** The config with `settings` replaced, key order kept, `settings` last when new. */
export function withSettings(
    cfg: Record<string, unknown>,
    settings: SettingsConfig | undefined,
): Record<string, unknown> {
    const { settings: _old, ...rest } = cfg
    if (settings === undefined) return rest
    if (!('settings' in cfg)) return { ...rest, settings }
    return Object.fromEntries(
        Object.entries(cfg).map(([k, v]) => [
            k,
            k === 'settings' ? settings : v,
        ]),
    )
}
