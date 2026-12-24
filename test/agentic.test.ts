import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'

const read = (p: string) =>
    readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const yaml = (p: string): any => Bun.YAML.parse(read(p))
const frontmatter = (p: string): any => {
    const m = read(p).match(/^---\n([\s\S]*?)\n---\n/)
    if (!m) throw new Error(`${p} has no frontmatter`)
    return Bun.YAML.parse(m[1])
}

const BOTS = ['renovate[bot]', 'dependabot[bot]']

describe('agentic package (agentic/aw.yml)', () => {
    test('lists exactly the workflows in agentic/workflows', () => {
        const manifest = yaml('agentic/aw.yml')
        const onDisk = readdirSync(
            new URL('../agentic/workflows', import.meta.url),
        )
            .filter((f) => f.endsWith('.md'))
            .map((f) => `workflows/${f}`)
            .sort()
        expect(manifest['manifest-version']).toBe('1')
        expect([...manifest.includes].sort()).toEqual(onDisk)
    })

    // gh-aw >= 1.2 refuses a package without one ("missing required
    // README.md"), which broke `gh aw add taraxvoid/voidflow/agentic@...`.
    test('has the README.md gh-aw requires of a package', () => {
        const readme = read('agentic/README.md')
        for (const f of yaml('agentic/aw.yml').includes)
            expect(readme).toContain(f.replace(/^workflows\/|\.md$/g, ''))
        expect(readme).toContain('gh aw add taraxvoid/voidflow/agentic@vX.Y.Z')
    })
})

describe('deps-review agent', () => {
    const fm = frontmatter('agentic/workflows/deps-review.md')
    const outputs = fm['safe-outputs']

    test('only the dependency bots (or a manual run) start it', () => {
        expect(fm.on.bots).toEqual(BOTS)
        for (const bot of BOTS)
            expect(fm.if).toContain(
                `github.event.pull_request.user.login == '${bot}'`,
            )
        expect(fm.if).toContain("github.event_name == 'workflow_dispatch'")
    })

    // id-token: write mints the OIDC token for the keyless Anthropic exchange;
    // it grants nothing on the repo.
    test('the agent job only reads', () => {
        const { 'id-token': idToken, ...rest } = fm.permissions
        expect(idToken).toBe('write')
        for (const level of Object.values(rest)) expect(level).toBe('read')
        expect(fm.tools.github['read-only']).toBe(true)
    })

    test('runs Claude keyless, ids from Actions variables, with credit caps', () => {
        expect(fm.engine.id).toBe('claude')
        expect(fm.engine.auth).toEqual({
            type: 'github-oidc',
            provider: 'anthropic',
            audience: 'https://api.anthropic.com',
            'federation-rule-id': '${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}',
            'organization-id': '${{ vars.ANTHROPIC_ORGANIZATION_ID }}',
            'service-account-id': '${{ vars.ANTHROPIC_SERVICE_ACCOUNT_ID }}',
            'workspace-id': '${{ vars.ANTHROPIC_WORKSPACE_ID }}',
        })
        expect(fm['max-ai-credits']).toBe(50)
        expect(fm['max-daily-ai-credits']).toBe(200)
    })

    // It judges; Renovate and GitHub auto-merge act. Adding any write power is a major.
    test('the model never approves, merges, pushes or posts the check itself', () => {
        expect(Object.keys(outputs).sort()).toEqual([
            'add-comment',
            'add-labels',
            'jobs',
            'remove-labels',
        ])
        expect(Object.keys(outputs.jobs)).toEqual(['deps-gate'])
    })

    // Injected upstream text must not reach other issues or PRs.
    test('writes only to the PR under review, with a minimal shell', () => {
        for (const key of ['add-comment', 'add-labels', 'remove-labels']) {
            expect(outputs[key].target).toBe(
                '${{ github.event.pull_request.number || inputs.pr }}',
            )
        }
        expect(fm.tools.bash).toEqual(['grep:*', 'jq:*', 'git diff:*'])
    })

    // Renaming the labels breaks callers' filters.
    test('adds its two labels but can only remove low-risk (humans clear needs-you)', () => {
        expect(outputs['add-labels'].allowed).toEqual(['low-risk', 'needs-you'])
        expect(outputs['remove-labels'].allowed).toEqual(['low-risk'])
    })

    describe('deps-gate job (owns the deps-review check)', () => {
        const gate = outputs.jobs['deps-gate']
        const script = gate.steps.find((s: any) => s.name === 'Gate')

        test('can write checks and nothing else', () => {
            expect(gate.permissions).toEqual({
                contents: 'read',
                'pull-requests': 'read',
                checks: 'write',
            })
        })

        // The model can only make the gate stricter.
        test('posts success only when the model says low-risk and deps-signals is clean', () => {
            expect(script.run).toContain(
                '[ "$verdicts" = "low-risk" ] && [ "$clean" = "true" ]',
            )
            expect(script.run).toContain('conclusion=failure')
            expect(script.run).toContain('name: "deps-review"')
            expect(script.run).toContain(
                'deps-signals --base "$base" --head "$head"',
            )
        })

        // bun reads bunfig.toml (preload, registry) and .npmrc from the working
        // directory: in the PR checkout, the PR's code would run holding
        // checks: write.
        test('runs deps-signals outside the PR checkout', () => {
            const line = (script.run as string)
                .split('\n')
                .find((l) => l.includes('deps-signals --base'))
            expect(line).toContain(
                'cd "$RUNNER_TEMP" && GIT_DIR="$GITHUB_WORKSPACE/.git" bunx',
            )
        })

        test('evaluates the commit the agent reviewed and posts only while it is still the head', () => {
            expect(script.env.EVENT_HEAD).toBe(
                '${{ github.event.pull_request.head.sha }}',
            )
            expect(script.run).toContain('if [ "$(pr headRefOid)" != "$head" ]')
        })

        // release-please rewrites the marked line, so a release's workflow runs that release's deps-signals.
        test('runs the deps-signals of the voidflow release it ships in', () => {
            const pkg = JSON.parse(read('package.json'))
            expect(script.env.VOIDFLOW).toBe(pkg.version)
            expect(read('agentic/workflows/deps-review.md')).toContain(
                `VOIDFLOW: "${pkg.version}" # x-release-please-version`,
            )
            for (const f of ['main']) {
                const cfg = JSON.parse(read(`.release-please/${f}.json`))
                expect(cfg.packages['.']['extra-files']).toContainEqual({
                    type: 'generic',
                    path: 'agentic/workflows/deps-review.md',
                })
            }
            expect(pkg.bin['deps-signals']).toBe('dist/scripts/deps-signals.js')
            expect(pkg.files).toContain('dist')
        })
    })
})

describe('deps-review-gate.yml', () => {
    const wf = yaml('.github/workflows/deps-review-gate.yml')
    const jobs = Object.entries<any>(wf.jobs)

    // A skipped job named deps-review would count as a passing deps-review check.
    test('no job is named deps-review', () => {
        for (const [id, job] of jobs) {
            expect(id).not.toBe('deps-review')
            expect(job.name).not.toBe('deps-review')
        }
    })

    test('posts the check only on PRs the bots did not open', () => {
        const [, job] = jobs[0]
        expect(jobs).toHaveLength(1)
        for (const bot of BOTS)
            expect(job.if).toContain(
                `github.event.pull_request.user.login != '${bot}'`,
            )
        expect(job.steps[0].run).toContain('name: "deps-review"')
        // Reads the PR's files and package.json to tell dependency changes
        // apart. Granted on the job, none at the workflow level.
        expect(wf.permissions).toEqual({})
        expect(job.permissions).toEqual({
            checks: 'write',
            contents: 'read',
            'pull-requests': 'read',
        })
    })
})

// STABILITY.md, "Deprecation": still works, and says so where callers look.
describe('deps-review deprecation (#602)', () => {
    const warning =
        /echo "::warning title=voidflow deprecation::deps-review is deprecated .*#moving-off-deps-review"/

    test('both workflows annotate the run', () => {
        const agent = frontmatter('agentic/workflows/deps-review.md')
        const steps = agent['safe-outputs'].jobs['deps-gate'].steps
        expect(steps.find((s: any) => s.name === 'Gate').run).toMatch(warning)
        const wf = yaml('.github/workflows/deps-review-gate.yml')
        expect(wf.jobs['pass-through'].steps[0].run).toMatch(warning)
    })

    test('descriptions say deprecated', () => {
        expect(
            frontmatter('agentic/workflows/deps-review.md').description,
        ).toMatch(/^Deprecated/)
        expect(yaml('agentic/aw.yml').description).toContain('deprecated')
        expect(
            JSON.parse(read('deps-review-automerge.json')).description,
        ).toMatch(/^Deprecated/)
    })

    test('the page the warnings link to has that heading', () => {
        expect(read('docs/agentic.md')).toContain(
            '\n### Moving off deps-review\n',
        )
    })
})

describe('agentic-locks.yml', () => {
    test('defaults to the gh-aw version voidflow compiles its own package with', () => {
        const wf = yaml('.github/workflows/agentic-locks.yml')
        const ci = yaml('.github/workflows/ci.yml')
        const step = ci.jobs.validation.steps.find(
            (s: any) => s.name === 'Compile agentic package',
        )
        expect(wf.on.workflow_call.inputs['gh-aw-version'].default).toBe(
            step.env.GH_AW_VERSION,
        )
        expect(wf.permissions).toEqual({ contents: 'read' })
    })
})

describe('renovate preset (deps-review-automerge.json)', () => {
    const preset = JSON.parse(read('deps-review-automerge.json'))
    const [rule] = preset.packageRules

    // Lockfile maintenance is out: deps-signals can't verify transitive updates.
    test('automerges only low-risk update types on 1.0+ versions', () => {
        expect(preset.packageRules).toHaveLength(1)
        expect(rule.matchUpdateTypes).toEqual([
            'patch',
            'minor',
            'digest',
            'pin',
        ])
        expect(rule.matchCurrentVersion).toBe('!/^0/')
        expect(rule.automerge).toBe(true)
    })

    // GitHub auto-merge waits for required checks on the current head; Renovate's
    // own merge only sees checks that already exist, which races the agent.
    test('hands the merge to GitHub auto-merge', () => {
        expect(rule.platformAutomerge).toBe(true)
    })

    test('the base preset does not automerge on its own', () => {
        const base = JSON.parse(read('default.json'))
        expect(base.automerge ?? false).toBe(false)
        for (const r of base.packageRules)
            expect(r.automerge ?? false).toBe(false)
    })
})
