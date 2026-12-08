/**
 * Orchestrator side effects for schedule decisions (#359).
 * Run: cd hub && bun test src/upgrade/fleetUpgradeOrchestrator.test.ts
 */
import { describe, expect, it, beforeEach, mock } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    getFleetUpgradeCurrency,
    initFleetUpgradeCurrency,
    observeFleetUpgradeCurrency,
    resetFleetUpgradeCurrencyForTests,
} from './fleetUpgradeCurrency'
import { resetFleetUpgradeDrainForTests, isFleetUpgradeDrainArmed, getFleetUpgradeDrainState } from './fleetUpgradeDrain'
import { clearFleetUpgradeAlertNotifiersForTests, registerFleetUpgradeAlertNotifier } from './fleetUpgradeNotify'
import { runFleetUpgradeScheduleTick } from './fleetUpgradeOrchestrator'

const MIN = 60_000
const DAY = 86_400_000

describe('runFleetUpgradeScheduleTick', () => {
    beforeEach(() => {
        resetFleetUpgradeCurrencyForTests()
        resetFleetUpgradeDrainForTests()
        clearFleetUpgradeAlertNotifiersForTests()
        initFleetUpgradeCurrency({ dataDir: mkdtempSync(join(tmpdir(), 'orch-')) })
    })

    it('arms notice and emits upgrade-scheduled (req 3)', async () => {
        const events: string[] = []
        registerFleetUpgradeAlertNotifier((e) => { events.push(e.kind) })
        const nowMs = 1_700_000_000_000
        // Seed idle long enough by observing working→idle in the past via knobs
        // with idleContinuousMs 0 so first idle tick emits notice.
        const decision = await runFleetUpgradeScheduleTick({
            machineId: 'm1',
            tipKey: 'tip-a',
            trailing: true,
            nowMs,
            isWorking: false,
            knobs: {
                deadlineDays: 10,
                idleContinuousMs: 0,
                noticeWindowMs: 5 * MIN,
                abortCooldownMs: 60 * MIN,
                pressureWindowMs: DAY,
            },
            apply: mock(async () => ({ ok: true, message: 'ok' })),
        })
        expect(decision.action).toBe('emit-notice')
        expect(events).toContain('upgrade-scheduled')
        expect(getFleetUpgradeCurrency('m1')?.noticeArmedAtMs).toBe(nowMs)
    })

    it('pressure path arms upgrade-drain (thin #84 slice)', async () => {
        const nowMs = 1_700_000_000_000
        const since = nowMs - (10 * DAY - 12 * 3_600_000) // 12h left
        // Pre-seed currency clock
        await runFleetUpgradeScheduleTick({
            machineId: 'm1',
            tipKey: 'tip-a',
            trailing: true,
            nowMs: since,
            isWorking: true,
            knobs: {
                deadlineDays: 10,
                idleContinuousMs: 10 * MIN,
                noticeWindowMs: 5 * MIN,
                abortCooldownMs: 60 * MIN,
                pressureWindowMs: DAY,
            },
            apply: mock(async () => ({ ok: true, message: 'ok' })),
        })
        const decision = await runFleetUpgradeScheduleTick({
            machineId: 'm1',
            tipKey: 'tip-a',
            trailing: true,
            nowMs,
            isWorking: true,
            knobs: {
                deadlineDays: 10,
                idleContinuousMs: 10 * MIN,
                noticeWindowMs: 5 * MIN,
                abortCooldownMs: 60 * MIN,
                pressureWindowMs: DAY,
            },
            apply: mock(async () => ({ ok: true, message: 'ok' })),
        })
        expect(decision.action).toBe('arm-pressure-drain')
        expect(isFleetUpgradeDrainArmed()).toBe(true)
    })

    it('force path calls apply with bypassIdleGate and emits upgrade-forced', async () => {
        const events: string[] = []
        registerFleetUpgradeAlertNotifier((e) => { events.push(e.kind) })
        const apply = mock(async (opts: { bypassIdleGate: boolean }) => {
            expect(opts.bypassIdleGate).toBe(true)
            return { ok: true, message: 'forced' }
        })
        const nowMs = 1_700_000_000_000
        const since = nowMs - 10 * DAY
        await runFleetUpgradeScheduleTick({
            machineId: 'm1', tipKey: 'tip-a', trailing: true,
            nowMs: since, isWorking: true,
            knobs: { deadlineDays: 10, idleContinuousMs: 10 * MIN, noticeWindowMs: 5 * MIN, abortCooldownMs: 60 * MIN, pressureWindowMs: DAY },
            apply: mock(async () => ({ ok: true, message: 'seed' })),
        })
        const decision = await runFleetUpgradeScheduleTick({
            machineId: 'm1', tipKey: 'tip-a', trailing: true,
            nowMs, isWorking: true,
            knobs: { deadlineDays: 10, idleContinuousMs: 10 * MIN, noticeWindowMs: 5 * MIN, abortCooldownMs: 60 * MIN, pressureWindowMs: DAY },
            apply,
        })
        expect(decision.action).toBe('apply')
        expect(apply).toHaveBeenCalled()
        // upgrade-forced is fire-and-forget so apply is not blocked by a hung webhook
        expect(events).toContain('upgrade-applied')
        await Bun.sleep(20)
        expect(events).toContain('upgrade-forced')
    })

    it('NEGATIVE: current machine keepalive must not clear another machine drain', async () => {
        const nowMs = 1_700_000_000_000
        const since = nowMs - (10 * DAY - 12 * 3_600_000)
        await runFleetUpgradeScheduleTick({
            machineId: 'busy', tipKey: 'tip-a', trailing: true,
            nowMs: since, isWorking: true,
            knobs: { deadlineDays: 10, idleContinuousMs: 10 * MIN, noticeWindowMs: 5 * MIN, abortCooldownMs: 60 * MIN, pressureWindowMs: DAY },
            apply: mock(async () => ({ ok: true, message: 'ok' })),
        })
        await runFleetUpgradeScheduleTick({
            machineId: 'busy', tipKey: 'tip-a', trailing: true,
            nowMs, isWorking: true,
            knobs: { deadlineDays: 10, idleContinuousMs: 10 * MIN, noticeWindowMs: 5 * MIN, abortCooldownMs: 60 * MIN, pressureWindowMs: DAY },
            apply: mock(async () => ({ ok: true, message: 'ok' })),
        })
        expect(isFleetUpgradeDrainArmed()).toBe(true)
        await runFleetUpgradeScheduleTick({
            machineId: 'current', tipKey: 'tip-a', trailing: false,
            nowMs, isWorking: false,
            knobs: { deadlineDays: 10, idleContinuousMs: 10 * MIN, noticeWindowMs: 5 * MIN, abortCooldownMs: 60 * MIN, pressureWindowMs: DAY },
            apply: mock(async () => ({ ok: true, message: 'ok' })),
        })
        expect(isFleetUpgradeDrainArmed()).toBe(true)
        expect(getFleetUpgradeDrainState().machineIds).toContain('busy')
        expect(getFleetUpgradeDrainState().machineIds).not.toContain('current')
    })

    it('NEGATIVE: pending Layer B arm must not clear currency or emit applied', async () => {
        const events: string[] = []
        registerFleetUpgradeAlertNotifier((e) => { events.push(e.kind) })
        const nowMs = 1_700_000_000_000
        const since = nowMs - 11 * DAY
        // Seed clock
        await runFleetUpgradeScheduleTick({
            machineId: '__hub__', tipKey: 'seal-a', trailing: true,
            nowMs: since, isWorking: false,
            knobs: { deadlineDays: 10, idleContinuousMs: 0, noticeWindowMs: 5 * MIN, abortCooldownMs: 60 * MIN, pressureWindowMs: DAY },
            apply: mock(async () => ({ ok: true, message: 'seed' })),
        })
        events.length = 0
        await runFleetUpgradeScheduleTick({
            machineId: '__hub__', tipKey: 'seal-a', trailing: true,
            nowMs, isWorking: false,
            knobs: { deadlineDays: 10, idleContinuousMs: 0, noticeWindowMs: 5 * MIN, abortCooldownMs: 60 * MIN, pressureWindowMs: DAY },
            apply: mock(async () => ({ ok: false, pending: true, message: 'armed finalize' })),
        })
        expect(getFleetUpgradeCurrency('__hub__')?.tipKey).toBe('seal-a')
        expect(events).not.toContain('upgrade-applied')
        expect(events).toContain('upgrade-scheduled')
    })

    it('NEGATIVE: transient apply failure must not start abort cooldown', async () => {
        const nowMs = 1_700_000_000_000
        const since = nowMs - MIN
        observeFleetUpgradeCurrency({
            machineId: 'm-transient', tipKey: 'seal-t', trailing: true,
            nowMs: since, isWorking: false,
        })
        await runFleetUpgradeScheduleTick({
            machineId: 'm-transient', tipKey: 'seal-t', trailing: true,
            nowMs, isWorking: false,
            knobs: { deadlineDays: 10, idleContinuousMs: 0, noticeWindowMs: 0, abortCooldownMs: 60 * MIN, pressureWindowMs: DAY },
            apply: mock(async () => ({
                ok: false,
                transient: true,
                message: 'RPC not registered',
            })),
        })
        const row = getFleetUpgradeCurrency('m-transient')
        expect(row?.tipKey).toBe('seal-t')
        expect(row?.cooldownUntilMs).toBeNull()
    })
})
