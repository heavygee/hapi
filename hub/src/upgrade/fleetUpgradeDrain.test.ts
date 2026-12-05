/**
 * Upgrade-drain thin #84 slice — must stay distinct from remat patient drain.
 * Run: cd hub && bun test src/upgrade/fleetUpgradeDrain.test.ts
 */
import { describe, expect, it, beforeEach } from 'bun:test'
import {
    FLEET_UPGRADE_DRAIN_REFUSED_CODE,
    armFleetUpgradeDrain,
    clearFleetUpgradeDrain,
    fleetUpgradeDrainRefuseMessage,
    getFleetUpgradeDrainState,
    isFleetUpgradeDrainArmed,
    resetFleetUpgradeDrainForTests,
} from './fleetUpgradeDrain'

describe('fleetUpgradeDrain', () => {
    beforeEach(() => {
        resetFleetUpgradeDrainForTests()
    })

    it('arms and clears upgrade-drain per machine', () => {
        expect(isFleetUpgradeDrainArmed()).toBe(false)
        armFleetUpgradeDrain('pressure-a', 1000, 'machine-a')
        expect(isFleetUpgradeDrainArmed()).toBe(true)
        expect(getFleetUpgradeDrainState().machineIds).toEqual(['machine-a'])
        clearFleetUpgradeDrain('machine-a')
        expect(isFleetUpgradeDrainArmed()).toBe(false)
    })

    it('NEGATIVE: clearing one machine must not clear another pressure drain', () => {
        armFleetUpgradeDrain('pressure-a', 1000, 'machine-a')
        armFleetUpgradeDrain('pressure-b', 2000, 'machine-b')
        clearFleetUpgradeDrain('machine-a')
        expect(isFleetUpgradeDrainArmed()).toBe(true)
        expect(getFleetUpgradeDrainState().machineIds).toEqual(['machine-b'])
    })

    it('refuse code is upgrade-scoped — not restart_queued', () => {
        expect(FLEET_UPGRADE_DRAIN_REFUSED_CODE).toBe('fleet_upgrade_drain')
        expect(FLEET_UPGRADE_DRAIN_REFUSED_CODE).not.toBe('restart_queued')
        armFleetUpgradeDrain('x', 1, 'm1')
        expect(fleetUpgradeDrainRefuseMessage()).toMatch(/NOT a hub remat/)
        expect(fleetUpgradeDrainRefuseMessage()).toMatch(/hapi-restart-hub/)
    })

    it('NEGATIVE: shared remat flag name must not appear as the drain code', () => {
        const stateKeys = Object.keys(getFleetUpgradeDrainState())
        expect(stateKeys.join(',')).not.toMatch(/restart_queued/)
    })

    it('offline owner clear leaves unrelated machine drain armed (#360)', () => {
        armFleetUpgradeDrain('pressure-offline', 1000, 'gone-machine')
        armFleetUpgradeDrain('pressure-online', 2000, 'live-machine')
        // SyncEngine.expireInactive clears only the ids MachineCache returns.
        clearFleetUpgradeDrain('gone-machine')
        expect(getFleetUpgradeDrainState().machineIds).toEqual(['live-machine'])
    })
})
