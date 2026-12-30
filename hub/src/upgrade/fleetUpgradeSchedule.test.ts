/**
 * A6.5 schedule evaluator — negative-control tests (#359).
 * Run: cd hub && bun test src/upgrade/fleetUpgradeSchedule.test.ts
 */
import { describe, expect, it } from 'bun:test'
import {
    FLEET_UPGRADE_A65_HARD_CEILING_DAYS,
    FLEET_UPGRADE_DEFAULT_DEADLINE_DAYS,
    clampFleetUpgradeDeadlineDays,
    evaluateFleetUpgradeSchedule,
    fleetUpgradeAgeMs,
    fleetUpgradeForceAtMs,
    resolveFleetUpgradeScheduleKnobs,
} from './fleetUpgradeSchedule'

const DAY = 86_400_000
const MIN = 60_000

function base(overrides: Partial<Parameters<typeof evaluateFleetUpgradeSchedule>[0]> = {}) {
    const nowMs = 1_700_000_000_000
    return evaluateFleetUpgradeSchedule({
        nowMs,
        newerAvailableSinceMs: nowMs - 2 * DAY,
        continuousIdleMs: 0,
        isWorking: true,
        noticeArmedAtMs: null,
        cooldownUntilMs: null,
        noticeCancelled: false,
        knobs: {
            deadlineDays: 10,
            idleContinuousMs: 10 * MIN,
            noticeWindowMs: 5 * MIN,
            abortCooldownMs: 60 * MIN,
            pressureWindowMs: DAY,
        },
        ...overrides,
    })
}

describe('clampFleetUpgradeDeadlineDays (req 1 A6.5)', () => {
    it('defaults and never exceeds the 14-day hard ceiling', () => {
        expect(clampFleetUpgradeDeadlineDays(10)).toBe(10)
        expect(clampFleetUpgradeDeadlineDays(14)).toBe(14)
        expect(clampFleetUpgradeDeadlineDays(30)).toBe(FLEET_UPGRADE_A65_HARD_CEILING_DAYS)
        expect(clampFleetUpgradeDeadlineDays(0)).toBe(FLEET_UPGRADE_DEFAULT_DEADLINE_DAYS)
        expect(clampFleetUpgradeDeadlineDays(-1)).toBe(FLEET_UPGRADE_DEFAULT_DEADLINE_DAYS)
    })

    it('NEGATIVE: removing the ceiling clamp would let deadlineDays exceed 14', () => {
        // Documents the kill-criterion: ceiling must be enforced in clamp, not callers.
        const raw = 99
        const clamped = clampFleetUpgradeDeadlineDays(raw)
        expect(clamped).toBeLessThanOrEqual(14)
        expect(clamped).not.toBe(raw)
    })
})

describe('evaluateFleetUpgradeSchedule', () => {
    it('noop when no newer seal (currency current)', () => {
        const d = base({ newerAvailableSinceMs: null })
        expect(d.action).toBe('noop')
        expect(d.phase).toBe('current')
    })

    it('req 2 soft path: WORKING defers — never apply with bypassIdleGate false while thinking', () => {
        const d = base({
            isWorking: true,
            continuousIdleMs: 0,
            newerAvailableSinceMs: Date.now() - DAY, // well inside deadline
            nowMs: Date.now(),
        })
        expect(d.action).not.toBe('apply')
        if (d.action === 'apply') {
            expect(d.bypassIdleGate).toBe(true) // only force may bypass
        }
    })

    it('req 2+3: continuous idle arms cancellable notice (not instant apply)', () => {
        const nowMs = 1_700_000_000_000
        const d = base({
            nowMs,
            newerAvailableSinceMs: nowMs - DAY,
            isWorking: false,
            continuousIdleMs: 10 * MIN,
            noticeArmedAtMs: null,
        })
        expect(d.action).toBe('emit-notice')
        if (d.action === 'emit-notice') {
            expect(d.noticeEndsAt).toBe(nowMs + 5 * MIN)
        }
    })

    it('NEGATIVE: soft apply must not set bypassIdleGate', () => {
        const nowMs = 1_700_000_000_000
        const d = base({
            nowMs,
            newerAvailableSinceMs: nowMs - DAY,
            isWorking: false,
            continuousIdleMs: 10 * MIN,
            noticeArmedAtMs: nowMs - 5 * MIN, // notice just elapsed
            noticeCancelled: false,
        })
        expect(d.action).toBe('apply')
        if (d.action === 'apply') {
            expect(d.phase).toBe('soft')
            expect(d.bypassIdleGate).toBe(false)
        }
    })

    it('NOTICE_MS=0 keeps soft phase and idle gate before the force deadline (#360 P2)', () => {
        const nowMs = 1_700_000_000_000
        // Age 1 day, deadline 10d, pressure window 1d → in pressure but not force.
        const d = base({
            nowMs,
            newerAvailableSinceMs: nowMs - DAY,
            isWorking: false,
            continuousIdleMs: 10 * MIN,
            noticeArmedAtMs: null,
            knobs: {
                deadlineDays: 10,
                idleContinuousMs: 10 * MIN,
                noticeWindowMs: 0,
                abortCooldownMs: 60 * MIN,
                pressureWindowMs: DAY,
            },
        })
        expect(d.action).toBe('apply')
        if (d.action === 'apply') {
            expect(d.phase).toBe('soft')
            expect(d.bypassIdleGate).toBe(false)
        }
    })

    it('req 4: at deadline, force apply with bypassIdleGate even when WORKING', () => {
        const nowMs = 1_700_000_000_000
        const since = nowMs - 10 * DAY
        const d = base({
            nowMs,
            newerAvailableSinceMs: since,
            isWorking: true,
            continuousIdleMs: 0,
            knobs: { deadlineDays: 10, idleContinuousMs: 10 * MIN, noticeWindowMs: 5 * MIN, abortCooldownMs: 60 * MIN, pressureWindowMs: DAY },
        })
        expect(d.action).toBe('apply')
        if (d.action === 'apply') {
            expect(d.phase).toBe('force')
            expect(d.bypassIdleGate).toBe(true)
        }
    })

    it('NEGATIVE: deleting force path would leave busy boxes stuck in wait forever', () => {
        const nowMs = 1_700_000_000_000
        const d = base({
            nowMs,
            newerAvailableSinceMs: nowMs - 10 * DAY,
            isWorking: true,
            continuousIdleMs: 0,
        })
        // Kill-criterion for req 4: force MUST fire; a soft-only evaluator fails this.
        expect(d.action).toBe('apply')
        expect((d as { bypassIdleGate?: boolean }).bypassIdleGate).toBe(true)
    })

    it('req 5: cooldown suppresses soft path but not force', () => {
        const nowMs = 1_700_000_000_000
        const soft = base({
            nowMs,
            newerAvailableSinceMs: nowMs - DAY,
            isWorking: false,
            continuousIdleMs: 10 * MIN,
            cooldownUntilMs: nowMs + 30 * MIN,
        })
        expect(soft.action).toBe('wait')
        expect(soft.phase).toBe('cooldown')

        const forced = base({
            nowMs,
            newerAvailableSinceMs: nowMs - 10 * DAY,
            isWorking: true,
            continuousIdleMs: 0,
            cooldownUntilMs: nowMs + 30 * MIN,
        })
        expect(forced.action).toBe('apply')
        if (forced.action === 'apply') {
            expect(forced.bypassIdleGate).toBe(true)
        }
    })

    it('notice fire while WORKING aborts to cooldown', () => {
        const nowMs = 1_700_000_000_000
        const d = base({
            nowMs,
            newerAvailableSinceMs: nowMs - DAY,
            isWorking: true,
            continuousIdleMs: 0,
            noticeArmedAtMs: nowMs - 5 * MIN,
        })
        expect(d.action).toBe('abort-cooldown')
    })

    it('pressure window arms upgrade-drain while still busy', () => {
        const nowMs = 1_700_000_000_000
        // 10d deadline, 20h remaining → inside 24h pressure
        const since = nowMs - (10 * DAY - 20 * 3_600_000)
        const d = base({
            nowMs,
            newerAvailableSinceMs: since,
            isWorking: true,
            continuousIdleMs: 0,
            knobs: {
                deadlineDays: 10,
                idleContinuousMs: 10 * MIN,
                noticeWindowMs: 5 * MIN,
                abortCooldownMs: 60 * MIN,
                pressureWindowMs: DAY,
            },
        })
        expect(d.action).toBe('arm-pressure-drain')
        expect(d.phase).toBe('pressure')
    })

    it('req 6 currency age is null only when current — never 0 while trailing', () => {
        const nowMs = 1_700_000_000_000
        expect(fleetUpgradeAgeMs(null, nowMs)).toBeNull()
        expect(fleetUpgradeAgeMs(nowMs - 3 * DAY, nowMs)).toBe(3 * DAY)
        // NEGATIVE: conflating "missing clock" with age 0 would lie to auditors
        expect(fleetUpgradeAgeMs(null, nowMs)).not.toBe(0)
    })

    it('forceAt respects clamped deadline', () => {
        const since = 1_000_000
        const force = fleetUpgradeForceAtMs(since, 99)
        expect(force - since).toBe(FLEET_UPGRADE_A65_HARD_CEILING_DAYS * DAY)
        expect(resolveFleetUpgradeScheduleKnobs({ deadlineDays: 99 }).deadlineDays).toBe(14)
    })
})
