/**
 * Observable A6.5 currency clock (heavygee/hapi#359 req 6).
 *
 * Tracks when a newer seal/offer was first observed unapplied, per machine
 * (and a hub-local key for Layer B). Auditors must be able to read age without
 * reimplementing the gap calculation. Missing clock while trailing is an
 * error state — never report age 0 / "current" in that case.
 *
 * FORK-ONLY soup.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
    clampFleetUpgradeDeadlineDays,
    fleetUpgradeAgeMs,
    fleetUpgradeForceAtMs,
    resolveFleetUpgradeScheduleKnobs,
    type FleetUpgradeScheduleKnobs,
    type FleetUpgradeSchedulePhase,
} from './fleetUpgradeSchedule'

export type FleetUpgradeMachineCurrency = {
    machineId: string
    /** Tip identity this clock is for (tag / targetVersion:generation). */
    tipKey: string
    newerAvailableSinceMs: number
    noticeArmedAtMs: number | null
    cooldownUntilMs: number | null
    /** Continuous-idle tracking: last time we saw WORKING; null if idle now. */
    lastWorkingAtMs: number | null
    idleSinceMs: number | null
}

export type FleetUpgradeCurrencyFile = {
    version: 1
    machines: Record<string, FleetUpgradeMachineCurrency>
}

const HUB_LOCAL_MACHINE_ID = '__hub__'

let dataDir: string | null = null
let cached: FleetUpgradeCurrencyFile = { version: 1, machines: {} }
/** Rows this process deleted since the last persist. Disk copies must not return. */
const pendingClears = new Set<string>()

export function fleetUpgradeHubLocalMachineId(): string {
    return HUB_LOCAL_MACHINE_ID
}

export function initFleetUpgradeCurrency(options: { dataDir: string }): void {
    dataDir = options.dataDir
    cached = loadCurrencyFile(currencyPath(dataDir))
    pendingClears.clear()
}

export function resetFleetUpgradeCurrencyForTests(): void {
    dataDir = null
    cached = { version: 1, machines: {} }
    pendingClears.clear()
}

/** Currency/pending files live here after init; null before hub startup. */
export function getFleetUpgradeCurrencyDataDir(): string | null {
    return dataDir
}

function currencyPath(root: string): string {
    return join(root, 'fleet-upgrade-currency.json')
}

function loadCurrencyFile(path: string): FleetUpgradeCurrencyFile {
    if (!existsSync(path)) {
        return { version: 1, machines: {} }
    }
    try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<FleetUpgradeCurrencyFile>
        if (raw?.version !== 1 || !raw.machines || typeof raw.machines !== 'object') {
            return { version: 1, machines: {} }
        }
        return { version: 1, machines: { ...raw.machines } }
    } catch {
        return { version: 1, machines: {} }
    }
}

/**
 * Merge external writers (Layer B finalize under runuser) before we clobber
 * the file. Finalizer records hub cooldown after health; hub may still hold
 * the pre-cooldown startup snapshot (#360 P2).
 */
function reconcileFromDisk(): void {
    if (!dataDir) return
    const disk = loadCurrencyFile(currencyPath(dataDir))
    for (const [id, diskRow] of Object.entries(disk.machines)) {
        const mem = cached.machines[id]
        if (!mem) {
            // Another process (restarted hub) may have written a runner clock
            // after this process loaded currency. Keep it unless we cleared it.
            if (!pendingClears.has(id)) {
                cached.machines[id] = { ...diskRow }
            }
            continue
        }
        if (
            diskRow.cooldownUntilMs != null
            && (mem.cooldownUntilMs == null || diskRow.cooldownUntilMs > mem.cooldownUntilMs)
        ) {
            mem.cooldownUntilMs = diskRow.cooldownUntilMs
        }
    }
}

function persist(): void {
    if (!dataDir) return
    reconcileFromDisk()
    const path = currencyPath(dataDir)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(cached, null, 2)}\n`, 'utf8')
    pendingClears.clear()
}

/**
 * Observe a trailing tip. Starts the A6.5 clock on first sight; resets when
 * tipKey moves. Clears clock when `trailing` is false.
 */
export function observeFleetUpgradeCurrency(options: {
    machineId: string
    tipKey: string
    trailing: boolean
    nowMs: number
    isWorking: boolean
}): FleetUpgradeMachineCurrency | null {
    const id = options.machineId.trim()
    if (!id) return null

    if (!options.trailing) {
        if (cached.machines[id]) {
            delete cached.machines[id]
            pendingClears.add(id)
            persist()
        }
        return null
    }

    const tipKey = options.tipKey.trim()
    if (!tipKey) {
        // Trailing without an identity — refuse to invent a "current" clock.
        throw new Error('observeFleetUpgradeCurrency: trailing=true requires tipKey')
    }
    pendingClears.delete(id)

    let row = cached.machines[id]
    if (!row) {
        row = {
            machineId: id,
            tipKey,
            newerAvailableSinceMs: options.nowMs,
            noticeArmedAtMs: null,
            cooldownUntilMs: null,
            lastWorkingAtMs: options.isWorking ? options.nowMs : null,
            idleSinceMs: options.isWorking ? null : options.nowMs,
        }
    } else if (row.tipKey !== tipKey) {
        // Tip moved but install still trailing — keep the earliest outstanding
        // A6.5 deadline so busy machines cannot postpone force forever (#360 P1).
        row = {
            ...row,
            tipKey,
            noticeArmedAtMs: null,
            lastWorkingAtMs: options.isWorking ? options.nowMs : row.lastWorkingAtMs,
            idleSinceMs: options.isWorking
                ? null
                : (row.idleSinceMs ?? options.nowMs),
        }
    } else if (options.isWorking) {
        row = {
            ...row,
            lastWorkingAtMs: options.nowMs,
            idleSinceMs: null,
        }
    } else if (row.idleSinceMs === null) {
        row = {
            ...row,
            lastWorkingAtMs: null,
            idleSinceMs: options.nowMs,
        }
    }

    cached.machines[id] = row
    persist()
    return { ...row }
}

export function getFleetUpgradeCurrency(machineId: string): FleetUpgradeMachineCurrency | null {
    const row = cached.machines[machineId.trim()]
    return row ? { ...row } : null
}

export function listFleetUpgradeCurrency(): FleetUpgradeMachineCurrency[] {
    return Object.values(cached.machines).map((row) => ({ ...row }))
}

export function setFleetUpgradeNoticeArmed(
    machineId: string,
    noticeArmedAtMs: number | null,
): void {
    const row = cached.machines[machineId.trim()]
    if (!row) return
    row.noticeArmedAtMs = noticeArmedAtMs
    persist()
}

export function setFleetUpgradeCooldownUntil(
    machineId: string,
    cooldownUntilMs: number | null,
): void {
    const row = cached.machines[machineId.trim()]
    if (!row) return
    row.cooldownUntilMs = cooldownUntilMs
    row.noticeArmedAtMs = null
    persist()
}

/**
 * Clear currency clock after verified apply success (Layer B finalize, runner apply).
 * Prefer this over observe(trailing:false) when the tip may still look trailing
 * on disk until the next materialize tick.
 */
export function clearFleetUpgradeCurrency(machineId: string): void {
    const id = machineId.trim()
    if (!id || !cached.machines[id]) return
    delete cached.machines[id]
    pendingClears.add(id)
    persist()
}

/**
 * Reset continuous-idle tracking on live session WORKING transitions (#360).
 * Machine keepalives are ~20s apart — short turns between ticks must not
 * preserve a stale idleSinceMs. Also bumps hub-local Layer B clock (`__hub__`)
 * because Layer B restarts hub+runner for any WORKING session on this host.
 */
export function touchFleetUpgradeWorkingState(
    machineId: string | null | undefined,
    isWorking: boolean,
    nowMs = Date.now(),
): void {
    const ids = new Set<string>()
    const mid = typeof machineId === 'string' ? machineId.trim() : ''
    if (mid) ids.add(mid)
    ids.add(HUB_LOCAL_MACHINE_ID)
    let changed = false
    for (const id of ids) {
        const row = cached.machines[id]
        if (!row) continue
        if (isWorking) {
            if (row.idleSinceMs !== null || row.lastWorkingAtMs !== nowMs) {
                row.lastWorkingAtMs = nowMs
                row.idleSinceMs = null
                changed = true
            }
        } else if (row.idleSinceMs === null) {
            row.lastWorkingAtMs = null
            row.idleSinceMs = nowMs
            changed = true
        }
    }
    if (changed) persist()
}

/**
 * Ensure currency module can persist from a standalone finalize process.
 * Uses HAPI_HOME the same way createConfiguration does when dataDir unset.
 */
export function ensureFleetUpgradeCurrencyDataDir(
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    if (dataDir) return dataDir
    const home = env.HAPI_HOME?.trim()
    if (!home) return null
    const resolved = home.replace(/^~/, env.HOME ?? homedir())
    initFleetUpgradeCurrency({ dataDir: resolved })
    return resolved
}

export function continuousIdleMsFromCurrency(
    row: FleetUpgradeMachineCurrency | null,
    nowMs: number,
    isWorking: boolean,
): number {
    if (isWorking || !row || row.idleSinceMs === null) return 0
    return Math.max(0, nowMs - row.idleSinceMs)
}

export type FleetUpgradeCurrencyView = {
    machineId: string
    tipKey: string | null
    newerAvailableSince: string | null
    ageMs: number | null
    ageDays: number | null
    deadlineDays: number
    forceAt: string | null
    phase: FleetUpgradeSchedulePhase
    working: boolean
    continuousIdleMs: number
    noticeArmedAt: string | null
    cooldownUntil: string | null
    /** True when trailing but clock missing — audit fail-closed. */
    currencyUnknown: boolean
}

export function buildFleetUpgradeCurrencyView(options: {
    machineId: string
    trailing: boolean
    tipKey: string | null
    nowMs: number
    isWorking: boolean
    phase: FleetUpgradeSchedulePhase
    knobs?: Partial<FleetUpgradeScheduleKnobs>
}): FleetUpgradeCurrencyView {
    const knobs = resolveFleetUpgradeScheduleKnobs(options.knobs)
    const row = getFleetUpgradeCurrency(options.machineId)
    const currencyUnknown = options.trailing && !row
    const since = row?.newerAvailableSinceMs ?? null
    const ageMs = fleetUpgradeAgeMs(since, options.nowMs)
    const forceAtMs = since === null
        ? null
        : fleetUpgradeForceAtMs(since, knobs.deadlineDays)

    return {
        machineId: options.machineId,
        tipKey: row?.tipKey ?? options.tipKey,
        newerAvailableSince: since === null ? null : new Date(since).toISOString(),
        ageMs,
        ageDays: ageMs === null ? null : ageMs / DAY_MS,
        deadlineDays: clampFleetUpgradeDeadlineDays(knobs.deadlineDays),
        forceAt: forceAtMs === null ? null : new Date(forceAtMs).toISOString(),
        phase: currencyUnknown ? 'soft' : options.phase,
        working: options.isWorking,
        continuousIdleMs: continuousIdleMsFromCurrency(row, options.nowMs, options.isWorking),
        noticeArmedAt: row?.noticeArmedAtMs
            ? new Date(row.noticeArmedAtMs).toISOString()
            : null,
        cooldownUntil: row?.cooldownUntilMs
            ? new Date(row.cooldownUntilMs).toISOString()
            : null,
        currencyUnknown,
    }
}

const DAY_MS = 86_400_000
