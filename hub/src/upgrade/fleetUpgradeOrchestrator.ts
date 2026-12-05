/**
 * Side-effecting orchestrator for A6.5 schedule decisions (#359).
 * FORK-ONLY. Keeps SyncEngine thin: evaluate → act.
 */
import {
    evaluateFleetUpgradeSchedule,
    resolveFleetUpgradeScheduleKnobs,
    type FleetUpgradeScheduleDecision,
    type FleetUpgradeScheduleKnobs,
} from './fleetUpgradeSchedule'
import {
    continuousIdleMsFromCurrency,
    getFleetUpgradeCurrency,
    observeFleetUpgradeCurrency,
    setFleetUpgradeCooldownUntil,
    setFleetUpgradeNoticeArmed,
} from './fleetUpgradeCurrency'
import {
    armFleetUpgradeDrain,
    clearFleetUpgradeDrain,
} from './fleetUpgradeDrain'
import { emitFleetUpgradeAlert } from './fleetUpgradeNotify'

export type FleetUpgradeOrchestratorApply = (options: {
    machineId: string
    bypassIdleGate: boolean
    phase: 'soft' | 'force'
    reason: string
}) => Promise<{
    ok: boolean
    pending?: boolean
    /**
     * Transient failure (e.g. upgrade_unavailable before RPC re-register).
     * Do not start the abort cooldown — next keepalive may retry.
     */
    transient?: boolean
    message: string
}>

export async function runFleetUpgradeScheduleTick(options: {
    machineId: string
    tipKey: string
    trailing: boolean
    nowMs: number
    isWorking: boolean
    noticeCancelled?: boolean
    knobs?: Partial<FleetUpgradeScheduleKnobs>
    apply: FleetUpgradeOrchestratorApply
}): Promise<FleetUpgradeScheduleDecision> {
    const knobs = resolveFleetUpgradeScheduleKnobs(options.knobs)

    if (!options.trailing) {
        observeFleetUpgradeCurrency({
            machineId: options.machineId,
            tipKey: options.tipKey,
            trailing: false,
            nowMs: options.nowMs,
            isWorking: options.isWorking,
        })
        // Only clear THIS machine's drain — never another machine's pressure window.
        clearFleetUpgradeDrain(options.machineId)
        return { action: 'noop', phase: 'current', reason: 'no newer seal/offer' }
    }

    const row = observeFleetUpgradeCurrency({
        machineId: options.machineId,
        tipKey: options.tipKey,
        trailing: true,
        nowMs: options.nowMs,
        isWorking: options.isWorking,
    })

    const decision = evaluateFleetUpgradeSchedule({
        nowMs: options.nowMs,
        newerAvailableSinceMs: row?.newerAvailableSinceMs ?? null,
        continuousIdleMs: continuousIdleMsFromCurrency(row, options.nowMs, options.isWorking),
        isWorking: options.isWorking,
        noticeArmedAtMs: row?.noticeArmedAtMs ?? null,
        cooldownUntilMs: row?.cooldownUntilMs ?? null,
        noticeCancelled: options.noticeCancelled === true,
        knobs,
    })

    switch (decision.action) {
        case 'noop':
        case 'wait':
            return decision

        case 'arm-pressure-drain': {
            armFleetUpgradeDrain(decision.reason, options.nowMs, options.machineId)
            return decision
        }

        case 'emit-notice': {
            setFleetUpgradeNoticeArmed(options.machineId, options.nowMs)
            await emitFleetUpgradeAlert({
                kind: 'upgrade-scheduled',
                machineId: options.machineId,
                tag: options.tipKey,
                reason: decision.reason,
                policy: 'auto',
                at: new Date(options.nowMs).toISOString(),
                phase: decision.phase,
                cancelHint: 'POST /api/upgrade/currency/:machineId/cancel-notice',
            })
            return decision
        }

        case 'abort-cooldown': {
            const until = options.nowMs + knobs.abortCooldownMs
            setFleetUpgradeCooldownUntil(options.machineId, until)
            await emitFleetUpgradeAlert({
                kind: options.noticeCancelled ? 'upgrade-cancelled' : 'upgrade-aborted',
                machineId: options.machineId,
                tag: options.tipKey,
                reason: decision.reason,
                policy: 'auto',
                at: new Date(options.nowMs).toISOString(),
                phase: 'cooldown',
            })
            return decision
        }

        case 'apply': {
            // Notify must not block A6.5 force (or soft) apply — fire and continue.
            if (decision.phase === 'force') {
                void emitFleetUpgradeAlert({
                    kind: 'upgrade-forced',
                    machineId: options.machineId,
                    tag: options.tipKey,
                    reason: decision.reason,
                    policy: 'auto',
                    at: new Date(options.nowMs).toISOString(),
                    phase: 'force',
                })
            }
            const result = await options.apply({
                machineId: options.machineId,
                bypassIdleGate: decision.bypassIdleGate,
                phase: decision.phase,
                reason: decision.reason,
            })
            if (result.ok) {
                observeFleetUpgradeCurrency({
                    machineId: options.machineId,
                    tipKey: options.tipKey,
                    trailing: false,
                    nowMs: options.nowMs,
                    isWorking: false,
                })
                clearFleetUpgradeDrain(options.machineId)
                await emitFleetUpgradeAlert({
                    kind: 'upgrade-applied',
                    machineId: options.machineId,
                    tag: options.tipKey,
                    reason: result.message || decision.reason,
                    policy: 'auto',
                    at: new Date(options.nowMs).toISOString(),
                    phase: decision.phase,
                })
            } else if (result.pending) {
                // Layer B armed finalize outside cgroup — currency stays until
                // runHubLayerBFinalize records verified success or cooldown (#360).
                clearFleetUpgradeDrain(options.machineId)
                await emitFleetUpgradeAlert({
                    kind: 'upgrade-scheduled',
                    machineId: options.machineId,
                    tag: options.tipKey,
                    reason: result.message || 'apply pending finalization',
                    policy: 'auto',
                    at: new Date(options.nowMs).toISOString(),
                    phase: 'applying',
                })
            } else if (result.transient) {
                // e.g. upgrade_unavailable — keep trailing currency, no abort
                // cooldown, so the next keepalive (~20s) can retry after re-register.
                return decision
            } else {
                setFleetUpgradeCooldownUntil(
                    options.machineId,
                    options.nowMs + knobs.abortCooldownMs,
                )
                await emitFleetUpgradeAlert({
                    kind: 'upgrade-aborted',
                    machineId: options.machineId,
                    tag: options.tipKey,
                    reason: result.message || 'apply failed',
                    policy: 'auto',
                    at: new Date(options.nowMs).toISOString(),
                    phase: 'cooldown',
                })
            }
            return decision
        }

        default: {
            const _exhaustive: never = decision
            return _exhaustive
        }
    }
}

/** Cancel an armed notice window (operator / Teams cancel path). */
export function cancelFleetUpgradeNotice(machineId: string, nowMs: number): boolean {
    const row = getFleetUpgradeCurrency(machineId)
    if (!row?.noticeArmedAtMs) return false
    const knobs = resolveFleetUpgradeScheduleKnobs()
    setFleetUpgradeCooldownUntil(machineId, nowMs + knobs.abortCooldownMs)
    void emitFleetUpgradeAlert({
        kind: 'upgrade-cancelled',
        machineId,
        tag: row.tipKey,
        reason: 'operator cancelled notice window',
        policy: 'auto',
        at: new Date(nowMs).toISOString(),
        phase: 'cooldown',
    })
    return true
}
