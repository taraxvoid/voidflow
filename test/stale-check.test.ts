import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

const actionUrl = new URL('../actions/cloudflare-deploy/', import.meta.url)
const SHA = 'a'.repeat(40)
const NEWER = 'b'.repeat(40)

// Runs the script with gh as an exported bash function: it logs its arguments
// to stderr and prints HEAD_SHA, or fails when that is empty. The step output
// goes to stdout, next to the notices.
function run(ref: string, head: string) {
    const r = Bun.spawnSync(
        [
            'bash',
            '-c',
            'gh() { echo "gh $*" >&2; [ -n "$HEAD_SHA" ] && echo "$HEAD_SHA"; }; export -f gh; "$0"',
            fileURLToPath(new URL('stale-check.sh', actionUrl)),
        ],
        {
            env: {
                PATH: process.env.PATH,
                GITHUB_OUTPUT: '/dev/stdout',
                REPO: 'o/r',
                REF: ref,
                SHA,
                HEAD_SHA: head,
            },
        },
    )
    const lines = r.stdout.toString().split('\n')
    return {
        code: r.exitCode,
        log: lines.filter((l) => l.startsWith('::')).join('\n'),
        calls: r.stderr.toString(),
        output: lines.filter((l) => l.startsWith('stale=')).join('\n'),
    }
}

describe('stale-check.sh', () => {
    test('deploys the head of the branch', () => {
        const r = run('refs/heads/main', SHA)
        expect(r.code).toBe(0)
        expect(r.output).toBe('stale=false')
        expect(r.calls).toContain('repos/o/r/git/ref/heads/main ')
    })

    test('skips a commit the branch has moved past', () => {
        const r = run('refs/heads/main', NEWER)
        expect(r.code).toBe(0)
        expect(r.output).toBe('stale=true')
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
        expect(r.output).toBe('stale=false')
        expect(r.calls).toBe('')
    })
})

describe('cloudflare-deploy skip-stale', async () => {
    const action = Bun.YAML.parse(
        await Bun.file(new URL('action.yml', actionUrl)).text(),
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
