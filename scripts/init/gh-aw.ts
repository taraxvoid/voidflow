/**
 * The gh-aw steps behind the agentic files: installing deps-review and
 * compiling the agent dispatch caller. node: APIs only, so the CLI runs under
 * Node as well as Bun.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { capture } from '../lib/proc.ts'
import type { FileAction } from './files.ts'

/** Runs `gh aw` in `dir`. */
export type GhAw = (
    args: string[],
    dir: string,
) => Promise<{ code: number; err: string }>

export async function defaultGhAw(
    args: string[],
    dir: string,
): Promise<{ code: number; err: string }> {
    try {
        const r = await capture(['gh', 'aw', ...args], undefined, {
            timeoutMs: 120_000,
            cwd: dir,
        })
        return { code: r.code, err: r.err }
    } catch (e) {
        return { code: 127, err: (e as Error).message }
    }
}

/** Install the deps-review workflow with `gh aw add`, pinned to this version. */
export async function installDepsReview(
    dir: string,
    version: string,
    dryRun: boolean,
    run: GhAw,
): Promise<{ name: string; status: string; detail: string }> {
    const name = 'deps-review'
    const spec = `taraxvoid/voidflow/agentic@v${version}`
    // A fixed path in the repo init runs in.
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    if (existsSync(join(dir, '.github/workflows/deps-review.md')))
        return { name, status: 'unchanged', detail: '' }
    if (dryRun)
        return { name, status: 'would-apply', detail: `gh aw add ${spec}` }
    const r = await run(['add', spec], dir)
    return r.code === 0
        ? { name, status: 'applied', detail: `gh aw add ${spec}` }
        : {
              name,
              status: 'failed',
              detail: `${r.err.trim().split('\n')[0] || `exit ${r.code}`}; install gh-aw and run: gh aw add ${spec}`,
          }
}

/**
 * Compile the agent dispatch caller with `gh aw compile`, which also fetches
 * rookery's shared component into .github/aw/. Only when init wrote the
 * Markdown or its lock is missing, so a re-run leaves a committed lock alone.
 */
export async function compileAgentDispatch(
    dir: string,
    action: FileAction,
    dryRun: boolean,
    run: GhAw,
): Promise<{ name: string; status: string; detail: string }> {
    const name = 'agent-dispatch'
    const cmd = 'gh aw compile agent-dispatch'
    const lock = join(dir, '.github/workflows/agent-dispatch.lock.yml')
    // A fixed path in the repo this runs in.
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    if (action.status === 'unchanged' && existsSync(lock))
        return { name, status: 'unchanged', detail: '' }
    if (dryRun) return { name, status: 'would-apply', detail: cmd }
    const r = await run(['compile', 'agent-dispatch'], dir)
    return r.code === 0
        ? { name, status: 'applied', detail: cmd }
        : {
              name,
              status: 'failed',
              detail: `${r.err.trim().split('\n')[0] || `exit ${r.code}`}; install gh-aw and run: ${cmd}`,
          }
}
