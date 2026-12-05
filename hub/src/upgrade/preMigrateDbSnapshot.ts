/**
 * Pre-migrate hub DB snapshot for Layer B rollback (heavygee/hapi#361).
 *
 * FORK-ONLY. Layer B's binary-only rollback cannot open a DB the new hub
 * already migrated. Snapshot immediately before the migrating apply and
 * restore the DB (with the previous binary) when post-apply /health fails.
 *
 * ## Why VACUUM INTO (not `cp hapi.db`)
 *
 * The hub runs `PRAGMA journal_mode = WAL`. Recent commits live in
 * `hapi.db-wal`; a lone main-file copy is stale or inconsistent and still
 * "looks fine" until restore day. `VACUUM INTO` takes a consistent
 * single-file snapshot of a live (or just-stopped) DB without needing the
 * `-wal`/`-shm` sidecars. See https://www.sqlite.org/lang_vacuum.html §2.1.
 *
 * ## Retention
 *
 * Keep `PRE_MIGRATE_SNAPSHOT_KEEP` (2) newest snapshots under
 * `{dataDir}/upgrade-snapshots/`. Drop-on-success alone is too thin: a
 * latent post-/health failure still needs a prior pre-migrate image, and a
 * hub DB here is non-trivial. Prune on every successful snapshot write.
 *
 * Soup sentinel for driver-manifest: `PRE_MIGRATE_DB_SNAPSHOT`.
 */

import { Database } from 'bun:sqlite'
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    statSync,
    statfsSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

/** Soup / manifest sentinel — Meta layers this tip by symbol. */
export const PRE_MIGRATE_DB_SNAPSHOT = 'PRE_MIGRATE_DB_SNAPSHOT' as const

/** Keep the two newest pre-migrate snapshots (current + one prior). */
export const PRE_MIGRATE_SNAPSHOT_KEEP = 2

const SNAPSHOT_DIR_NAME = 'upgrade-snapshots'
const SNAPSHOT_PREFIX = 'hapi.db.pre-migrate.'
const SNAPSHOT_SUFFIX = '.db'
const META_NAME = 'pre-migrate-latest.json'

export type PreMigrateSnapshotInfo = {
    path: string
    createdAtMs: number
    sizeBytes: number
    dbPath: string
}

export function resolveUpgradeSnapshotDir(dataDir: string): string {
    return join(dataDir, SNAPSHOT_DIR_NAME)
}

export function hubDbSidecarPaths(dbPath: string): string[] {
    return [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]
}

/** Bytes that must fit on disk for a VACUUM INTO of this DB (main + WAL + SHM). */
export function estimateDbFootprintBytes(dbPath: string): number {
    let total = 0
    for (const path of hubDbSidecarPaths(dbPath)) {
        if (!existsSync(path)) continue
        try {
            total += statSync(path).size
        } catch {
            /* ignore races */
        }
    }
    // VACUUM INTO needs roughly the live logical size; pad for page overhead.
    return Math.max(total, 4096)
}

export function freeBytesForPath(path: string): number {
    const st = statfsSync(path)
    // Prefer unprivileged available blocks (bavail).
    return Number(st.bavail) * Number(st.bsize)
}

/**
 * Fail closed before any binary swap / restart when the snapshot target
 * filesystem cannot hold a copy of the live DB footprint.
 */
export function assertFreeSpaceForSnapshot(options: {
    dbPath: string
    snapshotDir: string
    /** Test seam — inject tiny free space without filling the disk. */
    freeBytesOverride?: number
}): void {
    mkdirSync(options.snapshotDir, { recursive: true, mode: 0o700 })
    const need = estimateDbFootprintBytes(options.dbPath)
    const free = options.freeBytesOverride ?? freeBytesForPath(options.snapshotDir)
    if (free < need) {
        throw new Error(
            `pre-migrate snapshot refused: free space ${free} bytes < DB footprint ${need} bytes `
            + `(db=${options.dbPath}, dir=${options.snapshotDir})`,
        )
    }
}

function sqlLiteral(path: string): string {
    return `'${path.replaceAll("'", "''")}'`
}

function snapshotFilename(nowMs: number): string {
    const iso = new Date(nowMs).toISOString().replaceAll(':', '').replaceAll('.', '-')
    return `${SNAPSHOT_PREFIX}${iso}${SNAPSHOT_SUFFIX}`
}

/**
 * Consistent single-file snapshot via VACUUM INTO. Target must not exist.
 * Source may be live (WAL readers concurrent) or stopped.
 */
export function takePreMigrateDbSnapshot(options: {
    dbPath: string
    dataDir: string
    nowMs?: number
}): PreMigrateSnapshotInfo {
    if (!existsSync(options.dbPath)) {
        throw new Error(`pre-migrate snapshot: database missing: ${options.dbPath}`)
    }
    const snapshotDir = resolveUpgradeSnapshotDir(options.dataDir)
    assertFreeSpaceForSnapshot({ dbPath: options.dbPath, snapshotDir })
    mkdirSync(snapshotDir, { recursive: true, mode: 0o700 })

    const nowMs = options.nowMs ?? Date.now()
    const finalPath = join(snapshotDir, snapshotFilename(nowMs))
    const tmpPath = `${finalPath}.partial-${process.pid}`
    if (existsSync(tmpPath)) unlinkSync(tmpPath)
    if (existsSync(finalPath)) unlinkSync(finalPath)

    const db = new Database(options.dbPath, { readonly: true, create: false })
    try {
        db.exec(`VACUUM INTO ${sqlLiteral(tmpPath)}`)
    } finally {
        db.close()
    }

    // Integrity gate before promoting — a truncated partial is worse than none.
    const check = new Database(tmpPath, { readonly: true, create: false })
    try {
        const row = check.query('PRAGMA integrity_check').get() as { integrity_check?: string } | null
        const ok = row && Object.values(row)[0] === 'ok'
        if (!ok) {
            throw new Error(`pre-migrate snapshot integrity_check failed: ${JSON.stringify(row)}`)
        }
    } finally {
        check.close()
    }

    renameSync(tmpPath, finalPath)
    try {
        // Match store chmod for the live DB family.
        chmodSync(finalPath, 0o600)
    } catch {
        /* best-effort */
    }

    const info: PreMigrateSnapshotInfo = {
        path: finalPath,
        createdAtMs: nowMs,
        sizeBytes: statSync(finalPath).size,
        dbPath: options.dbPath,
    }
    writeSnapshotMeta(options.dataDir, info)
    prunePreMigrateSnapshots(options.dataDir)
    return info
}

/**
 * Replace the live DB (and WAL/SHM sidecars) with a VACUUM INTO snapshot.
 * Caller must stop the hub first so no writer holds the files.
 */
export function restorePreMigrateDbSnapshot(options: {
    dbPath: string
    snapshotPath: string
}): void {
    if (!existsSync(options.snapshotPath)) {
        throw new Error(`pre-migrate restore: snapshot missing: ${options.snapshotPath}`)
    }
    const dir = dirname(options.dbPath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })

    for (const path of hubDbSidecarPaths(options.dbPath)) {
        if (existsSync(path)) {
            try {
                unlinkSync(path)
            } catch (err) {
                throw new Error(
                    `pre-migrate restore: could not remove ${path}: `
                    + `${err instanceof Error ? err.message : String(err)}`,
                )
            }
        }
    }

    const tmp = `${options.dbPath}.restore-${process.pid}`
    if (existsSync(tmp)) unlinkSync(tmp)
    copyFileSync(options.snapshotPath, tmp)
    renameSync(tmp, options.dbPath)
    try {
        chmodSync(options.dbPath, 0o600)
    } catch {
        /* best-effort */
    }
}

export function listPreMigrateSnapshots(dataDir: string): PreMigrateSnapshotInfo[] {
    const dir = resolveUpgradeSnapshotDir(dataDir)
    if (!existsSync(dir)) return []
    const names = readdirSync(dir)
        .filter((n) => n.startsWith(SNAPSHOT_PREFIX) && n.endsWith(SNAPSHOT_SUFFIX) && !n.includes('.partial-'))
        .sort()
        .reverse()
    const out: PreMigrateSnapshotInfo[] = []
    for (const name of names) {
        const path = join(dir, name)
        try {
            const st = statSync(path)
            out.push({
                path,
                createdAtMs: st.mtimeMs,
                sizeBytes: st.size,
                dbPath: '',
            })
        } catch {
            /* skip */
        }
    }
    return out
}

export function getLatestPreMigrateSnapshot(dataDir: string): PreMigrateSnapshotInfo | null {
    const meta = readSnapshotMeta(dataDir)
    if (meta && existsSync(meta.path)) return meta
    const listed = listPreMigrateSnapshots(dataDir)
    return listed[0] ?? null
}

export function prunePreMigrateSnapshots(
    dataDir: string,
    keepN: number = PRE_MIGRATE_SNAPSHOT_KEEP,
): void {
    const listed = listPreMigrateSnapshots(dataDir)
    for (const extra of listed.slice(Math.max(0, keepN))) {
        try {
            rmSync(extra.path, { force: true })
        } catch {
            /* ignore */
        }
    }
}

function writeSnapshotMeta(dataDir: string, info: PreMigrateSnapshotInfo): void {
    const dir = resolveUpgradeSnapshotDir(dataDir)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, META_NAME), `${JSON.stringify(info, null, 2)}\n`, 'utf8')
}

function readSnapshotMeta(dataDir: string): PreMigrateSnapshotInfo | null {
    const path = join(resolveUpgradeSnapshotDir(dataDir), META_NAME)
    if (!existsSync(path)) return null
    try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as PreMigrateSnapshotInfo
        if (!raw?.path || typeof raw.createdAtMs !== 'number') return null
        return raw
    } catch {
        return null
    }
}

/** Observable shape for GET /api/upgrade/currency (and structured logs). */
export function buildPreMigrateSnapshotView(
    dataDir: string | null | undefined,
    nowMs = Date.now(),
): {
    present: boolean
    path: string | null
    createdAt: string | null
    ageMs: number | null
    sizeBytes: number | null
} {
    if (!dataDir) {
        return { present: false, path: null, createdAt: null, ageMs: null, sizeBytes: null }
    }
    const latest = getLatestPreMigrateSnapshot(dataDir)
    if (!latest) {
        return { present: false, path: null, createdAt: null, ageMs: null, sizeBytes: null }
    }
    return {
        present: true,
        path: latest.path,
        createdAt: new Date(latest.createdAtMs).toISOString(),
        ageMs: Math.max(0, nowMs - latest.createdAtMs),
        sizeBytes: latest.sizeBytes,
    }
}
