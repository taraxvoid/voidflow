import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const actionDir = path.join(import.meta.dir, '../actions/cloudflare-deploy')
const SHA = 'a'.repeat(40)
const NEWER = 'b'.repeat(40)

// Runs the script with gh stubbed to print HEAD_SHA, or fail when it is empty.
function run(ref: string, head: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voidflow-stale-'))
    try {
        fs.writeFileSync(
            path.join(dir, 'gh'),
            `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/calls"\n[ -n "$HEAD_SHA" ] || exit 1\necho "$HEAD_SHA"\n`,
            { mode: 0o755 },
        )
        for (const f of ['calls', 'output'])
            fs.writeFileSync(path.join(dir, f), '')
        const r = Bun.spawnSync([path.join(actionDir, 'stale-check.sh')], {
            env: {
                PATH: `${dir}:${process.env.PATH}`,
                GITHUB_OUTPUT: path.join(dir, 'output'),
                REPO: 'o/r',
                REF: ref,
                SHA,
                HEAD_SHA: head,
            },
        })
        return {
            code: r.exitCode,
            log: r.stdout.toString(),
            calls: fs.readFileSync(path.join(dir, 'calls'), 'utf8'),
            output: fs.readFileSync(path.join(dir, 'output'), 'utf8'),
        }
    } finally {
        fs.rmSync(dir, { recursive: true })
    }
}

describe('stale-check.sh', () => {
    test('deploys the head of the branch', () => {
        const r = run('refs/heads/main', SHA)
        expect(r.code).toBe(0)
        expect(r.output).toBe('stale=false\n')
        expect(r.calls).toContain('repos/o/r/git/ref/heads/main ')
    })

    test('skips a commit the branch has moved past', () => {
        const r = run('refs/heads/main', NEWER)
        expect(r.code).toBe(0)
        expect(r.output).toBe('stale=true\n')
        expect(r.log).toContain('::notice title=Stale deploy skipped::')
    })

    test('keeps slashes in a branch name and encodes the rest', () => {
        expect(run('refs/heads/release/a#1', SHA).calls).toContain(
            'git/ref/heads/release/a%231 ',
        )
    })

    test('fails when the head cannot be read', () => {
        const r = run('refs/heads/main', '')
        expect(r.code).toBe(1)
        expect(r.output).toBe('')
        expect(r.log).toContain('contents: read')
    })

    test('deploys a tag without asking', () => {
        const r = run('refs/tags/v1', NEWER)
        expect(r.output).toBe('stale=false\n')
        expect(r.calls).toBe('')
    })
})

describe('cloudflare-deploy skip-stale', () => {
    const action = Bun.YAML.parse(
        fs.readFileSync(path.join(actionDir, 'action.yml'), 'utf8'),
    ) as any

    test('is off by default', () => {
        expect(action.inputs['skip-stale'].default).toBe('false')
    })

    test('runs first and gates every other step', () => {
        const [first, ...rest] = action.runs.steps
        expect(first.id).toBe('stale')
        expect(first.if).toContain("inputs.skip-stale == 'true'")
        for (const s of rest)
            expect(s.if).toContain("steps.stale.outputs.stale != 'true'")
    })
})
