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
 * ## Ownership (fleet-binary / root finalize)
 *
 * Finalize may run as root while the hub unit is `User=hapi`. Snapshot dir
 * and restored DB must retain the service account's UID/GID or the recovered
 * hub cannot open the DB and `/api/upgrade/currency` cannot read metadata.
 *
 * Soup sentinel for driver-manifest: `PRE_MIGRATE_DB_SNAPSHOT`.
 */

import { Database } from 'bun:sqlite'
import {
    chmodSync,
    chownSync,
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

export type FileOwnership = { uid: number; gid: number }

export function resolveUpgradeSnapshotDir(dataDir: string): string {
    return join(dataDir, SNAPSHOT_DIR_NAME)
}

export function hubDbSidecarPaths(dbPath: string): string[] {
    return [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]
}

/**
 * Remove a failed VACUUM INTO target and its journal sidecars.
 * Retention ignores `*.partial-*`, so without this cleanup retries can fill the disk.
 */
export function removePartialSnapshotArtifacts(partialPath: string): void {
    for (const path of hubDbSidecarPaths(partialPath)) {
        try {
            if (existsSync(path)) unlinkSync(path)
        } catch {
            /* best-effort */
        }
    }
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

/**
 * Peak *extra* free space required on the snapshot/DB filesystem before we
 * start a migrating apply (#362 Codex):
 *   1× for VACUUM INTO (snapshot beside the live DB)
 *   1× for restorePreMigrateDbSnapshot's staged copy while live + snapshot
 *      are both retained (ENOSPC mid-restore leaves the hub stopped on a
 *      migrated DB — the hole this budget closes)
 * Non-reflinking FS: live + snap + staged ≈ 3× footprint; free must cover
 * the two new files.
 */
export function estimatePreMigratePeakExtraBytes(dbPath: string): number {
    return estimateDbFootprintBytes(dbPath) * 2
}

export function freeBytesForPath(path: string): number {
    const st = statfsSync(path)
    // Prefer unprivileged available blocks (bavail).
    return Number(st.bavail) * Number(st.bsize)
}

/** True when both paths resolve on the same device (shared free-space pool). */
export function sameFilesystem(a: string, b: string): boolean {
    try {
        return statSync(a).dev === statSync(b).dev
    } catch {
        return false
    }
}

export function readFileOwnership(path: string): FileOwnership | null {
    try {
        const st = statSync(path)
        return { uid: st.uid, gid: st.gid }
    } catch {
        return null
    }
}

/**
 * Best-effort ownership restore. No-op when not root / unsupported; never throws
 * for EPERM (pet installs run as the hub user already).
 */
export function applyOwnership(path: string, owner: FileOwnership | null | undefined): void {
    if (!owner) return
    try {
        chownSync(path, owner.uid, owner.gid)
    } catch {
        /* best-effort — non-root finalize cannot chown */
    }
}

function ensureSnapshotDir(dataDir: string, owner: FileOwnership | null): string {
    const snapshotDir = resolveUpgradeSnapshotDir(dataDir)
    mkdirSync(snapshotDir, { recursive: true, mode: 0o700 })
    applyOwnership(snapshotDir, owner)
    try {
        chmodSync(snapshotDir, 0o700)
    } catch {
        /* best-effort */
    }
    return snapshotDir
}

/**
 * Fail closed before any binary swap / restart when either filesystem cannot
 * hold its share of the snapshot+restore peak (#362):
 * - Same FS as the live DB: need 2× footprint (VACUUM INTO + staged restore).
 * - Different FS (DB on a mount, snapshots under HAPI_HOME): need 1× on the
 *   snapshot FS and 1× on the DB FS independently — checking only the
 *   snapshot dir would approve an upgrade that ENOSPC's mid-restore.
 */
export function assertFreeSpaceForSnapshot(options: {
    dbPath: string
    snapshotDir: string
    /** Test seam — inject free space for the snapshot filesystem. */
    freeBytesOverride?: number
    /** Test seam — inject free space for the DB/restore filesystem. */
    freeBytesDbOverride?: number
    /** Test seam — force same/different filesystem classification. */
    sameFilesystemOverride?: boolean
}): void {
    mkdirSync(options.snapshotDir, { recursive: true, mode: 0o700 })
    const dbDir = dirname(options.dbPath)
    mkdirSync(dbDir, { recursive: true, mode: 0o700 })
    const footprint = estimateDbFootprintBytes(options.dbPath)
    const snapFree = options.freeBytesOverride ?? freeBytesForPath(options.snapshotDir)
    const dbFree = options.freeBytesDbOverride
        ?? options.freeBytesOverride
        ?? freeBytesForPath(dbDir)
    const shared = options.sameFilesystemOverride
        ?? sameFilesystem(options.snapshotDir, dbDir)

    if (shared) {
        const need = estimatePreMigratePeakExtraBytes(options.dbPath)
        if (snapFree < need) {
            throw new Error(
                `pre-migrate snapshot refused: free space ${snapFree} bytes < snapshot+restore peak `
                + `${need} bytes (2× footprint ${footprint}) `
                + `(db=${options.dbPath}, dir=${options.snapshotDir})`,
            )
        }
        return
    }

    if (snapFree < footprint) {
        throw new Error(
            `pre-migrate snapshot refused: snapshot FS free ${snapFree} bytes < footprint `
            + `${footprint} bytes (db=${options.dbPath}, snapDir=${options.snapshotDir})`,
        )
    }
    if (dbFree < footprint) {
        throw new Error(
            `pre-migrate snapshot refused: DB FS free ${dbFree} bytes < restore footprint `
            + `${footprint} bytes (db=${options.dbPath})`,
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
    /**
     * Test seam: invoke after paths are prepared, immediately before VACUUM INTO
     * (e.g. chmod the snapshot dir read-only to force a mid-write failure).
     */
    beforeVacuumInto?: (ctx: { tmpPath: string; snapshotDir: string }) => void
}): PreMigrateSnapshotInfo {
    if (!existsSync(options.dbPath)) {
        throw new Error(`pre-migrate snapshot: database missing: ${options.dbPath}`)
    }
    // Match the live DB's owner so root finalize leaves files the hub user can read.
    const owner = readFileOwnership(options.dbPath)
        ?? readFileOwnership(options.dataDir)
    const snapshotDir = ensureSnapshotDir(options.dataDir, owner)
    assertFreeSpaceForSnapshot({ dbPath: options.dbPath, snapshotDir })

    const nowMs = options.nowMs ?? Date.now()
    const finalPath = join(snapshotDir, snapshotFilename(nowMs))
    const tmpPath = `${finalPath}.partial-${process.pid}`

    try {
        // Clear any leftover partial (file or accidental directory) before VACUUM.
        rmSync(tmpPath, { recursive: true, force: true })
        if (existsSync(finalPath)) unlinkSync(finalPath)

        options.beforeVacuumInto?.({ tmpPath, snapshotDir })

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

        try {
            chmodSync(tmpPath, 0o600)
        } catch {
            /* best-effort */
        }
        applyOwnership(tmpPath, owner)
        renameSync(tmpPath, finalPath)
    } catch (err) {
        removePartialSnapshotArtifacts(tmpPath)
        // Also drop a directory-shaped obstacle left from a previous crash.
        try { rmSync(tmpPath, { recursive: true, force: true }) } catch { /* ignore */ }
        throw err
    }

    const info: PreMigrateSnapshotInfo = {
        path: finalPath,
        createdAtMs: nowMs,
        sizeBytes: statSync(finalPath).size,
        dbPath: options.dbPath,
    }
    writeSnapshotMeta(options.dataDir, info, owner)
    prunePreMigrateSnapshots(options.dataDir)
    return info
}

export type RestorePreMigrateDbSnapshotOptions = {
    dbPath: string
    snapshotPath: string
    /** Test seam — default copyFileSync. */
    copyFile?: typeof copyFileSync
}

/**
 * Replace the live DB (and WAL/SHM sidecars) with a VACUUM INTO snapshot.
 * Caller must stop the hub first so no writer holds the files.
 *
 * Stages the full copy BEFORE deleting any live files so ENOSPC mid-copy
 * cannot leave the configured path empty (Store would create:true a fresh DB).
 */
export function restorePreMigrateDbSnapshot(options: RestorePreMigrateDbSnapshotOptions): void {
    if (!existsSync(options.snapshotPath)) {
        throw new Error(`pre-migrate restore: snapshot missing: ${options.snapshotPath}`)
    }
    const dir = dirname(options.dbPath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })

    // Capture ownership from the live main (or its parent) before we replace it.
    const owner = readFileOwnership(options.dbPath)
        ?? readFileOwnership(dir)
        ?? readFileOwnership(options.snapshotPath)

    const copyFile = options.copyFile ?? copyFileSync
    const tmp = `${options.dbPath}.restore-${process.pid}`
    if (existsSync(tmp)) unlinkSync(tmp)

    // Stage complete replacement first — live files untouched until this succeeds.
    try {
        copyFile(options.snapshotPath, tmp)
    } catch (err) {
        try { unlinkSync(tmp) } catch { /* ignore */ }
        throw new Error(
            `pre-migrate restore: staged copy failed (live DB untouched): `
            + `${err instanceof Error ? err.message : String(err)}`,
        )
    }
    try {
        chmodSync(tmp, 0o600)
    } catch {
        /* best-effort */
    }
    applyOwnership(tmp, owner)

    // Sidecars must go — a restored main + stale WAL is worse than no WAL.
    for (const path of [`${options.dbPath}-wal`, `${options.dbPath}-shm`]) {
        if (existsSync(path)) {
            try {
                unlinkSync(path)
            } catch (err) {
                try { unlinkSync(tmp) } catch { /* ignore */ }
                throw new Error(
                    `pre-migrate restore: could not remove ${path}: `
                    + `${err instanceof Error ? err.message : String(err)}`,
                )
            }
        }
    }

    // Atomic replace of the main file (rename over existing is OK on same FS).
    renameSync(tmp, options.dbPath)
    applyOwnership(options.dbPath, owner)
    try {
        chmodSync(options.dbPath, 0o600)
    } catch {
        /* best-effort */
    }
}

export function listPreMigrateSnapshots(dataDir: string): PreMigrateSnapshotInfo[] {
    const dir = resolveUpgradeSnapshotDir(dataDir)
    if (!existsSync(dir)) return []
    let names: string[]
    try {
        names = readdirSync(dir)
            .filter((n) => n.startsWith(SNAPSHOT_PREFIX) && n.endsWith(SNAPSHOT_SUFFIX) && !n.includes('.partial-'))
            .sort()
            .reverse()
    } catch {
        // EACCES from root-owned 0700 dir must not 500 the currency endpoint.
        return []
    }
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

function writeSnapshotMeta(
    dataDir: string,
    info: PreMigrateSnapshotInfo,
    owner: FileOwnership | null,
): void {
    const dir = ensureSnapshotDir(dataDir, owner)
    const metaPath = join(dir, META_NAME)
    writeFileSync(metaPath, `${JSON.stringify(info, null, 2)}\n`, 'utf8')
    try {
        chmodSync(metaPath, 0o600)
    } catch {
        /* best-effort */
    }
    applyOwnership(metaPath, owner)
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
    try {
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
    } catch {
        // Permission / IO errors must not 500 currency.
        return { present: false, path: null, createdAt: null, ageMs: null, sizeBytes: null }
    }
}
