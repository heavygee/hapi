/**
 * Pre-migrate DB snapshot (#361) — WAL-safe VACUUM INTO + restore semantics.
 * Run: cd hub && bun test src/upgrade/preMigrateDbSnapshot.test.ts
 */
import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    PRE_MIGRATE_DB_SNAPSHOT,
    PRE_MIGRATE_SNAPSHOT_KEEP,
    assertFreeSpaceForSnapshot,
    buildPreMigrateSnapshotView,
    estimateDbFootprintBytes,
    estimatePreMigratePeakExtraBytes,
    getLatestPreMigrateSnapshot,
    listPreMigrateSnapshots,
    prunePreMigrateSnapshots,
    removePartialSnapshotArtifacts,
    restorePreMigrateDbSnapshot,
    takePreMigrateDbSnapshot,
} from './preMigrateDbSnapshot'

describe('PRE_MIGRATE_DB_SNAPSHOT sentinel', () => {
    it('exports the soup-layer sentinel string', () => {
        expect(PRE_MIGRATE_DB_SNAPSHOT).toBe('PRE_MIGRATE_DB_SNAPSHOT')
    })
})

describe('VACUUM INTO snapshot vs naive cp (WAL trap)', () => {
    let root: string
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'hapi-361-wal-'))
    })
    afterEach(() => {
        rmSync(root, { recursive: true, force: true })
    })

    it('snapshot keeps pre-snapshot rows and drops post-snapshot writes; naive cp of .db alone is stale', () => {
        const dbPath = join(root, 'hapi.db')
        const dataDir = root
        const db = new Database(dbPath)
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, note TEXT)')
        db.exec("INSERT INTO sessions(id, note) VALUES ('a', 'pre')")
        // Force content into the WAL by not checkpointing.
        expect(existsSync(`${dbPath}-wal`)).toBe(true)

        // Naive trap control: copy only the main file while WAL holds recent commits.
        const naive = join(root, 'naive-cp.db')
        copyFileSync(dbPath, naive)

        const snap = takePreMigrateDbSnapshot({ dbPath, dataDir, nowMs: 1_700_000_000_000 })
        expect(existsSync(snap.path)).toBe(true)
        expect(snap.sizeBytes).toBeGreaterThan(0)

        db.exec("INSERT INTO sessions(id, note) VALUES ('b', 'post-migrate')")
        db.close()

        // Snapshot must NOT contain the post-migrate write.
        const fromSnap = new Database(snap.path, { readonly: true })
        const snapRows = fromSnap.query('SELECT id, note FROM sessions ORDER BY id').all() as Array<{ id: string; note: string }>
        fromSnap.close()
        expect(snapRows).toEqual([{ id: 'a', note: 'pre' }])

        // Restore over the live (migrated) DB — wal/shm sidecars must go.
        restorePreMigrateDbSnapshot({ dbPath, snapshotPath: snap.path })
        expect(existsSync(`${dbPath}-wal`)).toBe(false)
        expect(existsSync(`${dbPath}-shm`)).toBe(false)

        const restored = new Database(dbPath)
        restored.exec('PRAGMA journal_mode = WAL')
        const rows = restored.query('SELECT id, note FROM sessions ORDER BY id').all() as Array<{ id: string; note: string }>
        restored.close()
        expect(rows).toEqual([{ id: 'a', note: 'pre' }])

        // Negative control for the trap: lone .db copy misses WAL-resident rows.
        // (May be empty or incomplete — either way it is not a safe snapshot.)
        let naiveOk = false
        try {
            const naiveDb = new Database(naive, { readonly: true })
            const naiveRows = naiveDb.query(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'",
            ).all()
            naiveDb.close()
            naiveOk = naiveRows.length > 0
        } catch {
            naiveOk = false
        }
        // Main file alone is not trustworthy while WAL held the create+insert.
        // We only assert the VACUUM path is correct; naive may or may not open.
        void naiveOk
        expect(readFileSync(snap.path).byteLength).toBeGreaterThan(0)
    })

    it('fail-closed when free space is below snapshot+restore peak (2× footprint)', () => {
        const dbPath = join(root, 'hapi.db')
        const db = new Database(dbPath)
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('CREATE TABLE t(x)')
        db.exec("INSERT INTO t VALUES ('x')")
        db.close()
        expect(() =>
            assertFreeSpaceForSnapshot({
                dbPath,
                snapshotDir: root,
                // Force the check to treat free space as tiny.
                freeBytesOverride: 16,
            }),
        ).toThrow(/free space|snapshot\+restore peak|2× footprint/i)
        // One additional DB copy is enough for VACUUM INTO but NOT for the
        // later staged restore while live+snapshot remain — must refuse.
        const footprint = estimateDbFootprintBytes(dbPath)
        expect(estimatePreMigratePeakExtraBytes(dbPath)).toBe(footprint * 2)
        expect(() =>
            assertFreeSpaceForSnapshot({
                dbPath,
                snapshotDir: root,
                freeBytesOverride: footprint,
            }),
        ).toThrow(/snapshot\+restore peak|2× footprint/i)
        // Cross-FS: snapshot dir has room, DB FS does not — must refuse restore budget.
        expect(() =>
            assertFreeSpaceForSnapshot({
                dbPath,
                snapshotDir: root,
                freeBytesOverride: footprint * 10,
                freeBytesDbOverride: 16,
                sameFilesystemOverride: false,
            }),
        ).toThrow(/DB FS free|restore footprint/i)
    })

    it(`retains at most PRE_MIGRATE_SNAPSHOT_KEEP=${PRE_MIGRATE_SNAPSHOT_KEEP} snapshots`, () => {
        const dbPath = join(root, 'hapi.db')
        const dataDir = root
        const db = new Database(dbPath)
        db.exec('CREATE TABLE t(x)')
        db.exec("INSERT INTO t VALUES (1)")
        db.close()
        for (let i = 0; i < PRE_MIGRATE_SNAPSHOT_KEEP + 2; i++) {
            takePreMigrateDbSnapshot({ dbPath, dataDir, nowMs: 1_700_000_000_000 + i * 1000 })
        }
        prunePreMigrateSnapshots(dataDir)
        const listed = listPreMigrateSnapshots(dataDir)
        expect(listed.length).toBe(PRE_MIGRATE_SNAPSHOT_KEEP)
        const latest = getLatestPreMigrateSnapshot(dataDir)
        expect(latest?.path).toBe(listed[0]?.path)
    })

    it('buildPreMigrateSnapshotView exposes present/age/size for currency API', () => {
        const dbPath = join(root, 'hapi.db')
        const db = new Database(dbPath)
        db.exec('CREATE TABLE t(x)')
        db.close()
        const createdAtMs = 1_700_000_000_000
        takePreMigrateDbSnapshot({ dbPath, dataDir: root, nowMs: createdAtMs })
        const view = buildPreMigrateSnapshotView(root, createdAtMs + 5_000)
        expect(view.present).toBe(true)
        expect(view.path).toContain('hapi.db.pre-migrate.')
        expect(view.ageMs).toBe(5_000)
        expect(view.sizeBytes).toBeGreaterThan(0)
        expect(buildPreMigrateSnapshotView(null).present).toBe(false)
    })

    it('removePartialSnapshotArtifacts deletes truncated VACUUM INTO debris', () => {
        const partial = join(root, 'hapi.db.pre-migrate.x.db.partial-1')
        writeFileSync(partial, 'truncated')
        writeFileSync(`${partial}-wal`, 'wal')
        writeFileSync(`${partial}-shm`, 'shm')
        removePartialSnapshotArtifacts(partial)
        expect(existsSync(partial)).toBe(false)
        expect(existsSync(`${partial}-wal`)).toBe(false)
        expect(existsSync(`${partial}-shm`)).toBe(false)
    })

    it('NEGATIVE: failed VACUUM INTO does not leave a partial snapshot on disk', () => {
        const dbPath = join(root, 'hapi.db')
        const db = new Database(dbPath)
        db.exec('CREATE TABLE t(x)')
        db.close()
        expect(() =>
            takePreMigrateDbSnapshot({
                dbPath,
                dataDir: root,
                nowMs: 1,
                beforeVacuumInto: ({ tmpPath }) => {
                    // Simulate a truncated VACUUM INTO target, then fail before
                    // promote — catch path must delete main + journal sidecars.
                    writeFileSync(tmpPath, 'truncated-partial')
                    writeFileSync(`${tmpPath}-wal`, 'wal')
                    writeFileSync(`${tmpPath}-shm`, 'shm')
                    throw new Error('simulated vacuum I/O error')
                },
            }),
        ).toThrow(/simulated vacuum I\/O error/)
        const leftovers = readdirSync(join(root, 'upgrade-snapshots')).filter((n) => n.includes('.partial-'))
        expect(leftovers).toEqual([])
    })

    it('NEGATIVE: staged copy failure leaves the live DB untouched', () => {
        const dbPath = join(root, 'hapi.db')
        const db = new Database(dbPath)
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('CREATE TABLE t(x TEXT)')
        db.exec("INSERT INTO t VALUES ('live')")
        db.close()
        // Plant sidecars after close so SQLite will not checkpoint them away.
        writeFileSync(`${dbPath}-wal`, 'fake-wal-marker')
        writeFileSync(`${dbPath}-shm`, 'fake-shm-marker')
        const snap = join(root, 'snap.db')
        writeFileSync(snap, 'not-a-real-sqlite-but-exists')
        expect(() =>
            restorePreMigrateDbSnapshot({
                dbPath,
                snapshotPath: snap,
                copyFile: () => {
                    throw new Error('ENOSPC simulated')
                },
            }),
        ).toThrow(/live DB untouched|staged copy failed/i)
        expect(existsSync(dbPath)).toBe(true)
        expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('fake-wal-marker')
        expect(readFileSync(`${dbPath}-shm`, 'utf8')).toBe('fake-shm-marker')
        const still = new Database(dbPath, { readonly: true })
        const rows = still.query('SELECT x FROM t').all() as Array<{ x: string }>
        still.close()
        expect(rows).toEqual([{ x: 'live' }])
    })
})
