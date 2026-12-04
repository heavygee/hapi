/**
 * Upgrade-drain flag — thin #84 slice for fleet A6.5 pressure phase only
 * (heavygee/hapi#359 / #84).
 *
 * CRITICAL: this is NOT the signal `hapi-restart-hub` patient drain consumes.
 * A shared flag that made soup remat refuse turns would be a 3am footgun.
 * Storage key and API are upgrade-scoped on purpose.
 *
 * Scope landed: hub refuses NEW turn-starting sends while armed.
 * NOT claimed: web composer banner, runner spawn block, script file watch
 * (those remain #84 Phase 1 follow-on).
 *
 * FORK-ONLY soup.
 */

let upgradeDrainArmed = false
let upgradeDrainReason: string | null = null
let upgradeDrainArmedAtMs: number | null = null

export type FleetUpgradeDrainState = {
    armed: boolean
    reason: string | null
    armedAtMs: number | null
}

export function getFleetUpgradeDrainState(): FleetUpgradeDrainState {
    return {
        armed: upgradeDrainArmed,
        reason: upgradeDrainReason,
        armedAtMs: upgradeDrainArmedAtMs,
    }
}

export function isFleetUpgradeDrainArmed(): boolean {
    return upgradeDrainArmed
}

/** Arm upgrade-drain (pressure phase). Idempotent. */
export function armFleetUpgradeDrain(reason: string, nowMs = Date.now()): void {
    if (!upgradeDrainArmed) {
        upgradeDrainArmedAtMs = nowMs
    }
    upgradeDrainArmed = true
    upgradeDrainReason = reason
}

export function clearFleetUpgradeDrain(): void {
    upgradeDrainArmed = false
    upgradeDrainReason = null
    upgradeDrainArmedAtMs = null
}

export function resetFleetUpgradeDrainForTests(): void {
    clearFleetUpgradeDrain()
}

/**
 * Error code returned when a turn-starting send is refused.
 * Distinct from any future remat `restart_queued` code on purpose.
 */
export const FLEET_UPGRADE_DRAIN_REFUSED_CODE = 'fleet_upgrade_drain' as const

export function fleetUpgradeDrainRefuseMessage(): string {
    return (
        'Fleet upgrade drain is active (A6.5 pressure window): new turns are paused '
        + 'so WORKING can reach zero before the forced upgrade deadline. '
        + 'This is NOT a hub remat / hapi-restart-hub patient drain.'
    )
}
