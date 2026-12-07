import { beforeAll, describe, expect, test } from 'bun:test'
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binRuntimes, buildDist, nodeRuns } from './bin-runtimes.ts'

beforeAll(buildDist)

async function run(
    cmd: string[],
    cwd: string,
    args: string[],
    env: Record<string, string> = {},
) {
    const proc = Bun.spawn([...cmd, ...args], {
        cwd,
        env: { ...process.env, ...env },
        stdout: 'pipe',
        stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ])
    return { stdout, stderr, code }
}

// Stands in for npx and bunx: records the package runner's arguments, then
// fetches from the --site the runner serves and prints status and type.
const FAKE_RUNNER = `#!/usr/bin/env node
const args = process.argv.slice(2)
const site = args[args.indexOf('--site') + 1]
console.log('ARGS ' + args.join(' '))
for (const path of ['/', '/about', '/app.js', '/missing']) {
    const r = await fetch(site + path)
    console.log(path, r.status, r.headers.get('content-type'), (await r.text()).trim())
}
`

describe.each(binRuntimes('unlighthouse/run'))(
    'unlighthouse-runner: %s',
    (runtime, cmd) => {
        test('exits 2 when the build directory is missing', async () => {
            const cwd = mkdtempSync(join(tmpdir(), 'voidflow-'))
            const { code, stderr } = await run(cmd, cwd, [])
            expect(code).toBe(2)
            expect(stderr).toContain('dist directory not found')
        })

        test('exits 2 when the config file is missing', async () => {
            const cwd = mkdtempSync(join(tmpdir(), 'voidflow-'))
            writeFileSync(join(cwd, 'index.html'), '')
            const { code, stderr } = await run(cmd, cwd, ['--dir', '.'])
            expect(code).toBe(2)
            expect(stderr).toContain('unlighthouse config not found')
        })

        // A site with a dist/ and a config, and a PATH of only the fake
        // runners and node, so which runner gets picked is under test control.
        function site(runners: string[]) {
            const cwd = mkdtempSync(join(tmpdir(), 'voidflow-'))
            const dist = join(cwd, 'dist')
            mkdirSync(join(dist, 'about'), { recursive: true })
            writeFileSync(join(dist, 'index.html'), 'home')
            writeFileSync(join(dist, 'about', 'index.html'), 'about')
            writeFileSync(join(dist, 'app.js'), 'js')
            writeFileSync(join(dist, '404.html'), 'not here')
            writeFileSync(join(cwd, 'unlighthouse.config.ts'), '')
            const bin = join(cwd, 'bin')
            mkdirSync(bin)
            for (const name of runners) {
                writeFileSync(join(bin, name), FAKE_RUNNER)
                chmodSync(join(bin, name), 0o755)
            }
            symlinkSync(Bun.which('node')!, join(bin, 'node'))
            return { cwd, env: { PATH: bin } }
        }
        const absolute = [Bun.which(cmd[0]!)!, ...cmd.slice(1)]

        test.skipIf(!nodeRuns)(
            'serves the build the way a static host does, through bunx when Bun is installed',
            async () => {
                const { cwd, env } = site(['npx', 'bunx'])
                const { code, stdout, stderr } = await run(
                    absolute,
                    cwd,
                    [],
                    env,
                )
                expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
                expect(stdout).toContain('ARGS --package unlighthouse@')
                expect(stdout).toContain('/ 200 text/html; charset=utf-8 home')
                expect(stdout).toContain(
                    '/about 200 text/html; charset=utf-8 about',
                )
                expect(stdout).toContain(
                    '/app.js 200 text/javascript; charset=utf-8 js',
                )
                expect(stdout).toContain(
                    '/missing 404 text/html; charset=utf-8 not here',
                )
            },
            30_000,
        )

        test.skipIf(!runtime.startsWith('node'))(
            'uses npx --yes without Bun',
            async () => {
                const { cwd, env } = site(['npx'])
                const { code, stdout, stderr } = await run(
                    absolute,
                    cwd,
                    [],
                    env,
                )
                expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
                expect(stdout).toContain('ARGS --yes --package unlighthouse@')
                expect(stdout).toContain('/ 200 text/html; charset=utf-8 home')
            },
            30_000,
        )
    },
)
