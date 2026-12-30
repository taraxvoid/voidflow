import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { capture } from '../scripts/lib/proc.ts'

// A new repo that follows the README setup must pass every script its CI
// runs. Installs from the registry, Chromium included, so it runs in CI or
// with FIRST_RUN=1 (`just first-run`), not on every local `bun test`.
const enabled = Boolean(process.env.CI || process.env.FIRST_RUN)

const ROOT = resolve(import.meta.dir, '..')
const CLI = join(ROOT, 'scripts/cli.ts')

/** What `create astro` writes: 2-space JSON, double quotes, tabs. */
const SITE: Record<string, string> = {
    'package.json': `{
  "name": "site",
  "type": "module",
  "version": "0.0.1",
  "scripts": {
    "dev": "astro dev",
    "build": "astro build",
    "preview": "astro preview",
    "astro": "astro"
  },
  "dependencies": {
    "astro": "^7.4.14"
  }
}
`,
    'astro.config.mjs': `// @ts-check
import { defineConfig } from 'astro/config';

// https://astro.build/config
export default defineConfig({});
`,
    'tsconfig.json': `{
  "extends": "astro/tsconfigs/strict",
  "include": [".astro/types.d.ts", "**/*"],
  "exclude": ["dist"]
}
`,
    'src/pages/index.astro': `---
---

<html lang="en">
\t<head>
\t\t<meta charset="utf-8" />
\t\t<title>Astro</title>
\t</head>
\t<body>
\t\t<h1>Astro</h1>
\t</body>
</html>
`,
}

const TOOL: Record<string, string> = {
    'package.json': `{
  "name": "tool",
  "type": "module",
  "private": true
}
`,
    'index.ts': 'console.log("hello")\n',
}

let tmp = ''
let tgz = ''
beforeAll(async () => {
    if (!enabled) return
    tmp = mkdtempSync(join(tmpdir(), 'voidflow-first-run-'))
    const r = await capture(
        ['bun', 'pm', 'pack', '--destination', tmp, '--quiet'],
        undefined,
        { cwd: ROOT },
    )
    if (r.code !== 0) throw new Error(`bun pm pack failed:\n${r.err}`)
    tgz = resolve(tmp, r.out.trim().split('\n').pop() as string)
}, 60_000)
afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
})

async function firstRun(
    kind: 'site' | 'node-tool',
    files: Record<string, string>,
) {
    const dir = join(tmp, kind)
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(dir, path, '..'), { recursive: true })
        writeFileSync(join(dir, path), text)
    }
    const step = async (...cmd: string[]) => {
        const r = await capture(cmd, undefined, {
            cwd: dir,
            timeoutMs: 120_000,
        })
        expect(r.code, `${cmd.join(' ')}\n${r.out}${r.err}`).toBe(0)
    }
    await step('git', 'init', '-q', '-b', 'main')
    // The README's steps 1 and 2.
    const init = ['--kind', kind, '--preset', 'files', '--apply']
    await step('bun', CLI, 'init', ...init, '--owner', '@octocat')

    // This checkout's version may not be published yet: install its tarball.
    // CI installs without the Socket scanner, so drop it here too.
    const manifest = join(dir, 'package.json')
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    pkg.devDependencies['@taraxvoid/voidflow'] = `file:${tgz}`
    writeFileSync(manifest, `${JSON.stringify(pkg, null, 2)}\n`)
    const bunfig = readFileSync(join(dir, 'bunfig.toml'), 'utf8')
    writeFileSync(
        join(dir, 'bunfig.toml'),
        bunfig.replace(/^scanner = .*\n/m, ''),
    )
    await step('bun', 'install')
    await step('bun', 'run', 'format')

    // What CI runs, in its order. `check:voidflow` needs a GitHub repo.
    await step('bun', 'install', '--frozen-lockfile')
    // Elsewhere, use the browser already installed.
    if (kind === 'site' && process.env.CI)
        await step('node_modules/.bin/playwright', 'install', 'chromium')
    const workflow = readFileSync(
        join(
            ROOT,
            `.github/workflows/${kind === 'site' ? 'site' : 'tool'}-ci.yml`,
        ),
        'utf8',
    )
    const names = workflow.split('for name in ')[1].split('; do')[0].split(' ')
    const ran: string[] = []
    for (const name of names) {
        const { scripts } = JSON.parse(readFileSync(manifest, 'utf8'))
        // The scheduled audits only warn, and check:voidflow is checked below.
        if (!scripts[name] || /a11y|lighthouse|voidflow/.test(name)) continue
        await step('bun', 'run', name)
        ran.push(name)
    }
    await step('node_modules/.bin/voidflow', 'validate')
    return ran
}

/** What `uv init --package` writes, but with quotes `ruff format` changes. */
const PY_TOOL: Record<string, string> = {
    'pyproject.toml': `[project]
name = "py-tool"
version = "0.1.0"
requires-python = ">=3.12"
dependencies = []

[build-system]
requires = ["uv_build"]
build-backend = "uv_build"
`,
    'src/py_tool/__init__.py': `def main() -> None:
    print('hello')
`,
}

/** The same for py-tool: init's next steps, then py-tool-ci.yml's own. */
async function firstPythonRun() {
    const dir = join(tmp, 'py-tool')
    for (const [path, text] of Object.entries(PY_TOOL)) {
        mkdirSync(join(dir, path, '..'), { recursive: true })
        writeFileSync(join(dir, path), text)
    }
    const step = async (...cmd: string[]) => {
        const r = await capture(cmd, undefined, {
            cwd: dir,
            timeoutMs: 120_000,
            env: { GITHUB_OUTPUT: join(tmp, 'py-tool-output') },
        })
        expect(r.code, `${cmd.join(' ')}\n${r.out}${r.err}`).toBe(0)
        return r.out
    }
    await step('git', 'init', '-q', '-b', 'main')
    const init = ['--kind', 'py-tool', '--preset', 'files', '--apply']
    const out = await step('bun', CLI, 'init', ...init, '--owner', '@octocat')
    const next = [...out.matchAll(/^ {2}(uv .*?)(?: {3}\(.*)?$/gm)]
    for (const [, cmd] of next) await step(...(cmd as string).split(' '))

    const workflow = Bun.YAML.parse(
        readFileSync(join(ROOT, '.github/workflows/py-tool-ci.yml'), 'utf8'),
    ) as any
    const steps: any[] = workflow.jobs.validate.steps
    const from = steps.findIndex(
        (s) => s.name === 'Install Python dependencies',
    )
    const ran: string[] = []
    for (const s of steps.slice(from).filter((s) => s.run)) {
        // Only when workflows changed, and it downloads arbitre with gh.
        if (s.name === 'Lint CI workflows') continue
        await step('bash', '-e', '-c', s.run)
        ran.push(s.name)
    }
    return { next: next.map(([, cmd]) => cmd), ran }
}

describe.skipIf(!enabled)('first CI run after the README setup', () => {
    test.concurrent('a new Astro site passes', async () => {
        expect(await firstRun('site', SITE)).toEqual([
            'lint',
            'check',
            'build',
            'check:licenses',
            'test:e2e:all',
        ])
    }, 300_000)
    test.concurrent('a new Python tool passes', async () => {
        const { next, ran } = await firstPythonRun()
        expect(next).toEqual([
            'uv add --dev ruff ty pytest',
            'uv lock',
            'uv run ruff format',
        ])
        expect(ran).toEqual([
            'Install Python dependencies',
            'Detect Python tools',
            'Lint',
            'Format',
            'Typecheck',
            'Test',
        ])
        const found = readFileSync(join(tmp, 'py-tool-output'), 'utf8')
        expect(found).toBe('ruff=true\nty=true\npytest=true\n')
    }, 300_000)
    test.concurrent('a new tool passes', async () => {
        expect(await firstRun('node-tool', TOOL)).toEqual([
            'lint',
            'check',
            'test',
            'check:licenses',
        ])
    }, 300_000)
})
