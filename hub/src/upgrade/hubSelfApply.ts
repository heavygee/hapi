/**
 * Layer B — hub process self-apply (heavygee/hapi#359).
 *
 * FORK-ONLY. Minimal: copy staged/materialized tip binary onto the systemd
 * ExecStart path, supervisor-restart, health-verify, automatic rollback.
 * No in-process exec swap.
 *
 * ## ExecStart vs staged bin (resolved)
 *
 * Layer A materializes under `soup-artifacts/<tag>/` and retargets
 * `latest` / `fleet-latest` pointers. Systemd units for pets and fleet-binary
 * profiles pin `ExecStart=@HAPI_BIN@ hub` to a **stable install path**
 * (e.g. `~/.local/bin/hapi`), not `soup-artifacts/latest`.
 *
 * Therefore: materialize ≠ running. Layer B must atomically replace the
 * ExecStart binary with the tip's platform binary, keep `hapi.previous`,
 * then `systemctl restart` the hub (and runner when co-located). Retargeting
 * ExecStart at the soup symlink is rejected for these profiles — stable path
 * is the install contract (see install-hapi-pet.sh HAPI_BIN poisoning note).
 *
 * Foundry / primary-soup hosts whose ExecStart is a soup entrypoint
 * (`hapi-runner-from-active`, versionHandoffDisabled) are out of scope for
 * this path: Layer B returns `skipped` (seal publisher remats separately).
 *
 * Rollback: if `/health` does not return 200 within the wait budget after
 * restart, restore `hapi.previous` and restart again. Schema-forward risk is
 * documented: if the new hub already migrated the DB, old binary may refuse
 * the snapshot — rollback still attempts; a second health failure emits a
 * critical event and stops retrying (better than crash-looping silently).
 */

import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'

export type HubSelfApplyDeps = {
    /** Absolute path systemd ExecStart runs (the install binary). */
    resolveExecStartBin: () => string | null
    /** Absolute path of the staged/materialized tip binary to install. */
    resolveStagedBin: () => string | null
    /** true when this host is foundry/soup-primary and must not self-swap. */
    isSoupPrimaryEntrypoint: () => boolean
    /** stageDir for hapi.previous (default ~/.cache/hapi-install). */
    stageDir: string
    healthUrl: string
    healthWaitMs: number
    healthPollMs: number
    /** systemctl argv prefix, e.g. ['systemctl', '--user'] or ['systemctl']. */
    systemctl: string[]
    hubUnit: string
    runnerUnit: string | null
    fetchHealth: (url: string) => Promise<boolean>
    runCommand: (argv: string[], timeoutMs: number) => Promise<{ code: number; stderr: string }>
    sleep: (ms: number) => Promise<void>
    nowMs: () => number
}

export type HubSelfApplyResult =
    | { status: 'skipped'; reason: string }
    | { status: 'already-current'; reason: string }
    | { status: 'applied'; previousPath: string; binPath: string }
    | { status: 'rolled-back'; reason: string; previousPath: string }
    | { status: 'failed'; reason: string }

export function defaultHubSelfApplyStageDir(home = process.env.HOME ?? '/tmp'): string {
    return join(home, '.cache', 'hapi-install')
}

export function parseExecStartBin(execStartValue: string): string | null {
    // systemctl show -p ExecStart --value →
    // "{ path=/home/x/.local/bin/hapi ; argv[]=/home/x/.local/bin/hapi hub ; ... }"
    const pathMatch = /path=([^\s;]+)/.exec(execStartValue)
    if (pathMatch?.[1]) return pathMatch[1]
    const argvMatch = /argv\[\]=([^\s;]+)/.exec(execStartValue)
    if (argvMatch?.[1]) return argvMatch[1]
    const trimmed = execStartValue.trim()
    if (trimmed.startsWith('/') && !trimmed.includes(' ')) return trimmed
    const first = trimmed.split(/\s+/)[0]
    return first?.startsWith('/') ? first : null
}

export function isSoupPrimaryExecPath(binPath: string): boolean {
    const p = binPath.toLowerCase()
    return (
        p.includes('hapi-runner-from-active')
        || p.includes('/driver/')
        || p.includes('from-active')
    )
}

/**
 * Atomic put-in-place: park current at stageDir/hapi.previous, replace install.
 * Mirrors ansible hapi_update.put_in_place (rename to new inode).
 */
export function putHubBinaryInPlace(options: {
    stagedBin: string
    installBin: string
    stageDir: string
}): { previousPath: string } {
    const { stagedBin, installBin, stageDir } = options
    if (!existsSync(stagedBin)) {
        throw new Error(`staged binary missing: ${stagedBin}`)
    }
    mkdirSync(stageDir, { recursive: true })
    const previousPath = join(stageDir, 'hapi.previous')
    if (existsSync(installBin)) {
        copyFileSync(installBin, previousPath)
    }
    const dir = dirname(installBin)
    mkdirSync(dir, { recursive: true })
    const tmp = join(dir, `.hapi-new-${process.pid}`)
    try {
        copyFileSync(stagedBin, tmp)
        renameSync(tmp, installBin)
    } catch (err) {
        if (existsSync(tmp)) {
            try { unlinkSync(tmp) } catch { /* ignore */ }
        }
        throw err
    }
    return { previousPath }
}

export function restoreHubBinaryFromPrevious(options: {
    installBin: string
    previousPath: string
}): void {
    if (!existsSync(options.previousPath)) {
        throw new Error(`previous binary missing: ${options.previousPath}`)
    }
    const tmp = `${options.installBin}.rollback-${process.pid}`
    copyFileSync(options.previousPath, tmp)
    renameSync(tmp, options.installBin)
}

async function waitForHealth(deps: HubSelfApplyDeps): Promise<boolean> {
    const deadline = deps.nowMs() + deps.healthWaitMs
    while (deps.nowMs() < deadline) {
        if (await deps.fetchHealth(deps.healthUrl)) return true
        await deps.sleep(deps.healthPollMs)
    }
    return false
}

async function supervisorRestart(deps: HubSelfApplyDeps): Promise<{ code: number; stderr: string }> {
    // reset-failed is best-effort (ansible does the same — start-limit trips).
    await deps.runCommand(
        [...deps.systemctl, 'reset-failed', deps.hubUnit, ...(deps.runnerUnit ? [deps.runnerUnit] : [])],
        30_000,
    ).catch(() => ({ code: 0, stderr: '' }))
    const units = deps.runnerUnit ? [deps.hubUnit, deps.runnerUnit] : [deps.hubUnit]
    return deps.runCommand([...deps.systemctl, 'restart', ...units], 120_000)
}

/**
 * Perform Layer B apply with health-verify + automatic rollback.
 *
 * `skipPutInPlace`: helper mode after the hub process already replaced the
 * binary — only restart, verify, rollback.
 */
export async function applyHubSelfUpgrade(
    deps: HubSelfApplyDeps,
    options?: { skipPutInPlace?: boolean },
): Promise<HubSelfApplyResult> {
    if (deps.isSoupPrimaryEntrypoint()) {
        return {
            status: 'skipped',
            reason: 'soup-primary / foundry ExecStart — Layer B no-op (remat owns this host)',
        }
    }
    const installBin = deps.resolveExecStartBin()
    if (!installBin) {
        return { status: 'skipped', reason: 'could not resolve systemd ExecStart binary path' }
    }
    if (isSoupPrimaryExecPath(installBin)) {
        return {
            status: 'skipped',
            reason: `ExecStart ${installBin} looks like soup-primary entrypoint`,
        }
    }

    let previousPath = join(deps.stageDir, 'hapi.previous')
    if (!options?.skipPutInPlace) {
        const stagedBin = deps.resolveStagedBin()
        if (!stagedBin) {
            return { status: 'failed', reason: 'no staged/materialized tip binary to install' }
        }
        if (stagedBin === installBin) {
            return {
                status: 'already-current',
                reason: 'staged path equals ExecStart path',
            }
        }
        try {
            ;({ previousPath } = putHubBinaryInPlace({
                stagedBin,
                installBin,
                stageDir: deps.stageDir,
            }))
        } catch (err) {
            return {
                status: 'failed',
                reason: `put in place failed: ${err instanceof Error ? err.message : String(err)}`,
            }
        }
    } else if (!existsSync(previousPath)) {
        return {
            status: 'failed',
            reason: 'finalize mode requires hapi.previous from the prior put-in-place',
        }
    }

    const restart = await supervisorRestart(deps)
    if (restart.code !== 0) {
        // Attempt rollback even if restart failed — must verify recovery (#360).
        try {
            if (!existsSync(previousPath)) {
                return {
                    status: 'failed',
                    reason:
                        `supervisor restart failed (rc ${restart.code}): ${restart.stderr.slice(0, 200)}; `
                        + 'previous binary missing — human intervention required',
                }
            }
            restoreHubBinaryFromPrevious({ installBin, previousPath })
        } catch (err) {
            return {
                status: 'failed',
                reason:
                    `supervisor restart failed (rc ${restart.code}); restore also failed: `
                    + `${err instanceof Error ? err.message : String(err)}`,
            }
        }
        const rbRestart = await supervisorRestart(deps)
        const rbHealthy = rbRestart.code === 0 && await waitForHealth(deps)
        if (!rbHealthy) {
            return {
                status: 'failed',
                reason:
                    `supervisor restart failed (rc ${restart.code}); restored previous binary but `
                    + `recovery health check failed (rollback restart rc ${rbRestart.code}) — `
                    + 'human intervention required',
            }
        }
        return {
            status: 'rolled-back',
            reason: `supervisor restart failed (rc ${restart.code}): ${restart.stderr.slice(0, 300)}; restored and verified previous binary`,
            previousPath,
        }
    }

    if (await waitForHealth(deps)) {
        return { status: 'applied', previousPath, binPath: installBin }
    }

    // Health failed — automatic rollback (non-optional).
    try {
        restoreHubBinaryFromPrevious({ installBin, previousPath })
    } catch (err) {
        return {
            status: 'failed',
            reason:
                `new hub unhealthy and rollback restore failed: `
                + `${err instanceof Error ? err.message : String(err)}`,
        }
    }
    const rbRestart = await supervisorRestart(deps)
    const rbHealthy = rbRestart.code === 0 && await waitForHealth(deps)
    if (!rbHealthy) {
        return {
            status: 'failed',
            reason:
                'new hub unhealthy; restored previous binary but health still failing '
                + '(possible schema-forward incompatibility — human intervention required)',
        }
    }
    return {
        status: 'rolled-back',
        reason: 'new hub failed /health within wait budget; restored previous binary',
        previousPath,
    }
}

/**
 * Spawn a detached oneshot that runs apply after this process is gone.
 * Used when the live hub arms Layer B — restart would kill the caller mid-function.
 */
export function spawnDetachedHubSelfApplyHelper(options: {
    helperScript: string
    env?: NodeJS.ProcessEnv
}): { pid: number } {
    const child = spawn(process.execPath, [options.helperScript], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ...options.env },
    })
    child.unref()
    if (child.pid == null) {
        throw new Error('failed to spawn hub self-apply helper')
    }
    return { pid: child.pid }
}
