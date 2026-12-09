import { describe, expect, it } from 'bun:test'
import {
    detectUpgradeChannel,
    machineTrailsUpgradeOffer,
    compareHapiVersions,
    inferMachineArch,
    type HubUpgradeOffer,
} from './upgradeChannel'

describe('compareHapiVersions', () => {
    it('orders major.minor.patch and returns null for junk', () => {
        expect(compareHapiVersions('0.23.1', '0.24.0')).toBe(-1)
        expect(compareHapiVersions('0.25.0', '0.24.0')).toBe(1)
        expect(compareHapiVersions('0.24.0', '0.24.0')).toBe(0)
        expect(compareHapiVersions('not-a-version', '0.24.0')).toBeNull()
        expect(compareHapiVersions('0.30.7', 'hapi-soup-v2026.09.24-c699518')).toBeNull()
    })
})

describe('inferMachineArch', () => {
    it('infers x64 for estate fleet platforms and undefined otherwise', () => {
        expect(inferMachineArch('linux')).toBe('x64')
        expect(inferMachineArch('win32')).toBe('x64')
        expect(inferMachineArch('darwin')).toBe('x64')
        expect(inferMachineArch(null)).toBeUndefined()
        expect(inferMachineArch('aix')).toBeUndefined()
    })
})

describe('detectUpgradeChannel', () => {
    it('honors explicit override', () => {
        expect(detectUpgradeChannel({
            envChannel: 'npm',
            isCompiled: false,
            execPath: '/home/me/coding/hapi/driver/cli/src/index.ts',
            projectPath: '/home/me/coding/hapi/driver/cli',
            monorepoRootExists: true,
        })).toBe('npm')

        expect(detectUpgradeChannel({
            envChannel: 'off',
            isCompiled: true,
            execPath: '/usr/local/bin/hapi',
            projectPath: '/tmp',
            monorepoRootExists: false,
        })).toBe('off')
    })

    it('rejects invalid non-empty HAPI_UPGRADE_CHANNEL instead of enabling a default', () => {
        expect(() => detectUpgradeChannel({
            envChannel: 'of',
            isCompiled: true,
            execPath: '/usr/local/bin/hapi',
            projectPath: '/tmp',
            monorepoRootExists: false,
        })).toThrow(/Invalid HAPI_UPGRADE_CHANNEL/)
    })

    it('classifies npm global / node_modules installs as npm', () => {
        expect(detectUpgradeChannel({
            isCompiled: false,
            execPath: '/home/me/.bun/install/global/node_modules/@twsxtd/hapi/bin/hapi.cjs',
            projectPath: '/home/me/.bun/install/global/node_modules/@twsxtd/hapi',
            monorepoRootExists: false,
        })).toBe('npm')

        expect(detectUpgradeChannel({
            isCompiled: false,
            execPath: '/usr/lib/node_modules/@twsxtd/hapi/bin/hapi.cjs',
            projectPath: '/usr/lib/node_modules/@twsxtd/hapi',
            monorepoRootExists: false,
        })).toBe('npm')
    })

    it('classifies monorepo / soup source trees as hub-artifact', () => {
        expect(detectUpgradeChannel({
            isCompiled: false,
            execPath: '/home/me/.bun/bin/bun',
            projectPath: '/home/me/coding/hapi/driver/cli',
            monorepoRootExists: true,
        })).toBe('hub-artifact')
    })

    it('classifies compiled binaries outside node_modules as hub-artifact when monorepo is available', () => {
        expect(detectUpgradeChannel({
            isCompiled: true,
            execPath: '/home/me/.hapi/runtime/0.23.0/hapi',
            projectPath: '/home/me/coding/hapi/driver/cli',
            monorepoRootExists: true,
        })).toBe('hub-artifact')
    })

    it('falls back to npm for compiled binaries without a monorepo root', () => {
        expect(detectUpgradeChannel({
            isCompiled: true,
            execPath: '/usr/local/bin/hapi',
            projectPath: '/tmp',
            monorepoRootExists: false,
        })).toBe('npm')
    })
})

describe('machineTrailsUpgradeOffer', () => {
    const offer: HubUpgradeOffer = {
        channel: 'npm',
        targetVersion: '0.24.0',
        targetCapabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
        npmPackage: '@twsxtd/hapi',
    }

    it('trails on pure semver drift even with all target capabilities', () => {
        expect(machineTrailsUpgradeOffer(offer, '0.23.1', ['cursor-chat-store-status', 'runner-self-upgrade'])).toBe(true)
    })

    it('does not trail when the runner is ahead of the hub offer', () => {
        expect(machineTrailsUpgradeOffer(offer, '0.25.0', ['cursor-chat-store-status', 'runner-self-upgrade'])).toBe(false)
    })

    it('trails on a missing target capability even at the target version', () => {
        expect(machineTrailsUpgradeOffer(offer, '0.24.0', ['cursor-chat-store-status'])).toBe(true)
    })

    it('does not trail when version matches and all target capabilities present', () => {
        expect(machineTrailsUpgradeOffer(offer, '0.24.0', ['cursor-chat-store-status', 'runner-self-upgrade'])).toBe(false)
    })

    it('never chases the 0.0.0 fallback target', () => {
        const unknown: HubUpgradeOffer = { ...offer, targetVersion: '0.0.0' }
        expect(machineTrailsUpgradeOffer(unknown, '0.23.1', [])).toBe(false)
    })

    it('never fires when channel is off', () => {
        const off: HubUpgradeOffer = { ...offer, channel: 'off' }
        expect(machineTrailsUpgradeOffer(off, '0.1.0', [])).toBe(false)
    })

    it('falls back to capability check when version is unknown', () => {
        expect(machineTrailsUpgradeOffer(offer, null, ['cursor-chat-store-status', 'runner-self-upgrade'])).toBe(false)
        expect(machineTrailsUpgradeOffer(offer, undefined, ['cursor-chat-store-status'])).toBe(true)
    })

    it('trails on hub-artifact generation drift at the same version', () => {
        const artifactOffer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.24.0',
            targetCapabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
            targetGeneration: 'gen-b',
            artifact: {
                url: '/cli/upgrade/cli-artifact',
                sha256: 'abc',
                platform: 'linux',
                arch: 'x64',
                sizeBytes: 1,
            },
        }
        expect(machineTrailsUpgradeOffer(
            artifactOffer,
            '0.24.0',
            ['cursor-chat-store-status', 'runner-self-upgrade'],
            'gen-a',
            { machinePlatform: 'linux' },
        )).toBe(true)
        expect(machineTrailsUpgradeOffer(
            artifactOffer,
            '0.24.0',
            ['cursor-chat-store-status', 'runner-self-upgrade'],
            'gen-b',
            { machinePlatform: 'linux' },
        )).toBe(false)
        expect(machineTrailsUpgradeOffer(
            artifactOffer,
            '0.24.0',
            ['cursor-chat-store-status', 'runner-self-upgrade'],
            undefined,
            { ignoreGenerationDrift: true },
        )).toBe(false)
        expect(machineTrailsUpgradeOffer(
            artifactOffer,
            '0.24.0',
            ['cursor-chat-store-status', 'runner-self-upgrade'],
            undefined,
            { machinePlatform: 'linux' },
        )).toBe(true)
    })

    it('does not trail tip-current Windows runners against a linux digest offer (#2857)', () => {
        const tip = 'hapi-soup-v2026.12.09-070504f'
        const linuxOffer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: tip,
            targetCapabilities: ['runner-self-upgrade'],
            targetGeneration: `${tip}:a37e954f8f9b7025461bb267a02e1c69ffe368e2`,
            soupTag: tip,
            artifact: {
                url: '/cli/upgrade/cli-artifact?sha256=a37e',
                sha256: 'a37e954f8f9b7025461bb267a02e1c69ffe368e2',
                platform: 'linux',
                arch: 'x64',
                sizeBytes: 1,
            },
        }
        const winGen = `${tip}:4899b08d3e3c213779c7c2e46175093a917341e9`
        expect(machineTrailsUpgradeOffer(
            linuxOffer,
            '0.37.3',
            ['runner-self-upgrade'],
            winGen,
            { machinePlatform: 'win32' },
        )).toBe(false)
        // Same OS, different digest → still trails (same-tag refill).
        expect(machineTrailsUpgradeOffer(
            linuxOffer,
            '0.37.3',
            ['runner-self-upgrade'],
            `${tip}:deadbeef`,
            { machinePlatform: 'linux' },
        )).toBe(true)
    })

    it('does not trail when the runner is newer even if generation differs', () => {
        const artifactOffer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.25.0',
            targetCapabilities: ['cursor-chat-store-status', 'runner-self-upgrade'],
            targetGeneration: 'gen-hub',
            artifact: {
                url: '/cli/upgrade/cli-artifact',
                sha256: 'abc',
                platform: 'linux',
                arch: 'x64',
                sizeBytes: 1,
            },
        }
        expect(machineTrailsUpgradeOffer(
            artifactOffer,
            '0.26.0',
            ['cursor-chat-store-status', 'runner-self-upgrade'],
            'gen-runner',
        )).toBe(false)
    })

    it('trails stock semver runners toward a soup-tag offer (non-semver target)', () => {
        // Estate: soup tip embeds 0.29.x while stock sits at 0.30.x. Offer must
        // use the soup tag so compareHapiVersions returns null and generation
        // identity can pull fleet onto the tip instead of stomping it.
        const soupOffer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: 'hapi-soup-v2026.09.24-c699518',
            targetCapabilities: ['runner-self-upgrade'],
            targetGeneration: 'hapi-soup-v2026.09.24-c699518',
            artifact: {
                url: '/cli/upgrade/cli-artifact?sha256=deadbeef',
                sha256: 'deadbeef',
                platform: 'linux',
                arch: 'x64',
                sizeBytes: 1,
            },
        }
        expect(machineTrailsUpgradeOffer(
            soupOffer,
            '0.30.7',
            ['runner-self-upgrade'],
            'ea994d122bc7ebed',
        )).toBe(true)
        expect(machineTrailsUpgradeOffer(
            soupOffer,
            '0.29.1',
            ['runner-self-upgrade'],
            'hapi-soup-v2026.09.24-c699518',
        )).toBe(false)
    })
})
