/**
 * A6.5 fleet-upgrade schedule (heavygee/hapi#359).
 *
 * FORK-ONLY. Pure evaluator: idle is a preference window inside the A6.5
 * deadline; force at ForceAt is the primary path for forever-busy boxes.
 *
 * Cyber Essentials A6.5 (NCSC Requirements for IT Infrastructure v3.3 /
 * Danzell): critical/high (or unrated) application fixes within 14 days.
 * Default deadline 10d with hard clamp ≤14. Other knobs are Lockhouse
 * operational practice (ansible hapi_update.py), not CE controls.
 */

export const FLEET_UPGRADE_A65_HARD_CEILING_DAYS = 14
export const FLEET_UPGRADE_DEFAULT_DEADLINE_DAYS = 10
export const FLEET_UPGRADE_DEFAULT_IDLE_CONTINUOUS_MS = 10 * 60_000
export const FLEET_UPGRADE_DEFAULT_NOTICE_WINDOW_MS = 5 * 60_000
export const FLEET_UPGRADE_DEFAULT_ABORT_COOLDOWN_MS = 60 * 60_000
export const FLEET_UPGRADE_DEFAULT_PRESSURE_WINDOW_MS = 24 * 60 * 60_000

export type FleetUpgradeSchedulePhase =
    | 'current'
    | 'soft'
    | 'notice'
    | 'pressure'
    | 'force'
    | 'cooldown'
    | 'applying'

export type FleetUpgradeScheduleDecision =
    | { action: 'noop'; phase: 'current'; reason: string }
    | { action: 'wait'; phase: 'soft' | 'pressure' | 'cooldown' | 'notice'; reason: string }
    | {
        action: 'arm-pressure-drain'
        phase: 'pressure'
        reason: string
    }
    | {
        action: 'emit-notice'
        phase: 'notice'
        reason: string
        noticeEndsAt: number
    }
    | {
        action: 'abort-cooldown'
        phase: 'cooldown'
        reason: string
    }
    | {
        action: 'apply'
        phase: 'soft' | 'force'
        reason: string
        /** Soft path must keep #270 idle-gate; force path may bypass. */
        bypassIdleGate: boolean
    }

export type FleetUpgradeScheduleKnobs = {
    deadlineDays: number
    idleContinuousMs: number
    noticeWindowMs: number
    abortCooldownMs: number
    pressureWindowMs: number
}

export type FleetUpgradeScheduleInput = {
    nowMs: number
    /** Null when installed matches tip / no newer seal. */
    newerAvailableSinceMs: number | null
    /** Continuous idle wall time ending at nowMs; 0 if currently WORKING. */
    continuousIdleMs: number
    /** True while any session on the machine has thinking===true (#270). */
    isWorking: boolean
    /** Notice window armed at this ms; null if none. */
    noticeArmedAtMs: number | null
    /** Cooldown until this ms after abort/failure. */
    cooldownUntilMs: number | null
    /** Operator cancel of the current notice window. */
    noticeCancelled: boolean
    knobs?: Partial<FleetUpgradeScheduleKnobs>
}

export function clampFleetUpgradeDeadlineDays(days: number): number {
    if (!Number.isFinite(days) || days <= 0) {
        return FLEET_UPGRADE_DEFAULT_DEADLINE_DAYS
    }
    return Math.min(Math.floor(days), FLEET_UPGRADE_A65_HARD_CEILING_DAYS)
}

function envInt(name: string): number | undefined {
    const raw = process.env[name]?.trim()
    if (!raw) return undefined
    const n = Number(raw)
    return Number.isFinite(n) ? n : undefined
}

export function resolveFleetUpgradeScheduleKnobs(
    partial?: Partial<FleetUpgradeScheduleKnobs>,
): FleetUpgradeScheduleKnobs {
    return {
        deadlineDays: clampFleetUpgradeDeadlineDays(
            partial?.deadlineDays
                ?? envInt('HAPI_FLEET_UPGRADE_DEADLINE_DAYS')
                ?? FLEET_UPGRADE_DEFAULT_DEADLINE_DAYS,
        ),
        idleContinuousMs: Math.max(
            0,
            partial?.idleContinuousMs
                ?? envInt('HAPI_FLEET_UPGRADE_IDLE_MS')
                ?? FLEET_UPGRADE_DEFAULT_IDLE_CONTINUOUS_MS,
        ),
        noticeWindowMs: Math.max(
            0,
            partial?.noticeWindowMs
                ?? envInt('HAPI_FLEET_UPGRADE_NOTICE_MS')
                ?? FLEET_UPGRADE_DEFAULT_NOTICE_WINDOW_MS,
        ),
        abortCooldownMs: Math.max(
            0,
            partial?.abortCooldownMs
                ?? envInt('HAPI_FLEET_UPGRADE_COOLDOWN_MS')
                ?? FLEET_UPGRADE_DEFAULT_ABORT_COOLDOWN_MS,
        ),
        pressureWindowMs: Math.max(
            0,
            partial?.pressureWindowMs
                ?? envInt('HAPI_FLEET_UPGRADE_PRESSURE_MS')
                ?? FLEET_UPGRADE_DEFAULT_PRESSURE_WINDOW_MS,
        ),
    }
}

export function fleetUpgradeForceAtMs(
    newerAvailableSinceMs: number,
    deadlineDays: number,
): number {
    const days = clampFleetUpgradeDeadlineDays(deadlineDays)
    return newerAvailableSinceMs + days * 24 * 60 * 60_000
}

export function fleetUpgradeAgeMs(
    newerAvailableSinceMs: number | null,
    nowMs: number,
): number | null {
    if (newerAvailableSinceMs === null) return null
    return Math.max(0, nowMs - newerAvailableSinceMs)
}

/**
 * Evaluate the next schedule action. Pure — no I/O, no side effects.
 *
 * Precedence: force > cooldown (except force ignores cooldown) > notice fire >
 * arm notice > pressure drain > soft wait.
 */
export function evaluateFleetUpgradeSchedule(
    input: FleetUpgradeScheduleInput,
): FleetUpgradeScheduleDecision {
    const knobs = resolveFleetUpgradeScheduleKnobs(input.knobs)
    const since = input.newerAvailableSinceMs

    if (since === null) {
        return { action: 'noop', phase: 'current', reason: 'no newer seal/offer' }
    }

    const forceAt = fleetUpgradeForceAtMs(since, knobs.deadlineDays)
    const ageMs = input.nowMs - since

    // A6.5 hard path — primary for busy boxes. Ignores idle + cooldown.
    if (input.nowMs >= forceAt) {
        return {
            action: 'apply',
            phase: 'force',
            reason:
                `A6.5 force: newer seal unapplied for ${Math.floor(ageMs / 86_400_000)}d `
                + `(deadline ${knobs.deadlineDays}d, ceiling ${FLEET_UPGRADE_A65_HARD_CEILING_DAYS}d)`,
            bypassIdleGate: true,
        }
    }

    if (
        input.cooldownUntilMs !== null
        && input.nowMs < input.cooldownUntilMs
    ) {
        return {
            action: 'wait',
            phase: 'cooldown',
            reason: `cooldown until ${new Date(input.cooldownUntilMs).toISOString()}`,
        }
    }

    const remainingMs = forceAt - input.nowMs
    const inPressure = remainingMs <= knobs.pressureWindowMs
    const phase = inPressure ? 'pressure' as const : 'soft' as const

    // Notice window armed: wait, cancel, or fire.
    if (input.noticeArmedAtMs !== null) {
        if (input.noticeCancelled) {
            return {
                action: 'abort-cooldown',
                phase: 'cooldown',
                reason: 'notice cancelled by operator',
            }
        }
        const noticeEndsAt = input.noticeArmedAtMs + knobs.noticeWindowMs
        if (input.nowMs < noticeEndsAt) {
            return {
                action: 'wait',
                phase: 'notice',
                reason: `notice window open until ${new Date(noticeEndsAt).toISOString()}`,
            }
        }
        // Fire: re-check idle unless we somehow reached force (handled above).
        if (input.isWorking || input.continuousIdleMs < knobs.idleContinuousMs) {
            return {
                action: 'abort-cooldown',
                phase: 'cooldown',
                reason:
                    'notice fired but machine not continuously idle; abort to cooldown',
            }
        }
        return {
            action: 'apply',
            phase: 'soft',
            reason: 'notice window elapsed; machine idle',
            bypassIdleGate: false,
        }
    }

    // Soft/pressure: require continuous idle before arming notice.
    if (input.isWorking || input.continuousIdleMs < knobs.idleContinuousMs) {
        if (inPressure) {
            return {
                action: 'arm-pressure-drain',
                phase: 'pressure',
                reason:
                    `pressure window (${Math.ceil(remainingMs / 3_600_000)}h to force); `
                    + 'arm upgrade-drain so new turns cannot refill WORKING',
            }
        }
        return {
            action: 'wait',
            phase: 'soft',
            reason:
                input.isWorking
                    ? 'WORKING sessions present; soft path defers (#270)'
                    : `need ${knobs.idleContinuousMs}ms continuous idle `
                        + `(have ${input.continuousIdleMs}ms)`,
        }
    }

    // Idle enough — arm notice (or apply immediately if notice window is 0).
    // NOTICE_MS=0 removes only the notice delay; pre-deadline applies stay soft
    // with the idle gate. Force+bypassIdleGate is reserved for forceAt (#360 P2).
    if (knobs.noticeWindowMs <= 0) {
        return {
            action: 'apply',
            phase: 'soft',
            reason: 'idle; notice window disabled',
            bypassIdleGate: false,
        }
    }

    const noticeEndsAt = input.nowMs + knobs.noticeWindowMs
    return {
        action: 'emit-notice',
        phase: 'notice',
        reason: inPressure
            ? 'pressure: idle enough; arm cancellable notice before apply'
            : 'soft: idle enough; arm cancellable notice before apply',
        noticeEndsAt,
    }
}

export type FleetUpgradeCurrencySnapshot = {
    newerAvailableSinceMs: number | null
    ageMs: number | null
    ageDays: number | null
    deadlineDays: number
    forceAtMs: number | null
    phase: FleetUpgradeSchedulePhase
    working: boolean
    continuousIdleMs: number
    bypassIdleGateWouldApply: boolean
}
