import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { CURRENT_MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import type { HubUpgradeOffer } from '@hapi/protocol/upgradeChannel'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import {
    getFleetUpgradeCurrency,
    resetFleetUpgradeCurrencyForTests,
} from '../upgrade/fleetUpgradeCurrency'
import {
    resetFleetUpgradePolicyForTests,
    setFleetUpgradeMachinePolicy,
    setFleetUpgradePolicy,
} from '../upgrade/fleetUpgradePolicy'
import { SyncEngine } from './syncEngine'

const TEST_OFFER: HubUpgradeOffer = {
    channel: 'hub-artifact',
    targetVersion: '0.27.3',
    targetCapabilities: [...CURRENT_MACHINE_CAPABILITIES],
    targetGeneration: 'hub-generation-new',
}

type UpgradeRunner = SyncEngine['upgradeMachineRunner']

function makeEngine(options?: {
    offer?: HubUpgradeOffer | null
}) {
    const store = new Store(':memory:')
    const engine = new SyncEngine(
        store,
        {} as never,
        new RpcRegistry(),
        { broadcast() {} } as never,
        {
            getUpgradeOffer: options?.offer === null
                ? undefined
                : () => options?.offer ?? TEST_OFFER,
        },
    )
    return { store, engine }
}

function registerSkewedRunner(
    engine: SyncEngine,
    id: string,
    overrides?: { generation?: string; versionHandoffDisabled?: boolean },
) {
    engine.getOrCreateMachine(
        id,
        {
            host: id,
            platform: 'linux',
            happyCliVersion: TEST_OFFER.targetVersion,
            capabilities: [...CURRENT_MACHINE_CAPABILITIES],
            cliArtifactGeneration: overrides?.generation ?? 'runner-generation-old',
            versionHandoffDisabled: overrides?.versionHandoffDisabled,
        },
        null,
        'default',
    )
    engine.handleMachineAlive({ machineId: id, time: Date.now() })
}

describe('SyncEngine deliberate fleet push', () => {
    const prevIdle = process.env.HAPI_FLEET_UPGRADE_IDLE_MS
    const prevNotice = process.env.HAPI_FLEET_UPGRADE_NOTICE_MS

    beforeEach(() => {
        resetFleetUpgradeCurrencyForTests()
        // Default A6.5 knobs for schedule-armed assertions (not instant apply).
        delete process.env.HAPI_FLEET_UPGRADE_IDLE_MS
        delete process.env.HAPI_FLEET_UPGRADE_NOTICE_MS
    })

    afterEach(() => {
        resetFleetUpgradeCurrencyForTests()
        if (prevIdle === undefined) delete process.env.HAPI_FLEET_UPGRADE_IDLE_MS
        else process.env.HAPI_FLEET_UPGRADE_IDLE_MS = prevIdle
        if (prevNotice === undefined) delete process.env.HAPI_FLEET_UPGRADE_NOTICE_MS
        else process.env.HAPI_FLEET_UPGRADE_NOTICE_MS = prevNotice
    })

    it('keepalive under hub auto schedules currency instead of instant apply (#292 / #359)', async () => {
        // (a) intended: auto = schedule, then apply when idle dwell / A6.5 force —
        // a keepalive must NOT call upgradeMachineRunner immediately.
        resetFleetUpgradePolicyForTests()
        await setFleetUpgradePolicy('auto')
        const { engine } = makeEngine()
        const upgrade = mock(async () => ({
            type: 'success' as const,
            message: 'ok',
            response: { status: 'started' as const, message: 'ok' },
        }))
        engine.upgradeMachineRunner = upgrade as unknown as UpgradeRunner

        try {
            registerSkewedRunner(engine, 'homelab')
            await Bun.sleep(40)
            expect(upgrade).not.toHaveBeenCalled()
            const row = getFleetUpgradeCurrency('homelab')
            expect(row).not.toBeNull()
            expect(row?.newerAvailableSinceMs).toBeGreaterThan(0)
            expect(row?.tipKey).toContain(TEST_OFFER.targetVersion)
            expect(row?.tipKey).toContain(TEST_OFFER.targetGeneration ?? '')
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('keepalive under per-machine auto arms schedule (not instant apply)', async () => {
        resetFleetUpgradePolicyForTests()
        await setFleetUpgradePolicy('alert')
        const { engine } = makeEngine()
        const upgrade = mock(async () => ({
            type: 'success' as const,
            message: 'ok',
            response: { status: 'started' as const, message: 'ok' },
        }))
        engine.upgradeMachineRunner = upgrade as unknown as UpgradeRunner

        try {
            registerSkewedRunner(engine, 'homelab')
            await Bun.sleep(20)
            expect(upgrade).not.toHaveBeenCalled()
            expect(getFleetUpgradeCurrency('homelab')).toBeNull()

            await setFleetUpgradeMachinePolicy('homelab', 'auto')
            engine.handleMachineAlive({ machineId: 'homelab', time: Date.now() })
            await Bun.sleep(40)
            expect(upgrade).not.toHaveBeenCalled()
            const row = getFleetUpgradeCurrency('homelab')
            expect(row?.newerAvailableSinceMs).toBeGreaterThan(0)
            expect(row?.tipKey).toContain(TEST_OFFER.targetVersion)
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('keepalive retries after upgrade_unavailable without attempt cooldown', async () => {
        // Collapse soft dwell so schedule reaches apply; unavailable must not
        // start the 15m attempt cooldown (or the 60m abort cooldown), so the
        // next keepalive can retry after RPC re-register.
        process.env.HAPI_FLEET_UPGRADE_IDLE_MS = '0'
        process.env.HAPI_FLEET_UPGRADE_NOTICE_MS = '0'
        resetFleetUpgradePolicyForTests()
        await setFleetUpgradePolicy('alert')
        const { engine } = makeEngine()
        let calls = 0
        engine.upgradeMachineRunner = mock(async () => {
            calls += 1
            if (calls === 1) {
                return {
                    type: 'error' as const,
                    message: 'RPC not registered',
                    code: 'upgrade_unavailable' as const,
                }
            }
            return {
                type: 'success' as const,
                message: 'ok',
                response: { status: 'started' as const, message: 'ok' },
            }
        }) as unknown as UpgradeRunner

        try {
            registerSkewedRunner(engine, 'homelab')
            await setFleetUpgradeMachinePolicy('homelab', 'auto')
            engine.handleMachineAlive({ machineId: 'homelab', time: Date.now() })
            await Bun.sleep(40)
            engine.handleMachineAlive({ machineId: 'homelab', time: Date.now() })
            await Bun.sleep(40)
            expect(calls).toBe(2)
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('push upgrades only machines with effective auto policy', async () => {
        resetFleetUpgradePolicyForTests()
        await setFleetUpgradePolicy('alert')
        const { engine } = makeEngine()
        const upgraded: string[] = []
        engine.upgradeMachineRunner = mock(async (machineId: string) => {
            upgraded.push(machineId)
            return {
                type: 'success' as const,
                message: 'ok',
                response: { status: 'started' as const, message: 'ok' },
            }
        }) as unknown as UpgradeRunner

        try {
            registerSkewedRunner(engine, 'ninja')
            registerSkewedRunner(engine, 'homelab')
            await setFleetUpgradeMachinePolicy('ninja', 'auto')

            const { results } = await engine.pushFleetUpgrade({
                namespace: 'default',
                machineIds: ['ninja', 'homelab'],
            })
            expect(upgraded).toEqual(['ninja'])
            expect(results.find((row) => row.machineId === 'ninja')?.action).toBe('upgraded')
            expect(results.find((row) => row.machineId === 'homelab')?.action).toBe('banner')
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('push skips silent machines', async () => {
        resetFleetUpgradePolicyForTests()
        await setFleetUpgradePolicy('alert')
        const { engine } = makeEngine()
        const upgrade = mock(async () => ({
            type: 'success' as const,
            message: 'ok',
            response: { status: 'started' as const, message: 'ok' },
        }))
        engine.upgradeMachineRunner = upgrade as unknown as UpgradeRunner

        try {
            registerSkewedRunner(engine, 'ian')
            await setFleetUpgradeMachinePolicy('ian', 'silent')
            const { results } = await engine.pushFleetUpgrade({
                namespace: 'default',
                machineIds: ['ian'],
            })
            expect(upgrade).not.toHaveBeenCalled()
            expect(results[0]?.action).toBe('skipped')
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('forceAlert applies to alert machines on deliberate push', async () => {
        resetFleetUpgradePolicyForTests()
        await setFleetUpgradePolicy('alert')
        const { engine } = makeEngine()
        const upgraded: string[] = []
        engine.upgradeMachineRunner = mock(async (machineId: string) => {
            upgraded.push(machineId)
            return {
                type: 'success' as const,
                message: 'ok',
                response: { status: 'started' as const, message: 'ok' },
            }
        }) as unknown as UpgradeRunner

        try {
            registerSkewedRunner(engine, 'homelab')
            const { results } = await engine.pushFleetUpgrade({
                namespace: 'default',
                machineIds: ['homelab'],
                forceAlert: true,
            })
            expect(upgraded).toEqual(['homelab'])
            expect(results[0]?.action).toBe('upgraded')
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })
})
