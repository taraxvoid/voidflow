import type { ReadConfig } from './secrets-preflight.d.mts'

export interface UnpinnedBinding {
    kind: { type: string; label: string; id: string }
    binding: string
    entry: Record<string, unknown>
}

export function unpinnedBindings(
    config: Record<string, unknown>,
): UnpinnedBinding[]

export function inherits(
    unpinned: UnpinnedBinding,
    live: Array<{ type: string; name: string; jurisdiction?: string }>,
): boolean

export function provisions(command: string): boolean

export function preflight(options: {
    command: string
    readConfig: ReadConfig
    token: string
    accountId: string
    fetchImpl?: typeof fetch
    log?: (message: string) => void
    fail?: (message: string) => void
}): Promise<number>
