import { describe, expect, test } from 'bun:test'
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const read = (p: string) =>
    readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const action: any = Bun.YAML.parse(
    read('actions/cloudflare-preview/action.yml'),
)
const step = (id: string) => action.runs.steps.find((s: any) => s.id === id)

function run(script: string, env: Record<string, string>, cwd?: string) {
    const dir = mkdtempSync(join(tmpdir(), 'voidflow-preview-'))
    const out = join(dir, 'output')
    const proc = Bun.spawnSync(['bash', '-c', script], {
        cwd,
        env: {
            PATH: process.env.PATH,
            GITHUB_OUTPUT: out,
            RUNNER_TEMP: dir,
            ...env,
        },
    })
    const lines = existsSync(out)
        ? readFileSync(out, 'utf8').trim().split('\n')
        : []
    const outputs = Object.fromEntries(
        lines
            .filter(Boolean)
            .map((l) => [
                l.slice(0, l.indexOf('=')),
                l.slice(l.indexOf('=') + 1),
            ]),
    )
    return {
        code: proc.exitCode,
        outputs,
        dir,
        out: proc.stdout.toString(),
        err: proc.stderr.toString(),
    }
}

const resolve = (env: Record<string, string>) =>
    run(step('resolve').run, {
        INPUT_NAME: '',
        INPUT_DELETE: 'false',
        INPUT_ENV: '',
        INPUT_WORKER: '',
        SECRETS: '',
        PR_NUMBER: '',
        REF_NAME: '',
        TOKEN_SET: 'true',
        ...env,
    })

describe('cloudflare-preview resolve step', () => {
    test('names the Preview after the pull request', () => {
        expect(
            resolve({ PR_NUMBER: '42', REF_NAME: 'feat/x' }).outputs,
        ).toEqual({
            name: 'pr-42',
            cmd: 'preview --name pr-42 --json',
        })
    })

    test('warns when the Preview goes under the production Worker', () => {
        const warning = 'Preview on the production Worker'
        const pr = { PR_NUMBER: '1' }
        expect(resolve(pr).out).toContain(warning)
        const quiet: Record<string, string>[] = [
            { INPUT_ENV: 'preview' },
            { INPUT_DELETE: 'true' },
        ]
        for (const env of quiet)
            expect(resolve({ ...pr, ...env }).out).not.toContain(warning)
    })

    test('falls back to a hostname-safe branch name outside pull requests', () => {
        expect(resolve({ REF_NAME: 'Feat/Some_Thing--' }).outputs.name).toBe(
            'feat-some-thing',
        )
    })

    test('an explicit name wins', () => {
        expect(
            resolve({ INPUT_NAME: 'staging', PR_NUMBER: '42' }).outputs.name,
        ).toBe('staging')
    })

    test('fails when no name can be derived', () => {
        expect(resolve({}).code).toBe(1)
    })

    test('delete builds a non-interactive delete', () => {
        expect(
            resolve({ PR_NUMBER: '7', INPUT_DELETE: 'true' }).outputs.cmd,
        ).toBe('preview delete --name pr-7 --skip-confirmation')
    })

    test('env targets that wrangler environment on deploy and delete', () => {
        expect(
            resolve({ PR_NUMBER: '7', INPUT_ENV: 'preview' }).outputs.cmd,
        ).toBe('preview --env preview --name pr-7 --json')
        expect(
            resolve({
                PR_NUMBER: '7',
                INPUT_ENV: 'preview',
                INPUT_DELETE: 'true',
            }).outputs.cmd,
        ).toBe('preview delete --env preview --name pr-7 --skip-confirmation')
    })

    test('delete with worker names the Worker instead of reading the config', () => {
        expect(
            resolve({
                PR_NUMBER: '7',
                INPUT_ENV: 'preview',
                INPUT_DELETE: 'true',
                INPUT_WORKER: 'site-preview',
            }).outputs.cmd,
        ).toBe(
            'preview delete --worker-name site-preview --name pr-7 --skip-confirmation',
        )
    })

    test('worker does not change the deploy command', () => {
        expect(
            resolve({
                PR_NUMBER: '7',
                INPUT_ENV: 'preview',
                INPUT_WORKER: 'site-preview',
            }).outputs.cmd,
        ).toBe('preview --env preview --name pr-7 --json')
    })

    test('rejects a worker that is not a plain name on delete', () => {
        expect(
            resolve({
                PR_NUMBER: '7',
                INPUT_DELETE: 'true',
                INPUT_WORKER: 'site --config x',
            }).code,
        ).toBe(1)
    })

    test('rejects an env that is not a plain name', () => {
        expect(
            resolve({ PR_NUMBER: '7', INPUT_ENV: 'preview --config x' }).code,
        ).toBe(1)
    })

    test('an empty token fails before wrangler, naming the environment secret', () => {
        const r = resolve({
            PR_NUMBER: '7',
            INPUT_ENV: 'preview',
            TOKEN_SET: 'false',
        })
        expect(r.code).toBe(1)
        expect(r.outputs).toEqual({})
        expect(r.err).toContain('environment: preview')
        expect(r.err).toContain(
            "CLOUDFLARE_API_TOKEN exists in the 'preview' environment",
        )
        expect(r.err).toContain('voidflow apply tokens')
    })

    test('secrets go to a private file passed with --secrets-file', () => {
        const { outputs, dir } = resolve({
            PR_NUMBER: '7',
            SECRETS: 'A=1\nB=2',
        })
        const file = join(dir, 'voidflow-preview-secrets.env')
        expect(outputs.cmd).toBe(
            `preview --name pr-7 --json --secrets-file ${file}`,
        )
        expect(readFileSync(file, 'utf8')).toBe('A=1\nB=2\n')
        expect(statSync(file).mode & 0o777).toBe(0o600)
    })
})

describe('cloudflare-preview failure hints', () => {
    const explain = (INPUT_ENV: string) =>
        run(step('explain').run, { INPUT_ENV })

    test('runs only when the wrangler step failed, never on delete', () => {
        expect(step('explain').if).toBe(
            "${{ failure() && inputs.delete != 'true' && steps.preview.outcome == 'failure' }}",
        )
    })

    test('with env, lists the default-branch block, the deploy and the token', () => {
        const { code, err } = explain('preview')
        expect(code).toBe(0)
        expect(err).toStartWith('::error::wrangler preview failed')
        expect(err).toContain(
            'env.preview block is in the wrangler config on the default branch',
        )
        expect(err).toContain("'wrangler deploy --env preview'")
        expect(err).toContain(
            "'--local-wrangler preview' if the block is not merged",
        )
        expect(err).toContain(
            "CLOUDFLARE_API_TOKEN in the 'preview' environment",
        )
        expect(err.indexOf('default branch')).toBeLessThan(
            err.indexOf('wrangler deploy'),
        )
    })

    test('without env, points at the production Worker', () => {
        const { err } = explain('')
        expect(err).not.toContain('env.')
        expect(err).toContain(
            "the production Worker has a deployed script, from 'wrangler deploy'",
        )
    })
})

describe('cloudflare-preview delete step', () => {
    // A fake npx that records its arguments, prints FAKE_STDERR to stderr
    // and exits with the given code.
    const del = (
        stderr: string,
        exit: number,
        opts: { config?: boolean; worker?: string; sub?: string } = {},
    ) => {
        const bin = mkdtempSync(join(tmpdir(), 'voidflow-npx-'))
        const root = mkdtempSync(join(tmpdir(), 'voidflow-project-'))
        if (opts.config ?? true)
            writeFileSync(join(root, 'wrangler.jsonc'), '{}')
        const cwd = opts.sub ? join(root, opts.sub) : root
        mkdirSync(cwd, { recursive: true })
        const npx = join(bin, 'npx')
        writeFileSync(
            npx,
            [
                '#!/usr/bin/env bash',
                `echo "$*" > "${bin}/args"`,
                `printf '%s\\n' "$FAKE_STDERR" >&2`,
                `exit ${exit}`,
                '',
            ].join('\n'),
        )
        chmodSync(npx, 0o755)
        const r = run(
            step('delete').run,
            {
                PATH: `${bin}:${process.env.PATH}`,
                CMD: 'preview delete --env preview --name pr-7 --skip-confirmation',
                PREVIEW_NAME: 'pr-7',
                WORKER: opts.worker ?? '',
                INPUT_ENV: 'preview',
                FAKE_STDERR: stderr,
            },
            cwd,
        )
        const args = join(bin, 'args')
        return {
            ...r,
            args: existsSync(args) ? readFileSync(args, 'utf8').trim() : null,
        }
    }

    test('without worker or a wrangler config, fails before wrangler and says what to pass', () => {
        const r = del('', 0, { config: false })
        expect(r.code).toBe(1)
        expect(r.args).toBeNull()
        expect(r.err).toContain('No wrangler config')
        expect(r.err).toContain('worker: <name>-preview')
        expect(r.err).toContain('actions/checkout')
    })

    test('finds a wrangler config in a parent directory, as wrangler does', () => {
        const r = del('', 0, { sub: 'packages/app' })
        expect(r.code).toBe(0)
        expect(r.args).not.toBeNull()
    })

    test('with worker, needs no wrangler config', () => {
        const r = del('', 0, { config: false, worker: 'site-preview' })
        expect(r.code).toBe(0)
        expect(r.args).not.toBeNull()
    })

    test('runs only on delete, and the Preview step only without it', () => {
        expect(step('delete').if).toBe("${{ inputs.delete == 'true' }}")
        expect(step('preview').if).toBe("${{ inputs.delete != 'true' }}")
    })

    test("runs the resolved command with the project's wrangler", () => {
        const r = del('', 0)
        expect(r.code).toBe(0)
        expect(r.args).toBe(
            '--no-install wrangler preview delete --env preview --name pr-7 --skip-confirmation',
        )
    })

    test('a Preview that does not exist counts as deleted', () => {
        const r = del(
            'A request to the Cloudflare API (/accounts/x/workers/workers/site-preview/previews/pr-7) failed.\n  Preview not found. [code: 10025]',
            1,
        )
        expect(r.code).toBe(0)
        expect(r.err).toContain('Preview not found. [code: 10025]')
        expect(r.err).toContain('::notice::Preview pr-7 does not exist')
    })

    test('any other error still fails, with wrangler output shown', () => {
        const r = del('Authentication error [code: 10000]', 1)
        expect(r.code).toBe(1)
        expect(r.err).toContain('Authentication error [code: 10000]')
        expect(r.err).not.toContain('::notice::')
    })
})

describe('cloudflare-preview parse step', () => {
    const parse = (env: Record<string, string>) =>
        run(step('parse').run, {
            PREVIEW_URL: '',
            DEPLOYMENT_URL: '',
            INPUT_ENV: '',
            ...env,
        })

    test("reads wrangler-action's preview outputs, never its command-output", () => {
        const env = step('parse').env
        expect(env.PREVIEW_URL).toBe('${{ steps.preview.outputs.preview-url }}')
        expect(env.DEPLOYMENT_URL).toBe(
            '${{ steps.preview.outputs.preview-deployment-url }}',
        )
        // command-output is all of wrangler's stdout, which for a large Worker
        // is past Linux's 128 KiB limit on one environment variable (#528).
        expect(JSON.stringify(action)).not.toContain('command-output')
    })

    test('passes both URLs through', () => {
        expect(
            parse({
                PREVIEW_URL: 'https://pr-42-site.acct.workers.dev',
                DEPLOYMENT_URL: 'https://abc123-pr-42-site.acct.workers.dev',
            }).outputs,
        ).toEqual({
            url: 'https://pr-42-site.acct.workers.dev',
            'deployment-url': 'https://abc123-pr-42-site.acct.workers.dev',
        })
    })

    test('a missing deployment URL is not an error', () => {
        expect(parse({ PREVIEW_URL: 'https://x.workers.dev' }).outputs).toEqual(
            { url: 'https://x.workers.dev', 'deployment-url': '' },
        )
    })

    test('with no Preview URL, fails naming the deploy that turns workers.dev on', () => {
        const withEnv = parse({ INPUT_ENV: 'preview' })
        expect(withEnv.code).toBe(1)
        expect(withEnv.outputs).toEqual({})
        expect(withEnv.err).toContain("'wrangler deploy --env preview'")
        expect(withEnv.err).toContain('4.136.3')
        expect(parse({}).err).toContain("'wrangler deploy'")
    })
})

describe('cloudflare-preview action shape', () => {
    test('every action is pinned to a full SHA', () => {
        for (const s of action.runs.steps.filter((s: any) => s.uses))
            expect(s.uses).toMatch(/@[0-9a-f]{40}$/)
    })

    test('uses the same wrangler-action pin as cloudflare-deploy', () => {
        const deploy: any = Bun.YAML.parse(
            read('actions/cloudflare-deploy/action.yml'),
        )
        const pin = (a: any) =>
            a.runs.steps.find((s: any) =>
                s.uses?.startsWith('cloudflare/wrangler-action@'),
            ).uses
        expect(pin(action)).toBe(pin(deploy))
    })

    test('both actions run wrangler with npm, never a lockfile-inferred manager', () => {
        const deploy: any = Bun.YAML.parse(
            read('actions/cloudflare-deploy/action.yml'),
        )
        const w = (a: any) =>
            a.runs.steps.find((s: any) =>
                s.uses?.startsWith('cloudflare/wrangler-action@'),
            ).with
        expect(w(action).packageManager).toBe('npm')
        expect(w(deploy).packageManager).toBe('npm')
    })

    test('the secrets file is removed even when the deploy fails', () => {
        const rm = action.runs.steps.find(
            (s: any) => s.name === 'Remove secrets file',
        )
        expect(rm.if).toContain('always()')
    })
})

describe('cloudflare-preview comment', () => {
    // A fake gh: a listing prints FAKE_LIST (what the --jq filter would
    // give), a PATCH or POST records its endpoint and body.
    const comment = (env: Record<string, string>, existing?: string) => {
        const bin = mkdtempSync(join(tmpdir(), 'voidflow-gh-'))
        const gh = join(bin, 'gh')
        writeFileSync(
            gh,
            [
                '#!/usr/bin/env bash',
                'if [ "$2" = "-X" ]; then',
                `  echo "$3 $4" > "${bin}/call"`,
                `  printf '%s' "\${6#body=}" > "${bin}/body"`,
                'else',
                `  printf '%s' "$FAKE_LIST"`,
                'fi',
                '',
            ].join('\n'),
        )
        chmodSync(gh, 0o755)
        const list = existing
            ? Buffer.from(JSON.stringify({ id: 99, body: existing })).toString(
                  'base64',
              )
            : ''
        const r = run(read('actions/cloudflare-preview/comment.sh'), {
            PATH: `${bin}:${process.env.PATH}`,
            GH_REPO: 'o/r',
            PR_NUMBER: '7',
            PREVIEW_NAME: 'pr-7',
            SHA: 'abcdef1234567890',
            GITHUB_RUN_ID: '123',
            FAKE_LIST: list,
            ...env,
        })
        const out = (f: string) =>
            existsSync(join(bin, f))
                ? readFileSync(join(bin, f), 'utf8').trim()
                : ''
        return { ...r, call: out('call'), body: out('body') }
    }

    test('runs on success, failure and delete, never on a cancelled run', () => {
        const s = step('comment')
        expect(s.if).toContain('!cancelled()')
        expect(s.if).toContain("steps.delete.outcome == 'success'")
        expect(s.env.STATE).toContain("'deleted'")
        expect(s.env.STATE).toContain("'failed'")
    })

    test('a first ready Preview posts a table with both URLs and the commit', () => {
        const r = comment({
            STATE: 'ready',
            INPUT_ENV: 'preview',
            PREVIEW_URL: 'https://pr-7-site.acct.workers.dev',
            DEPLOYMENT_URL: 'https://abc-pr-7-site.acct.workers.dev',
        })
        expect(r.code).toBe(0)
        expect(r.call).toBe('POST repos/o/r/issues/7/comments')
        expect(r.body).toStartWith(
            '<!-- voidflow-cloudflare-preview:pr-7 -->\n<!-- voidflow-preview-url:https://pr-7-site.acct.workers.dev -->',
        )
        expect(r.body).toContain('### Cloudflare Preview ready')
        expect(r.body).toContain(
            '| Name | Status | Preview | Commit | Updated |',
        )
        expect(r.body).toContain(
            '[pr-7-site.acct.workers.dev](https://pr-7-site.acct.workers.dev)',
        )
        expect(r.body).toContain(
            '[this deployment](https://abc-pr-7-site.acct.workers.dev)',
        )
        expect(r.body).toContain(
            '[`abcdef1`](https://github.com/o/r/pull/7/commits/abcdef1234567890)',
        )
        expect(r.body).toContain('(env `preview`)')
        expect(r.body).toContain('https://github.com/o/r/actions/runs/123')
    })

    test('a later push edits the existing comment', () => {
        const r = comment(
            { STATE: 'ready', PREVIEW_URL: 'https://x.workers.dev' },
            '<!-- voidflow-cloudflare-preview:pr-7 -->\nPreview: old',
        )
        expect(r.call).toBe('PATCH repos/o/r/issues/comments/99')
    })

    test('a failed build keeps pointing at the last good Preview', () => {
        const r = comment(
            { STATE: 'failed' },
            '<!-- voidflow-cloudflare-preview:pr-7 -->\n<!-- voidflow-preview-url:https://old.workers.dev -->\n### Cloudflare Preview ready',
        )
        expect(r.call).toBe('PATCH repos/o/r/issues/comments/99')
        expect(r.body).toContain('### Cloudflare Preview failed')
        expect(r.body).toContain(
            '[logs](https://github.com/o/r/actions/runs/123)',
        )
        expect(r.body).toContain('[old.workers.dev](https://old.workers.dev)')
        expect(r.body).toContain(
            '<!-- voidflow-preview-url:https://old.workers.dev -->',
        )
    })

    test('a first build that fails says no Preview exists yet', () => {
        const r = comment({ STATE: 'failed' })
        expect(r.call).toBe('POST repos/o/r/issues/7/comments')
        expect(r.body).toContain('none yet')
        expect(r.body).not.toContain('voidflow-preview-url')
    })

    test('delete marks the comment deleted and drops the link', () => {
        const r = comment(
            { STATE: 'deleted' },
            '<!-- voidflow-cloudflare-preview:pr-7 -->\n<!-- voidflow-preview-url:https://old.workers.dev -->',
        )
        expect(r.call).toBe('PATCH repos/o/r/issues/comments/99')
        expect(r.body).toContain('### Cloudflare Preview deleted')
        expect(r.body).not.toContain('old.workers.dev')
    })

    test('delete with no comment posts nothing', () => {
        const r = comment({ STATE: 'deleted' })
        expect(r.code).toBe(0)
        expect(r.call).toBe('')
    })
})
