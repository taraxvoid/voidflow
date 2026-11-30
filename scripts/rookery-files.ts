/**
 * rookery files voidflow ships to the repos it sets up, vendored under
 * vendor/rookery/ at the rookery commit .github/workflows/sync-labels.yml
 * pins. build-templates.ts turns them into templates; this script keeps the
 * vendored copies in step with that pin.
 *
 *   bun scripts/rookery-files.ts           refresh vendor/rookery/ from the pin
 *   bun scripts/rookery-files.ts --check   fail when a copy differs (CI)
 *
 * Run it after a Renovate bump of the rookery pin; the CI check fails until
 * the copies match.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packageRoot } from './lib/package-root.ts'

/** Paths inside rookery, vendored at the same path under vendor/rookery/. */
export const ROOKERY_FILES = [
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/ISSUE_TEMPLATE/agent-task.yml',
    '.github/workflows/agent-dispatch.md',
] as const

export const VENDOR_DIR = 'vendor/rookery'

const PIN =
    /^\s+uses: taraxvoid\/rookery\/\.github\/workflows\/sync-labels-reusable\.yml@([0-9a-f]{40}) # (\S+)$/m

/** The rookery commit and ref name voidflow's own label sync pins. */
export function rookeryPin(root: string): { sha: string; ref: string } {
    const text = readFileSync(
        join(root, '.github/workflows/sync-labels.yml'),
        'utf8',
    )
    const m = PIN.exec(text)
    if (!m)
        throw new Error(
            'sync-labels.yml: no rookery pin (uses: taraxvoid/rookery/...@<sha> # <ref>)',
        )
    return { sha: m[1], ref: m[2] }
}

const RAW = new URL('https://raw.githubusercontent.com/taraxvoid/rookery/')

/**
 * One rookery file at a commit. The URL is built only from a 40-hex SHA (the
 * PIN regex) and a path from ROOKERY_FILES, and checked to stay on rookery's
 * raw host before it is fetched.
 */
async function upstream(
    sha: string,
    path: (typeof ROOKERY_FILES)[number],
): Promise<string> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`bad rookery SHA ${sha}`)
    const url = new URL(`${sha}/${path}`, RAW)
    if (url.origin !== RAW.origin || !url.pathname.startsWith(RAW.pathname))
        throw new Error(`${url} is outside ${RAW}`)
    // nosemgrep: rules_lgpl_javascript_ssrf_rule-node-ssrf -- fixed host, validated SHA, constant paths
    const r = await fetch(url)
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
    return r.text()
}

async function main(argv: string[]): Promise<number> {
    const check = argv.includes('--check')
    const root = packageRoot()
    const { sha, ref } = rookeryPin(root)
    let stale = 0
    for (const path of ROOKERY_FILES) {
        const want = await upstream(sha, path)
        const local = join(root, VENDOR_DIR, path)
        let have: string | null = null
        try {
            have = readFileSync(local, 'utf8')
        } catch {}
        if (have === want) continue
        if (check) {
            console.error(
                `${VENDOR_DIR}/${path} differs from rookery ${ref} (${sha.slice(0, 7)}); run bun scripts/rookery-files.ts`,
            )
            stale++
            continue
        }
        mkdirSync(dirname(local), { recursive: true })
        writeFileSync(local, want)
        console.log(`updated ${VENDOR_DIR}/${path} (rookery ${ref})`)
    }
    return stale > 0 ? 1 : 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    process.exit(await main(process.argv.slice(2)))
}
