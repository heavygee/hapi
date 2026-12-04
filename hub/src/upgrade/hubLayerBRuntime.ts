/**
 * Live deps + helper entry for Layer B hub self-apply (#359).
 *
 * The hub process puts the binary in place, then spawns hubLayerBHelper
 * detached so restart+health+rollback survive the hub dying mid-restart.
 *
 * ## ExecStart vs staged bin (resolved, #359)
 *
 * Layer A materializes under soup-artifacts/<tag>/; pet/fleet-binary systemd
 * units pin ExecStart to a stable install path (~/.local/bin/hapi), NOT the
 * soup-artifacts/latest symlink. Materialize alone does not change what
 * systemd runs. Layer B copies the tip platform binary onto that ExecStart
 * path (atomic replace + hapi.previous), then supervisor-restarts.
 * Soup-primary / foundry entrypoints are skipped (remat owns those hosts).
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import {
    applyHubSelfUpgrade,
    defaultHubSelfApplyStageDir,
    isSoupPrimaryExecPath,
    putHubBinaryInPlace,
    type HubSelfApplyDeps,
    type HubSelfApplyResult,
} from './hubSelfApply'
import { findSoupBinary, readPublishedSoupTip } from './soupArtifact'
import { emitFleetUpgradeAlert } from './fleetUpgradeNotify'

async function runCommand(argv: string[], timeoutMs: number): Promise<{ code: number; stderr: string }> {
    return await new Promise((resolve) => {
        const child = spawn(argv[0]!, argv.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] })
        let stderr = ''
        const timer = setTimeout(() => {
            child.kill('SIGKILL')
            resolve({ code: 124, stderr: stderr || 'timeout' })
        }, timeoutMs)
        child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
        child.on('close', (code) => {
            clearTimeout(timer)
            resolve({ code: code ?? 1, stderr })
        })
    })
}

async function fetchHealth(url: string): Promise<boolean> {
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5_000) })
        return res.ok
    } catch {
        return false
    }
}

/** Resolve staged tip binary for this platform from soup-artifacts. */
export function resolveStagedTipBinary(): string | null {
    const tip = readPublishedSoupTip()
    if (!tip) return null
    const found = findSoupBinary(tip, process.platform, process.arch)
    if (!found) return null
    return found.absolutePath
}

function fileSha256(path: string): string | null {
    try {
        return createHash('sha256').update(readFileSync(path)).digest('hex')
    } catch {
        return null
    }
}

export function resolveDefaultHubInstallBin(): string {
    return process.env.HAPI_HUB_BIN?.trim() || join(homedir(), '.local', 'bin', 'hapi')
}

export function buildLiveHubSelfApplyDeps(overrides?: Partial<HubSelfApplyDeps>): HubSelfApplyDeps {
    const systemctl = process.env.HAPI_LAYER_B_SYSTEMCTL === 'system'
        ? ['systemctl']
        : ['systemctl', '--user']
    const healthPort = process.env.HAPI_PORT?.trim() || '3006'
    return {
        resolveExecStartBin: () => resolveDefaultHubInstallBin(),
        resolveStagedBin: () => resolveStagedTipBinary(),
        isSoupPrimaryEntrypoint: () => {
            if (process.env.HAPI_LAYER_B_FORCE === '1') return false
            const bin = resolveDefaultHubInstallBin()
            return isSoupPrimaryExecPath(bin)
                || (process.env.HAPI_DISABLE_VERSION_HANDOFF === '1')
        },
        stageDir: process.env.HAPI_LAYER_B_STAGE_DIR?.trim() || defaultHubSelfApplyStageDir(),
        healthUrl: process.env.HAPI_LAYER_B_HEALTH_URL?.trim()
            || `http://127.0.0.1:${healthPort}/health`,
        healthWaitMs: Number(process.env.HAPI_LAYER_B_HEALTH_WAIT_MS) || 90_000,
        healthPollMs: 2_000,
        systemctl,
        hubUnit: process.env.HAPI_LAYER_B_HUB_UNIT?.trim() || 'hapi-hub.service',
        runnerUnit: process.env.HAPI_LAYER_B_RUNNER_UNIT === 'none'
            ? null
            : (process.env.HAPI_LAYER_B_RUNNER_UNIT?.trim() || 'hapi-runner.service'),
        fetchHealth,
        runCommand,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        nowMs: () => Date.now(),
        ...overrides,
    }
}

/**
 * Hub-process arm: put binary in place, spawn detached helper for
 * restart+verify+rollback. Returns immediately so the hub can die cleanly.
 */
export async function armHubLayerBApply(): Promise<
    { status: 'skipped' | 'already-current' | 'armed' | 'failed'; reason: string }
> {
    const deps = buildLiveHubSelfApplyDeps()
    if (deps.isSoupPrimaryEntrypoint()) {
        return { status: 'skipped', reason: 'soup-primary / handoff-disabled host' }
    }
    const installBin = deps.resolveExecStartBin()
    const stagedBin = deps.resolveStagedBin()
    if (!installBin || !stagedBin) {
        return { status: 'failed', reason: 'missing install or staged binary' }
    }
    if (isSoupPrimaryExecPath(installBin)) {
        return { status: 'skipped', reason: `ExecStart ${installBin} is soup-primary shaped` }
    }
    const installSha = fileSha256(installBin)
    const stagedSha = fileSha256(stagedBin)
    if (installSha && stagedSha && installSha === stagedSha) {
        return { status: 'already-current', reason: 'ExecStart binary matches staged tip digest' }
    }
    try {
        putHubBinaryInPlace({
            stagedBin,
            installBin,
            stageDir: deps.stageDir,
        })
    } catch (err) {
        return {
            status: 'failed',
            reason: `put in place failed: ${err instanceof Error ? err.message : String(err)}`,
        }
    }

    const helper = join(import.meta.dir, 'hubLayerBHelper.ts')
    const child = spawn(process.execPath, [helper], {
        detached: true,
        stdio: 'ignore',
        env: {
            ...process.env,
            HAPI_HUB_BIN: installBin,
            HAPI_LAYER_B_STAGE_DIR: deps.stageDir,
            HAPI_LAYER_B_HEALTH_URL: deps.healthUrl,
            HAPI_LAYER_B_MODE: 'finalize',
        },
    })
    child.unref()
    if (child.pid == null) {
        return { status: 'failed', reason: 'failed to spawn Layer B helper' }
    }
    await emitFleetUpgradeAlert({
        kind: 'upgrade-scheduled',
        reason: `Layer B armed: binary replaced at ${installBin}; helper pid ${child.pid} will restart+verify`,
        policy: 'auto',
        at: new Date().toISOString(),
        phase: 'applying',
        machineId: '__hub__',
    })
    return {
        status: 'armed',
        reason: `Layer B helper pid ${child.pid}; supervisor restart imminent`,
    }
}

/** Helper entry: restart + health verify + automatic rollback (binary already replaced). */
export async function runHubLayerBFinalize(): Promise<HubSelfApplyResult> {
    const deps = buildLiveHubSelfApplyDeps()
    const result = await applyHubSelfUpgrade(deps, { skipPutInPlace: true })
    if (result.status === 'rolled-back' || result.status === 'failed') {
        await emitFleetUpgradeAlert({
            kind: 'upgrade-rollback',
            reason: result.reason,
            policy: 'auto',
            at: new Date().toISOString(),
            phase: 'cooldown',
            machineId: '__hub__',
        })
    } else if (result.status === 'applied') {
        await emitFleetUpgradeAlert({
            kind: 'upgrade-applied',
            reason: `Layer B applied at ${result.binPath}`,
            policy: 'auto',
            at: new Date().toISOString(),
            phase: 'force',
            machineId: '__hub__',
        })
    }
    return result
}
