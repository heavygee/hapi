/**
 * Layer B launch: compiled CLI entry + systemd-run outside cgroup (#360 P1).
 * Run: cd hub && bun test src/upgrade/hubLayerBLaunch.test.ts
 */
import { describe, expect, it, mock, beforeEach, afterEach } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchLayerBFinalizeOutsideCgroup, armHubLayerBApply } from './hubLayerBRuntime'
import {
    initFleetUpgradePolicy,
    resetFleetUpgradePolicyForTests,
    setFleetUpgradePolicy,
} from './fleetUpgradePolicy'

describe('launchLayerBFinalizeOutsideCgroup', () => {
    it('invokes systemd-run with hapi layer-b-finalize (not a .ts path)', async () => {
        const runCommandImpl = mock(async (argv: string[]) => {
            expect(argv[0]).toBe('systemd-run')
            expect(argv).toContain('--user')
            expect(argv).toContain('--collect')
            expect(argv).toContain('/tmp/fake-hapi')
            expect(argv).toContain('layer-b-finalize')
            expect(argv).toContain('--setenv=HAPI_LAYER_B_HUB_UNIT=hapi-hub-oos.service')
            expect(argv).toContain('--setenv=HAPI_LAYER_B_RUNNER_UNIT=none')
            expect(argv.join(' ')).not.toMatch(/\.ts\b/)
            return { code: 0, stderr: '', stdout: 'Running as unit: hapi-layer-b-finalize-1.service' }
        })
        const result = await launchLayerBFinalizeOutsideCgroup({
            hapiBin: '/tmp/fake-hapi',
            userScope: true,
            env: {
                HAPI_HUB_BIN: '/tmp/fake-hapi',
                HAPI_LAYER_B_STAGE_DIR: '/tmp/stage',
                HAPI_LAYER_B_HEALTH_URL: 'http://127.0.0.1:3006/health',
                HAPI_LAYER_B_HUB_UNIT: 'hapi-hub-oos.service',
                HAPI_LAYER_B_RUNNER_UNIT: 'none',
            },
            runCommandImpl: runCommandImpl as never,
        })
        expect(result.ok).toBe(true)
        expect(runCommandImpl).toHaveBeenCalled()
    })

    it('NEGATIVE: fails closed when systemd-run fails (no detached-child fallback)', async () => {
        const result = await launchLayerBFinalizeOutsideCgroup({
            hapiBin: '/tmp/fake-hapi',
            userScope: true,
            env: {},
            runCommandImpl: async () => ({ code: 1, stderr: 'Failed to start transient service', stdout: '' }),
        })
        expect(result.ok).toBe(false)
        expect(result.reason).toMatch(/Refuse to use a detached child/)
    })
})

describe('armHubLayerBApply restore on launch failure', () => {
    let root: string
    const prevArtifacts = process.env.HAPI_SOUP_ARTIFACTS_ROOT
    const prevBin = process.env.HAPI_HUB_BIN
    const prevStage = process.env.HAPI_LAYER_B_STAGE_DIR
    const prevForce = process.env.HAPI_LAYER_B_FORCE
    const prevHandoff = process.env.HAPI_DISABLE_VERSION_HANDOFF

    beforeEach(async () => {
        resetFleetUpgradePolicyForTests()
        initFleetUpgradePolicy({ dataDir: '' })
        await setFleetUpgradePolicy('auto')
        root = mkdtempSync(join(tmpdir(), 'layerb-restore-'))
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = join(root, 'artifacts')
        process.env.HAPI_HUB_BIN = join(root, 'bin', 'hapi')
        process.env.HAPI_LAYER_B_STAGE_DIR = join(root, 'stage')
        process.env.HAPI_LAYER_B_FORCE = '1'
        delete process.env.HAPI_DISABLE_VERSION_HANDOFF

        const tag = 'hapi-soup-v2026.12.04-seal'
        const tipDir = join(root, 'artifacts', tag)
        mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
        mkdirSync(join(root, 'bin'), { recursive: true })
        writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify({
            tag,
            binaries: [{
                platform: 'linux', arch: 'x64', variant: 'baseline',
                path: './linux-x64-baseline/hapi', sha256: 'b'.repeat(64),
            }],
        }))
        writeFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'), 'NEW')
        chmodSync(join(tipDir, 'linux-x64-baseline', 'hapi'), 0o755)
        writeFileSync(process.env.HAPI_HUB_BIN, 'OLD')
        // fleet-latest only
        const { symlinkSync } = await import('node:fs')
        symlinkSync(tipDir, join(root, 'artifacts', 'fleet-latest'))
    })

    afterEach(() => {
        resetFleetUpgradePolicyForTests()
        for (const [k, v] of [
            ['HAPI_SOUP_ARTIFACTS_ROOT', prevArtifacts],
            ['HAPI_HUB_BIN', prevBin],
            ['HAPI_LAYER_B_STAGE_DIR', prevStage],
            ['HAPI_LAYER_B_FORCE', prevForce],
            ['HAPI_DISABLE_VERSION_HANDOFF', prevHandoff],
        ] as const) {
            if (v === undefined) delete process.env[k]
            else process.env[k] = v
        }
        rmSync(root, { recursive: true, force: true })
    })

    it('NEGATIVE: launch failure restores previous install bytes', async () => {
        // Force systemd-run to fail by pointing at a broken systemctl scope
        process.env.HAPI_LAYER_B_SYSTEMCTL = 'system'
        // Mock via broken PATH for systemd-run — use a non-executable name by
        // temporarily renaming expectation: armHubLayerBApply calls real systemd-run.
        // Instead stub by making install path work and injecting via env that
        // launch will fail: use HAPI_LAYER_B_SYSTEMCTL and rely on systemd-run
        // missing in PATH under a fake PATH.
        const prevPath = process.env.PATH
        process.env.PATH = '/nonexistent'
        try {
            const result = await armHubLayerBApply()
            expect(result.status).toBe('failed')
            expect(result.reason).toMatch(/restored previous binary/)
            expect(readFileSync(process.env.HAPI_HUB_BIN!, 'utf8')).toBe('OLD')
        } finally {
            process.env.PATH = prevPath
            delete process.env.HAPI_LAYER_B_SYSTEMCTL
        }
    })
})
