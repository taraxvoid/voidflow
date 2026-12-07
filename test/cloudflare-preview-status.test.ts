import { describe, expect, test } from 'bun:test'
import {
    chmodSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const action: any = Bun.YAML.parse(
    readFileSync(
        new URL('../actions/cloudflare-preview/action.yml', import.meta.url),
        'utf8',
    ),
)
const named = (name: string) =>
    action.runs.steps.find((s: any) => s.name === name)

const PENDING = 'Preview status pending'
const FINAL = 'Set Preview commit status'

// Runs a step's script with a fake gh that records its arguments.
function run(name: string, env: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'voidflow-status-'))
    const gh = join(dir, 'gh')
    writeFileSync(
        gh,
        ['#!/usr/bin/env bash', `echo "$*" >> "${dir}/args"`, ''].join('\n'),
    )
    chmodSync(gh, 0o755)
    const proc = Bun.spawnSync(['bash', '-c', named(name).run], {
        env: {
            PATH: `${dir}:${process.env.PATH}`,
            GH_REPO: 'o/r',
            SHA: 'abc123',
            CONTEXT: 'deploy/preview',
            ...env,
        },
    })
    const file = join(dir, 'args')
    return {
        code: proc.exitCode,
        args: existsSync(file) ? readFileSync(file, 'utf8') : '',
    }
}

describe('cloudflare-preview commit status', () => {
    test('is off unless status-context is set, and never runs on delete', () => {
        expect(action.inputs['status-context'].default).toBe('')
        for (const name of [PENDING, FINAL]) {
            const cond = named(name).if
            expect(cond).toContain("inputs.status-context != ''")
            expect(cond).toContain("inputs.delete != 'true'")
        }
    })

    test('the final status runs even when the deploy failed', () => {
        expect(named(FINAL).if).toContain('always()')
    })

    test('pending sets no target_url', () => {
        const { code, args } = run(PENDING, {})
        expect(code).toBe(0)
        expect(args).toContain('repos/o/r/statuses/abc123')
        expect(args).toContain('state=pending')
        expect(args).toContain('context=deploy/preview')
        expect(args).not.toContain('target_url')
    })

    test('success carries the Preview URL as target_url', () => {
        const { args } = run(FINAL, {
            PARSE_OUTCOME: 'success',
            PREVIEW_URL: 'https://p.workers.dev',
        })
        expect(args).toContain('state=success')
        expect(args).toContain('target_url=https://p.workers.dev')
    })

    test('a failed deploy sets error', () => {
        const { args } = run(FINAL, {
            PARSE_OUTCOME: 'skipped',
            PREVIEW_URL: '',
        })
        expect(args).toContain('state=error')
        expect(args).not.toContain('target_url')
    })
})
