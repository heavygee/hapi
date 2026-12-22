/**
 * Live deps + helper entry for Layer B hub self-apply (#359).
 *
 * The hub process puts the binary in place, then launches
 * `hapi layer-b-finalize` via `systemd-run` as a oneshot **outside** the hub
 * service cgroup so KillMode=control-group stop cannot kill verify+rollback
 * (Codex P1 on heavygee/hapi#360). The CLI subcommand is the compiled-binary
 * entry point — never `bun hubLayerBHelper.ts` via process.execPath.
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
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import {
    applyHubSelfUpgrade,
    defaultHubSelfApplyStageDir,
    isSoupPrimaryExecPath,
    parseExecStartBin,
    putHubBinaryInPlace,
    restoreHubBinaryFromPrevious,
    type HubSelfApplyDeps,
    type HubSelfApplyResult,
} from './hubSelfApply'
import { findSoupBinary, readSealedFleetSoupTip } from './soupArtifact'
import { emitFleetUpgradeAlert, registerEnvFleetUpgradeAlertWebhook } from './fleetUpgradeNotify'
import {
    clearFleetUpgradeCurrency,
    ensureFleetUpgradeCurrencyDataDir,
    fleetUpgradeHubLocalMachineId,
    getFleetUpgradeCurrencyDataDir,
    observeFleetUpgradeCurrency,
    setFleetUpgradeCooldownUntil,
} from './fleetUpgradeCurrency'
import { clearFleetUpgradeDrain } from './fleetUpgradeDrain'
import { runFleetUpgradeScheduleTick } from './fleetUpgradeOrchestrator'
import { getFleetUpgradePolicy } from './fleetUpgradePolicy'
import { resolveFleetUpgradeScheduleKnobs } from './fleetUpgradeSchedule'

async function runCommand(argv: string[], timeoutMs: number): Promise<{ code: number; stderr: string; stdout: string }> {
    return await new Promise((resolve) => {
        let settled = false
        const finish = (result: { code: number; stderr: string; stdout: string }) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(result)
        }
        const child = spawn(argv[0]!, argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
        let stderr = ''
        let stdout = ''
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL') } catch { /* ignore */ }
            finish({ code: 124, stderr: stderr || 'timeout', stdout })
        }, timeoutMs)
        child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
        child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
        child.on('error', (err) => {
            finish({
                code: 127,
                stderr: err instanceof Error ? err.message : String(err),
                stdout,
            })
        })
        child.on('close', (code) => {
            finish({ code: code ?? 1, stderr, stdout })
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

/**
 * Resolve sealed tip binary for Layer B — fleet-latest only, no dogfood
 * `latest` fallback (#360 P1). Returns null when no seal is available.
 */
export function resolveStagedTipBinary(): string | null {
    const tip = readSealedFleetSoupTip()
    if (!tip) return null
    const found = findSoupBinary(tip, process.platform, process.arch)
    if (!found) return null
    return found.absolutePath
}

/**
 * Resolve hub listen port the same way loadServerSettings does:
 * env (`HAPI_LISTEN_PORT`) > settings.json `listenPort` > 3006.
 * Do not consult `HAPI_PORT` — the hub listener never does, so probing
 * it would roll back a healthy upgrade when env and file disagree (#360 P2).
 */
export function resolveHubListenPortForHealth(env: NodeJS.ProcessEnv = process.env): number {
    const listen = env.HAPI_LISTEN_PORT?.trim()
    if (listen) {
        const n = Number(listen)
        if (Number.isFinite(n) && n > 0 && n < 65536) return Math.floor(n)
    }
    const fromFile = readListenSettingsFromFile(env)
    if (fromFile?.listenPort !== undefined) return fromFile.listenPort
    return 3006
}

/**
 * Bind host for Layer B health probes — must match Bun.serve hostname
 * (HAPI_LISTEN_HOST / settings.json listenHost), not hardcoded 127.0.0.1 (#360 P2).
 */
export function resolveHubListenHostForHealth(env: NodeJS.ProcessEnv = process.env): string {
    const fromEnv = env.HAPI_LISTEN_HOST?.trim()
    if (fromEnv) return fromEnv
    const fromFile = readListenSettingsFromFile(env)
    if (fromFile?.listenHost) return fromFile.listenHost
    return '127.0.0.1'
}

/** Format host for http URL (bracket IPv6 literals). */
export function formatHealthCheckHost(host: string): string {
    const trimmed = host.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) return trimmed
    if (trimmed.includes(':')) return `[${trimmed}]`
    return trimmed
}

export function defaultLayerBHealthUrl(env: NodeJS.ProcessEnv = process.env): string {
    const host = formatHealthCheckHost(resolveHubListenHostForHealth(env))
    const port = resolveHubListenPortForHealth(env)
    return `http://${host}:${port}/health`
}

/** Sync read of settings.json listenPort/listenHost under HAPI_HOME / ~/.hapi. */
function readListenSettingsFromFile(
    env: NodeJS.ProcessEnv,
): { listenPort?: number; listenHost?: string } | null {
    const home = env.HAPI_HOME?.trim()
        ? env.HAPI_HOME.trim().replace(/^~/, env.HOME ?? homedir())
        : join(homedir(), '.hapi')
    const settingsFile = join(home, 'settings.json')
    if (!existsSync(settingsFile)) return null
    try {
        const raw = JSON.parse(readFileSync(settingsFile, 'utf8')) as {
            listenPort?: unknown
            listenHost?: unknown
        }
        const out: { listenPort?: number; listenHost?: string } = {}
        const n = typeof raw.listenPort === 'number' ? raw.listenPort : Number(raw.listenPort)
        if (Number.isFinite(n) && n > 0 && n < 65536) out.listenPort = Math.floor(n)
        if (typeof raw.listenHost === 'string' && raw.listenHost.trim()) {
            out.listenHost = raw.listenHost.trim()
        }
        return out.listenPort !== undefined || out.listenHost !== undefined ? out : null
    } catch {
        // unreadable / malformed — fall through to default
    }
    return null
}

function fileSha256(path: string): string | null {
    try {
        return createHash('sha256').update(readFileSync(path)).digest('hex')
    } catch {
        return null
    }
}

export type LayerBSystemdScope = 'user' | 'system'

/** Read-only probe: is the unit loaded under this systemctl argv prefix? */
export function systemctlUnitLoadState(
    systemctl: string[],
    unit: string,
): string | null {
    try {
        const result = spawnSync(
            systemctl[0]!,
            [...systemctl.slice(1), 'show', '-p', 'LoadState', '--value', '--no-pager', unit],
            { encoding: 'utf8', timeout: 5_000 },
        )
        if (result.status !== 0) return null
        const state = (result.stdout ?? '').trim()
        return state || null
    } catch {
        return null
    }
}

/**
 * Resolve systemctl scope for Layer B restart + systemd-run (#360 P2).
 * Env wins; otherwise prefer the manager where the hub unit is loaded
 * (fleet-binary = system; user-pet = --user).
 */
export function resolveLayerBSystemdScope(
    env: NodeJS.ProcessEnv = process.env,
    options?: { hubUnit?: string; probe?: typeof systemctlUnitLoadState },
): LayerBSystemdScope {
    const forced = env.HAPI_LAYER_B_SYSTEMCTL?.trim()
    if (forced === 'system') return 'system'
    if (forced === 'user') return 'user'
    const probe = options?.probe ?? systemctlUnitLoadState
    const hubUnit = options?.hubUnit?.trim() || resolveDefaultLayerBHubUnit(env, { probe })
    if (probe(['systemctl'], hubUnit) === 'loaded') return 'system'
    if (probe(['systemctl', '--user'], hubUnit) === 'loaded') return 'user'
    // Default pets historically used --user; fleet without a loaded unit falls here too.
    return 'user'
}

export function layerBSystemctlArgv(scope: LayerBSystemdScope): string[] {
    return scope === 'system' ? ['systemctl'] : ['systemctl', '--user']
}

/** Parse ExecStart from `systemctl show -p ExecStart --value`. */
export function readExecStartBinViaSystemctl(
    systemctl: string[],
    unit: string,
): string | null {
    try {
        const result = spawnSync(
            systemctl[0]!,
            [...systemctl.slice(1), 'show', '-p', 'ExecStart', '--value', '--no-pager', unit],
            { encoding: 'utf8', timeout: 5_000 },
        )
        if (result.status !== 0) return null
        return parseExecStartBin((result.stdout ?? '').trim())
    } catch {
        return null
    }
}

/** Read WorkingDirectory from `systemctl show -p WorkingDirectory --value`. */
export function readWorkingDirectoryViaSystemctl(
    systemctl: string[],
    unit: string,
): string | null {
    try {
        const result = spawnSync(
            systemctl[0]!,
            [...systemctl.slice(1), 'show', '-p', 'WorkingDirectory', '--value', '--no-pager', unit],
            { encoding: 'utf8', timeout: 5_000 },
        )
        if (result.status !== 0) return null
        const dir = (result.stdout ?? '').trim()
        return dir || null
    } catch {
        return null
    }
}

/**
 * Interpreter ExecStart (canonical soup hub is `bash -lc bun run`) is not a
 * Layer B install binary. Fleet/pet units exec the hapi binary directly.
 */
export function isLayerBInterpreterExecPath(binPath: string): boolean {
    const base = basename(binPath).toLowerCase()
    return base === 'bash' || base === 'sh' || base === 'dash' || base === 'bun'
}

/**
 * Prefer the running kitchen hub unit when env does not name one.
 * Soup-primary hosts load `hapi-hub-oos.service`; fleet/pet load `hapi-hub.service`.
 */
export function resolveDefaultLayerBHubUnit(
    env: NodeJS.ProcessEnv = process.env,
    options?: { probe?: typeof systemctlUnitLoadState },
): string {
    const forced = env.HAPI_LAYER_B_HUB_UNIT?.trim()
    if (forced) return forced
    const probe = options?.probe ?? systemctlUnitLoadState
    for (const unit of ['hapi-hub-oos.service', 'hapi-hub.service']) {
        if (probe(['systemctl'], unit) === 'loaded') return unit
        if (probe(['systemctl', '--user'], unit) === 'loaded') return unit
    }
    return 'hapi-hub.service'
}

export type HubLayerBResolveOptions = {
    scope?: LayerBSystemdScope
    hubUnit?: string
    readExecStart?: typeof readExecStartBinViaSystemctl
    readWorkingDirectory?: typeof readWorkingDirectoryViaSystemctl
    probe?: typeof systemctlUnitLoadState
    exists?: (path: string) => boolean
}

/**
 * Resolve the binary systemd actually runs for the hub unit (#360 P1).
 * Order: HAPI_HUB_BIN → systemctl ExecStart (or soup WorkingDirectory when
 * ExecStart is a shell) → /opt/hapi/hapi (fleet) → ~/.local/bin/hapi.
 */
export function resolveDefaultHubInstallBin(
    env: NodeJS.ProcessEnv = process.env,
    options?: HubLayerBResolveOptions,
): string {
    const override = env.HAPI_HUB_BIN?.trim()
    if (override) return override
    const hubUnit = options?.hubUnit?.trim() || resolveDefaultLayerBHubUnit(env, { probe: options?.probe })
    const scope = options?.scope ?? resolveLayerBSystemdScope(env, { hubUnit, probe: options?.probe })
    const systemctl = layerBSystemctlArgv(scope)
    const read = options?.readExecStart ?? readExecStartBinViaSystemctl
    const fromUnit = read(systemctl, hubUnit)
    if (fromUnit) {
        if (isLayerBInterpreterExecPath(fromUnit)) {
            const readWd = options?.readWorkingDirectory ?? readWorkingDirectoryViaSystemctl
            const workingDirectory = readWd(systemctl, hubUnit)
            // Soup WorkingDirectory is /…/driver/hub or installer-default
            // /…/hapi/active/hub. Never treat /bin/bash as the install binary,
            // and never fall through to /opt/hapi/hapi on an interpreter-shaped
            // hub (2026-12-14 drain).
            if (workingDirectory) return workingDirectory
        }
        return fromUnit
    }
    const exists = options?.exists ?? existsSync
    if (exists('/opt/hapi/hapi')) return '/opt/hapi/hapi'
    return join(homedir(), '.local', 'bin', 'hapi')
}

export function hubInstallTrailsStagedTip(): {
    trailing: boolean
    tipKey: string
    installBin: string
    stagedBin: string | null
} {
    const tip = readSealedFleetSoupTip()
    const tipKey = tip?.tag ?? 'no-seal'
    const installBin = resolveDefaultHubInstallBin()
    const stagedBin = resolveStagedTipBinary()
    // No seal → not trailing for automatic Layer B (fail closed).
    if (!tip || !stagedBin || !existsSync(installBin)) {
        return { trailing: false, tipKey, installBin, stagedBin }
    }
    const installSha = fileSha256(installBin)
    const stagedSha = fileSha256(stagedBin)
    const trailing = Boolean(installSha && stagedSha && installSha !== stagedSha)
    return { trailing, tipKey, installBin, stagedBin }
}

const LAYER_B_FINALIZE_PENDING_NAME = 'layer-b-finalize-pending'

function layerBFinalizePendingPath(
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    const dir = getFleetUpgradeCurrencyDataDir()
        ?? ensureFleetUpgradeCurrencyDataDir(env)
        ?? resolveHubDataPaths(env).dataDir
    if (!dir) return null
    return join(dir, LAYER_B_FINALIZE_PENDING_NAME)
}

/** Durable: replacement hub ticks immediately after restart, so this must survive process death. */
export function markHubLayerBFinalizePending(
    env: NodeJS.ProcessEnv = process.env,
): void {
    const path = layerBFinalizePendingPath(env)
    if (!path) return
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'pending\n')
}

export function clearHubLayerBFinalizePending(
    env: NodeJS.ProcessEnv = process.env,
): void {
    const path = layerBFinalizePendingPath(env)
    if (!path || !existsSync(path)) return
    try {
        unlinkSync(path)
    } catch {
        // Finalize already recorded success/rollback; a leftover marker only
        // keeps the clock until the next successful clear.
    }
}

export function isHubLayerBFinalizePending(
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    const path = layerBFinalizePendingPath(env)
    return Boolean(path && existsSync(path))
}

/**
 * Resolve HAPI_HOME + hapi.db for Layer B finalize (#361).
 *
 * Mirrors Configuration.create for ~ expansion, then absolutizes a relative
 * DB_PATH against the running hub's cwd — the same base SQLite/fs use.
 * Fleet-binary sets WorkingDirectory=@HAPI_HOME@; user-pet sets none, so
 * anchoring on HAPI_HOME alone would snapshot the wrong file (or miss it).
 * Privileged --db-path also requires an absolute CONF_HAPI_HOME/* path.
 *
 * @param cwd Injectable for tests; production defaults to process.cwd().
 */
export function resolveHubDataPaths(
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
): {
    dataDir: string
    dbPath: string
} {
    const home = env.HOME ?? homedir()
    const dataDir = env.HAPI_HOME?.trim()
        ? env.HAPI_HOME.replace(/^~/, home)
        : join(home, '.hapi')
    // Mirror Configuration.create: expand leading ~ on DB_PATH too.
    let dbPath = env.DB_PATH?.trim()
        ? env.DB_PATH.replace(/^~/, home)
        : join(dataDir, 'hapi.db')
    if (!isAbsolute(dbPath)) {
        dbPath = resolve(cwd, dbPath)
    }
    return { dataDir, dbPath }
}

export function buildLiveHubSelfApplyDeps(overrides?: Partial<HubSelfApplyDeps>): HubSelfApplyDeps {
    const scope = resolveLayerBSystemdScope()
    const systemctl = layerBSystemctlArgv(scope)
    const { dataDir, dbPath } = resolveHubDataPaths()
    return {
        resolveExecStartBin: () => resolveDefaultHubInstallBin(),
        resolveStagedBin: () => resolveStagedTipBinary(),
        isSoupPrimaryEntrypoint: () => isHubLocalLayerBExcluded(),
        // Stage under resolved HAPI data dir (not $HOME) so the privileged
        // finalize launcher allowlist accepts it (#360 P2).
        stageDir: process.env.HAPI_LAYER_B_STAGE_DIR?.trim() || defaultHubSelfApplyStageDir(dataDir),
        healthUrl: process.env.HAPI_LAYER_B_HEALTH_URL?.trim()
            || defaultLayerBHealthUrl(),
        healthWaitMs: Number(process.env.HAPI_LAYER_B_HEALTH_WAIT_MS) || 90_000,
        healthPollMs: 2_000,
        systemctl,
        hubUnit: resolveDefaultLayerBHubUnit(),
        runnerUnit: process.env.HAPI_LAYER_B_RUNNER_UNIT === 'none'
            ? null
            : (process.env.HAPI_LAYER_B_RUNNER_UNIT?.trim() || 'hapi-runner.service'),
        // #361 — production apply always has a DB path; snapshot fail-closed protects it.
        dbPath,
        dataDir,
        fetchHealth,
        runCommand,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        nowMs: () => Date.now(),
        ...overrides,
    }
}

/** Default root-owned launcher installed by fleet-binary profile (#360 P1). */
export const DEFAULT_LAYER_B_PRIVILEGED_LAUNCHER = '/usr/local/sbin/hapi-layer-b-finalize-launch'

/**
 * Hard kill switch from shared upgradeChannel contract — `off` means no
 * upgrades at all, including Layer B hub self-apply (#360 P1).
 */
export function isUpgradeChannelOff(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.HAPI_UPGRADE_CHANNEL?.trim().toLowerCase() === 'off'
}

/**
 * Launch `hapi layer-b-finalize` via systemd-run oneshot outside the hub cgroup.
 * Fail closed if systemd-run is unavailable — detached child is killed on stop.
 *
 * System scope (fleet-binary): unprivileged hub cannot create system-manager
 * transient units (polkit). Use the narrowly authorized privileged launcher
 * via `sudo -n` (installed + sudoers by fleet installer).
 */
export async function launchLayerBFinalizeOutsideCgroup(options: {
    hapiBin: string
    env: NodeJS.ProcessEnv
    userScope: boolean
    runCommandImpl?: typeof runCommand
}): Promise<{ ok: boolean; reason: string }> {
    const run = options.runCommandImpl ?? runCommand

    if (!options.userScope) {
        const launcher = options.env.HAPI_LAYER_B_PRIVILEGED_LAUNCHER?.trim()
            || DEFAULT_LAYER_B_PRIVILEGED_LAUNCHER
        if (!existsSync(launcher)) {
            return {
                ok: false,
                reason:
                    `system-scope Layer B requires privileged launcher at ${launcher} `
                    + '(install via fleet-binary profile). Unprivileged systemd-run into '
                    + 'the system manager cannot satisfy polkit manage-units.',
            }
        }
        // No --bin: privileged launcher hardcodes /opt/hapi/hapi (hub→root
        // escalation if the caller could pick an arbitrary executable).
        const argv = [
            'sudo', '-n', launcher,
            '--hub-unit', resolveDefaultLayerBHubUnit(options.env),
            '--runner-unit', options.env.HAPI_LAYER_B_RUNNER_UNIT || 'hapi-runner.service',
            '--stage-dir', options.env.HAPI_LAYER_B_STAGE_DIR || '',
            '--health-url', options.env.HAPI_LAYER_B_HEALTH_URL || '',
        ]
        if (options.env.HAPI_LISTEN_PORT) {
            argv.push('--listen-port', options.env.HAPI_LISTEN_PORT)
        }
        if (options.env.HAPI_HOME) {
            argv.push('--home', options.env.HAPI_HOME)
        }
        // #361 — forward the live DB path; default {HAPI_HOME}/hapi.db is wrong when DB_PATH is set.
        if (options.env.DB_PATH) {
            argv.push('--db-path', options.env.DB_PATH)
        }
        if (options.env.HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL) {
            argv.push('--webhook-url', options.env.HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL)
        }
        const result = await run(argv, 30_000)
        if (result.code !== 0) {
            return {
                ok: false,
                reason:
                    `privileged Layer B launcher failed (rc ${result.code}): `
                    + `${(result.stderr || result.stdout).slice(0, 400)}. `
                    + 'Refuse to use a detached child — it dies with the hub cgroup on stop.',
            }
        }
        return {
            ok: true,
            reason:
                `privileged launcher ${launcher} started root-owned finalize oneshot `
                + `(does not exec service-writable ${options.hapiBin} as root)`,
        }
    }

    const unit = `hapi-layer-b-finalize-${Date.now()}`
    const argv = [
        'systemd-run',
        '--user',
        '--collect',
        `--unit=${unit}`,
        '--property=Type=oneshot',
        '--property=RemainAfterExit=no',
        `--setenv=HAPI_LAYER_B_MODE=finalize`,
        `--setenv=HAPI_HUB_BIN=${options.env.HAPI_HUB_BIN ?? options.hapiBin}`,
        `--setenv=HAPI_LAYER_B_STAGE_DIR=${options.env.HAPI_LAYER_B_STAGE_DIR ?? ''}`,
        `--setenv=HAPI_LAYER_B_HEALTH_URL=${options.env.HAPI_LAYER_B_HEALTH_URL ?? ''}`,
        ...(options.env.HAPI_LISTEN_PORT
            ? [`--setenv=HAPI_LISTEN_PORT=${options.env.HAPI_LISTEN_PORT}`]
            : []),
        ...(options.env.HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL
            ? [`--setenv=HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL=${options.env.HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL}`]
            : []),
        ...(options.env.HAPI_LAYER_B_SYSTEMCTL
            ? [`--setenv=HAPI_LAYER_B_SYSTEMCTL=${options.env.HAPI_LAYER_B_SYSTEMCTL}`]
            : []),
        ...(options.env.HAPI_LAYER_B_HUB_UNIT
            ? [`--setenv=HAPI_LAYER_B_HUB_UNIT=${options.env.HAPI_LAYER_B_HUB_UNIT}`]
            : []),
        ...(options.env.HAPI_LAYER_B_RUNNER_UNIT
            ? [`--setenv=HAPI_LAYER_B_RUNNER_UNIT=${options.env.HAPI_LAYER_B_RUNNER_UNIT}`]
            : []),
        ...(options.env.HAPI_HOME
            ? [`--setenv=HAPI_HOME=${options.env.HAPI_HOME}`]
            : []),
        ...(options.env.DB_PATH
            ? [`--setenv=DB_PATH=${options.env.DB_PATH}`]
            : []),
        options.hapiBin,
        'layer-b-finalize',
    ]
    const result = await run(argv, 30_000)
    if (result.code !== 0) {
        return {
            ok: false,
            reason:
                `systemd-run failed (rc ${result.code}): ${(result.stderr || result.stdout).slice(0, 400)}. `
                + 'Refuse to use a detached child — it dies with the hub cgroup on stop.',
        }
    }
    return {
        ok: true,
        reason: `systemd-run oneshot ${unit} started for ${options.hapiBin} layer-b-finalize`,
    }
}

/**
 * Hub-process arm: put binary in place, systemd-run finalize outside cgroup.
 */
export async function armHubLayerBApply(): Promise<
    { status: 'skipped' | 'already-current' | 'armed' | 'failed'; reason: string }
> {
    if (isUpgradeChannelOff()) {
        return {
            status: 'skipped',
            reason: 'HAPI_UPGRADE_CHANNEL=off (hard kill — no Layer B)',
        }
    }
    if (getFleetUpgradePolicy() !== 'auto') {
        return {
            status: 'skipped',
            reason: `hub fleetUpgradePolicy=${getFleetUpgradePolicy()} (Layer B only when auto)`,
        }
    }
    const deps = buildLiveHubSelfApplyDeps()
    if (deps.isSoupPrimaryEntrypoint()) {
        return { status: 'skipped', reason: 'soup-primary / handoff-disabled host' }
    }
    const installBin = deps.resolveExecStartBin()
    const stagedBin = deps.resolveStagedBin()
    if (!installBin || !stagedBin) {
        return {
            status: 'failed',
            reason: stagedBin
                ? 'missing install binary'
                : 'no sealed fleet-latest tip binary (Layer B refuses dogfood latest)',
        }
    }
    if (isSoupPrimaryExecPath(installBin)) {
        return { status: 'skipped', reason: `ExecStart ${installBin} is soup-primary shaped` }
    }
    // Serialize the whole finalize window, including a newer seal arriving
    // before the first candidate is verified. A second put-in-place would
    // overwrite hapi.previous with the unverified first candidate.
    if (isHubLayerBFinalizePending()) {
        return {
            status: 'armed',
            reason: 'Layer B finalize already pending',
        }
    }
    const installSha = fileSha256(installBin)
    const stagedSha = fileSha256(stagedBin)
    if (installSha && stagedSha && installSha === stagedSha) {
        return { status: 'already-current', reason: 'ExecStart binary matches sealed tip digest' }
    }
    let previousPath: string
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
    try {
        markHubLayerBFinalizePending()
    } catch (err) {
        console.warn('[fleet-upgrade] Layer B pending marker write failed', {
            message: err instanceof Error ? err.message : String(err),
        })
    }

    const scope = resolveLayerBSystemdScope()
    const userScope = scope === 'user'
    const dataPaths = resolveHubDataPaths()
    // User-scope systemd-run exec's hapiBin for finalize. After put-in-place
    // installBin is the candidate — if it cannot start, finalize never runs and
    // rollback never arms. Launch from retained hapi.previous instead (system
    // scope already uses the root-owned launcher, not the candidate) (#360 P2).
    const finalizeBin = userScope ? previousPath : installBin
    const launched = await launchLayerBFinalizeOutsideCgroup({
        hapiBin: finalizeBin,
        userScope,
        env: {
            ...process.env,
            HAPI_HUB_BIN: installBin,
            HAPI_LAYER_B_STAGE_DIR: deps.stageDir,
            HAPI_LAYER_B_HEALTH_URL: deps.healthUrl,
            HAPI_LISTEN_PORT: String(resolveHubListenPortForHealth()),
            HAPI_LAYER_B_MODE: 'finalize',
            HAPI_LAYER_B_SYSTEMCTL: scope,
            // Forward resolved units so finalize/rollback hit the same services (#360).
            HAPI_LAYER_B_HUB_UNIT: deps.hubUnit,
            HAPI_LAYER_B_RUNNER_UNIT: deps.runnerUnit ?? 'none',
            // #361 — finalize must snapshot/restore the same DB Configuration uses.
            HAPI_HOME: deps.dataDir ?? dataPaths.dataDir,
            DB_PATH: deps.dbPath ?? dataPaths.dbPath,
        },
    })
    if (!launched.ok) {
        // Restore so currency does not falsely read "current" while still running old bytes.
        try {
            if (existsSync(previousPath)) {
                restoreHubBinaryFromPrevious({ installBin, previousPath })
            }
            clearHubLayerBFinalizePending()
        } catch (restoreErr) {
            return {
                status: 'failed',
                reason:
                    `${launched.reason}; restore also failed: `
                    + `${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
            }
        }
        return {
            status: 'failed',
            reason: `${launched.reason}; restored previous binary at ${installBin}`,
        }
    }
    void emitFleetUpgradeAlert({
        kind: 'upgrade-scheduled',
        reason: `Layer B armed: binary replaced at ${installBin}; ${launched.reason}`,
        policy: 'auto',
        at: new Date().toISOString(),
        phase: 'applying',
        machineId: fleetUpgradeHubLocalMachineId(),
    })
    return {
        status: 'armed',
        reason: launched.reason,
    }
}

/** Helper entry: restart + health verify + automatic rollback (binary already replaced). */
export async function runHubLayerBFinalize(): Promise<HubSelfApplyResult> {
    // Standalone process — register webhook consumer (startHub is not running).
    registerEnvFleetUpgradeAlertWebhook(process.env)
    // Currency lives under HAPI_HOME; persist success/cooldown for the restarted hub (#360).
    ensureFleetUpgradeCurrencyDataDir(process.env)
    const deps = buildLiveHubSelfApplyDeps()
    const result = await applyHubSelfUpgrade(deps, { skipPutInPlace: true })
    const hubId = fleetUpgradeHubLocalMachineId()
    const nowMs = Date.now()
    if (result.status === 'rolled-back') {
        clearHubLayerBFinalizePending()
    } else if (result.status === 'failed') {
        // Candidate may still be installed; keep the pending marker so the
        // next tick does not treat matching SHAs as current and drop the clock.
        const { trailing } = hubInstallTrailsStagedTip()
        if (trailing) {
            clearHubLayerBFinalizePending()
        }
    }
    if (result.status === 'rolled-back' || result.status === 'failed') {
        const knobs = resolveFleetUpgradeScheduleKnobs()
        setFleetUpgradeCooldownUntil(hubId, nowMs + knobs.abortCooldownMs)
        await emitFleetUpgradeAlert({
            kind: 'upgrade-rollback',
            reason: result.reason,
            policy: 'auto',
            at: new Date(nowMs).toISOString(),
            phase: 'cooldown',
            machineId: hubId,
        })
    } else if (result.status === 'applied') {
        clearHubLayerBFinalizePending()
        clearFleetUpgradeCurrency(hubId)
        await emitFleetUpgradeAlert({
            kind: 'upgrade-applied',
            reason: `Layer B applied at ${result.binPath}`,
            policy: 'auto',
            at: new Date(nowMs).toISOString(),
            phase: 'force',
            machineId: hubId,
        })
    }
    return result
}

/**
 * Soup-primary / handoff-disabled hosts must not enter the hub-local
 * scheduler at all — otherwise pressure drain arms and sendMessage refuses
 * turns forever while apply returns skipped (#360 P1).
 */
export function isHubLocalLayerBExcluded(
    env: NodeJS.ProcessEnv = process.env,
    options?: HubLayerBResolveOptions,
): boolean {
    if (env.HAPI_LAYER_B_FORCE === '1') return false
    if (env.HAPI_DISABLE_VERSION_HANDOFF === '1') return true
    // Canonical soup hub ExecStart is `bash -lc 'exec bun run …'`, so
    // parseExecStartBin returns /bin/bash. cwd / WorkingDirectory is
    // <driver>/hub or installer-default <hapi/active>/hub.
    if (isSoupPrimaryExecPath(process.cwd())) return true
    const hubUnit = options?.hubUnit?.trim() || resolveDefaultLayerBHubUnit(env, { probe: options?.probe })
    const scope = options?.scope ?? resolveLayerBSystemdScope(env, { hubUnit, probe: options?.probe })
    const read = options?.readExecStart ?? readExecStartBinViaSystemctl
    const fromUnit = read(layerBSystemctlArgv(scope), hubUnit)
    // Interpreter ExecStart is soup/foundry-shaped even when WorkingDirectory
    // is the unresolved `…/hapi/active/hub` symlink path (finalize cwd is not
    // the hub tree).
    if (fromUnit && isLayerBInterpreterExecPath(fromUnit)) return true
    const installBin = resolveDefaultHubInstallBin(env, options)
    return isSoupPrimaryExecPath(installBin) || isLayerBInterpreterExecPath(installBin)
}

/**
 * Independent hub-local A6.5 schedule tick (#360 P1).
 * Does not require a trailing runner — Layer B currency is its own clock.
 * Honors hub fleetUpgradePolicy: only `auto` schedules Layer B.
 * Soft path honors real WORKING (Layer B restarts hub+runner) — #360 P1.
 */
export async function tickHubLocalLayerBSchedule(
    nowMs = Date.now(),
    options?: { isWorking?: boolean },
): Promise<void> {
    const hubId = fleetUpgradeHubLocalMachineId()
    if (isUpgradeChannelOff()) {
        // Same stuck-drain class as leaving auto — channel-off must not leave
        // sendMessage refusing turns (#360 P1 / runner keepalive pattern).
        clearFleetUpgradeDrain(hubId)
        return
    }
    if (getFleetUpgradePolicy() !== 'auto') {
        // Leaving auto must release hub-local pressure drain; otherwise
        // sendMessage stays refused after the operator disables auto upgrades.
        clearFleetUpgradeDrain(hubId)
        return
    }
    if (isHubLocalLayerBExcluded()) {
        // Release any leftover hub-local drain / currency from a prior tip.
        clearFleetUpgradeDrain(hubId)
        observeFleetUpgradeCurrency({
            machineId: hubId,
            tipKey: '',
            trailing: false,
            nowMs,
            isWorking: false,
        })
        return
    }
    const { trailing: shaTrailing, tipKey } = hubInstallTrailsStagedTip()
    // Put-in-place makes install SHA match staged while finalize is still
    // verifying health. Treat that window as trailing so currency survives.
    const trailing = shaTrailing || isHubLayerBFinalizePending()
    const isWorking = options?.isWorking === true
    await runFleetUpgradeScheduleTick({
        machineId: hubId,
        tipKey,
        trailing,
        nowMs,
        isWorking,
        apply: async ({ reason }) => {
            const layerB = await armHubLayerBApply()
            console.warn('[fleet-upgrade] hub-local Layer B', { layerB, reason })
            if (layerB.status === 'already-current') {
                if (isHubLayerBFinalizePending()) {
                    return { ok: false, pending: true, message: layerB.reason }
                }
                return { ok: true, message: layerB.reason }
            }
            if (layerB.status === 'armed') {
                // Pending until finalize verifies health — do not clear A6.5 clock (#360).
                return { ok: false, pending: true, message: layerB.reason }
            }
            return { ok: false, message: layerB.reason }
        },
    })
}
