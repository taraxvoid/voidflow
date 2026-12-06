// @ts-self-types="./index.d.mts"
/*
 * Shared Playwright config for Astro sites that e2e against `astro preview`.
 *
 *   import { definePreviewConfig } from '@taraxvoid/voidflow/playwright'
 *   export default definePreviewConfig({ ciPort: 4141 })
 */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { devices } from '@playwright/test'

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = createServer()
        srv.unref()
        srv.on('error', reject)
        srv.listen(0, () => {
            const { port } = srv.address()
            srv.close(() => resolve(port))
        })
    })
}

// Worktrees run tests concurrently, so a fixed port would collide (or reuse
// another worktree's server). Outside CI, ask the OS for a free port. The
// result is cached in PLAYWRIGHT_TEST_PORT because the config is reloaded in
// the runner and in every worker; each reload must agree on one port.
if (!process.env.CI && !process.env.PLAYWRIGHT_TEST_PORT) {
    process.env.PLAYWRIGHT_TEST_PORT = String(await getFreePort())
}

// Does the site's `preview` script run `astro preview`? Only Astro knows
// --ignore-lock; `wrangler dev` (a Worker serving dist/) rejects it. Without a
// readable package.json or preview script, assume Astro, the documented setup.
export function previewIsAstro(cwd = process.cwd()) {
    let script
    try {
        // The path is the caller's own package.json, not untrusted input.
        // nosemgrep
        script = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
            ?.scripts?.preview
    } catch {
        return true
    }
    if (typeof script !== 'string') return true
    return /\bastro\s+preview\b/.test(script)
}

export const defaultProjects = [
    { name: 'mobile-chrome', use: devices['Pixel 7'] },
    { name: 'desktop-chrome', use: devices['Desktop Chrome'] },
]

export function definePreviewConfig({
    ciPort,
    runner = 'bun',
    timeout = 30_000,
    projects = defaultProjects,
    testDir = './test/e2e',
    ignoreLock = previewIsAstro(),
} = {}) {
    if (process.env.CI && ciPort === undefined) {
        throw new Error('definePreviewConfig: ciPort is required in CI')
    }
    const port = process.env.CI ? ciPort : process.env.PLAYWRIGHT_TEST_PORT
    const external = process.env.PLAYWRIGHT_BASE_URL
    const baseURL = external ?? `http://localhost:${port}`

    // Inside the Claude Code sandbox (macOS Seatbelt, sets SANDBOX_RUNTIME)
    // Chromium aborts: its parent registers a Mach rendezvous name, which the
    // profile never allows. --single-process skips that handshake. Not used in
    // CI or outside the sandbox, where multi-process Chromium works.
    // A single-process browser survives only one BrowserContext: creating a
    // second one or closing the first kills it. reuseContext keeps one context
    // per worker and resets its state between tests, so every test runs.
    const sandboxed = !process.env.CI && process.env.SANDBOX_RUNTIME === '1'

    return {
        testDir,
        timeout,
        fullyParallel: true,
        use: {
            baseURL,
            serviceWorkers: 'block',
            ...(sandboxed && {
                launchOptions: { args: ['--single-process'] },
                reuseContext: true,
            }),
        },
        // Set PLAYWRIGHT_BASE_URL to test a deployed site or preview instead.
        webServer: external
            ? undefined
            : {
                  // Astro 7.3+ keeps a lock in .astro/preview.json and refuses
                  // to start while its PID looks alive. Playwright kills the
                  // server without clearing it, and in the Claude sandbox a
                  // stale PID always looks alive (EPERM, no `ps`). Playwright
                  // owns this server, so skip the lock. Only for `astro
                  // preview` (see previewIsAstro). npm only forwards flags to
                  // the script after `--`.
                  command: `${runner} run preview${runner === 'npm' ? ' --' : ''} --port ${port}${ignoreLock ? ' --ignore-lock' : ''}`,
                  url: baseURL,
                  reuseExistingServer: !process.env.CI,
                  timeout,
                  // Astro backgrounds `astro preview` in agentic environments
                  // (CLAUDECODE, AI_AGENT), which makes Playwright think the
                  // server exited early. Any non-empty value skips detection.
                  env: { ASTRO_PREVIEW_BACKGROUND: 'false' },
              },
        projects,
    }
}
