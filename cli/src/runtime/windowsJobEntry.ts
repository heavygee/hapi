/** Internal runner-to-wrapper bootstrap. No agent or CLI side effects before joining. */
export const WINDOWS_SESSION_JOB_ENV = 'HAPI_INTERNAL_WINDOWS_SESSION_JOB'
let ownGenerationMarker: string | null = null

export function windowsSessionWrapperMarker(): string | null {
    return ownGenerationMarker
}

export async function joinWindowsSessionJobAtEntry(): Promise<void> {
    const name = process.env[WINDOWS_SESSION_JOB_ENV]
    if (name === undefined) return
    // Do not pass an assignment credential to tools, agents, or another Runner.
    delete process.env[WINDOWS_SESSION_JOB_ENV]
    if (process.platform !== 'win32') return
    const role = process.argv.lastIndexOf('--started-by')
    if (role < 0 || process.argv[role + 1] !== 'runner') return
    try {
        const { openSessionJob, readWindowsProcessIdentity } = await import('./windowsJobObject')
        const job = openSessionJob(name, true)
        if (job?.joinCurrentProcess()) {
            // Intentionally hold this non-inheritable handle until wrapper exit
            // so a new Runner can reopen its named Job after a Runner restart.
            ownGenerationMarker = readWindowsProcessIdentity(process.pid)
            return
        }
        job?.close()
    } catch {
        // Restricted host jobs / unsupported runtimes keep the session usable.
        // Runner never treats a launch as contained without checking membership.
    }
    process.stderr.write('[HAPI] Windows session Job could not be established; tree exit cannot be verified by Job membership.\n')
}
