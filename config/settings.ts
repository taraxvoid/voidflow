/**
 * The repo settings a `voidflow.config.ts` can turn on, as plain data: the
 * opt-in groups (named after `voidflow init`'s `--enable-*` flags) and which
 * group each setting belongs to. scripts/init/settings.ts holds how each
 * setting is read and written; a test keeps the two lists in step.
 */

export const GROUPS = [
    'pvr',
    'ai-scan',
    'agentic',
    'actions-lock',
    'actions-relock',
    'aube-relock',
    'biome-fix',
] as const
export type SettingsGroup = (typeof GROUPS)[number]

const GROUP_OF = {
    'pr-policy': 'baseline',
    'issue-policy': 'baseline',
    'dependabot-alerts': 'baseline',
    'dependabot-security-updates': 'baseline',
    'secret-scanning': 'baseline',
    codeql: 'baseline',
    pvr: 'pvr',
    'ai-scan': 'ai-scan',
    'auto-merge': 'agentic',
    'update-branch': 'agentic',
    'delete-branch-on-merge': 'agentic',
    'actions-permissions': 'agentic',
    'fork-pr-approval': 'agentic',
    'label-low-risk': 'agentic',
    'label-needs-you': 'agentic',
    'label-relock-actions': 'actions-relock',
} as const satisfies Record<string, 'baseline' | SettingsGroup>

export type SettingName = keyof typeof GROUP_OF

/** What `enable` takes: a group turns on all of its settings. */
export type EnableName = SettingsGroup | SettingName

/** Every setting, in apply order, and its group. */
export const SETTING_GROUPS: Readonly<
    Record<string, 'baseline' | SettingsGroup>
> = GROUP_OF

const GROUPS_BY_NAME = new Map(Object.entries(SETTING_GROUPS))

/** The group a setting is in; undefined for a name that is no setting. */
export const settingGroup = (name: string) => GROUPS_BY_NAME.get(name)

const OFFABLE = [
    'pvr',
    'ai-scan',
    'auto-merge',
    'update-branch',
    'delete-branch-on-merge',
] as const satisfies readonly SettingName[]

type Offable = (typeof OFFABLE)[number]

/**
 * Settings that can be asserted off (`false`, or listed in `disable`): each
 * has one plain off state. The baseline stays on (voidflow is secure by
 * default), and the off state of labels, Actions permissions and fork PR
 * approval is not one thing.
 */
export const DISABLEABLE: readonly string[] = OFFABLE

/** One setting per key: `true` checks it is on, `false` that it is off. */
type StatedSettings = { [N in Offable]?: boolean } & {
    [N in Exclude<SettingName, Offable>]?: true
}

/**
 * The `settings` section: what must be on, what must be off, and what to leave
 * alone. The per-setting keys are the older spelling of `enable`/`disable`.
 */
export type SettingsConfig = StatedSettings & {
    /** Settings that must be on, by name, or by a group's name for all of it. */
    enable?: EnableName[]
    /** Setting names to leave out (see docs/config.md for the list). */
    skip?: string[]
    /**
     * Settings that must be off: checked, and turned off by `apply`. Only
     * DISABLEABLE ones. Wins over a group in `enable`.
     */
    disable?: string[]
}

/**
 * The single settings a config states on (`enable` or `true`) and off
 * (`disable` or `false`); off wins over a group that `enable` names.
 */
export function statedSettings(cfg: SettingsConfig | undefined): {
    on: Set<string>
    off: Set<string>
} {
    const on = new Set<string>(
        cfg?.enable?.filter(
            (n) => Object.hasOwn(SETTING_GROUPS, n) && !cfg.skip?.includes(n),
        ),
    )
    const off = new Set(cfg?.disable)
    for (const [name, value] of Object.entries(cfg ?? {})) {
        if (!Object.hasOwn(SETTING_GROUPS, name)) continue
        if (value === true) on.add(name)
        else if (value === false) off.add(name)
    }
    for (const name of off) on.delete(name)
    return { on, off }
}

/** Groups `actions-relock` brings along: relock without verify is half a feature. */
const IMPLIES: Partial<Record<SettingsGroup, SettingsGroup[]>> = {
    'actions-relock': ['actions-lock'],
}

/** The groups `enable` names, implied ones included; setting names are left out. */
export function enabledGroups(
    enable: readonly string[] = [],
): Set<SettingsGroup> {
    const out = new Set<SettingsGroup>()
    for (const g of enable.filter(isGroup)) {
        out.add(g)
        for (const i of IMPLIES[g] ?? []) out.add(i)
    }
    return out
}

const isGroup = (v: unknown): v is SettingsGroup =>
    GROUPS.includes(v as SettingsGroup)

/** Problems with a `settings` value, one per line, under `settings.` paths. */
export function settingsProblems(x: unknown): string[] {
    if (typeof x !== 'object' || x === null || Array.isArray(x))
        return ['settings: not an object']
    const s = x as Record<string, unknown>
    const errs: string[] = []
    for (const k of Object.keys(s))
        if (
            k !== 'enable' &&
            k !== 'skip' &&
            k !== 'disable' &&
            !Object.hasOwn(SETTING_GROUPS, k)
        )
            errs.push(`settings.${k}: unknown field`)
    const list = (k: 'enable' | 'skip' | 'disable'): unknown[] | null => {
        const v = s[k]
        if (v === undefined) return []
        if (!Array.isArray(v) || v.some((e) => typeof e !== 'string')) {
            errs.push(`settings.${k}: not a list of strings`)
            return null
        }
        return v
    }
    const enable = list('enable')
    const skip = list('skip')
    const seen = new Set<unknown>()
    for (const g of enable ?? []) {
        if (!isGroup(g) && !Object.hasOwn(SETTING_GROUPS, g as string))
            errs.push(
                `settings.enable: unknown name ${JSON.stringify(g)} (${[...new Set([...GROUPS, ...Object.keys(SETTING_GROUPS)])].join(', ')})`,
            )
        else if (seen.has(g)) errs.push(`settings.enable: ${g} is listed twice`)
        seen.add(g)
    }
    const on = enabledGroups((enable ?? []) as string[])
    const skipped = new Set<unknown>()
    for (const name of skip ?? []) {
        const group = SETTING_GROUPS[name as string]
        if (!Object.hasOwn(SETTING_GROUPS, name as string))
            errs.push(`settings.skip: unknown setting ${JSON.stringify(name)}`)
        else if (skipped.has(name))
            errs.push(`settings.skip: ${name} is listed twice`)
        // `enable: ['pvr'], skip: ['pvr']` is the group's files without its setting.
        else if (seen.has(name) && !isGroup(name))
            errs.push(
                `settings.skip: ${String(name)} is also in settings.enable; list it in one`,
            )
        else if (group !== 'baseline' && enable !== null && !on.has(group))
            errs.push(
                `settings.skip: ${name} is in ${group}, which settings.enable does not list`,
            )
        skipped.add(name)
    }
    const disabled = new Set<string>()
    // list() has checked these are strings (or returned null).
    for (const name of (list('disable') ?? []) as string[]) {
        if (!Object.hasOwn(SETTING_GROUPS, name))
            errs.push(
                `settings.disable: unknown setting ${JSON.stringify(name)}`,
            )
        else if (disabled.has(name))
            errs.push(`settings.disable: ${name} is listed twice`)
        else if (!DISABLEABLE.includes(name))
            errs.push(
                `settings.disable: ${name} cannot be disabled (${DISABLEABLE.join(', ')} can)`,
            )
        else if (skipped.has(name))
            errs.push(
                `settings.disable: ${name} is also in settings.skip; list it in one`,
            )
        else if (seen.has(name))
            errs.push(
                `settings.disable: ${name} is also in settings.enable; list it in one`,
            )
        disabled.add(name)
    }
    for (const [name, value] of Object.entries(s)) {
        if (!Object.hasOwn(SETTING_GROUPS, name) || value === undefined)
            continue
        if (typeof value !== 'boolean')
            errs.push(`settings.${name}: not true or false`)
        else if (!value && !DISABLEABLE.includes(name))
            errs.push(
                `settings.${name}: cannot be false (${DISABLEABLE.join(', ')} can)`,
            )
        else if (skipped.has(name))
            errs.push(`settings.${name}: also in settings.skip; list it in one`)
        else if (disabled.has(name))
            errs.push(
                `settings.${name}: also in settings.disable; list it in one`,
            )
        // `enable: ['pvr'], pvr: false` predates setting names in `enable`.
        else if (!value && seen.has(name) && !isGroup(name))
            errs.push(
                `settings.${name}: false, but settings.enable lists it; state it in one`,
            )
    }
    return errs
}

/** The markdown table of settings by group, as docs/config.md carries it. */
export function renderSettingsTable(): string {
    const rows = (['baseline', ...GROUPS] as const).map((g) => {
        const names = Object.keys(SETTING_GROUPS).filter(
            (n) => SETTING_GROUPS[n] === g,
        )
        return `| ${g} | ${names.length ? names.map((n) => `\`${n}\``).join(', ') : 'none (files only)'} |`
    })
    return ['| group | settings |', '|-------|----------|', ...rows].join('\n')
}
