/**
 * Layer B — hub process self-apply (heavygee/hapi#359 + #361).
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
 * ## Pre-migrate DB snapshot (#361)
 *
 * Before starting the new binary (the migrating apply), take a WAL-safe
 * `VACUUM INTO` snapshot of the hub DB. On `/health` failure, rollback order
 * is: stop → restore DB → restore binary → start → health. Snapshot failure
 * fails closed (defer the upgrade) rather than proceeding unprotected.
 * Schema-forward risk without a DB restore is no longer accepted.
 */

import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import {
    restorePreMigrateDbSnapshot,
    takePreMigrateDbSnapshot,
} from './preMigrateDbSnapshot'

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
    /**
     * Live hub SQLite path. Required for protected apply — null is a test
     * seam that skips snapshot (binary-only). Production deps always set this.
     */
    dbPath?: string | null
    /** HAPI_HOME / data dir for upgrade-snapshots/. Paired with dbPath. */
    dataDir?: string | null
    /** Test seams for snapshot IO. */
    takeDbSnapshot?: (dbPath: string, dataDir: string) => { path: string }
    restoreDbSnapshot?: (dbPath: string, snapshotPath: string) => void
}

export type HubSelfApplyResult =
    | { status: 'skipped'; reason: string }
    | { status: 'already-current'; reason: string }
    | { status: 'applied'; previousPath: string; binPath: string; dbSnapshotPath?: string }
    | { status: 'rolled-back'; reason: string; previousPath: string; dbSnapshotPath?: string }
    | { status: 'failed'; reason: string }

/**
 * Layer B staging root. Must stay under the installed HAPI data dir so
 * `hapi-layer-b-finalize-launch.sh` accepts `--stage-dir` (it rejects paths
 * outside CONF_HAPI_HOME). Prefer HAPI_HOME over $HOME — fleet binaries often
 * run with HOME=/home/hapi while data lives under /var/lib/hapi (#360 P2).
 */
export function defaultHubSelfApplyStageDir(
    dataDir = process.env.HAPI_HOME?.trim() || process.env.HOME || '/tmp',
): string {
    const home = process.env.HOME ?? '/tmp'
    const expanded = dataDir.replace(/^~/, home)
    return join(expanded, '.cache', 'hapi-install')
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
        || p.includes('/hapi/active')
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

function unitList(deps: HubSelfApplyDeps): string[] {
    return deps.runnerUnit ? [deps.hubUnit, deps.runnerUnit] : [deps.hubUnit]
}

async function supervisorResetFailed(deps: HubSelfApplyDeps): Promise<void> {
    await deps.runCommand(
        [...deps.systemctl, 'reset-failed', ...unitList(deps)],
        30_000,
    ).catch(() => ({ code: 0, stderr: '' }))
}

async function supervisorStop(deps: HubSelfApplyDeps): Promise<{ code: number; stderr: string }> {
    return deps.runCommand([...deps.systemctl, 'stop', ...unitList(deps)], 120_000)
}

async function supervisorStart(deps: HubSelfApplyDeps): Promise<{ code: number; stderr: string }> {
    return deps.runCommand([...deps.systemctl, 'start', ...unitList(deps)], 120_000)
}

/** reset-failed then start — restores StartLimitBurst after a crashing new binary (#361). */
async function supervisorRecoveryStart(deps: HubSelfApplyDeps): Promise<{ code: number; stderr: string }> {
    await supervisorResetFailed(deps)
    return supervisorStart(deps)
}

/**
 * Stop must succeed before we unlink/replace the live DB (or swap the binary
 * under a still-running writer). Ignoring a failed stop is how you restore
 * into unlinked files while the new hub keeps writing.
 */
async function requireSupervisorStopped(
    deps: HubSelfApplyDeps,
): Promise<{ ok: true } | { ok: false; reason: string }> {
    const stop = await supervisorStop(deps)
    if (stop.code !== 0) {
        return {
            ok: false,
            reason:
                `supervisor stop failed (rc ${stop.code}): ${stop.stderr.slice(0, 300)}; `
                + 'refusing DB/binary restore while the hub may still be running',
        }
    }
    return { ok: true }
}

function resolveSnapshotHooks(deps: HubSelfApplyDeps): {
    dbPath: string
    dataDir: string
    take: (dbPath: string, dataDir: string) => { path: string }
    restore: (dbPath: string, snapshotPath: string) => void
} | null {
    const dbPath = deps.dbPath?.trim() || null
    const dataDir = deps.dataDir?.trim() || null
    if (!dbPath || !dataDir) return null
    return {
        dbPath,
        dataDir,
        take: deps.takeDbSnapshot ?? ((db, dir) => takePreMigrateDbSnapshot({ dbPath: db, dataDir: dir })),
        restore: deps.restoreDbSnapshot
            ?? ((db, snap) => restorePreMigrateDbSnapshot({ dbPath: db, snapshotPath: snap })),
    }
}

function rollbackRestoreDbAndBinary(options: {
    hooks: ReturnType<typeof resolveSnapshotHooks>
    snapshotPath: string | null
    installBin: string
    previousPath: string
}): void {
    if (options.hooks && options.snapshotPath) {
        options.hooks.restore(options.hooks.dbPath, options.snapshotPath)
    }
    restoreHubBinaryFromPrevious({
        installBin: options.installBin,
        previousPath: options.previousPath,
    })
}

/**
 * Perform Layer B apply with health-verify + automatic rollback.
 *
 * `skipPutInPlace`: helper mode after the hub process already replaced the
 * binary — only stop → snapshot → start, verify, rollback.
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

    const hooks = resolveSnapshotHooks(deps)
    let dbSnapshotPath: string | null = null

    // Stop → snapshot → start. Snapshot sits in the window between "old binary
    // stopped" and "new binary migrates" (#361).
    await supervisorResetFailed(deps)
    const stop = await supervisorStop(deps)
    if (stop.code !== 0) {
        // Could not stop — attempt binary restore if we already swapped, then fail.
        try {
            if (existsSync(previousPath)) {
                restoreHubBinaryFromPrevious({ installBin, previousPath })
            }
        } catch { /* best-effort */ }
        return {
            status: 'failed',
            reason:
                `supervisor stop failed (rc ${stop.code}): ${stop.stderr.slice(0, 300)}; `
                + 'upgrade deferred — human intervention may be required',
        }
    }

    if (hooks) {
        try {
            dbSnapshotPath = hooks.take(hooks.dbPath, hooks.dataDir).path
            console.warn('[fleet-upgrade] pre-migrate DB snapshot', {
                path: dbSnapshotPath,
                dbPath: hooks.dbPath,
            })
        } catch (err) {
            // Fail CLOSED — restore previous binary and bring the old hub back.
            try {
                if (existsSync(previousPath)) {
                    restoreHubBinaryFromPrevious({ installBin, previousPath })
                }
            } catch (restoreErr) {
                return {
                    status: 'failed',
                    reason:
                        `pre-migrate snapshot failed (${err instanceof Error ? err.message : String(err)}); `
                        + `binary restore also failed: `
                        + `${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
                }
            }
            const rbStart = await supervisorRecoveryStart(deps)
            const rbHealthy = rbStart.code === 0 && await waitForHealth(deps)
            return {
                status: 'failed',
                reason:
                    `pre-migrate snapshot failed — upgrade deferred: `
                    + `${err instanceof Error ? err.message : String(err)}`
                    + (rbHealthy ? '' : '; recovery start/health also failed'),
            }
        }
    }

    const start = await supervisorStart(deps)
    if (start.code !== 0) {
        if (!existsSync(previousPath)) {
            return {
                status: 'failed',
                reason:
                    `supervisor start failed (rc ${start.code}): ${start.stderr.slice(0, 200)}; `
                    + 'previous binary missing — human intervention required',
            }
        }
        const stopped = await requireSupervisorStopped(deps)
        if (!stopped.ok) {
            return {
                status: 'failed',
                reason:
                    `supervisor start failed (rc ${start.code}); ${stopped.reason}`,
            }
        }
        try {
            rollbackRestoreDbAndBinary({
                hooks,
                snapshotPath: dbSnapshotPath,
                installBin,
                previousPath,
            })
        } catch (err) {
            return {
                status: 'failed',
                reason:
                    `supervisor start failed (rc ${start.code}); restore also failed: `
                    + `${err instanceof Error ? err.message : String(err)}`,
            }
        }
        const rbStart = await supervisorRecoveryStart(deps)
        const rbHealthy = rbStart.code === 0 && await waitForHealth(deps)
        if (!rbHealthy) {
            return {
                status: 'failed',
                reason:
                    `supervisor start failed (rc ${start.code}); restored previous binary`
                    + (dbSnapshotPath ? '+DB' : '')
                    + ` but recovery health check failed (rollback start rc ${rbStart.code}) — `
                    + 'human intervention required',
            }
        }
        return {
            status: 'rolled-back',
            reason:
                `supervisor start failed (rc ${start.code}): ${start.stderr.slice(0, 300)}; `
                + `restored and verified previous binary${dbSnapshotPath ? '+DB' : ''}`,
            previousPath,
            ...(dbSnapshotPath ? { dbSnapshotPath } : {}),
        }
    }

    if (await waitForHealth(deps)) {
        return {
            status: 'applied',
            previousPath,
            binPath: installBin,
            ...(dbSnapshotPath ? { dbSnapshotPath } : {}),
        }
    }

    // Health failed — automatic rollback (non-optional). Order: stop → DB → binary → start.
    if (!existsSync(previousPath)) {
        return {
            status: 'failed',
            reason:
                'new hub unhealthy and previous binary missing — human intervention required',
        }
    }
    const stopped = await requireSupervisorStopped(deps)
    if (!stopped.ok) {
        return {
            status: 'failed',
            reason: `new hub unhealthy; ${stopped.reason}`,
        }
    }
    try {
        rollbackRestoreDbAndBinary({
            hooks,
            snapshotPath: dbSnapshotPath,
            installBin,
            previousPath,
        })
    } catch (err) {
        return {
            status: 'failed',
            reason:
                `new hub unhealthy and rollback restore failed: `
                + `${err instanceof Error ? err.message : String(err)}`,
        }
    }
    const rbStart = await supervisorRecoveryStart(deps)
    const rbHealthy = rbStart.code === 0 && await waitForHealth(deps)
    if (!rbHealthy) {
        return {
            status: 'failed',
            reason:
                'new hub unhealthy; restored previous binary'
                + (dbSnapshotPath ? '+DB' : '')
                + ' but health still failing — human intervention required',
        }
    }
    return {
        status: 'rolled-back',
        reason:
            'new hub failed /health within wait budget; restored previous binary'
            + (dbSnapshotPath ? '+DB from pre-migrate snapshot' : ''),
        previousPath,
        ...(dbSnapshotPath ? { dbSnapshotPath } : {}),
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
