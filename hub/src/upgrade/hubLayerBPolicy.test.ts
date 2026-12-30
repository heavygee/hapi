/**
 * Layer B policy / seal / health-port guards (#360 round 2).
 * Run: cd hub && bun test src/upgrade/hubLayerBPolicy.test.ts
 */
import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    resolveHubDataPaths,
    resolveHubListenPortForHealth,
    resolveHubListenHostForHealth,
    defaultLayerBHealthUrl,
    formatHealthCheckHost,
    resolveStagedTipBinary,
    hubInstallTrailsStagedTip,
    armHubLayerBApply,
    isHubLocalLayerBExcluded,
    tickHubLocalLayerBSchedule,
    buildLiveHubSelfApplyDeps,
} from './hubLayerBRuntime'
import { defaultHubSelfApplyStageDir } from './hubSelfApply'
import {
    armFleetUpgradeDrain,
    isFleetUpgradeDrainArmed,
    resetFleetUpgradeDrainForTests,
} from './fleetUpgradeDrain'
import {
    initFleetUpgradeCurrency,
    resetFleetUpgradeCurrencyForTests,
    getFleetUpgradeCurrency,
    observeFleetUpgradeCurrency,
    fleetUpgradeHubLocalMachineId,
} from './fleetUpgradeCurrency'
import {
    resetFleetUpgradePolicyForTests,
    setFleetUpgradePolicy,
    initFleetUpgradePolicy,
} from './fleetUpgradePolicy'

describe('resolveHubListenPortForHealth', () => {
    it('matches loadServerSettings: HAPI_LISTEN_PORT > file > 3006 (ignores HAPI_PORT)', () => {
        expect(resolveHubListenPortForHealth({ HAPI_LISTEN_PORT: '4123', HAPI_PORT: '3006' })).toBe(4123)
        // HAPI_PORT alone must not win — hub listener never reads it
        expect(resolveHubListenPortForHealth({ HAPI_PORT: '4123' })).toBe(3006)
        expect(resolveHubListenPortForHealth({})).toBe(3006)
    })

    it('reads listenPort from settings.json when env is unset', () => {
        const home = mkdtempSync(join(tmpdir(), 'layerb-listen-'))
        try {
            writeFileSync(join(home, 'settings.json'), JSON.stringify({ listenPort: 4010 }))
            expect(resolveHubListenPortForHealth({ HAPI_HOME: home })).toBe(4010)
            // Env still wins over file
            expect(resolveHubListenPortForHealth({
                HAPI_HOME: home,
                HAPI_LISTEN_PORT: '4123',
            })).toBe(4123)
            // HAPI_PORT must not override saved listenPort (Codex #360 P2)
            expect(resolveHubListenPortForHealth({
                HAPI_HOME: home,
                HAPI_PORT: '3006',
            })).toBe(4010)
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })
})

describe('resolveHubListenHostForHealth / defaultLayerBHealthUrl (#360 P2)', () => {
    it('prefers HAPI_LISTEN_HOST and brackets IPv6', () => {
        expect(resolveHubListenHostForHealth({ HAPI_LISTEN_HOST: '10.0.0.5' })).toBe('10.0.0.5')
        expect(formatHealthCheckHost('::1')).toBe('[::1]')
        expect(defaultLayerBHealthUrl({
            HAPI_LISTEN_HOST: '::1',
            HAPI_LISTEN_PORT: '4010',
        })).toBe('http://[::1]:4010/health')
    })

    it('reads listenHost from settings.json when env is unset', () => {
        const home = mkdtempSync(join(tmpdir(), 'layerb-listen-host-'))
        try {
            writeFileSync(join(home, 'settings.json'), JSON.stringify({
                listenHost: '192.168.1.10',
                listenPort: 4010,
            }))
            expect(resolveHubListenHostForHealth({ HAPI_HOME: home })).toBe('192.168.1.10')
            expect(defaultLayerBHealthUrl({ HAPI_HOME: home })).toBe(
                'http://192.168.1.10:4010/health',
            )
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })
})

describe('defaultHubSelfApplyStageDir', () => {
    it('prefers HAPI data dir over $HOME so finalize allowlist accepts it (#360 P2)', () => {
        expect(defaultHubSelfApplyStageDir('/var/lib/hapi')).toBe('/var/lib/hapi/.cache/hapi-install')
        const prevHome = process.env.HOME
        const prevHapiHome = process.env.HAPI_HOME
        const prevStage = process.env.HAPI_LAYER_B_STAGE_DIR
        try {
            process.env.HOME = '/home/hapi'
            process.env.HAPI_HOME = '/var/lib/hapi'
            delete process.env.HAPI_LAYER_B_STAGE_DIR
            expect(defaultHubSelfApplyStageDir()).toBe('/var/lib/hapi/.cache/hapi-install')
            expect(buildLiveHubSelfApplyDeps().stageDir).toBe('/var/lib/hapi/.cache/hapi-install')
        } finally {
            if (prevHome === undefined) delete process.env.HOME
            else process.env.HOME = prevHome
            if (prevHapiHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHapiHome
            if (prevStage === undefined) delete process.env.HAPI_LAYER_B_STAGE_DIR
            else process.env.HAPI_LAYER_B_STAGE_DIR = prevStage
        }
    })
})

describe('resolveHubDataPaths', () => {
    it('expands leading ~ on HAPI_HOME and DB_PATH like Configuration.create', () => {
        const home = '/home/fleet-user'
        const paths = resolveHubDataPaths({
            HOME: home,
            HAPI_HOME: '~/.hapi-custom',
            DB_PATH: '~/data/hapi.db',
        })
        expect(paths.dataDir).toBe(`${home}/.hapi-custom`)
        expect(paths.dbPath).toBe(`${home}/data/hapi.db`)
    })

    it('defaults DB_PATH under dataDir when unset', () => {
        const paths = resolveHubDataPaths({ HOME: '/home/x', HAPI_HOME: '/var/lib/hapi' })
        expect(paths.dataDir).toBe('/var/lib/hapi')
        expect(paths.dbPath).toBe('/var/lib/hapi/hapi.db')
    })

    it('absolutizes relative DB_PATH against hub cwd (not HAPI_HOME alone)', () => {
        // Fleet-binary: WorkingDirectory=@HAPI_HOME@ → cwd === dataDir.
        const fleet = resolveHubDataPaths({
            HOME: '/home/x',
            HAPI_HOME: '/var/lib/hapi',
            DB_PATH: 'hapi.db',
        }, '/var/lib/hapi')
        expect(fleet.dbPath).toBe('/var/lib/hapi/hapi.db')
        // user-pet: no WorkingDirectory — cwd may differ from HAPI_HOME.
        const pet = resolveHubDataPaths({
            HOME: '/home/pet',
            HAPI_HOME: '/home/pet/.hapi',
            DB_PATH: 'hapi.db',
        }, '/home/pet')
        expect(pet.dbPath).toBe('/home/pet/hapi.db')
        expect(pet.dbPath).not.toBe('/home/pet/.hapi/hapi.db')
    })
})

describe('sealed fleet tip only for Layer B', () => {
    let root: string
    const prev = process.env.HAPI_SOUP_ARTIFACTS_ROOT

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'layerb-seal-'))
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = root
    })
    afterEach(() => {
        if (prev === undefined) delete process.env.HAPI_SOUP_ARTIFACTS_ROOT
        else process.env.HAPI_SOUP_ARTIFACTS_ROOT = prev
        rmSync(root, { recursive: true, force: true })
    })

    it('NEGATIVE: dogfood latest alone must not make Layer B trailing', () => {
        const tag = 'hapi-soup-v2026.12.04-dogfood'
        const tipDir = join(root, tag)
        mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
        writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify({
            tag,
            binaries: [{ platform: 'linux', arch: 'x64', variant: 'baseline', path: './linux-x64-baseline/hapi', sha256: 'a'.repeat(64) }],
        }))
        writeFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'), 'DOGFOOD')
        symlinkSync(tipDir, join(root, 'latest'))
        // No fleet-latest → fail closed
        expect(resolveStagedTipBinary()).toBeNull()
        expect(hubInstallTrailsStagedTip().trailing).toBe(false)
    })
})

describe('armHubLayerBApply policy gate', () => {
    beforeEach(() => {
        resetFleetUpgradePolicyForTests()
        initFleetUpgradePolicy({ dataDir: '' })
    })
    afterEach(() => {
        resetFleetUpgradePolicyForTests()
    })

    it('skips Layer B when hub policy is alert/silent', async () => {
        await setFleetUpgradePolicy('alert')
        const result = await armHubLayerBApply()
        expect(result.status).toBe('skipped')
        expect(result.reason).toMatch(/alert/)
    })

    it('skips Layer B when HAPI_UPGRADE_CHANNEL=off (hard kill)', async () => {
        await setFleetUpgradePolicy('auto')
        const prev = process.env.HAPI_UPGRADE_CHANNEL
        process.env.HAPI_UPGRADE_CHANNEL = 'off'
        try {
            const result = await armHubLayerBApply()
            expect(result.status).toBe('skipped')
            expect(result.reason).toMatch(/HAPI_UPGRADE_CHANNEL=off/)
        } finally {
            if (prev === undefined) delete process.env.HAPI_UPGRADE_CHANNEL
            else process.env.HAPI_UPGRADE_CHANNEL = prev
        }
    })
})

describe('hub-local Layer B host exclusion before scheduler', () => {
    beforeEach(() => {
        resetFleetUpgradePolicyForTests()
        resetFleetUpgradeDrainForTests()
        resetFleetUpgradeCurrencyForTests()
        initFleetUpgradePolicy({ dataDir: '' })
        initFleetUpgradeCurrency({ dataDir: mkdtempSync(join(tmpdir(), 'layerb-excl-')) })
    })
    afterEach(() => {
        resetFleetUpgradePolicyForTests()
        resetFleetUpgradeDrainForTests()
        resetFleetUpgradeCurrencyForTests()
        delete process.env.HAPI_DISABLE_VERSION_HANDOFF
        delete process.env.HAPI_LAYER_B_FORCE
    })

    it('isHubLocalLayerBExcluded when the hub cwd is the soup driver tree', () => {
        const root = mkdtempSync(join(tmpdir(), 'layerb-cwd-'))
        const driverHub = join(root, 'driver', 'hub')
        mkdirSync(driverHub, { recursive: true })
        const previous = process.cwd()
        process.chdir(driverHub)
        try {
            expect(isHubLocalLayerBExcluded({})).toBe(true)
        } finally {
            process.chdir(previous)
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('does not exclude a fleet hub whose cwd is HAPI_HOME', () => {
        const root = mkdtempSync(join(tmpdir(), 'layerb-fleet-cwd-'))
        const previous = process.cwd()
        process.chdir(root)
        try {
            expect(isHubLocalLayerBExcluded({}, {
                hubUnit: 'hapi-hub.service',
                readExecStart: () => '/opt/hapi/hapi',
                readWorkingDirectory: () => root,
                probe: (_argv, unit) => (unit === 'hapi-hub.service' ? 'loaded' : 'not-found'),
            })).toBe(false)
        } finally {
            process.chdir(previous)
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('excludes soup-primary from unit WorkingDirectory even when cwd is not the driver tree', () => {
        const root = mkdtempSync(join(tmpdir(), 'layerb-finalize-cwd-'))
        const previous = process.cwd()
        process.chdir(root)
        try {
            expect(isHubLocalLayerBExcluded({}, {
                hubUnit: 'hapi-hub-oos.service',
                readExecStart: () => '/bin/bash',
                readWorkingDirectory: () => '/home/x/coding/hapi/driver/hub',
                probe: (_argv, unit) => (unit === 'hapi-hub-oos.service' ? 'loaded' : 'not-found'),
            })).toBe(true)
        } finally {
            process.chdir(previous)
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('excludes soup-primary when WorkingDirectory is installer-default active/hub', () => {
        const root = mkdtempSync(join(tmpdir(), 'layerb-active-wd-'))
        const previous = process.cwd()
        process.chdir(root)
        try {
            expect(isHubLocalLayerBExcluded({}, {
                hubUnit: 'hapi-hub-oos.service',
                readExecStart: () => '/bin/bash',
                readWorkingDirectory: () => '/home/x/coding/hapi/active/hub',
                probe: (_argv, unit) => (unit === 'hapi-hub-oos.service' ? 'loaded' : 'not-found'),
            })).toBe(true)
        } finally {
            process.chdir(previous)
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('isHubLocalLayerBExcluded when handoff disabled', () => {
        expect(isHubLocalLayerBExcluded({ HAPI_DISABLE_VERSION_HANDOFF: '1' })).toBe(true)
        expect(isHubLocalLayerBExcluded({
            HAPI_DISABLE_VERSION_HANDOFF: '1',
            HAPI_LAYER_B_FORCE: '1',
        })).toBe(false)
    })

    it('NEGATIVE: handoff-disabled must not leave hub pressure drain armed', async () => {
        await setFleetUpgradePolicy('auto')
        process.env.HAPI_DISABLE_VERSION_HANDOFF = '1'
        const hub = fleetUpgradeHubLocalMachineId()
        observeFleetUpgradeCurrency({
            machineId: hub, tipKey: 'seal-a', trailing: true, nowMs: 1, isWorking: false,
        })
        armFleetUpgradeDrain('leftover', 1, hub)
        expect(isFleetUpgradeDrainArmed()).toBe(true)

        await tickHubLocalLayerBSchedule(2, { isWorking: true })

        expect(isFleetUpgradeDrainArmed()).toBe(false)
        expect(getFleetUpgradeCurrency(hub)).toBeNull()
    })

    it('NEGATIVE: leaving auto clears hub-local pressure drain', async () => {
        await setFleetUpgradePolicy('auto')
        const hub = fleetUpgradeHubLocalMachineId()
        armFleetUpgradeDrain('pressure', 1, hub)
        expect(isFleetUpgradeDrainArmed()).toBe(true)

        await setFleetUpgradePolicy('alert')
        await tickHubLocalLayerBSchedule(2, { isWorking: true })

        expect(isFleetUpgradeDrainArmed()).toBe(false)
    })

    it('NEGATIVE: channel-off clears hub-local pressure drain', async () => {
        await setFleetUpgradePolicy('auto')
        const hub = fleetUpgradeHubLocalMachineId()
        armFleetUpgradeDrain('pressure', 1, hub)
        const prev = process.env.HAPI_UPGRADE_CHANNEL
        process.env.HAPI_UPGRADE_CHANNEL = 'off'
        try {
            await tickHubLocalLayerBSchedule(2, { isWorking: true })
            expect(isFleetUpgradeDrainArmed()).toBe(false)
        } finally {
            if (prev === undefined) delete process.env.HAPI_UPGRADE_CHANNEL
            else process.env.HAPI_UPGRADE_CHANNEL = prev
        }
    })
})

describe('Layer B pending finalize currency', () => {
    let root: string
    let currencyDir: string
    const prevEnv: Record<string, string | undefined> = {}

    beforeEach(async () => {
        resetFleetUpgradePolicyForTests()
        resetFleetUpgradeDrainForTests()
        resetFleetUpgradeCurrencyForTests()
        initFleetUpgradePolicy({ dataDir: '' })
        await setFleetUpgradePolicy('auto')
        root = mkdtempSync(join(tmpdir(), 'layerb-pending-'))
        currencyDir = mkdtempSync(join(tmpdir(), 'layerb-pending-cur-'))
        initFleetUpgradeCurrency({ dataDir: currencyDir })
        for (const key of [
            'HAPI_SOUP_ARTIFACTS_ROOT',
            'HAPI_HUB_BIN',
            'HAPI_LAYER_B_STAGE_DIR',
            'HAPI_LAYER_B_FORCE',
            'HAPI_DISABLE_VERSION_HANDOFF',
            'HAPI_HOME',
        ]) {
            prevEnv[key] = process.env[key]
        }
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = join(root, 'artifacts')
        process.env.HAPI_HUB_BIN = join(root, 'bin', 'hapi')
        process.env.HAPI_LAYER_B_STAGE_DIR = join(root, 'stage')
        process.env.HAPI_LAYER_B_FORCE = '1'
        process.env.HAPI_HOME = currencyDir
        delete process.env.HAPI_DISABLE_VERSION_HANDOFF

        const { soupPlatformDir } = await import('./soupArtifact')
        const platDir = soupPlatformDir(process.platform, process.arch)
        const soupPlatform = process.platform === 'win32' ? 'windows' : process.platform
        const tag = 'hapi-soup-v2026.12.22-seal'
        const tipDir = join(root, 'artifacts', tag)
        mkdirSync(join(tipDir, platDir), { recursive: true })
        mkdirSync(join(root, 'bin'), { recursive: true })
        mkdirSync(join(root, 'stage'), { recursive: true })
        writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify({
            tag,
            binaries: [{
                platform: soupPlatform, arch: process.arch, variant: 'baseline',
                path: `./${platDir}/hapi`, sha256: 'c'.repeat(64),
            }],
        }))
        writeFileSync(join(tipDir, platDir, 'hapi'), 'NEW')
        // Post put-in-place: install already matches staged tip.
        writeFileSync(process.env.HAPI_HUB_BIN, 'NEW')
        writeFileSync(join(root, 'stage', 'hapi.previous'), 'OLD')
        symlinkSync(tipDir, join(root, 'artifacts', 'fleet-latest'))
    })

    afterEach(() => {
        resetFleetUpgradePolicyForTests()
        resetFleetUpgradeDrainForTests()
        resetFleetUpgradeCurrencyForTests()
        for (const [key, value] of Object.entries(prevEnv)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
        rmSync(root, { recursive: true, force: true })
        rmSync(currencyDir, { recursive: true, force: true })
    })

    it('NEGATIVE: pending Layer B finalize must keep hub currency after put-in-place', async () => {
        const hub = fleetUpgradeHubLocalMachineId()
        expect(hubInstallTrailsStagedTip().trailing).toBe(false)
        writeFileSync(join(currencyDir, 'layer-b-finalize-pending'), 'pending\n')
        observeFleetUpgradeCurrency({
            machineId: hub,
            tipKey: 'hapi-soup-v2026.12.22-seal',
            trailing: true,
            nowMs: 1_000,
            isWorking: false,
        })
        expect(getFleetUpgradeCurrency(hub)?.newerAvailableSinceMs).toBe(1_000)

        await tickHubLocalLayerBSchedule(2_000, { isWorking: false })

        expect(getFleetUpgradeCurrency(hub)).not.toBeNull()
        expect(getFleetUpgradeCurrency(hub)?.newerAvailableSinceMs).toBe(1_000)
    })

    it('NEGATIVE: pending finalize must not put a newer seal in place', async () => {
        const { soupPlatformDir } = await import('./soupArtifact')
        const platDir = soupPlatformDir(process.platform, process.arch)
        writeFileSync(join(currencyDir, 'layer-b-finalize-pending'), 'pending\n')
        // A newer seal arrives while the first candidate is still unverified.
        writeFileSync(join(root, 'artifacts', 'hapi-soup-v2026.12.22-seal', platDir, 'hapi'), 'NEWER')

        const result = await armHubLayerBApply()

        expect(result.status).toBe('armed')
        expect(readFileSync(process.env.HAPI_HUB_BIN!, 'utf8')).toBe('NEW')
        expect(readFileSync(join(root, 'stage', 'hapi.previous'), 'utf8')).toBe('OLD')
    })

    it('matching install without pending finalize clears hub currency', async () => {
        const hub = fleetUpgradeHubLocalMachineId()
        observeFleetUpgradeCurrency({
            machineId: hub,
            tipKey: 'hapi-soup-v2026.12.22-seal',
            trailing: true,
            nowMs: 1_000,
            isWorking: false,
        })
        await tickHubLocalLayerBSchedule(2_000, { isWorking: false })
        expect(getFleetUpgradeCurrency(hub)).toBeNull()
    })
})
