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

    it('arms and clears upgrade-drain', () => {
        expect(isFleetUpgradeDrainArmed()).toBe(false)
        armFleetUpgradeDrain('pressure', 1000)
        expect(isFleetUpgradeDrainArmed()).toBe(true)
        expect(getFleetUpgradeDrainState().armedAtMs).toBe(1000)
        expect(getFleetUpgradeDrainState().reason).toBe('pressure')
        clearFleetUpgradeDrain()
        expect(isFleetUpgradeDrainArmed()).toBe(false)
    })

    it('refuse code is upgrade-scoped — not restart_queued', () => {
        expect(FLEET_UPGRADE_DRAIN_REFUSED_CODE).toBe('fleet_upgrade_drain')
        expect(FLEET_UPGRADE_DRAIN_REFUSED_CODE).not.toBe('restart_queued')
        expect(fleetUpgradeDrainRefuseMessage()).toMatch(/NOT a hub remat/)
        expect(fleetUpgradeDrainRefuseMessage()).toMatch(/hapi-restart-hub/)
    })

    it('NEGATIVE: shared remat flag name must not appear as the drain code', () => {
        // Kill-criterion from Meta: do not reuse the signal patient drain consumes.
        const stateKeys = Object.keys(getFleetUpgradeDrainState())
        expect(stateKeys.join(',')).not.toMatch(/restart_queued/)
    })
})
