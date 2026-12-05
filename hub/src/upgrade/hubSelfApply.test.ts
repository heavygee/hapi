/**
 * Layer B hub self-apply — verify + automatic rollback (#359).
 * Run: cd hub && bun test src/upgrade/hubSelfApply.test.ts
 */
import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import {
    applyHubSelfUpgrade,
    isSoupPrimaryExecPath,
    parseExecStartBin,
    putHubBinaryInPlace,
    restoreHubBinaryFromPrevious,
    type HubSelfApplyDeps,
} from './hubSelfApply'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

describe('parseExecStartBin / soup-primary detection', () => {
    it('parses systemctl ExecStart value path=', () => {
        const raw =
            '{ path=/home/x/.local/bin/hapi ; argv[]=/home/x/.local/bin/hapi hub ; ignore_errors=no }'
        expect(parseExecStartBin(raw)).toBe('/home/x/.local/bin/hapi')
    })

    it('detects soup-primary entrypoints (Layer B skip)', () => {
        expect(isSoupPrimaryExecPath('/home/x/coding/hapi/driver/cli/...')).toBe(true)
        expect(isSoupPrimaryExecPath('/usr/local/bin/hapi-runner-from-active')).toBe(true)
        expect(isSoupPrimaryExecPath('/home/x/.local/bin/hapi')).toBe(false)
    })
})

describe('putHubBinaryInPlace + rollback', () => {
    let root: string
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'hapi-layerb-'))
    })
    afterEach(() => {
        rmSync(root, { recursive: true, force: true })
    })

    it('parks previous and replaces install atomically', () => {
        const install = join(root, 'bin', 'hapi')
        const staged = join(root, 'staged', 'hapi')
        const stageDir = join(root, 'stage')
        mkdirSync(dirname(install), { recursive: true })
        mkdirSync(dirname(staged), { recursive: true })
        writeFileSync(install, 'OLD')
        writeFileSync(staged, 'NEW')
        chmodSync(staged, 0o755)
        const { previousPath } = putHubBinaryInPlace({ stagedBin: staged, installBin: install, stageDir })
        expect(readFileSync(install, 'utf8')).toBe('NEW')
        expect(readFileSync(previousPath, 'utf8')).toBe('OLD')
        restoreHubBinaryFromPrevious({ installBin: install, previousPath })
        expect(readFileSync(install, 'utf8')).toBe('OLD')
    })
})

describe('applyHubSelfUpgrade', () => {
    let root: string
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'hapi-apply-'))
    })
    afterEach(() => {
        rmSync(root, { recursive: true, force: true })
    })

    function setupBins() {
        const install = join(root, 'bin', 'hapi')
        const staged = join(root, 'tip', 'hapi')
        const stageDir = join(root, 'cache')
        mkdirSync(join(root, 'bin'), { recursive: true })
        mkdirSync(join(root, 'tip'), { recursive: true })
        writeFileSync(install, 'OLD')
        writeFileSync(staged, 'NEW')
        chmodSync(staged, 0o755)
        return { install, staged, stageDir }
    }

    function deps(overrides: Partial<HubSelfApplyDeps> & { healthOk: boolean[] }): HubSelfApplyDeps {
        const bins = setupBins()
        const healthQueue = [...overrides.healthOk]
        return {
            resolveExecStartBin: () => bins.install,
            resolveStagedBin: () => bins.staged,
            isSoupPrimaryEntrypoint: () => false,
            stageDir: bins.stageDir,
            healthUrl: 'http://127.0.0.1:9/health',
            healthWaitMs: 50,
            healthPollMs: 10,
            systemctl: ['systemctl', '--user'],
            hubUnit: 'hapi-hub.service',
            runnerUnit: 'hapi-runner.service',
            fetchHealth: async () => healthQueue.length ? healthQueue.shift()! : false,
            runCommand: async () => ({ code: 0, stderr: '' }),
            sleep: async () => {},
            nowMs: (() => {
                let t = 0
                return () => { t += 20; return t }
            })(),
            ...overrides,
        }
    }

    it('skips soup-primary hosts', async () => {
        const result = await applyHubSelfUpgrade(deps({
            healthOk: [true],
            isSoupPrimaryEntrypoint: () => true,
        }))
        expect(result.status).toBe('skipped')
    })

    it('applies when health succeeds', async () => {
        const result = await applyHubSelfUpgrade(deps({ healthOk: [true] }))
        expect(result.status).toBe('applied')
        if (result.status === 'applied') {
            expect(existsSync(result.previousPath)).toBe(true)
            expect(readFileSync(result.binPath, 'utf8')).toBe('NEW')
        }
    })

    it('NEGATIVE: health failure MUST auto-rollback (not leave new binary running)', async () => {
        const d = deps({
            // first waitForHealth after apply → false; after rollback restart → true
            healthOk: [false, false, false, true],
        })
        const result = await applyHubSelfUpgrade(d)
        expect(result.status).toBe('rolled-back')
        const install = d.resolveExecStartBin()!
        expect(readFileSync(install, 'utf8')).toBe('OLD')
    })

    it('rollback failure after unhealthy new hub is status failed', async () => {
        const bins = setupBins()
        const result = await applyHubSelfUpgrade({
            resolveExecStartBin: () => bins.install,
            resolveStagedBin: () => bins.staged,
            isSoupPrimaryEntrypoint: () => false,
            stageDir: bins.stageDir,
            healthUrl: 'http://127.0.0.1:9/health',
            healthWaitMs: 30,
            healthPollMs: 5,
            systemctl: ['systemctl', '--user'],
            hubUnit: 'hapi-hub.service',
            runnerUnit: null,
            fetchHealth: async () => false,
            runCommand: async () => ({ code: 0, stderr: '' }),
            sleep: async () => {},
            nowMs: (() => { let t = 0; return () => { t += 20; return t } })(),
        })
        // After rollback restore, health still false → failed (human needed)
        expect(result.status).toBe('failed')
        expect((result as { reason: string }).reason).toMatch(/schema-forward|human intervention/i)
    })

    it('NEGATIVE: initial restart failure must verify rollback (not lie rolled-back)', async () => {
        const bins = setupBins()
        let restartCalls = 0
        const result = await applyHubSelfUpgrade({
            resolveExecStartBin: () => bins.install,
            resolveStagedBin: () => bins.staged,
            isSoupPrimaryEntrypoint: () => false,
            stageDir: bins.stageDir,
            healthUrl: 'http://127.0.0.1:9/health',
            healthWaitMs: 40,
            healthPollMs: 5,
            systemctl: ['systemctl', '--user'],
            hubUnit: 'hapi-hub.service',
            runnerUnit: null,
            fetchHealth: async () => false,
            // Every systemctl restart fails (apply + rollback).
            runCommand: async (argv) => {
                if (argv.includes('restart')) restartCalls += 1
                return { code: 1, stderr: 'Job for hapi-hub.service failed' }
            },
            sleep: async () => {},
            nowMs: (() => { let t = 0; return () => { t += 20; return t } })(),
        })
        expect(result.status).toBe('failed')
        expect((result as { reason: string }).reason).toMatch(/human intervention/i)
        // Apply restart + rollback restart (reset-failed is best-effort).
        expect(restartCalls).toBeGreaterThanOrEqual(2)
        expect(readFileSync(bins.install, 'utf8')).toBe('OLD')
    })

    it('initial restart failure that recovers after restore reports rolled-back', async () => {
        const bins = setupBins()
        let restartN = 0
        const result = await applyHubSelfUpgrade({
            resolveExecStartBin: () => bins.install,
            resolveStagedBin: () => bins.staged,
            isSoupPrimaryEntrypoint: () => false,
            stageDir: bins.stageDir,
            healthUrl: 'http://127.0.0.1:9/health',
            healthWaitMs: 40,
            healthPollMs: 5,
            systemctl: ['systemctl', '--user'],
            hubUnit: 'hapi-hub.service',
            runnerUnit: null,
            fetchHealth: async () => true,
            runCommand: async (argv) => {
                if (argv.includes('restart')) {
                    restartN += 1
                    // First apply restart fails; rollback restart succeeds.
                    return restartN === 1
                        ? { code: 1, stderr: 'failed' }
                        : { code: 0, stderr: '' }
                }
                return { code: 0, stderr: '' }
            },
            sleep: async () => {},
            nowMs: (() => { let t = 0; return () => { t += 20; return t } })(),
        })
        expect(result.status).toBe('rolled-back')
        expect(readFileSync(bins.install, 'utf8')).toBe('OLD')
    })
})
