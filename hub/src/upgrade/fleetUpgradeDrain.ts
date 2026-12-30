/**
 * Upgrade-drain flag — thin #84 slice for fleet A6.5 pressure phase only
 * (heavygee/hapi#359 / #84).
 *
 * CRITICAL: this is NOT the signal `hapi-restart-hub` patient drain consumes.
 * A shared flag that made soup remat refuse turns would be a 3am footgun.
 * Storage key and API are upgrade-scoped on purpose.
 *
 * Drain ownership is **per machineId**. A current machine's keepalive must not
 * clear another machine's pressure-window drain (Codex P2 on #360).
 *
 * Scope landed: hub refuses NEW turn-starting sends while any machine is armed.
 * NOT claimed: web composer banner, runner spawn block, script file watch
 * (those remain #84 Phase 1 follow-on).
 *
 * FORK-ONLY soup.
 */

type DrainEntry = {
    reason: string
    armedAtMs: number
}

const drainByMachine = new Map<string, DrainEntry>()

export type FleetUpgradeDrainState = {
    armed: boolean
    reason: string | null
    armedAtMs: number | null
    /** Machines currently holding upgrade-drain. */
    machineIds: string[]
}

export function getFleetUpgradeDrainState(): FleetUpgradeDrainState {
    if (drainByMachine.size === 0) {
        return { armed: false, reason: null, armedAtMs: null, machineIds: [] }
    }
    let earliest: DrainEntry | null = null
    for (const entry of drainByMachine.values()) {
        if (!earliest || entry.armedAtMs < earliest.armedAtMs) {
            earliest = entry
        }
    }
    return {
        armed: true,
        reason: earliest?.reason ?? null,
        armedAtMs: earliest?.armedAtMs ?? null,
        machineIds: [...drainByMachine.keys()],
    }
}

export function isFleetUpgradeDrainArmed(): boolean {
    return drainByMachine.size > 0
}

/** Arm upgrade-drain for one machine (pressure phase). Idempotent per id. */
export function armFleetUpgradeDrain(
    reason: string,
    nowMs = Date.now(),
    machineId = '__global__',
): void {
    const id = machineId.trim() || '__global__'
    const existing = drainByMachine.get(id)
    drainByMachine.set(id, {
        reason,
        armedAtMs: existing?.armedAtMs ?? nowMs,
    })
}

/** Clear drain for one machine. If `machineId` omitted, clear all (tests / apply success). */
export function clearFleetUpgradeDrain(machineId?: string): void {
    if (machineId === undefined) {
        drainByMachine.clear()
        return
    }
    drainByMachine.delete(machineId.trim())
}

export function resetFleetUpgradeDrainForTests(): void {
    drainByMachine.clear()
}

/**
 * Error code returned when a turn-starting send is refused.
 * Distinct from any future remat `restart_queued` code on purpose.
 */
export const FLEET_UPGRADE_DRAIN_REFUSED_CODE = 'fleet_upgrade_drain' as const

export function fleetUpgradeDrainRefuseMessage(): string {
    const ids = [...drainByMachine.keys()].slice(0, 3).join(', ')
    const more = drainByMachine.size > 3 ? ` (+${drainByMachine.size - 3} more)` : ''
    return (
        'Fleet upgrade drain is active (A6.5 pressure window'
        + (ids ? `; machines: ${ids}${more}` : '')
        + '): new turns are paused so WORKING can reach zero before the forced '
        + 'upgrade deadline. This is NOT a hub remat / hapi-restart-hub patient drain.'
    )
}
