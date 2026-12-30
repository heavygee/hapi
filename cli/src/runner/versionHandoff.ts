/** Env var contract (systemd drop-in, operator rebuild scripts). */
export function isVersionHandoffDisabledByEnv(): boolean {
    return process.env.HAPI_DISABLE_VERSION_HANDOFF === '1'
}
