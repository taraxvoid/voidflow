/**
 * `check-licenses` runs in every caller's CI over each installed package:
 * the reported and the declared license, each parsed as an SPDX expression.
 */
import type { Bench } from 'tinybench'
import { isBlocked, packageBlocked } from '../scripts/check-licenses.ts'

// Roughly the mix license-checker reports for a 1,000-package node_modules.
const MIX: Array<[string | string[], number]> = [
    ['MIT', 700],
    ['ISC', 100],
    ['Apache-2.0', 70],
    ['BSD-3-Clause', 30],
    ['BSD-2-Clause', 25],
    ['(MIT OR Apache-2.0)', 15],
    ['MIT*', 10],
    ['BlueOak-1.0.0', 8],
    ['0BSD', 8],
    ['Python-2.0', 2],
    ['CC0-1.0', 5],
    ['CC-BY-4.0', 3],
    ['(MIT OR CC0-1.0)', 3],
    ['(BSD-2-Clause OR MIT OR Apache-2.0)', 3],
    ['Apache-2.0 WITH LLVM-exception', 2],
    ['(MIT AND Zlib)', 2],
    ['(MIT AND BSD-3-Clause)', 2],
    ['LGPL-3.0-or-later', 2],
    ['MPL-2.0', 3],
    [['MIT', 'Apache2'], 2],
    ['UNKNOWN', 2],
    ['Custom: https://example.com/LICENSE', 1],
    ['(GPL-2.0-only OR MIT)', 1],
]

const LICENSES: Array<string | string[]> = MIX.flatMap(([l, n]) =>
    Array.from({ length: n }, () => l),
)

const EXPRESSIONS = [
    'MIT',
    '(MIT OR Apache-2.0)',
    '(BSD-2-Clause OR MIT OR Apache-2.0)',
    'Apache-2.0 WITH LLVM-exception',
    '((MIT AND Zlib) OR (GPL-3.0+ AND Commons Clause v1.0))',
    'SSPL-1.0',
    'PolyForm-Noncommercial-1.0.0',
    '(MIT OR',
]

export function register(bench: Bench) {
    bench
        .add('check-licenses: packageBlocked over 1,000 packages', () => {
            let hits = 0
            for (const l of LICENSES) if (packageBlocked(l)) hits++
            return hits
        })
        .add('check-licenses: isBlocked on SPDX expressions', () => {
            let hits = 0
            for (const e of EXPRESSIONS) if (isBlocked(e)) hits++
            return hits
        })
}
