/**
 * The verbs, run on the repo's own voidflow.config.ts (found from the current
 * directory up to the git root):
 *
 *   voidflow plan  [pins|rulesets|settings|tokens]   # read-only
 *   voidflow check [pins|rulesets|settings|tokens]   # exit 1 on drift
 *   voidflow apply  pins|rulesets|settings|tokens    # write
 *   voidflow try    tokens <env> -- <command...>
 *   voidflow validate                           # load and check the file, offline
 *
 * Each preset runs in this process (scripts/presets/). See docs/config.md.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
    adminTokenVar,
    KINDS,
    READ_TOKEN_VAR,
    type VoidflowConfig,
} from '../config/index.ts'
import { credentialSource } from './init/gh.ts'
import { packageRoot } from './lib/package-root.ts'
import {
    CONFIG_FILE,
    findRepoConfig,
    loadVoidflowConfig,
    repoSlug,
} from './lib/repo-config.ts'
import {
    PRESETS,
    type Preset,
    type PresetCtx,
    type Verb,
} from './presets/context.ts'
import type { TokensMode } from './presets/tokens.ts'

export type { Preset, Verb }

/** Every command this module runs: the verbs, plus try and validate. */
export type Command = Verb | 'try' | 'validate'

/** Flags that belonged to the fleet tools or the per-tool commands. */
const REMOVED: Record<string, string> = {
    '--config':
        'fleet configs were removed; voidflow reads the voidflow.config.ts of the repo you run it in',
    '--repo':
        'voidflow manages the repo whose voidflow.config.ts it reads; run it inside that repo',
    '--entire-fleet':
        'fleet configs were removed; run voidflow inside each repo',
    '--repo-config':
        'voidflow finds the voidflow.config.ts itself; run it inside that repo',
    '--apply': 'the verb is the command: run `voidflow apply <preset>`',
    '--check': 'the verb is the command: run `voidflow check <preset>`',
    '--try': 'run `voidflow try tokens <env> -- <command>`',
}

export type VerbArgs = {
    preset?: Preset
    prune: boolean
    rotate: boolean
    groups: boolean
    /** tokens: only the recorded expiry and the secrets, no Cloudflare token. */
    recorded: boolean
    /** tokens: envs to read the checkout's wrangler config for. */
    localWrangler: string[]
    noColor: boolean
    help: boolean
    /** apply: write without asking. */
    yes: boolean
    /** try: the env, then the command after `--`. */
    env?: string
    cmd: string[]
}

/** Parse a verb's arguments; throws with the reason on a bad one. */
export function parseVerbArgs(verb: Command, argv: string[]): VerbArgs {
    const out: VerbArgs = {
        prune: false,
        rotate: false,
        groups: false,
        recorded: false,
        localWrangler: [],
        noColor: false,
        help: false,
        yes: false,
        cmd: [],
    }
    const pos: string[] = []
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        if (a === '--') {
            out.cmd = argv.slice(i + 1)
            break
        }
        const flag = a.split('=', 1)[0]
        if (flag === '--local-wrangler') {
            const eq = a.indexOf('=')
            const v = eq >= 0 ? a.slice(eq + 1) : argv[i + 1]
            if (!v || (eq < 0 && v.startsWith('-')))
                throw new Error('--local-wrangler needs a value')
            if (eq < 0) i++
            out.localWrangler.push(v)
        } else if (a === '-h' || a === '--help') out.help = true
        else if (Object.hasOwn(REMOVED, flag))
            throw new Error(`${flag}: ${REMOVED[flag]}`)
        else if (a === '--prune') out.prune = true
        else if (a === '--rotate') out.rotate = true
        else if (a === '--groups') out.groups = true
        else if (a === '--recorded') out.recorded = true
        else if (a === '--no-color') out.noColor = true
        else if (a === '--yes' || a === '-y') out.yes = true
        else if (a.startsWith('-')) throw new Error(`unknown flag ${a}`)
        else pos.push(a)
    }
    if (out.help) return out
    if (verb === 'validate') {
        if (pos.length > 0 || out.cmd.length > 0)
            throw new Error(
                'validate takes no preset: it checks the whole file',
            )
        if (out.prune || out.rotate || out.groups || out.recorded || out.yes)
            throw new Error('validate takes no flags but --no-color')
        return out
    }

    const [first, ...more] = pos
    if (first !== undefined) {
        if (!(PRESETS as readonly string[]).includes(first))
            throw new Error(
                `unknown preset ${JSON.stringify(first)} (${PRESETS.join(', ')})`,
            )
        out.preset = first as Preset
    }
    if (verb === 'try') {
        if (out.preset !== 'tokens')
            throw new Error(
                'try takes tokens: voidflow try tokens <env> -- <command>',
            )
        if (more.length !== 1)
            throw new Error(
                'try tokens needs one env: voidflow try tokens <env> -- <command>',
            )
        out.env = more[0]
        if (out.cmd.length === 0)
            throw new Error('try needs a command after --')
    } else {
        if (more.length > 0)
            throw new Error(
                `one preset at a time, got ${JSON.stringify(more[0])} after ${first}`,
            )
        if (out.cmd.length > 0)
            throw new Error(`${verb} takes no command after --`)
        if (verb === 'apply' && out.preset === undefined)
            throw new Error(
                `apply needs a preset: voidflow apply ${PRESETS.join('|')}`,
            )
    }
    if (
        out.localWrangler.length > 0 &&
        out.preset !== 'tokens' &&
        !(verb === 'try' || out.preset === undefined)
    )
        throw new Error('--local-wrangler is a tokens flag')
    if (out.groups && (verb !== 'plan' || out.preset !== 'tokens'))
        throw new Error('--groups goes with `voidflow plan tokens`')
    if (out.rotate && out.preset !== undefined && out.preset !== 'tokens')
        throw new Error('--rotate is a tokens flag')
    if (out.prune && (out.preset === 'settings' || out.preset === 'pins'))
        throw new Error('--prune is a rulesets and tokens flag')
    if (out.yes && verb !== 'apply') throw new Error('--yes goes with apply')
    if (
        out.recorded &&
        (verb === 'apply' ||
            verb === 'try' ||
            (out.preset !== undefined && out.preset !== 'tokens'))
    )
        throw new Error('--recorded goes with `voidflow plan|check [tokens]`')
    if (out.recorded && out.groups)
        throw new Error('--recorded and --groups do not go together')
    // --recorded never writes or reads wrangler config: refuse the flags it
    // would otherwise ignore.
    if (out.recorded && (out.rotate || out.prune || out.localWrangler.length))
        throw new Error(
            '--recorded checks only the recorded expiry; it takes no --rotate, --prune or --local-wrangler',
        )
    return out
}

export const usage = (verb: Command) =>
    verb === 'try'
        ? `usage: voidflow try tokens <env> -- <command...>

Runs the command with a throwaway Cloudflare token scoped like <env>'s, the
admin token removed from its environment; the token is deleted afterwards.
Needs the cloudflare section's admin token variable.`
        : verb === 'validate'
          ? `usage: voidflow validate [--no-color]

Loads the ${CONFIG_FILE} found from here up to the git root and checks it,
with no network calls: exit 0 when it is valid, 2 naming each problem by path.`
          : `usage: voidflow ${verb} ${verb === 'apply' ? PRESETS.join('|') : `[${PRESETS.join('|')}]`} [flags]

  --prune      ${verb === 'apply' ? 'also delete' : 'with apply, delete'} what the config lists under retire (rulesets, tokens)
  --rotate     tokens: rotate every token now
  --local-wrangler <env>  tokens: read this env's wrangler config from the checkout, not the default branch (to mint a first preview token before its env block merges); repeatable
${verb === 'plan' ? '  --groups     tokens: print the live names of the permission groups used\n' : ''}${verb === 'plan' || verb === 'check' ? '  --recorded   tokens: check only the recorded expiry and the secrets through gh, with no Cloudflare token or call (the pre-push hook)\n' : ''}${verb === 'apply' ? '  -y, --yes    write without asking (needed without a terminal)\n' : ''}  --no-color   no ANSI colors

${
    verb === 'plan'
        ? 'Read-only: prints what apply would change.'
        : verb === 'check'
          ? 'Read-only: exit 1 on drift, 2 on a config or auth error.'
          : 'Shows the plan, asks, then writes the repo the config sits in.'
}${
    verb === 'apply'
        ? ''
        : `
Without a preset, first looks for pull request jobs that can read a
repository-wide Cloudflare token or deploy Previews to the production Worker,
then runs pins (the voidflow refs in .github and lefthook,
against the installed voidflow), then rulesets, then settings (skipped when
gh lacks admin on the repo), then tokens (skipped without a cloudflare section; without its
admin token variable, only the token expiry apply recorded in the
VOIDFLOW_CF_TOKEN_EXPIRY repo variable is checked).`
}

Reads the ${CONFIG_FILE} found from here up to the git root. See
https://github.com/taraxvoid/voidflow/blob/main/docs/config.md`

/** The exit code for a run of several presets: 2 over 1 over 0. */
export function worstExit(codes: number[]): 0 | 1 | 2 {
    if (codes.includes(2)) return 2
    return codes.some((c) => c !== 0) ? 1 : 0
}

/**
 * The presets one verb runs: a named preset alone; otherwise pins, rulesets,
 * settings (which skips itself without admin), then tokens when the file has
 * a cloudflare section: in full when its admin token variable is set, else
 * (`expiryOnly`, as in a repo's CI) only the token expiry `apply` recorded.
 * `skipped` says why tokens did not run.
 */
export function presetsFor(
    preset: Preset | undefined,
    cfg: VoidflowConfig,
    env: Record<string, string | undefined>,
): { run: Preset[]; skipped?: string; expiryOnly?: true } {
    if (preset) return { run: [preset] }
    const always: Preset[] = ['pins', 'rulesets', 'settings']
    const cf = cfg.cloudflare
    if (!cf)
        return {
            run: always,
            skipped: `tokens skipped (no cloudflare section in ${CONFIG_FILE})`,
        }
    const admin = adminTokenVar(cf)
    // The read-only token stands in for the admin one in CI; tokens() refuses
    // either where it does not belong.
    if (!env[admin] && !env[READ_TOKEN_VAR])
        return { run: [...always, 'tokens'], expiryOnly: true }
    return { run: [...always, 'tokens'] }
}

/** The command that applies what a plan of `preset` shows. */
export function applyCommand(preset: Preset, a: VerbArgs): string {
    return [
        'voidflow apply',
        preset,
        ...(a.prune ? ['--prune'] : []),
        ...(a.rotate && preset === 'tokens' ? ['--rotate'] : []),
        ...(preset === 'tokens'
            ? a.localWrangler.flatMap((e) => ['--local-wrangler', e])
            : []),
    ].join(' ')
}

/** The credential a preset uses, by name (never its value). */
function credential(
    preset: Preset,
    cfg: VoidflowConfig,
    env: PresetCtx['env'],
) {
    if (preset !== 'tokens' || !cfg.cloudflare) return credentialSource(env)
    const admin = adminTokenVar(cfg.cloudflare)
    // Name the one tokens() picks: the read-only token stands in when the
    // admin variable is unset.
    return !env[admin] && env[READ_TOKEN_VAR]
        ? `${READ_TOKEN_VAR} (read-only)`
        : admin
}

function version(): string {
    try {
        return JSON.parse(
            readFileSync(join(packageRoot(), 'package.json'), 'utf8'),
        ).version
    } catch {
        return 'unknown'
    }
}

/** The config, the repo it belongs to, or exit 2 with the reason. */
async function loadRepo(
    prog: string,
): Promise<{ file: string; cfg: VoidflowConfig; repo: string }> {
    // It used to point the verbs at a fleet config; say so rather than
    // leave someone wondering why it no longer does anything.
    if (process.env.VOIDFLOW_CONFIG)
        console.error(
            `${prog}: VOIDFLOW_CONFIG is set but ignored: fleet configs were removed, and voidflow reads the ${CONFIG_FILE} of the repo it runs in`,
        )
    const file = findRepoConfig(process.cwd())
    if (!file)
        fail(
            `${prog}: no ${CONFIG_FILE} in ${process.cwd()} or above it up to the git root; write one with \`voidflow init --kind ${KINDS.join('|')}\` (see docs/config.md)`,
        )
    try {
        const cfg = await loadVoidflowConfig(file)
        const repo = await repoSlug(process.env, dirname(file))
        return { file, cfg, repo }
    } catch (e) {
        fail(`${prog}: ${(e as Error).message}`)
    }
}

function fail(msg: string): never {
    console.error(msg)
    process.exit(2)
}

/** Ask a yes/no question on the terminal; only `y` or `yes` is yes. */
export async function confirm(
    question: string,
    io: {
        input: NodeJS.ReadableStream
        output: NodeJS.WritableStream
    } = { input: process.stdin, output: process.stderr },
): Promise<boolean> {
    const rl = createInterface(io)
    try {
        const answer = (await rl.question(question)).trim().toLowerCase()
        return answer === 'y' || answer === 'yes'
    } finally {
        rl.close()
    }
}

/** Run one preset, loaded when it runs, so --help and usage errors stay cheap. */
async function run(
    preset: Preset,
    ctx: PresetCtx,
    mode?: TokensMode,
): Promise<number> {
    switch (preset) {
        case 'pins':
            return (await import('./presets/pins.ts')).pins(ctx)
        case 'rulesets':
            return (await import('./presets/rulesets.ts')).rulesets(ctx)
        case 'settings':
            return (await import('./presets/settings.ts')).settings(ctx)
        case 'tokens':
            return (await import('./presets/tokens.ts')).tokens(ctx, mode)
    }
}

/**
 * One preset: the header line on stderr, then the run. A throw is a failed
 * write under apply (1), and otherwise "could not tell" (2), so a failed read
 * is never mistaken for drift.
 */
async function runPreset(
    preset: Preset,
    ctx: PresetCtx,
    prog: string,
    mode?: TokensMode,
): Promise<number> {
    console.error(
        `voidflow ${version()} ${ctx.verb} ${preset} | config ${ctx.file} | repo ${ctx.repo} | credential ${mode?.kind === 'expiry' ? 'gh (recorded expiry only)' : credential(preset, ctx.cfg, ctx.env)}`,
    )
    try {
        return await run(preset, ctx, mode)
    } catch (e) {
        console.error(`${prog} ${preset}: ${(e as Error).message}`)
        return ctx.verb === 'apply' ? 1 : 2
    }
}

/** The `main` of one verb, for scripts/cli.ts. */
export function verbMain(verb: Command) {
    return async (argv: string[], prog = `voidflow ${verb}`): Promise<void> => {
        let a: VerbArgs
        try {
            a = parseVerbArgs(verb, argv)
        } catch (e) {
            fail(`${prog}: ${(e as Error).message}\n\n${usage(verb)}`)
        }
        if (a.help) {
            console.log(usage(verb))
            process.exit(0)
        }
        if (verb === 'validate') {
            const file = findRepoConfig(process.cwd())
            if (!file)
                fail(
                    `${prog}: no ${CONFIG_FILE} in ${process.cwd()} or above it up to the git root`,
                )
            let cfg: VoidflowConfig
            try {
                cfg = await loadVoidflowConfig(file)
            } catch (e) {
                fail(`${prog}: ${(e as Error).message}`)
            }
            console.log(`${file}: valid`)
            const actions = process.env.GITHUB_ACTIONS === 'true'
            // Lazy: it pulls in the wrangler parsers, which the validate-only
            // path of the packed bin should not need loaded for other verbs.
            const { observabilityFindings } = await import(
                './lib/observability.ts'
            )
            for (const f of observabilityFindings(file, cfg)) {
                console.log(
                    actions
                        ? `::warning file=${f.file}::${f.message}`
                        : `warning: ${f.file}: ${f.message}`,
                )
            }
            process.exit(0)
        }
        const { file, cfg, repo } = await loadRepo(prog)
        const ctx = (preset: Preset, bare: boolean): PresetCtx => ({
            verb: verb === 'try' ? 'plan' : verb,
            file,
            cfg,
            repo,
            env: process.env,
            prune: a.prune,
            rotate: a.rotate,
            noColor: a.noColor,
            localWrangler: a.localWrangler,
            bare,
            applyHint: `run \`${applyCommand(preset, a)}\``,
        })

        if (verb === 'try') {
            process.exit(
                await runPreset('tokens', ctx('tokens', false), prog, {
                    kind: 'try',
                    env: a.env as string,
                    cmd: a.cmd,
                }),
            )
        }
        if (a.preset === 'tokens' && !cfg.cloudflare)
            fail(
                `${prog}: tokens: no cloudflare section in ${file} (see docs/config.md#cloudflare-tokens)`,
            )

        // apply shows the plan (as a check, so drift is exit 1) and asks
        // before writing, unless --yes. Without a terminal there is no one to
        // ask, so it refuses rather than writing unreviewed.
        if (verb === 'apply' && a.preset && !a.yes) {
            if (!process.stdin.isTTY)
                fail(
                    `${prog}: apply asks before writing; run it in a terminal, or pass --yes to write without asking`,
                )
            const preset = a.preset
            const preview = await runPreset(
                preset,
                {
                    ...ctx(preset, false),
                    verb: 'check',
                    applyHint: 'confirm below',
                },
                prog,
            )
            if (preview === 0) {
                console.error(`${prog}: nothing to apply`)
                process.exit(0)
            }
            if (preview === 2) process.exit(2)
            const target = preset === 'pins' ? 'this checkout' : repo
            if (!(await confirm(`Apply these changes to ${target}? [y/N] `))) {
                console.error(`${prog}: not applied`)
                process.exit(1)
            }
        }

        const {
            run: presets,
            skipped,
            expiryOnly,
        } = presetsFor(a.preset, cfg, process.env)
        if (skipped) console.error(`${prog}: ${skipped}`)
        const codes: number[] = []
        if (a.preset === undefined) {
            console.error(
                `voidflow ${version()} ${verb} workflow tokens | config ${file} | repo ${repo}`,
            )
            const { workflowTokens } = await import('./lib/workflow-tokens.ts')
            codes.push(await workflowTokens(ctx('tokens', true)))
        }
        for (const preset of presets) {
            const mode: TokensMode | undefined = a.groups
                ? { kind: 'groups' }
                : (expiryOnly || a.recorded) && preset === 'tokens'
                  ? { kind: 'expiry' }
                  : undefined
            codes.push(
                await runPreset(
                    preset,
                    ctx(preset, a.preset === undefined),
                    prog,
                    mode,
                ),
            )
        }
        process.exit(worstExit(codes))
    }
}
