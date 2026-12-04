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
} from './fleetUpgradeCurrency'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('fleetUpgradeCurrency', () => {
    beforeEach(() => {
        resetFleetUpgradeCurrencyForTests()
        const dir = mkdtempSync(join(tmpdir(), 'hapi-currency-'))
        initFleetUpgradeCurrency({ dataDir: dir })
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

    it('resets clock when tipKey moves', () => {
        const t0 = 1_700_000_000_000
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 'tip-a', trailing: true, nowMs: t0, isWorking: false,
        })
        observeFleetUpgradeCurrency({
            machineId: 'm1', tipKey: 'tip-b', trailing: true, nowMs: t0 + 90_000, isWorking: false,
        })
        expect(getFleetUpgradeCurrency('m1')?.newerAvailableSinceMs).toBe(t0 + 90_000)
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
})
