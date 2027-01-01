import { describe, expect, it, mock } from 'bun:test'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import { Store } from '../store'
import { RpcRegistry, rpcKey } from '../socket/rpcRegistry'
import { TransientArtifactBuildError } from '../upgrade/cliArtifact'
import {
    resetFleetUpgradePolicyForTests,
    setFleetUpgradeMachinePolicy,
    setFleetUpgradePolicy,
} from '../upgrade/fleetUpgradePolicy'
import { SyncEngine } from './syncEngine'
import type { HubUpgradeOffer } from '@hapi/protocol/upgradeChannel'

function registerLiveSelfUpgrade(registry: RpcRegistry, machineId: string): void {
    registry.register(
        { id: `sock-${machineId}` } as never,
        rpcKey('machine', machineId, `${machineId}:${MACHINE_CAPABILITIES.RunnerSelfUpgrade}`),
        () => true,
    )
}

describe('SyncEngine fleet upgrade', () => {
    it('upgradeMachineRunner sends runner-self-upgrade RPC for npm channel', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'stale',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.20.0',
                    capabilities: ['runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'stale')
            engine.handleMachineAlive({ machineId: 'stale', time: Date.now() })

            const result = await engine.upgradeMachineRunner('stale', 'default')
            expect(result.type).toBe('success')
            expect(runnerSelfUpgrade).toHaveBeenCalledWith('stale', offer)
        } finally {
            engine.stop()
        }
    })

    it('upgradeMachineRunner defers when a session on the machine is thinking (#270)', async () => {
        // Pin hub alert so handleMachineAlive does not race a keepalive apply
        // before thinking is set (#292 default is auto).
        resetFleetUpgradePolicyForTests()
        await setFleetUpgradePolicy('alert')
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'busy',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.20.0',
                    capabilities: ['runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'busy')
            engine.handleMachineAlive({ machineId: 'busy', time: Date.now() })

            const session = engine.getOrCreateSession(
                'working-on-busy',
                {
                    path: '/tmp/proj',
                    host: 'proxmox',
                    flavor: 'cursor',
                    machineId: 'busy',
                },
                null,
                'default',
            )
            const live = (engine as any).sessionCache.getSession(session.id)
            live.thinking = true

            const result = await engine.upgradeMachineRunner('busy', 'default')
            expect(result.type).toBe('error')
            if (result.type === 'error') {
                expect(result.code).toBe('upgrade_deferred')
                expect(result.message).toContain('WORKING')
            }
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('upgradeMachineRunner applies when sessions on the machine are idle (not thinking)', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'quiet',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.20.0',
                    capabilities: ['runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'quiet')
            engine.handleMachineAlive({ machineId: 'quiet', time: Date.now() })

            engine.getOrCreateSession(
                'idle-on-quiet',
                {
                    path: '/tmp/proj',
                    host: 'proxmox',
                    flavor: 'cursor',
                    machineId: 'quiet',
                },
                null,
                'default',
            )
            // thinking defaults false - idle must not block (#270 explicit)

            const result = await engine.upgradeMachineRunner('quiet', 'default')
            expect(result.type).toBe('success')
            expect(runnerSelfUpgrade).toHaveBeenCalledWith('quiet', offer)
        } finally {
            engine.stop()
        }
    })

    it('upgradeMachineRunner ignores thinking sessions on a different machine', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'target',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.20.0',
                    capabilities: ['runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'target')
            engine.handleMachineAlive({ machineId: 'target', time: Date.now() })

            const other = engine.getOrCreateSession(
                'working-elsewhere',
                {
                    path: '/tmp/proj',
                    host: 'other',
                    flavor: 'cursor',
                    machineId: 'other-box',
                },
                null,
                'default',
            )
            ;(engine as any).sessionCache.getSession(other.id).thinking = true

            const result = await engine.upgradeMachineRunner('target', 'default')
            expect(result.type).toBe('success')
            expect(runnerSelfUpgrade).toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('coalesces concurrent upgradeMachineRunner calls into one prepare/RPC', async () => {
        let prepareCalls = 0
        let releaseRpc!: () => void
        const rpcGate = new Promise<void>((resolve) => {
            releaseRpc = resolve
        })
        const offer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
            targetGeneration: 'gen-1',
        }
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            {
                getUpgradeOffer: () => offer,
                prepareArtifactOffer: async (base) => {
                    prepareCalls += 1
                    return {
                        ...base,
                        artifact: {
                            url: '/cli/upgrade/cli-artifact',
                            sha256: 'a'.repeat(64),
                            platform: 'linux',
                            arch: 'x64',
                            sizeBytes: 12,
                        },
                    }
                },
            },
        )

        try {
            const runnerSelfUpgrade = mock(async () => {
                await rpcGate
                return { status: 'started', message: 'ok', channel: 'hub-artifact' }
            })
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'stale',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    arch: 'x64',
                    happyCliVersion: '0.20.0',
                    capabilities: ['runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'stale')
            engine.handleMachineAlive({ machineId: 'stale', time: Date.now() })

            const first = engine.upgradeMachineRunner('stale', 'default')
            const second = engine.upgradeMachineRunner('stale', 'default')
            releaseRpc()
            const [a, b] = await Promise.all([first, second])
            expect(a.type).toBe('success')
            expect(b.type).toBe('success')
            expect(prepareCalls).toBe(1)
            expect(runnerSelfUpgrade).toHaveBeenCalledTimes(1)
        } finally {
            engine.stop()
        }
    })

    it('upgradeMachineRunner cold-cache fallback honors live RPC capabilities', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            // Persist without advertising runner-self-upgrade — only the live RPC
            // registration proves the capability (npm CLIs historically omitted it).
            engine.getOrCreateMachine(
                'cold',
                {
                    host: 'teemo',
                    platform: 'win32',
                    arch: 'x64',
                    happyCliVersion: '0.20.0',
                },
                { status: 'running', pid: 1, startedAt: Date.now() },
                'default',
            )
            registerLiveSelfUpgrade(registry, 'cold')
            engine.handleMachineAlive({ machineId: 'cold', time: Date.now() })

            // Force the getMachineByNamespace miss → refreshMachine fallback path.
            // Persist active so the cold reload does not look offline (alive only
            // mutates the in-memory row).
            store.machines.updateMachineRunnerState(
                'cold',
                { status: 'running', pid: 1, startedAt: Date.now() },
                1,
                'default',
            )
            ;(engine as any).machineCache.machines.clear()

            const result = await engine.upgradeMachineRunner('cold', 'default')
            expect(result.type).toBe('success')
            expect(runnerSelfUpgrade).toHaveBeenCalledWith('cold', offer)
        } finally {
            engine.stop()
        }
    })

    it('refuses upgrade when channel is off', async () => {
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            {
                getUpgradeOffer: () => ({
                    channel: 'off',
                    targetVersion: '0.24.0',
                    targetCapabilities: [],
                }),
            },
        )

        try {
            engine.getOrCreateMachine(
                'stale',
                { host: 'proxmox', platform: 'linux', happyCliVersion: '0.20.0' },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'stale')
            engine.handleMachineAlive({ machineId: 'stale', time: Date.now() })
            const result = await engine.upgradeMachineRunner('stale', 'default')
            expect(result).toEqual({
                type: 'error',
                message: 'Fleet upgrade disabled (HAPI_UPGRADE_CHANNEL=off)',
                code: 'upgrade_unavailable',
            })
        } finally {
            engine.stop()
        }
    })

    it('infers x64 for legacy runners missing metadata.arch on win32', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
        }
        const store = new Store(':memory:')
        const prepareArtifactOffer = mock(async (base: HubUpgradeOffer, platform: string, arch: string) => ({
            ...base,
            artifact: {
                url: '/cli/upgrade/cli-artifact',
                sha256: 'abc',
                platform,
                arch,
                sizeBytes: 10,
            },
        }))
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => offer, prepareArtifactOffer },
        )

        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'started',
                message: 'ok',
                channel: 'hub-artifact',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'no-arch',
                {
                    host: 'teemo',
                    platform: 'win32',
                    happyCliVersion: '0.20.0',
                    capabilities: ['runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'no-arch')
            engine.handleMachineAlive({ machineId: 'no-arch', time: Date.now() })
            const result = await engine.upgradeMachineRunner('no-arch', 'default')
            expect(result.type).toBe('success')
            expect(prepareArtifactOffer).toHaveBeenCalledWith(offer, 'win32', 'x64')
        } finally {
            engine.stop()
        }
    })

    it('refuses hub-artifact upgrade when platform/arch cannot be resolved', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
        }
        const store = new Store(':memory:')
        const prepareArtifactOffer = mock(async () => offer)
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer: () => offer, prepareArtifactOffer },
        )

        try {
            engine.getOrCreateMachine(
                'no-arch',
                {
                    host: 'exotic',
                    platform: 'freebsd',
                    happyCliVersion: '0.20.0',
                    capabilities: ['runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'no-arch')
            engine.handleMachineAlive({ machineId: 'no-arch', time: Date.now() })
            const result = await engine.upgradeMachineRunner('no-arch', 'default')
            expect(result).toEqual({
                type: 'error',
                message: 'Machine platform/arch unavailable for hub-artifact upgrade',
                code: 'upgrade_unavailable',
            })
            expect(prepareArtifactOffer).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('prepares hub-artifact for the runner platform/arch, not the hub host', async () => {
        const baseOffer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
        }
        const prepared: HubUpgradeOffer = {
            ...baseOffer,
            targetGeneration: 'post-build-fingerprint',
            artifact: {
                url: '/cli/upgrade/cli-artifact',
                sha256: 'abc',
                platform: 'darwin',
                arch: 'arm64',
                sizeBytes: 10,
            },
        }
        const store = new Store(':memory:')
        const prepareArtifactOffer = mock(async (offer: HubUpgradeOffer) => ({
            ...offer,
            // Simulates ensureCliArtifact changing the fingerprint vs pre-build offer.
            targetGeneration: 'post-build-fingerprint',
            artifact: prepared.artifact,
        }))
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            {
                getUpgradeOffer: () => ({ ...baseOffer, targetGeneration: 'pre-build-fingerprint' }),
                prepareArtifactOffer,
            },
        )

        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'started',
                message: 'ok',
                channel: 'hub-artifact',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'mac',
                {
                    host: 'mac',
                    platform: 'darwin',
                    arch: 'arm64',
                    happyCliVersion: '0.20.0',
                    capabilities: ['runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'mac')
            engine.handleMachineAlive({ machineId: 'mac', time: Date.now() })
            const result = await engine.upgradeMachineRunner('mac', 'default')
            expect(result.type).toBe('success')
            expect(prepareArtifactOffer).toHaveBeenCalled()
            expect(runnerSelfUpgrade).toHaveBeenCalledWith(
                'mac',
                expect.objectContaining({ targetGeneration: 'post-build-fingerprint' }),
            )
        } finally {
            engine.stop()
        }
    })

    it('refuses upgrade when runner lacks runner-self-upgrade capability', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'too-old',
                { host: 'proxmox', platform: 'linux', happyCliVersion: '0.20.0', capabilities: [] },
                null,
                'default',
            )
            engine.handleMachineAlive({ machineId: 'too-old', time: Date.now() })

            const result = await engine.upgradeMachineRunner('too-old', 'default')
            expect(result).toEqual({
                type: 'error',
                message: 'Runner does not support self-upgrade; upgrade the CLI manually and restart the runner',
                code: 'upgrade_unavailable',
            })
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })


    it('refuses upgrade when self-upgrade is advertised but not live-registered', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'ghost-rpc',
                {
                    host: 'Teemo',
                    platform: 'win32',
                    happyCliVersion: '0.27.2',
                    capabilities: ['runner-self-upgrade', 'stop-runner'],
                },
                null,
                'default',
            )
            engine.handleMachineAlive({ machineId: 'ghost-rpc', time: Date.now() })

            const result = await engine.upgradeMachineRunner('ghost-rpc', 'default')
            expect(result.type).toBe('error')
            if (result.type === 'error') {
                expect(result.code).toBe('upgrade_unavailable')
                expect(result.message).toMatch(/not registered on the live socket/i)
            }
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })


    it('deliberate push upgrades pure semver drift when machine policy is auto', async () => {
        resetFleetUpgradePolicyForTests()
        // Keepalive / push use module-level getEffectiveFleetUpgradePolicy (#358).
        await setFleetUpgradePolicy('alert')
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'behind',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.23.1',
                    capabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'behind')
            engine.handleMachineAlive({ machineId: 'behind', time: Date.now() })
            await Promise.resolve()
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()

            await setFleetUpgradeMachinePolicy('behind', 'auto')
            const { results } = await engine.pushFleetUpgrade({
                namespace: 'default',
                machineIds: ['behind'],
            })
            expect(runnerSelfUpgrade).toHaveBeenCalledWith('behind', offer)
            expect(results[0]?.action).toBe('upgraded')
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('auto fleet upgrade skips a runner already at target version + capabilities', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'already-current',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'current',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.24.0',
                    capabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
                },
                null,
                'default',
            )
            engine.handleMachineAlive({ machineId: 'current', time: Date.now() })
            await Promise.resolve()
            await new Promise((resolve) => setTimeout(resolve, 10))
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('auto fleet upgrade does not chase the 0.0.0 fallback target', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.0.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'unknown-target',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.23.1',
                    capabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
                },
                null,
                'default',
            )
            engine.handleMachineAlive({ machineId: 'unknown-target', time: Date.now() })
            await Promise.resolve()
            await new Promise((resolve) => setTimeout(resolve, 10))
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('does not auto-fire when policy is not auto (alert/silent)', async () => {
        resetFleetUpgradePolicyForTests()
        await setFleetUpgradePolicy('alert')
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
        const getUpgradeOffer = mock(() => offer)
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer },
        )

        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'behind',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.20.0',
                    capabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'behind')
            engine.handleMachineAlive({ machineId: 'behind', time: Date.now() })
            await Promise.resolve()
            await new Promise((resolve) => setTimeout(resolve, 10))
            // alert policy surfaces the banner but never self-initiates the RPC.
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
            // And must not resolve the offer (fingerprint) on the heartbeat path.
            expect(getUpgradeOffer).not.toHaveBeenCalled()

            // Manual upgrade still works under 'alert' (banner button path).
            const result = await engine.upgradeMachineRunner('behind', 'default')
            expect(result.type).toBe('success')
            expect(runnerSelfUpgrade).toHaveBeenCalledWith('behind', offer)
            expect(getUpgradeOffer).toHaveBeenCalled()
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('rejects already-current when the machine still trails generation', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.25.1',
            targetGeneration: 'gen-hub',
            targetCapabilities: ['cursor-chat-store-status', 'runner-self-upgrade', 'cli-artifact-generation'],
            artifact: {
                url: '/cli/upgrade/cli-artifact',
                sha256: 'abc',
                platform: 'linux',
                arch: 'x64',
                sizeBytes: 1,
            },
        }
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            {
                getUpgradeOffer: () => offer,
                prepareArtifactOffer: async (base) => base,
            },
        )

        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'already-current',
                message: 'Already at 0.25.1',
                channel: 'hub-artifact',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'stale-gen',
                {
                    host: 'homelab',
                    platform: 'linux',
                    arch: 'x64',
                    happyCliVersion: '0.25.1',
                    // Pre-generation runner: same semver, no fingerprint, no marker cap.
                    capabilities: ['cursor-chat-store-status', 'runner-self-upgrade', 'stop-runner'],
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'stale-gen')
            engine.handleMachineAlive({ machineId: 'stale-gen', time: Date.now() })

            const result = await engine.upgradeMachineRunner('stale-gen', 'default')
            expect(result.type).toBe('error')
            if (result.type === 'error') {
                expect(result.code).toBe('upgrade_failed')
                expect(result.message).toMatch(/already-current but still trails/i)
            }
            expect(runnerSelfUpgrade).toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('refuses manual upgrade when runner advertised versionHandoffDisabled', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'soup',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.20.0',
                    capabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
                    versionHandoffDisabled: true,
                },
                null,
                'default',
            )
            engine.handleMachineAlive({ machineId: 'soup', time: Date.now() })

            const result = await engine.upgradeMachineRunner('soup', 'default')
            expect(result).toEqual({
                type: 'error',
                message: 'Runner opted out of version handoff (soup/rebuild-only or HAPI_DISABLE_VERSION_HANDOFF=1); rematerialize soup or clear the opt-out',
                code: 'upgrade_unavailable',
            })
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('skips auto fleet upgrade when runner advertised versionHandoffDisabled', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status'],
            npmPackage: '@twsxtd/hapi',
        }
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
                status: 'started',
                message: 'ok',
                channel: 'npm',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'opt-out',
                {
                    host: 'proxmox',
                    platform: 'linux',
                    happyCliVersion: '0.20.0',
                    capabilities: [],
                    versionHandoffDisabled: true,
                },
                null,
                'default',
            )
            engine.handleMachineAlive({ machineId: 'opt-out', time: Date.now() })
            await Promise.resolve()
            await new Promise((resolve) => setTimeout(resolve, 10))
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('auto fleet does not toast upgrade_deferred (mid-soup bun compile)', async () => {
        const offer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.26.0',
            targetCapabilities: ['cursor-chat-store-status'],
            targetGeneration: 'new-fingerprint',
        }
        const store = new Store(':memory:')
        const sendToast = mock(async () => {})
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {}, sendToast } as never,
            {
                getUpgradeOffer: () => offer,
                                prepareArtifactOffer: async () => {
                    throw new TransientArtifactBuildError(
                        'bun compile failed (source changed during build): Could not resolve: "./settingsStore"',
                    )
                },
            },
        )

        try {
            const runnerSelfUpgrade = mock(async () => ({
                status: 'started',
                message: 'ok',
                channel: 'hub-artifact',
            }))
            ;(engine as any).rpcGateway.runnerSelfUpgrade = runnerSelfUpgrade

            engine.getOrCreateMachine(
                'teemo',
                {
                    host: 'Teemo',
                    platform: 'win32',
                    arch: 'x64',
                    happyCliVersion: '0.26.0',
                    capabilities: ['cursor-chat-store-status', 'runner-self-upgrade', 'cli-artifact-generation'],
                    cliArtifactGeneration: 'old-fingerprint',
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'teemo')
            engine.handleMachineAlive({ machineId: 'teemo', time: Date.now() })
            await Promise.resolve()
            await new Promise((resolve) => setTimeout(resolve, 20))
            expect(runnerSelfUpgrade).not.toHaveBeenCalled()
            expect(sendToast).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('deliberate push surfaces stable Could not resolve as error action', async () => {
        resetFleetUpgradePolicyForTests()
        const offer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.26.0',
            targetCapabilities: ['cursor-chat-store-status'],
            targetGeneration: 'new-fingerprint',
        }
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            {
                getUpgradeOffer: () => offer,
                                prepareArtifactOffer: async () => {
                    throw new Error('bun compile failed: Could not resolve: "./settingsStore"')
                },
            },
        )

        try {
            engine.getOrCreateMachine(
                'teemo-stable',
                {
                    host: 'Teemo',
                    platform: 'win32',
                    arch: 'x64',
                    happyCliVersion: '0.26.0',
                    capabilities: ['cursor-chat-store-status', 'runner-self-upgrade', 'cli-artifact-generation'],
                    cliArtifactGeneration: 'old-fingerprint',
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'teemo-stable')
            engine.handleMachineAlive({ machineId: 'teemo-stable', time: Date.now() })
            await setFleetUpgradeMachinePolicy('teemo-stable', 'auto')
            const { results } = await engine.pushFleetUpgrade({
                namespace: 'default',
                machineIds: ['teemo-stable'],
            })
            expect(results[0]?.action).toBe('error')
            expect(results[0]?.message).toContain('Could not resolve')
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('deliberate push surfaces permanent artifact prep failures as error action', async () => {
        resetFleetUpgradePolicyForTests()
        const offer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.26.0',
            targetCapabilities: ['cursor-chat-store-status'],
            targetGeneration: 'new-fingerprint',
        }
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            {
                getUpgradeOffer: () => offer,
                                prepareArtifactOffer: async () => {
                    throw new Error('Missing tool archive for compile: ripgrep-win32-x64.tar.gz')
                },
            },
        )

        try {
            engine.getOrCreateMachine(
                'teemo',
                {
                    host: 'Teemo',
                    platform: 'win32',
                    arch: 'x64',
                    happyCliVersion: '0.26.0',
                    capabilities: ['cursor-chat-store-status', 'runner-self-upgrade', 'cli-artifact-generation'],
                    cliArtifactGeneration: 'old-fingerprint',
                },
                null,
                'default',
            )
            registerLiveSelfUpgrade(registry, 'teemo')
            engine.handleMachineAlive({ machineId: 'teemo', time: Date.now() })
            await setFleetUpgradeMachinePolicy('teemo', 'auto')
            const { results } = await engine.pushFleetUpgrade({
                namespace: 'default',
                machineIds: ['teemo'],
            })
            expect(results[0]?.action).toBe('error')
            expect(results[0]?.message).toContain('Missing tool archive')
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    /**
     * #358 support: gate the fleet-policy enforcement that keepalive upgrades
     * depend on, so a remat cannot drop it silently.
     *
     * NOT a coverage hole — 'does not auto-fire when policy is not auto
     * (alert/silent)' above already covers the alert case through this same
     * path, and carries its own positive control (the deliberate push still
     * fires). Two things it does NOT do, which these add:
     *
     *   1. It sets ONLY 'alert' despite its title claiming alert/silent, so
     *      'silent' was never actually exercised. Either extend that test's
     *      name or keep this one.
     *   2. Its positive control is the deliberate push, not keepalive. So
     *      nothing proved keepalive REACHES getUpgradeOffer on 'auto' — without
     *      that, a "not called" assertion can pass for the wrong reason (the
     *      machine never reaching the offer call at all) and the gate it is
     *      meant to protect could be removed unnoticed.
     *
     * Verified by negative control: deleting
     * `if (getEffectiveFleetUpgradePolicy(machineId) !== 'auto') return` from
     * maybeFleetUpgradeMachine fails these, not just the older test.
     */
    const keepaliveWithPolicy = async (policy: 'auto' | 'silent') => {
        resetFleetUpgradePolicyForTests()
        await setFleetUpgradePolicy(policy)
        const offer: HubUpgradeOffer = {
            channel: 'npm',
            targetVersion: '99.0.0',
            targetCapabilities: [],
            npmPackage: '@twsxtd/hapi',
        }
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const getUpgradeOffer = mock(() => offer)
        const engine = new SyncEngine(
            store,
            {} as never,
            registry,
            { broadcast() {} } as never,
            { getUpgradeOffer },
        )
        engine.getOrCreateMachine(
            'policy-probe',
            {
                host: 'proxmox',
                platform: 'linux',
                happyCliVersion: '0.20.0',
                capabilities: ['runner-self-upgrade'],
            },
            null,
            'default',
        )
        registerLiveSelfUpgrade(registry, 'policy-probe')
        engine.handleMachineAlive({ machineId: 'policy-probe', time: Date.now() })
        // maybeFleetUpgradeMachine is void-called from handleMachineAlive.
        await new Promise((resolve) => setTimeout(resolve, 0))
        return { engine, getUpgradeOffer }
    }

    it('keepalive REACHES the upgrade offer on auto — positive control for the policy gate (#358)', async () => {
        const { engine, getUpgradeOffer } = await keepaliveWithPolicy('auto')
        try {
            expect(getUpgradeOffer).toHaveBeenCalled()
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

    it('keepalive does NOT upgrade a machine on silent policy (#358)', async () => {
        const { engine, getUpgradeOffer } = await keepaliveWithPolicy('silent')
        try {
            expect(getUpgradeOffer).not.toHaveBeenCalled()
        } finally {
            engine.stop()
            resetFleetUpgradePolicyForTests()
        }
    })

})
