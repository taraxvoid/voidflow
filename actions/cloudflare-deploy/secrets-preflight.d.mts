export interface WranglerConfig {
    name?: string
    account_id?: string
    secrets?: { required?: string[] }
}

export function missingSecrets(required: string[], present: string[]): string[]

export function loadWrangler(dir: string): Promise<{
    unstable_readConfig?: (args: { env?: string }) => WranglerConfig
} | null>

export function preflight(options: {
    env: string
    readConfig: (args: { env?: string }) => WranglerConfig
    token: string
    accountId: string
    fetchImpl?: typeof fetch
    log?: (message: string) => void
    fail?: (message: string) => void
}): Promise<number>
