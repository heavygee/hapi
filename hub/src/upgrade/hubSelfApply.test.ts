/**
 * Layer B hub self-apply — verify + automatic rollback (#359 / #361).
 * Run: cd hub && bun test src/upgrade/hubSelfApply.test.ts
 */
import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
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

    it('parses soup hub bash ExecStart as the shell path (caller must not treat it as install bin)', () => {
        const raw =
            '{ path=/bin/bash ; argv[]=/bin/bash -lc exec -a hapi-hub-oos /home/x/.bun/bin/bun run src/index.ts ; ignore_errors=no }'
        expect(parseExecStartBin(raw)).toBe('/bin/bash')
    })

    it('detects soup-primary entrypoints (Layer B skip)', () => {
        expect(isSoupPrimaryExecPath('/home/x/coding/hapi/driver/cli/...')).toBe(true)
        expect(isSoupPrimaryExecPath('/home/x/coding/hapi/active/hub')).toBe(true)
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
            // Binary-only tests leave dbPath unset (snapshot skipped).
            dbPath: null,
            dataDir: null,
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

    it('NEGATIVE: initial start failure must verify rollback (not lie rolled-back)', async () => {
        const bins = setupBins()
        let startCalls = 0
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
            dbPath: null,
            dataDir: null,
            fetchHealth: async () => false,
            // stop succeeds; every start fails (apply + rollback).
            runCommand: async (argv) => {
                if (argv.includes('start')) {
                    startCalls += 1
                    return { code: 1, stderr: 'Job for hapi-hub.service failed' }
                }
                return { code: 0, stderr: '' }
            },
            sleep: async () => {},
            nowMs: (() => { let t = 0; return () => { t += 20; return t } })(),
        })
        expect(result.status).toBe('failed')
        expect((result as { reason: string }).reason).toMatch(/human intervention/i)
        // Apply start + rollback start.
        expect(startCalls).toBeGreaterThanOrEqual(2)
        expect(readFileSync(bins.install, 'utf8')).toBe('OLD')
    })

    it('initial start failure that recovers after restore reports rolled-back', async () => {
        const bins = setupBins()
        let startN = 0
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
            dbPath: null,
            dataDir: null,
            fetchHealth: async () => true,
            runCommand: async (argv) => {
                if (argv.includes('start')) {
                    startN += 1
                    // First apply start fails; rollback start succeeds.
                    return startN === 1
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

    it('NEGATIVE: failed rollback stop refuses DB restore (no unlink while writer may live)', async () => {
        const bins = setupBins()
        const dbPath = join(root, 'hapi.db')
        writeFileSync(dbPath, 'LIVE')
        let restored = false
        let stopCount = 0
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
            dbPath,
            dataDir: root,
            takeDbSnapshot: () => ({ path: join(root, 'snap.db') }),
            restoreDbSnapshot: () => {
                restored = true
            },
            fetchHealth: async () => false,
            runCommand: async (argv) => {
                // First stop (pre-snapshot) succeeds; later rollback stop fails.
                if (argv.includes('stop')) {
                    stopCount += 1
                    return stopCount === 1
                        ? { code: 0, stderr: '' }
                        : { code: 1, stderr: 'stop timed out' }
                }
                return { code: 0, stderr: '' }
            },
            sleep: async () => {},
            nowMs: (() => { let t = 0; return () => { t += 20; return t } })(),
        })
        expect(result.status).toBe('failed')
        expect((result as { reason: string }).reason).toMatch(/refusing DB\/binary restore/i)
        expect(restored).toBe(false)
        expect(readFileSync(dbPath, 'utf8')).toBe('LIVE')
    })

    it('recovery start issues reset-failed before start (StartLimitBurst)', async () => {
        const bins = setupBins()
        const argvLog: string[][] = []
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
            dbPath: null,
            dataDir: null,
            fetchHealth: async () => false,
            runCommand: async (argv) => {
                argvLog.push(argv)
                return { code: 0, stderr: '' }
            },
            sleep: async () => {},
            nowMs: (() => { let t = 0; return () => { t += 20; return t } })(),
        })
        // Health never recovers → failed after rollback restore + recovery start.
        expect(['rolled-back', 'failed']).toContain(result.status)
        const recoveryResetIdx = argvLog.findIndex((a, i) =>
            a.includes('reset-failed')
            && argvLog.slice(i + 1).some((b) => b.includes('start')),
        )
        // There should be a reset-failed that precedes a later recovery start
        // (not only the initial pre-apply reset).
        const startIndexes = argvLog
            .map((a, i) => (a.includes('start') ? i : -1))
            .filter((i) => i >= 0)
        expect(startIndexes.length).toBeGreaterThanOrEqual(2)
        const lastStart = startIndexes[startIndexes.length - 1]!
        const resetBeforeLastStart = argvLog
            .slice(0, lastStart)
            .some((a) => a.includes('reset-failed'))
        expect(resetBeforeLastStart).toBe(true)
        expect(recoveryResetIdx).toBeGreaterThanOrEqual(0)
    })

    it('fail-closed: snapshot failure defers upgrade and restores previous binary', async () => {
        const bins = setupBins()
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
            dbPath: join(root, 'hapi.db'),
            dataDir: root,
            takeDbSnapshot: () => {
                throw new Error('ENOSPC simulated')
            },
            fetchHealth: async () => true,
            runCommand: async () => ({ code: 0, stderr: '' }),
            sleep: async () => {},
            nowMs: (() => { let t = 0; return () => { t += 20; return t } })(),
        })
        expect(result.status).toBe('failed')
        expect((result as { reason: string }).reason).toMatch(/deferred|snapshot failed/i)
        expect(readFileSync(bins.install, 'utf8')).toBe('OLD')
    })
})

describe('applyHubSelfUpgrade pre-migrate DB restore (#361 decisive)', () => {
    let root: string
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'hapi-361-apply-'))
    })
    afterEach(() => {
        rmSync(root, { recursive: true, force: true })
    })

    function setupBinsAndDb() {
        const install = join(root, 'bin', 'hapi')
        const staged = join(root, 'tip', 'hapi')
        const stageDir = join(root, 'cache')
        const dataDir = join(root, 'home')
        const dbPath = join(dataDir, 'hapi.db')
        mkdirSync(join(root, 'bin'), { recursive: true })
        mkdirSync(join(root, 'tip'), { recursive: true })
        mkdirSync(dataDir, { recursive: true })
        writeFileSync(install, 'OLD')
        writeFileSync(staged, 'NEW')
        chmodSync(staged, 0o755)

        const db = new Database(dbPath)
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('PRAGMA user_version = 36')
        db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, note TEXT)')
        db.exec("INSERT INTO sessions(id, note) VALUES ('s1', 'pre-migrate')")
        db.close()
        return { install, staged, stageDir, dataDir, dbPath }
    }

    it('unhealthy migrating apply restores DB openable at pre-migrate schema (old binary bytes)', async () => {
        const bins = setupBinsAndDb()
        let startCount = 0
        let migrated = false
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
            dbPath: bins.dbPath,
            dataDir: bins.dataDir,
            fetchHealth: async () => {
                // Simulate new hub migrating schema then failing /health.
                if (!migrated) {
                    migrated = true
                    const db = new Database(bins.dbPath)
                    db.exec('PRAGMA user_version = 37')
                    db.exec("INSERT INTO sessions(id, note) VALUES ('s2', 'post-migrate')")
                    db.close()
                }
                // Unhealthy while the first (new) start is live; healthy after rollback start.
                return startCount >= 2
            },
            runCommand: async (argv) => {
                if (argv.includes('start')) startCount += 1
                return { code: 0, stderr: '' }
            },
            sleep: async () => {},
            nowMs: (() => { let t = 0; return () => { t += 20; return t } })(),
        })
        expect(result.status).toBe('rolled-back')
        expect(readFileSync(bins.install, 'utf8')).toBe('OLD')
        if (result.status === 'rolled-back') {
            expect(result.dbSnapshotPath).toBeTruthy()
            expect(existsSync(result.dbSnapshotPath!)).toBe(true)
        }

        const restored = new Database(bins.dbPath)
        const version = (restored.query('PRAGMA user_version').get() as { user_version: number }).user_version
        const rows = restored.query('SELECT id, note FROM sessions ORDER BY id').all() as Array<{ id: string; note: string }>
        restored.close()
        expect(version).toBe(36)
        expect(rows).toEqual([{ id: 's1', note: 'pre-migrate' }])
    })

    it('NEGATIVE CONTROL: without DB restore the migrated schema remains (old binary would refuse)', async () => {
        const bins = setupBinsAndDb()
        let startCount = 0
        let migrated = false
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
            dbPath: bins.dbPath,
            dataDir: bins.dataDir,
            // Snapshot still taken (fail-closed path), but restore is a no-op → hole.
            restoreDbSnapshot: () => {
                /* deliberately skip — proves binary-only rollback is insufficient */
            },
            fetchHealth: async () => {
                if (!migrated) {
                    migrated = true
                    const db = new Database(bins.dbPath)
                    db.exec('PRAGMA user_version = 37')
                    db.exec("INSERT INTO sessions(id, note) VALUES ('s2', 'post-migrate')")
                    db.close()
                }
                return startCount >= 2
            },
            runCommand: async (argv) => {
                if (argv.includes('start')) startCount += 1
                return { code: 0, stderr: '' }
            },
            sleep: async () => {},
            nowMs: (() => { let t = 0; return () => { t += 20; return t } })(),
        })
        expect(result.status).toBe('rolled-back')
        expect(readFileSync(bins.install, 'utf8')).toBe('OLD')

        const left = new Database(bins.dbPath)
        const version = (left.query('PRAGMA user_version').get() as { user_version: number }).user_version
        const rows = left.query('SELECT id, note FROM sessions ORDER BY id').all() as Array<{ id: string; note: string }>
        left.close()
        // Binary restored, DB still at schema 37 — exactly the hole #361 closes.
        expect(version).toBe(37)
        expect(rows.map((r) => r.id)).toEqual(['s1', 's2'])
    })
})
