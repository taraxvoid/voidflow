/**
 * Benchmarks of the CLI's CPU-bound steps, run under Node like `npx` runs the
 * CLI: `bun run bench`, or under CodSpeed:
 * `codspeed run --mode simulation -- bun run bench`.
 */
import { withCodSpeed } from '@codspeed/tinybench-plugin'
import { Bench } from 'tinybench'
import { register as cfTokens } from './cf-tokens.bench.ts'
import { register as checkLicenses } from './check-licenses.bench.ts'
import { register as config } from './config.bench.ts'
import { register as depsSignals } from './deps-signals.bench.ts'
import { register as init } from './init.bench.ts'

const bench = withCodSpeed(new Bench())

for (const register of [checkLicenses, depsSignals, config, cfTokens, init])
    register(bench)

await bench.run()
console.table(bench.table())
