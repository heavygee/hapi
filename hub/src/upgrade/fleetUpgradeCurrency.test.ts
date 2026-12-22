/**
 * Currency clock — req 6 negative controls (#359).
 * Run: cd hub && bun test src/upgrade/fleetUpgradeCurrency.test.ts
 */
import { describe, expect, it, beforeEach } from 'bun:test'
import {
    buildFleetUpgradeCurrencyView,
    getFleetUpgradeCurrency,
    initFleetUpgradeCurrency,
    observeFleetUpgradeCurrency,
    resetFleetUpgradeCurrencyForTests,
    continuousIdleMsFromCurrency,
    touchFleetUpgradeWorkingState,
    fleetUpgradeHubLocalMachineId,
    clearFleetUpgradeCurrency,
} from './fleetUpgradeCurrency'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('fleetUpgradeCurrency', () => {
    let dataDir = ''
    beforeEach(() => {
        resetFleetUpgradeCurrencyForTests()
        dataDir = mkdtempSync(join(tmpdir(), 'hapi-currency-'))
        initFleetUpgradeCurrency({ dataDir })
    })

    it('starts A6.5 clock on first trailing observation', () => {
        const now = 1_700_000_000_000
        const row = observeFleetUpgradeCurrency({
            machineId: 'm1',
            tipKey: 'hapi-soup-v1',
            trailing: true,
            nowMs: now,
            isWorking: false,
        })
        expect(row?.newerAvailableSinceMs).toBe(now)
        expect(getFleetUpgradeCurrency('m1')?.tipKey).toBe('hapi-soup-v1')
    })

    it('does not reset clock on subsequent observations of the same tip', () => {
        const t0 = 1_700_000_000_000
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 'tip-a', trailing: true, nowMs: t0, isWorking: false,
        })
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 'tip-a', trailing: true, nowMs: t0 + 60_000, isWorking: false,
        })
        expect(getFleetUpgradeCurrency('m1')?.newerAvailableSinceMs).toBe(t0)
    })

    it('preserves outstanding deadline when tipKey moves while still trailing (#360)', () => {
        const t0 = 1_700_000_000_000
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 'tip-a', trailing: true, nowMs: t0, isWorking: false,
        })
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 'tip-b', trailing: true, nowMs: t0 + 90_000, isWorking: false,
        })
        const row = getFleetUpgradeCurrency('m1')
        expect(row?.tipKey).toBe('tip-b')
        // NEGATIVE: must NOT reset newerAvailableSinceMs — forever-busy boxes
        // would otherwise postpone force indefinitely across daily seals.
        expect(row?.newerAvailableSinceMs).toBe(t0)
        expect(row?.noticeArmedAtMs).toBeNull()
    })

    it('clears clock when no longer trailing', () => {
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 'tip-a', trailing: true, nowMs: 1, isWorking: false,
        })
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 'tip-a', trailing: false, nowMs: 2, isWorking: false,
        })
        expect(getFleetUpgradeCurrency('m1')).toBeNull()
    })

    it('NEGATIVE: trailing without tipKey must throw (never invent current/zero age)', () => {
        expect(() => observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: '', trailing: true, nowMs: 1, isWorking: false,
        })).toThrow()
    })

    it('NEGATIVE: currencyUnknown when trailing but clock missing — not age 0', () => {
        const view = buildFleetUpgradeCurrencyView({
            machineId: 'ghost',
            trailing: true,
            tipKey: 'tip-a',
            nowMs: 1_700_000_000_000,
            isWorking: false,
            phase: 'soft',
        })
        expect(view.currencyUnknown).toBe(true)
        expect(view.ageMs).toBeNull()
        expect(view.ageMs).not.toBe(0)
    })

    it('tracks continuous idle from idleSinceMs', () => {
        const t0 = 1_000_000
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 't', trailing: true, nowMs: t0, isWorking: true,
        })
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 't', trailing: true, nowMs: t0 + 1000, isWorking: false,
        })
        const row = getFleetUpgradeCurrency('m1')
        expect(continuousIdleMsFromCurrency(row, t0 + 1000 + 600_000, false)).toBe(600_000)
        expect(continuousIdleMsFromCurrency(row, t0 + 1000 + 600_000, true)).toBe(0)
    })

    it('NEGATIVE: short WORKING between machine ticks must reset idle clock', () => {
        const t0 = 2_000_000
        const hub = fleetUpgradeHubLocalMachineId()
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 't', trailing: true, nowMs: t0, isWorking: false,
        })
        observeFleetUpgradeCurrency({
            machineId: hub, tipKey: 'hub-t', trailing: true, nowMs: t0, isWorking: false,
        })
        // Stale idle for 9 minutes…
        expect(continuousIdleMsFromCurrency(getFleetUpgradeCurrency('m1'), t0 + 9 * 60_000, false)).toBe(9 * 60_000)
        expect(continuousIdleMsFromCurrency(getFleetUpgradeCurrency(hub), t0 + 9 * 60_000, false)).toBe(9 * 60_000)
        // …then a short turn between keepalives
        touchFleetUpgradeWorkingState('m1', true, t0 + 9 * 60_000)
        touchFleetUpgradeWorkingState('m1', false, t0 + 9 * 60_000 + 5_000)
        // Continuous idle restarts from turn end — not from the old idleSinceMs
        expect(continuousIdleMsFromCurrency(getFleetUpgradeCurrency('m1'), t0 + 9 * 60_000 + 5_000 + 60_000, false)).toBe(60_000)
        // Hub-local Layer B clock also resets (Layer B restarts hub+runner)
        expect(continuousIdleMsFromCurrency(getFleetUpgradeCurrency(hub), t0 + 9 * 60_000 + 5_000 + 60_000, false)).toBe(60_000)
    })

    it('reconciles external hub cooldown before persist (#360 P2)', () => {
        const hub = fleetUpgradeHubLocalMachineId()
        observeFleetUpgradeCurrency({
            machineId: hub, tipKey: 'seal-a', trailing: true, nowMs: 1, isWorking: false,
        })
        expect(getFleetUpgradeCurrency(hub)?.cooldownUntilMs).toBeNull()
        const path = join(dataDir, 'fleet-upgrade-currency.json')
        const disk = JSON.parse(readFileSync(path, 'utf8')) as {
            machines: Record<string, { cooldownUntilMs: number | null }>
        }
        disk.machines[hub].cooldownUntilMs = 9_999_999
        writeFileSync(path, `${JSON.stringify(disk, null, 2)}\n`)
        observeFleetUpgradeCurrency({
            machineId: hub, tipKey: 'seal-a', trailing: true, nowMs: 2, isWorking: false,
        })
        expect(getFleetUpgradeCurrency(hub)?.cooldownUntilMs).toBe(9_999_999)
        const after = JSON.parse(readFileSync(path, 'utf8')) as {
            machines: Record<string, { cooldownUntilMs: number | null }>
        }
        expect(after.machines[hub].cooldownUntilMs).toBe(9_999_999)
    })

    it('keeps runner clocks written after this process loaded currency (#375)', () => {
        const hub = fleetUpgradeHubLocalMachineId()
        observeFleetUpgradeCurrency({
            machineId: hub, tipKey: 'seal-a', trailing: true, nowMs: 1, isWorking: false,
        })
        const path = join(dataDir, 'fleet-upgrade-currency.json')
        const disk = JSON.parse(readFileSync(path, 'utf8')) as {
            machines: Record<string, unknown>
        }
        disk.machines.runner = {
            machineId: 'runner',
            tipKey: 'seal-a',
            newerAvailableSinceMs: 42,
            noticeArmedAtMs: null,
            cooldownUntilMs: null,
            lastWorkingAtMs: null,
            idleSinceMs: 42,
        }
        writeFileSync(path, `${JSON.stringify(disk, null, 2)}\n`)
        // User-scope Layer B finalize loaded currency before hub restart, then
        // clears only the hub-local row after health. A stale in-memory snapshot
        // must not drop the runner clock the replacement hub just persisted.
        clearFleetUpgradeCurrency(hub)
        const after = JSON.parse(readFileSync(path, 'utf8')) as {
            machines: Record<string, { newerAvailableSinceMs?: number }>
        }
        expect(after.machines[hub]).toBeUndefined()
        expect(after.machines.runner?.newerAvailableSinceMs).toBe(42)
        expect(getFleetUpgradeCurrency('runner')?.newerAvailableSinceMs).toBe(42)
    })
})
