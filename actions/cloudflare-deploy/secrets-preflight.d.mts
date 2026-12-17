export interface WranglerConfig {
    name?: string
    account_id?: string
    secrets?: { required?: string[] }
}

export interface ReadConfigArgs {
    env?: string
    config?: string
}

export interface ReadConfigOptions {
    useRedirectIfAvailable?: boolean
}

export type ReadConfig = (
    args: ReadConfigArgs,
    options?: ReadConfigOptions,
) => WranglerConfig

export function commandTarget(command: string): {
    env: string
    config: string
    name: string
}

export function missingSecrets(required: string[], present: string[]): string[]

export function loadWrangler(dir: string): Promise<{
    unstable_readConfig?: ReadConfig
} | null>

export function preflight(options: {
    command: string
    readConfig: ReadConfig
    token: string
    accountId: string
    fetchImpl?: typeof fetch
    log?: (message: string) => void
    fail?: (message: string) => void
}): Promise<number>
