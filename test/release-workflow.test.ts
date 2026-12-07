import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const text = readFileSync(
    new URL('../.github/workflows/release-please.yml', import.meta.url),
    'utf8',
)
const wf: any = Bun.YAML.parse(text)
const job = wf.jobs.publish
const steps: any[] = job.steps
const index = (name: string) => {
    const i = steps.findIndex((s) => s.name === name)
    expect(i, name).toBeGreaterThanOrEqual(0)
    return i
}
const PUBLISHES = [
    'Publish @taraxvoid/voidflow to NPM (scoped canonical package)',
    'Publish voidflow (unscoped mirror)',
]

// `gh attestation verify <tarball from npm>` only passes if the bytes on npm
// are the bytes that were attested, so the job must attest the packed file and
// publish that same file, never re-pack in `npm publish`.
describe('release-please.yml publish: npm tarballs are attested', () => {
    test('can write attestations, and nothing broader', () => {
        expect(job.permissions).toEqual({
            contents: 'read',
            'id-token': 'write',
            attestations: 'write',
        })
    })

    test('attests the packed tarballs with a pinned actions/attest', () => {
        const attest = steps[index('Attest npm tarballs')]
        expect(attest.uses).toMatch(/^actions\/attest@v\d+\.\d+\.\d+$/)
        expect(attest.with['subject-path']).toBe(
            '${{ runner.temp }}/npm-pack/*.tgz',
        )
        expect(steps[index('Pack npm tarballs')].env.PACK_DIR).toBe(
            '${{ runner.temp }}/npm-pack',
        )
    })

    test('skips attesting on a dry run or when nothing was packed', () => {
        const cond = steps[index('Attest npm tarballs')].if
        expect(cond).toContain('!inputs.dry-run')
        expect(cond).toContain("steps.pack.outputs.scoped != ''")
        expect(cond).toContain("steps.pack.outputs.mirror != ''")
    })

    // dist/ (the voidflow bin, the fleet exports' Node entry points) is
    // gitignored, and npm skips `prepack` under --ignore-scripts, so the job
    // builds before packing and checks each bin made it into the tarball.
    test('builds dist before packing, and checks every bin is packed', () => {
        expect(index('Build dist')).toBeLessThan(index('Pack npm tarballs'))
        expect(steps[index('Build dist')].run).toContain('bun run build')
        const pack: string = steps[index('Pack npm tarballs')].run
        expect(pack).toContain('.bin // {} | .[]')
        expect(pack).toContain('tar -tzf "$file" "package/${bin}"')
    })

    test('packs, then attests, before anything is published', () => {
        const attest = index('Attest npm tarballs')
        expect(index('Pack npm tarballs')).toBeLessThan(attest)
        expect(attest).toBeLessThan(index('Publish @taraxvoid/voidflow to JSR'))
        for (const name of PUBLISHES) expect(attest).toBeLessThan(index(name))
    })

    test('each npm publish uploads its packed tarball', () => {
        const [scoped, mirror] = PUBLISHES.map((n) => steps[index(n)])
        expect(scoped.env.TARBALL).toBe('${{ steps.pack.outputs.scoped }}')
        expect(mirror.env.TARBALL).toBe('${{ steps.pack.outputs.mirror }}')
        for (const s of [scoped, mirror]) {
            expect(s.if).toBe(
                `${s.env.TARBALL.replace(/^\$\{\{ | \}\}$/g, '')} != ''`,
            )
            // Staged: a human approves each version with 2FA before it goes live.
            expect(s.run).toContain('npm stage publish "$TARBALL" ')
            expect(s.run).not.toMatch(/(^|\s)npm publish /m)
            expect(s.run).not.toContain('npm pkg set')
        }
    })

    test('the mirror README is the pointer blurb followed by the full README', () => {
        const run: string = steps[index('Pack npm tarballs')].run
        expect(run).toContain('cat scripts/mirror-readme.md; printf')
        expect(run).toContain('tail -n +2 README.md')
    })

    test('the mirror is packed from a restored tree, so JSR gets the real README', () => {
        const run: string = steps[index('Pack npm tarballs')].run
        expect(
            run.indexOf('git checkout -- package.json README.md'),
        ).toBeGreaterThan(
            run.indexOf('cp "$PACK_DIR/mirror-README.md" README.md'),
        )
    })
})

describe('release-please.yml: one trunk, canaries on demand', () => {
    test('runs on main only, no back-merge job', () => {
        expect(wf.on.push.branches).toEqual(['main'])
        expect(wf.jobs['back-merge']).toBeUndefined()
    })

    test('dispatch takes a tag or canary, neither required by the schema', () => {
        const inputs = wf.on.workflow_dispatch.inputs
        expect(inputs.canary.type).toBe('boolean')
        expect(inputs.tag.required).toBe(false)
    })

    test('the canary job runs only for a canary dispatch and feeds publish', () => {
        const canary = wf.jobs.canary
        expect(canary.if).toContain('inputs.canary')
        expect(canary.if).toContain("needs.channel.outputs.kind == 'canary'")
        expect(wf.jobs.publish.needs).toContain('canary')
        expect(wf.jobs.publish.if).toContain('needs.canary.outputs.tag_name')
    })

    test('a canary dry run pushes nothing', () => {
        const cut: string = wf.jobs.canary.steps.find(
            (s: any) => s.id === 'cut',
        ).run
        expect(cut.indexOf('DRY_RUN')).toBeLessThan(cut.indexOf('git push'))
        expect(cut).toContain('--prerelease --verify-tag')
    })

    // Without `ref:`, actions/checkout moves origin/<branch> back to the commit
    // that triggered the run, behind a tag release-please made later (v1.13.0).
    test('the channel check sees the branch tip, not the triggering commit', () => {
        expect(steps[0].uses).toStartWith('actions/checkout@')
        expect(steps[0].with.ref).toBe('${{ github.ref }}')
        expect(steps[0].with['fetch-depth']).toBe(0)
    })

    test('the channel check handles canary tags by their parent', () => {
        const check: string =
            steps[index('Check tag belongs to this channel')].run
        expect(check).toContain('--canary')
        expect(check).toContain('${commit}^1')
    })
})
