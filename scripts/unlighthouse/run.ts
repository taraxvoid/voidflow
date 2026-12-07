#!/usr/bin/env node
/*
 * Shared Unlighthouse CI runner for the Astro/bun site stack.
 *
 * Serves a built static directory on a free local port, then runs
 * `unlighthouse-ci` against it with the caller's config file and exits with
 * its status (non-zero when a category budget fails). Reuses the Chromium that
 * Playwright already installed, so no second Chrome download.
 *
 * Usage:
 *   unlighthouse-runner [--dir dist] [--config unlighthouse.config.ts] [--version 0.19.0]
 *
 * Paths are relative to the current working directory (the caller's repo root).
 * Runs under Node 24+ or Bun. Fetches unlighthouse with bunx when Bun is
 * installed, npx otherwise.
 */
import { spawn } from 'node:child_process'
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { noSandboxWrapper } from './chrome.ts'

const { values } = parseArgs({
    options: {
        dir: { type: 'string', default: 'dist' },
        config: { type: 'string', default: 'unlighthouse.config.ts' },
        version: { type: 'string', default: '0.19.0' },
    },
})

const dir = resolve(values.dir as string)
const config = resolve(values.config as string)

if (!existsSync(dir)) {
    console.error(`dist directory not found: ${dir} (run the build first)`)
    process.exit(2)
}
if (!existsSync(config)) {
    console.error(`unlighthouse config not found: ${config}`)
    process.exit(2)
}

function findPlaywrightChromium(): string | null {
    const base =
        process.platform === 'darwin'
            ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
            : process.platform === 'win32'
              ? join(homedir(), 'AppData', 'Local', 'ms-playwright')
              : join(homedir(), '.cache', 'ms-playwright')
    if (!existsSync(base)) return null

    const relPaths = [
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-win64/chrome.exe',
        'chrome-win/chrome.exe',
    ]
    for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        for (const rel of relPaths) {
            const candidate = join(base, entry.name, rel)
            if (existsSync(candidate)) return candidate
        }
    }
    return null
}

// Resolve a request path to a file the way static hosts do: exact file,
// then <path>/index.html, then <path>.html.
function resolveFile(pathname: string): string | null {
    const rel = decodeURIComponent(pathname).replace(/^\/+/, '')
    const candidates = [rel, join(rel, 'index.html'), `${rel}.html`]
    for (const c of candidates) {
        const full = resolve(dir, c)
        if (!full.startsWith(`${dir}/`) && full !== dir) continue
        if (existsSync(full) && statSync(full).isFile()) return full
    }
    return null
}

// Content types for what a static build serves; Lighthouse audits some of
// them (a script or stylesheet with the wrong type is an error).
const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.xml': 'application/xml',
    '.txt': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.wasm': 'application/wasm',
}

const server = createServer((req, res) => {
    let file: string | null = null
    try {
        file = resolveFile(new URL(req.url ?? '/', 'http://localhost').pathname)
    } catch {
        // a malformed percent-encoding: answer 404 like any missing path
    }
    const status = file ? 200 : 404
    file ??= resolveFile('/404.html')
    if (!file) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found')
        return
    }
    res.writeHead(status, {
        'content-type':
            TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
    })
    // resolveFile only returns regular files inside the served build dir.
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    createReadStream(file).pipe(res)
})
// No host: listen on every address, so `localhost` reaches it over IPv4 or IPv6.
await new Promise<void>((done) => server.listen(0, done))

const site = `http://localhost:${(server.address() as AddressInfo).port}`
const chrome = findPlaywrightChromium()
const env: Record<string, string | undefined> = { ...process.env }
if (chrome) {
    // CI runners (ubuntu-24.04) can't create Chrome's sandbox; see chrome.ts.
    // Set VOIDFLOW_CHROME_SANDBOX=1 to keep the sandbox on.
    const launcher =
        process.platform === 'linux' &&
        process.env.CI &&
        !process.env.VOIDFLOW_CHROME_SANDBOX
            ? noSandboxWrapper(chrome)
            : chrome
    env.CHROME_PATH = launcher
    env.PUPPETEER_EXECUTABLE_PATH = launcher
    console.log(
        launcher === chrome
            ? `Using Chromium: ${chrome}`
            : `Using Chromium: ${chrome} (--no-sandbox for CI)`,
    )
} else {
    console.log(
        'No Playwright Chromium found; relying on system Chrome lookup.',
    )
}
console.log(`Serving ${dir} at ${site}`)

// bunx when there's a Bun: a Bun site's `bun run` starts this bin under Node
// whenever node is on PATH, and its fetch should still go through Bun. npx
// only without one, with --yes to fetch without a prompt.
const onPath = (cmd: string) =>
    (process.env.PATH ?? '')
        .split(delimiter)
        // A lookup on the runner's own PATH for a fixed command name.
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        .some((d) => d !== '' && existsSync(join(d, cmd)))
const [runner, ...runnerArgs] =
    process.versions.bun || onPath('bunx') ? ['bunx'] : ['npx', '--yes']
const child = spawn(
    runner,
    [
        ...runnerArgs,
        '--package',
        `unlighthouse@${values.version}`,
        'unlighthouse-ci',
        '--site',
        site,
        '--config-file',
        config,
    ],
    { env, stdio: 'inherit' },
)

child.on('error', (err) => {
    console.error('failed to start unlighthouse-ci:', err.message)
    server.close()
    process.exit(1)
})
child.on('close', (code) => {
    server.close()
    process.exit(code ?? 1)
})
