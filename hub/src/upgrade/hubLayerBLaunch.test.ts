/**
 * Layer B launch: compiled CLI entry + systemd-run outside cgroup (#360 P1).
 * Run: cd hub && bun test src/upgrade/hubLayerBLaunch.test.ts
 */
import { describe, expect, it, mock } from 'bun:test'
import { launchLayerBFinalizeOutsideCgroup } from './hubLayerBRuntime'

describe('launchLayerBFinalizeOutsideCgroup', () => {
    it('invokes systemd-run with hapi layer-b-finalize (not a .ts path)', async () => {
        const runCommandImpl = mock(async (argv: string[]) => {
            expect(argv[0]).toBe('systemd-run')
            expect(argv).toContain('--user')
            expect(argv).toContain('--collect')
            expect(argv).toContain('/tmp/fake-hapi')
            expect(argv).toContain('layer-b-finalize')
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
