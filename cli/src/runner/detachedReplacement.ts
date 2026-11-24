import { getHapiRunnerProcessIdentity, isProcessAlive } from '@/utils/process'

// Extracted from commands/runner.ts so the `claude` command can use it without
// importing the runner command, which statically pulls in every launcher. That
// edge made `hapi claude` load 19 other-flavor modules at command resolution,
// which src/commands/claudeImportGraph.test.ts exists to forbid.
/**
 * Parent `runner start` must not declare success until hub registration wrote hubReadyAt.
 *
 * On Windows, `HAPI_CLI_EXECUTABLE=hapi.cmd` makes `childPid` the cmd.exe wrapper
 * while runner.state.json stores the binary grandchild. A different live PID
 * with hubReadyAt is the same success the handoff helper already accepts.
 */
export function detachedRunnerHubReady(
    state: { pid?: number; hubReadyAt?: number } | null | undefined,
    childPid: number | undefined,
    stateIdentity: (pid: number) => 'runner' | 'foreign' | 'unknown' | 'dead' = getHapiRunnerProcessIdentity,
): boolean {
    if (typeof state?.hubReadyAt !== 'number' || state.hubReadyAt <= 0) {
        return false
    }
    if (typeof state.pid !== 'number' || !isProcessAlive(state.pid)) {
        return false
    }
    if (typeof childPid === 'number' && state.pid === childPid) {
        return true
    }
    // A reused pid can be alive and still carry an old hubReadyAt. Only a
    // confirmed hapi runner, or the process we just spawned, counts.
    return stateIdentity(state.pid) === 'runner'
}

/**
 * Version-mismatch Claude spawn leaves the old runner alive until handoff.
 * Do not treat that still-live previous PID as ready (#288).
 */
export function detachedReplacementOwnsState(
    state: { pid?: number; hubReadyAt?: number } | null | undefined,
    childPid: number | undefined,
    previousPid: number | null | undefined,
    stateIdentity: (pid: number) => 'runner' | 'foreign' | 'unknown' | 'dead' = getHapiRunnerProcessIdentity,
): boolean {
    if (typeof previousPid === 'number') {
        if (typeof state?.hubReadyAt !== 'number' || state.hubReadyAt <= 0) {
            return false
        }
        if (typeof state.pid !== 'number' || !isProcessAlive(state.pid)) {
            return false
        }
        if (state.pid === previousPid) {
            return false
        }
        if (typeof childPid === 'number' && state.pid === childPid) {
            return true
        }
        return stateIdentity(state.pid) === 'runner'
    }
    return detachedRunnerHubReady(state, childPid, stateIdentity)
}
