export interface HubInstance {
    stop(): Promise<void>
}

export interface StartHubOptions {
    args?: string[]
    /** CLI package version for fleet upgrade offers. */
    cliVersion?: string
}

export function startHub(options?: StartHubOptions): Promise<HubInstance>
