/**
 * Add settings to a hand-edited voidflow.config.ts by inserting text only:
 * every character already in the file stays, in order, so comments and
 * layout survive. Anything outside the plain shape init writes (an
 * `export default { ... }` object literal, `settings` an object literal,
 * `enable`/`skip` arrays of string literals) returns null, and the caller
 * falls back to telling the user what to add.
 * node: APIs only, so the CLI runs under Node as well as Bun.
 */

export type SettingsAdd = { enable: string[]; skip: string[] }

type Tok = { t: string; s: number; e: number; str?: true }

const PUNCT = new Set(['{', '}', '[', ']', '(', ')', ',', ':', ';'])

/** Significant tokens; comments and whitespace dropped. Null on what it cannot read. */
function tokenize(src: string): Tok[] | null {
    const out: Tok[] = []
    let i = 0
    while (i < src.length) {
        const c = src[i] as string
        if (/\s/.test(c)) {
            i++
        } else if (src.startsWith('//', i)) {
            const n = src.indexOf('\n', i)
            i = n === -1 ? src.length : n
        } else if (src.startsWith('/*', i)) {
            const n = src.indexOf('*/', i + 2)
            if (n === -1) return null
            i = n + 2
        } else if (c === "'" || c === '"' || c === '`') {
            let j = i + 1
            while (j < src.length && src[j] !== c) {
                if (src[j] === '\\') j++
                else if (c === '`' && src.startsWith('${', j)) return null
                else if (c !== '`' && src[j] === '\n') return null
                j++
            }
            if (j >= src.length) return null
            out.push({ t: src.slice(i, j + 1), s: i, e: j + 1, str: true })
            i = j + 1
        } else if (src.startsWith('...', i)) {
            out.push({ t: '...', s: i, e: i + 3 })
            i += 3
        } else if (PUNCT.has(c)) {
            out.push({ t: c, s: i, e: i + 1 })
            i++
        } else {
            let j = i
            while (
                j < src.length &&
                !/\s/.test(src[j] as string) &&
                !PUNCT.has(src[j] as string) &&
                !`'"\``.includes(src[j] as string) &&
                !src.startsWith('//', j) &&
                !src.startsWith('/*', j)
            )
                j++
            out.push({ t: src.slice(i, j), s: i, e: j })
            i = j
        }
    }
    return out
}

const OPEN: Record<string, string> = { '{': '}', '[': ']', '(': ')' }

/** Index of the token closing the bracket at `open`, or -1. */
function closing(toks: Tok[], open: number): number {
    const stack: string[] = []
    for (let k = open; k < toks.length; k++) {
        const t = (toks[k] as Tok).t
        if (OPEN[t]) stack.push(OPEN[t] as string)
        else if (t === '}' || t === ']' || t === ')') {
            if (stack.pop() !== t) return -1
            if (stack.length === 0) return k
        }
    }
    return -1
}

type Prop = { key: string; value: number }

/** The `key: value` properties of the object at `open`; null on any other kind. */
function props(toks: Tok[], open: number, close: number): Prop[] | null {
    const out: Prop[] = []
    let k = open + 1
    while (k < close) {
        const key = toks[k] as Tok
        if (toks[k + 1]?.t !== ':') return null
        // An escape (`'set\u0074ings'`) spells a key differently from the
        // name it has, so the lookups below could miss it: decline.
        if (key.str && !key.t.includes('\\'))
            out.push({ key: key.t.slice(1, -1), value: k + 2 })
        else if (/^[A-Za-z_$][\w$]*$/.test(key.t))
            out.push({ key: key.t, value: k + 2 })
        else return null
        // Skip the value to the next top-level comma.
        let j = k + 2
        while (j < close && (toks[j] as Tok).t !== ',') {
            const t = (toks[j] as Tok).t
            if (OPEN[t]) {
                j = closing(toks, j)
                if (j === -1) return null
            }
            j++
        }
        k = j + 1
    }
    // A repeated key: the last one wins at runtime, and an edit to the
    // first would be lost.
    if (new Set(out.map((p) => p.key)).size !== out.length) return null
    return out
}

const lineStart = (src: string, i: number) => src.lastIndexOf('\n', i - 1) + 1
const indentAt = (src: string, i: number) =>
    /^[ \t]*/.exec(src.slice(lineStart(src, i)))?.[0] ?? ''
/** Whether nothing but whitespace precedes `i` on its line. */
const ownLine = (src: string, i: number) =>
    src.slice(lineStart(src, i), i).trim() === ''

type Insert = { at: number; text: string }

/**
 * Inserts `lines` (already indented, no newline) as the last entries of the
 * multi-line bracket pair at `open`..`close`. Null when it sits on one line.
 */
function appendLines(
    src: string,
    toks: Tok[],
    open: number,
    close: number,
    lines: string[],
): Insert[] | null {
    const end = toks[close] as Tok
    if (!ownLine(src, end.s)) return null
    const out: Insert[] = []
    const last = toks[close - 1] as Tok
    if (close - 1 > open && last.t !== ',') out.push({ at: last.e, text: ',' })
    const nl = src.includes('\r\n') ? '\r\n' : '\n'
    out.push({
        at: lineStart(src, end.s),
        text: lines.map((l) => `${l}${nl}`).join(''),
    })
    return out
}

/** Inserts string literals at the end of the array at `open`. */
function appendStrings(
    src: string,
    toks: Tok[],
    open: number,
    values: string[],
    q: string,
    unit: string,
): Insert[] | null {
    const close = closing(toks, open)
    if (close === -1) return null
    for (let k = open + 1; k < close; k++) {
        const t = toks[k] as Tok
        if (!(t.str || t.t === ',')) return null
    }
    const lits = values.map((v) => `${q}${v}${q}`)
    const end = toks[close] as Tok
    if (ownLine(src, end.s)) {
        const indent = indentAt(src, end.s) + unit
        return appendLines(
            src,
            toks,
            open,
            close,
            lits.map((l) => `${indent}${l},`),
        )
    }
    const last = toks[close - 1] as Tok
    if (close - 1 === open) return [{ at: last.e, text: lits.join(', ') }]
    if (last.t === ',') return [{ at: last.e, text: ` ${lits.join(', ')},` }]
    return [{ at: last.e, text: `, ${lits.join(', ')}` }]
}

/**
 * `src` with `add` inserted into its settings, or null when the file is not
 * in a shape this can edit by insertion alone.
 */
export function addSettings(src: string, add: SettingsAdd): string | null {
    const toks = tokenize(src)
    if (!toks) return null
    const exports = toks.flatMap((t, k) =>
        t.t === 'export' &&
        toks[k + 1]?.t === 'default' &&
        toks[k + 2]?.t === '{'
            ? [k + 2]
            : [],
    )
    if (exports.length !== 1 || toks.some((t) => t.t === '...')) return null
    const open = exports[0] as number
    const close = closing(toks, open)
    if (close === -1) return null
    const top = props(toks, open, close)
    if (!top) return null

    const q = toks.find((t) => t.str)?.t[0] === '"' ? '"' : "'"
    const firstProp = top[0] ? (toks[top[0].value - 2] as Tok) : undefined
    const outer = indentAt(src, (toks[open] as Tok).s)
    const inner = firstProp ? indentAt(src, firstProp.s) : `${outer}    `
    const unit = inner.slice(outer.length) || '    '
    const list = (vs: string[]) =>
        `[${vs.map((v) => `${q}${v}${q}`).join(', ')}]`
    const want = (['enable', 'skip'] as const).filter((k) => add[k].length > 0)
    if (want.length === 0) return src

    const inserts: Insert[] = []
    const settings = top.find((p) => p.key === 'settings')
    if (!settings) {
        const body = want.map((k) => `${k}: ${list(add[k])}`)
        const one = `${inner}settings: { ${body.join(', ')} },`
        const lines =
            one.length <= 80
                ? [one]
                : [
                      `${inner}settings: {`,
                      ...body.map((b) => `${inner}${unit}${b},`),
                      `${inner}},`,
                  ]
        const ins = appendLines(src, toks, open, close, lines)
        if (!ins) return null
        inserts.push(...ins)
    } else {
        const sOpen = settings.value
        if ((toks[sOpen] as Tok).t !== '{') return null
        const sClose = closing(toks, sOpen)
        const sProps = sClose === -1 ? null : props(toks, sOpen, sClose)
        if (!sProps) return null
        const sInner = sProps[0]
            ? indentAt(src, (toks[sProps[0].value - 2] as Tok).s)
            : indentAt(src, (toks[sOpen] as Tok).s) + unit
        const newKeys: string[] = []
        for (const k of want) {
            const p = sProps.find((x) => x.key === k)
            if (!p) {
                newKeys.push(`${sInner}${k}: ${list(add[k])},`)
                continue
            }
            if ((toks[p.value] as Tok).t !== '[') return null
            const ins = appendStrings(src, toks, p.value, add[k], q, unit)
            if (!ins) return null
            inserts.push(...ins)
        }
        if (newKeys.length > 0) {
            const ins = appendLines(src, toks, sOpen, sClose, newKeys)
            if (!ins) return null
            inserts.push(...ins)
        }
    }
    // Apply back to front so earlier offsets stay valid; equal offsets keep
    // their order.
    let out = src
    for (const { at, text } of inserts
        .map((x, n) => ({ ...x, n }))
        .sort((a, b) => b.at - a.at || b.n - a.n))
        out = out.slice(0, at) + text + out.slice(at)
    return out
}
