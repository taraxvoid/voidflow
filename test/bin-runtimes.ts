// The runtimes a bin's tests run it under: Bun on the .ts source, and Node 24
// on the built dist/ file the package ships. `bun test` alone runs everything
// under Bun, which is how Bun globals leaked into the Node build before
// (#412, #434). CI installs Node 24, so there a missing node fails instead of
// skipping.
import { join, resolve } from 'node:path'

export const ROOT = resolve(import.meta.dir, '..')

export const nodeRuns =
    Bun.spawnSync(
        [
            'node',
            '-e',
            'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)',
        ],
        { stdout: 'ignore', stderr: 'ignore' },
    ).exitCode === 0
if (process.env.CI && !nodeRuns)
    throw new Error('CI needs Node 24+ on PATH for the bin tests')

let built = false
/** `bun run build`, once per test process. */
export function buildDist(): void {
    if (built) return
    const r = Bun.spawnSync(['bun', 'run', 'build'], {
        cwd: ROOT,
        stdout: 'pipe',
        stderr: 'pipe',
    })
    if (r.exitCode !== 0) throw new Error(`bun run build failed:\n${r.stderr}`)
    built = true
}

export type Runtime = [name: string, cmd: string[]]

/** `scripts/<name>.ts` under Bun, and `dist/scripts/<name>.js` under Node. */
export function binRuntimes(name: string): Runtime[] {
    return [
        ['bun (source)', ['bun', join(ROOT, 'scripts', `${name}.ts`)]],
        ...(nodeRuns
            ? ([
                  [
                      'node (dist)',
                      ['node', join(ROOT, 'dist/scripts', `${name}.js`)],
                  ],
              ] as Runtime[])
            : []),
    ]
}
