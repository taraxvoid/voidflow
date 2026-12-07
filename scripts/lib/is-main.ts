/**
 * Whether the module at `url` (its `import.meta.url`) is the script this
 * process was started with, under Bun or Node, directly or through a
 * node_modules/.bin symlink. Not `import.meta.main`: `bun build --target=node`
 * compiles that to a check that is always true in an ES module, which would
 * run a bin's main() whenever a test imports it.
 */
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function isMain(url: string): boolean {
    const script = process.argv[1]
    if (!script) return false
    try {
        return realpathSync(script) === realpathSync(fileURLToPath(url))
    } catch {
        return false
    }
}
