/**
 * SyncEngine wiring for A6.5 schedule + upgrade-drain (#359).
 * Run: cd hub && bun test src/sync/fleetUpgradeSchedule.engine.test.ts
 */
import { describe, expect, it, beforeEach, afterEach, mock } from 'bun:test'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import type { HubUpgradeOffer } from '@hapi/protocol/upgradeChannel'
import {
    resetFleetUpgradePolicyForTests,
    setFleetUpgradePolicy,
} from '../upgrade/fleetUpgradePolicy'
import {
    getFleetUpgradeCurrency,
    initFleetUpgradeCurrency,
    observeFleetUpgradeCurrency,
    resetFleetUpgradeCurrencyForTests,
} from '../upgrade/fleetUpgradeCurrency'
import {
    armFleetUpgradeDrain,
    FLEET_UPGRADE_DRAIN_REFUSED_CODE,
    isFleetUpgradeDrainArmed,
    resetFleetUpgradeDrainForTests,
} from '../upgrade/fleetUpgradeDrain'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function registerLiveSelfUpgrade(registry: RpcRegistry, machineId: string): void {
    registry.register(
        { id: `sock-${machineId}` } as never,
        `${machineId}:${MACHINE_CAPABILITIES.RunnerSelfUpgrade}`,
    )
}

const offer: HubUpgradeOffer = {
    channel: 'npm',
    targetVersion: '0.24.0',
    targetCapabilities: ['cursor-chat-store-status'],
    npmPackage: '@twsxtd/hapi',
}

describe('SyncEngine A6.5 schedule wiring', () => {
    beforeEach(() => {
        resetFleetUpgradePolicyForTests()
        resetFleetUpgradeCurrencyForTests()
        resetFleetUpgradeDrainForTests()
        initFleetUpgradeCurrency({ dataDir: mkdtempSync(join(tmpdir(), 'eng-')) })
    })
    afterEach(() => {
        resetFleetUpgradePolicyForTests()
        resetFleetUpgradeDrainForTests()
        resetFleetUpgradeCurrencyForTests()
    })

    it('upgradeMachineRunner bypassIdleGate forces through WORKING (req 4)', async () => {
        await setFleetUpgradePolicy('alert')
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => offer },
        )
        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'started', message: 'ok', channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade
            engine.getOrCreateMachine('busy', {
                host: 'box', platform: 'linux', happyCliVersion: '0.20.0',
                capabilities: ['runner-self-upgrade'],
            }, null, 'default')
            registerLiveSelfUpgrade(registry, 'busy')
            engine.handleMachineAlive({ machineId: 'busy', time: Date.now() })
            const session = engine.getOrCreateSession('s1', {
                path: '/tmp', host: 'box', flavor: 'cursor', machineId: 'busy',
            }, null, 'default')
            ;(engine as any).sessionCache.getSession(session.id).thinking = true

            const deferred = await engine.upgradeMachineRunner('busy', 'default')
            expect(deferred.type).toBe('error')
            if (deferred.type === 'error') expect(deferred.code).toBe('upgrade_deferred')

            const forced = await engine.upgradeMachineRunner('busy', 'default', { bypassIdleGate: true })
            expect(forced.type).toBe('success')
            expect(runnerSelfUpgrade).toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('rechecks WORKING after prepareArtifactOffer before the install RPC (#360 P2)', async () => {
        await setFleetUpgradePolicy('alert')
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const artifactOffer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.24.0',
            targetCapabilities: ['runner-self-upgrade'],
            targetGeneration: 'gen-a',
        }
        let thinkingSessionId: string | null = null
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            {
                getUpgradeOffer: () => artifactOffer,
                prepareArtifactOffer: async (base) => {
                    if (thinkingSessionId) {
                        ;(engine as any).sessionCache.getSession(thinkingSessionId).thinking = true
                    }
                    return {
                        ...base,
                        artifact: {
                            url: '/cli/upgrade/cli-artifact?sha256=abc',
                            sha256: 'a'.repeat(64),
                            platform: 'linux',
                            arch: 'x64',
                            sizeBytes: 1,
                        },
                    }
                },
            },
        )
        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'started', message: 'ok', channel: 'hub-artifact',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade
            engine.getOrCreateMachine('prep-busy', {
                host: 'box', platform: 'linux', arch: 'x64', happyCliVersion: '0.20.0',
                capabilities: ['runner-self-upgrade'],
            }, null, 'default')
            registerLiveSelfUpgrade(registry, 'prep-busy')
            engine.handleMachineAlive({ machineId: 'prep-busy', time: Date.now() })
            const session = engine.getOrCreateSession('prep-s1', {
                path: '/tmp', host: 'box', flavor: 'cursor', machineId: 'prep-busy',
            }, null, 'default')
            thinkingSessionId = session.id

            const deferred = await engine.upgradeMachineRunner('prep-busy', 'default')
            expect(deferred.type).toBe('error')
            if (deferred.type === 'error') expect(deferred.code).toBe('upgrade_deferred')
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('sendMessage refuses new turns while upgrade-drain armed (thin #84)', async () => {
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => offer },
        )
        try {
            const session = engine.getOrCreateSession('idle-s', {
                path: '/tmp', host: 'box', flavor: 'cursor',
            }, null, 'default')
            armFleetUpgradeDrain('test pressure')
            let caught: Error & { code?: string } | null = null
            try {
                await engine.sendMessage(session.id, { text: 'hello' })
            } catch (err) {
                caught = err as Error & { code?: string }
            }
            expect(caught).not.toBeNull()
            expect(caught?.code).toBe(FLEET_UPGRADE_DRAIN_REFUSED_CODE)
            expect(caught?.message).toMatch(/NOT a hub remat/)
        } finally {
            engine.stop()
        }
    })

    it('leaving auto policy clears that machine pressure drain', async () => {
        await setFleetUpgradePolicy('auto')
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => offer },
        )
        try {
            engine.getOrCreateMachine('m-alert', {
                host: 'box', platform: 'linux', happyCliVersion: '0.20.0',
                capabilities: ['runner-self-upgrade'],
            }, null, 'default')
            registerLiveSelfUpgrade(registry, 'm-alert')
            armFleetUpgradeDrain('pressure', Date.now(), 'm-alert')
            expect(isFleetUpgradeDrainArmed()).toBe(true)
            await setFleetUpgradePolicy('alert')
            // keepalive path — policy gate clears drain
            engine.handleMachineAlive({ machineId: 'm-alert', time: Date.now() })
            // give the async maybeFleetUpgradeMachine a tick
            await Bun.sleep(20)
            expect(isFleetUpgradeDrainArmed()).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('versionHandoffDisabled clears that machine pressure drain (#360 P1)', async () => {
        await setFleetUpgradePolicy('auto')
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => offer },
        )
        try {
            engine.getOrCreateMachine('m-handoff', {
                host: 'box', platform: 'linux', happyCliVersion: '0.20.0',
                capabilities: ['runner-self-upgrade'],
                versionHandoffDisabled: true,
            }, null, 'default')
            registerLiveSelfUpgrade(registry, 'm-handoff')
            armFleetUpgradeDrain('pressure', Date.now(), 'm-handoff')
            expect(isFleetUpgradeDrainArmed()).toBe(true)
            engine.handleMachineAlive({ machineId: 'm-handoff', time: Date.now() })
            await Bun.sleep(20)
            expect(isFleetUpgradeDrainArmed()).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('NEGATIVE: started RPC must not clear trailing currency before replacement reports current', async () => {
        await setFleetUpgradePolicy('auto')
        const prevIdle = process.env.HAPI_FLEET_UPGRADE_IDLE_MS
        const prevNotice = process.env.HAPI_FLEET_UPGRADE_NOTICE_MS
        process.env.HAPI_FLEET_UPGRADE_IDLE_MS = '0'
        process.env.HAPI_FLEET_UPGRADE_NOTICE_MS = '0'
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => offer },
        )
        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'started', message: 'ok', channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade
            engine.getOrCreateMachine('m-started', {
                host: 'box', platform: 'linux', happyCliVersion: '0.20.0',
                capabilities: ['runner-self-upgrade'],
                supervisedRestart: true,
            }, null, 'default')
            registerLiveSelfUpgrade(registry, 'm-started')
            engine.handleMachineAlive({ machineId: 'm-started', time: Date.now() })
            const deadline = Date.now() + 500
            while (runnerSelfUpgrade.mock.calls.length === 0 && Date.now() < deadline) {
                await Bun.sleep(10)
            }
            expect(runnerSelfUpgrade).toHaveBeenCalled()
            // Apply is fire-and-forget from handleMachineAlive; wait until the
            // schedule tick finishes clearing-or-keeping currency.
            await Bun.sleep(200)
            const row = getFleetUpgradeCurrency('m-started')
            expect(row).not.toBeNull()
            expect(row?.newerAvailableSinceMs).toBeGreaterThan(0)
            engine.handleMachineAlive({ machineId: 'm-started', time: Date.now() })
            await Bun.sleep(80)
            expect(runnerSelfUpgrade.mock.calls.length).toBe(1)
            expect(getFleetUpgradeCurrency('m-started')).not.toBeNull()
            // Legacy attempt cooldown after started must not abort the A6.5 clock.
            expect(getFleetUpgradeCurrency('m-started')?.cooldownUntilMs ?? null).toBeNull()
        } finally {
            engine.stop()
            if (prevIdle === undefined) delete process.env.HAPI_FLEET_UPGRADE_IDLE_MS
            else process.env.HAPI_FLEET_UPGRADE_IDLE_MS = prevIdle
            if (prevNotice === undefined) delete process.env.HAPI_FLEET_UPGRADE_NOTICE_MS
            else process.env.HAPI_FLEET_UPGRADE_NOTICE_MS = prevNotice
        }
    })

    it('NEGATIVE: unsupervised runner with live self-upgrade RPC must not arm hub-wide drain', async () => {
        await setFleetUpgradePolicy('auto')
        const prevPressure = process.env.HAPI_FLEET_UPGRADE_PRESSURE_MS
        process.env.HAPI_FLEET_UPGRADE_PRESSURE_MS = String(24 * 60 * 60_000)
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const unsupervisedOffer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
            npmPackage: '@twsxtd/hapi',
        }
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => unsupervisedOffer },
        )
        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'unsupported',
                message: 'Unsupervised runner self-upgrade is deferred; set HAPI_RUNNER_SUPERVISED=1',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade
            engine.getOrCreateMachine('unsup', {
                host: 'laptop', platform: 'linux', happyCliVersion: '0.20.0',
                capabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
                supervisedRestart: false,
            }, null, 'default')
            registerLiveSelfUpgrade(registry, 'unsup')
            const session = engine.getOrCreateSession('unsup-s', {
                path: '/tmp', host: 'laptop', flavor: 'cursor', machineId: 'unsup',
            }, null, 'default')
            ;(engine as any).sessionCache.getSession(session.id).thinking = true

            const since = Date.now() - (10 * 24 * 60 * 60_000 - 60 * 60_000)
            observeFleetUpgradeCurrency({
                machineId: 'unsup',
                tipKey: 'npm:0.24.0:',
                trailing: true,
                nowMs: since,
                isWorking: true,
            })
            armFleetUpgradeDrain('leftover pressure', Date.now(), 'unsup')
            expect(isFleetUpgradeDrainArmed()).toBe(true)

            engine.handleMachineAlive({ machineId: 'unsup', time: Date.now() })
            await Bun.sleep(80)

            expect(isFleetUpgradeDrainArmed()).toBe(false)
            expect(getFleetUpgradeCurrency('unsup')).not.toBeNull()
            expect(getFleetUpgradeCurrency('unsup')?.newerAvailableSinceMs).toBe(since)
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
        } finally {
            engine.stop()
            if (prevPressure === undefined) delete process.env.HAPI_FLEET_UPGRADE_PRESSURE_MS
            else process.env.HAPI_FLEET_UPGRADE_PRESSURE_MS = prevPressure
        }
    })

    it('NEGATIVE: legacy runner without self-upgrade RPC must not arm hub-wide drain', async () => {
        await setFleetUpgradePolicy('auto')
        const prevPressure = process.env.HAPI_FLEET_UPGRADE_PRESSURE_MS
        process.env.HAPI_FLEET_UPGRADE_PRESSURE_MS = String(24 * 60 * 60_000)
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const legacyOffer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
            npmPackage: '@twsxtd/hapi',
        }
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => legacyOffer },
        )
        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'started', message: 'ok', channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade
            engine.getOrCreateMachine('legacy', {
                host: 'old-box', platform: 'linux', happyCliVersion: '0.20.0',
                capabilities: ['cursor-chat-store-status'],
            }, null, 'default')
            const session = engine.getOrCreateSession('legacy-s', {
                path: '/tmp', host: 'old-box', flavor: 'cursor', machineId: 'legacy',
            }, null, 'default')
            ;(engine as any).sessionCache.getSession(session.id).thinking = true

            const since = Date.now() - (10 * 24 * 60 * 60_000 - 60 * 60_000)
            observeFleetUpgradeCurrency({
                machineId: 'legacy',
                tipKey: 'npm:0.24.0:',
                trailing: true,
                nowMs: since,
                isWorking: true,
            })
            armFleetUpgradeDrain('leftover pressure', Date.now(), 'legacy')
            expect(isFleetUpgradeDrainArmed()).toBe(true)

            engine.handleMachineAlive({ machineId: 'legacy', time: Date.now() })
            await Bun.sleep(80)

            expect(isFleetUpgradeDrainArmed()).toBe(false)
            expect(getFleetUpgradeCurrency('legacy')).not.toBeNull()
            expect(getFleetUpgradeCurrency('legacy')?.newerAvailableSinceMs).toBe(since)
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()

            const idle = engine.getOrCreateSession('idle-other', {
                path: '/tmp', host: 'box', flavor: 'cursor',
            }, null, 'default')
            try {
                await engine.sendMessage(idle.id, { text: 'hello' })
            } catch (err) {
                const e = err as Error & { code?: string }
                expect(e.code).not.toBe(FLEET_UPGRADE_DRAIN_REFUSED_CODE)
            }
        } finally {
            engine.stop()
            if (prevPressure === undefined) delete process.env.HAPI_FLEET_UPGRADE_PRESSURE_MS
            else process.env.HAPI_FLEET_UPGRADE_PRESSURE_MS = prevPressure
        }
    })

    it('NEGATIVE: soup tip with no platform artifact must release leftover pressure drain', async () => {
        await setFleetUpgradePolicy('auto')
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const missingArtifactOffer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: 'hapi-soup-v2026.12.22-seal',
            soupTag: 'hapi-soup-v2026.12.22-seal',
            targetCapabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
        }
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => missingArtifactOffer },
        )
        try {
            engine.getOrCreateMachine('win-box', {
                host: 'win', platform: 'win32', arch: 'x64', happyCliVersion: '0.20.0',
                capabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
                supervisedRestart: true,
            }, null, 'default')
            registerLiveSelfUpgrade(registry, 'win-box')
            const since = Date.now() - (10 * 24 * 60 * 60_000 - 60 * 60_000)
            observeFleetUpgradeCurrency({
                machineId: 'win-box',
                tipKey: 'hub-artifact:hapi-soup-v2026.12.22-seal:',
                trailing: true,
                nowMs: since,
                isWorking: false,
            })
            armFleetUpgradeDrain('leftover pressure', Date.now(), 'win-box')
            expect(isFleetUpgradeDrainArmed()).toBe(true)

            engine.handleMachineAlive({ machineId: 'win-box', time: Date.now() })
            await Bun.sleep(80)

            expect(isFleetUpgradeDrainArmed()).toBe(false)
            expect(getFleetUpgradeCurrency('win-box')).not.toBeNull()
            expect(getFleetUpgradeCurrency('win-box')?.newerAvailableSinceMs).toBe(since)
        } finally {
            engine.stop()
        }
    })

    it('sendMessage allows mid-turn (thinking) while upgrade-drain armed', async () => {
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => offer },
        )
        try {
            const session = engine.getOrCreateSession('hot-s', {
                path: '/tmp', host: 'box', flavor: 'cursor',
            }, null, 'default')
            ;(engine as any).sessionCache.getSession(session.id).thinking = true
            armFleetUpgradeDrain('test pressure')
            // May still throw for other reasons (messageService stub); only assert drain code absent.
            try {
                await engine.sendMessage(session.id, { text: 'steer me', localId: 'l1', deliveryMode: 'steer' })
            } catch (err) {
                const e = err as Error & { code?: string }
                expect(e.code).not.toBe(FLEET_UPGRADE_DRAIN_REFUSED_CODE)
            }
        } finally {
            engine.stop()
        }
    })
})
