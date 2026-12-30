/**
 * Layer A: hub-native upstream fleet-seal discover + materialize.
 *
 * **FORK-ONLY (`heavygee/hapi` soup).** Not for `tiann/hapi`. @tiann rejected
 * this class of hub-artifact / auto-upgrade machinery upstream (PR #1108,
 * 2026-08-02) — chicken-egg skew, capability-gap reinstall loops, maintenance
 * burden. Closed door; do not structure this as upstream-PR-bound.
 *
 * Canon: docs/plans/2026-10-13-fleet-seal-contract.md
 *
 * Config: HAPI_UPSTREAM_SEAL_URL (manifest) and/or HAPI_UPSTREAM_SEAL_TAG
 * (GH named seal → …/releases/download/<tag>/manifest.json).
 * Digest-only newness → local soup-artifacts materialize → existing offer/#251.
 *
 * Materialize ("apply" on this path) is gated by hub fleetUpgradePolicy
 * (heavygee/hapi#358). Precedence — deliberate, do not flip casually:
 *   1. HAPI_UPSTREAM_SEAL_APPLY=0|false|off|no → never materialize (ops kill-switch)
 *   2. else hub policy `auto` → materialize
 *   3. else `alert`/`silent` → do not materialize; `alert` fires the pluggable
 *      external notify hook (see fleetUpgradeNotify.ts)
 * Pre-#358 default was APPLY unset → materialize always. That ignored Settings.
 *
 * Not Layer B. Not a companion process. Foundry (oos) leaves URL unset.
 */

import { createHash } from 'node:crypto'
import type { FleetUpgradePolicy } from '@hapi/protocol/upgradeChannel'
import { emitFleetUpgradeAlert } from './fleetUpgradeNotify'
import {
    chmodSync,
    createReadStream,
    createWriteStream,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
    isArtifactOfferRetained,
    RETAINED_ARTIFACT_GENERATIONS,
    type ArtifactMeta,
} from './cliArtifact'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
    defaultSoupArtifactsRoot,
    findSoupBinary,
    readSealedFleetSoupTip,
    type SoupBinaryEntry,
    type SoupManifest,
} from './soupArtifact'

const SUPPORTED_SCHEMA = 1
const DEFAULT_GH_REPO = 'heavygee/hapi'

export type UpstreamSealConfig = {
    manifestUrl: string
    pollIntervalMs: number
    artifactsRoot: string
    platform: string
    arch: string
    publicUrl: string | null
    /**
     * When false, digest-new does not materialize.
     * See {@link resolveUpstreamSealApplyDecision} for env vs policy precedence.
     */
    apply: boolean
    /** Hub-default fleet policy used for the apply decision (seal is hub-scoped). */
    policy: FleetUpgradePolicy
    /** Human-readable why apply is true/false (logs / tick reason). */
    applyReason: string
    /** Hub data dir that holds upgrade-artifacts mirrors; omit to skip mirror GC. */
    dataDir?: string
}

export type UpstreamSealApplyDecision = {
    apply: boolean
    reason: string
    policy: FleetUpgradePolicy
}

/**
 * Decide whether Layer A may materialize a digest-new tip.
 *
 * Env kill-switch wins over policy so operators can freeze materialize without
 * flipping Settings. Unset env no longer means "always apply" — policy decides.
 */
export function resolveUpstreamSealApplyDecision(options: {
    env?: NodeJS.ProcessEnv
    policy: FleetUpgradePolicy
}): UpstreamSealApplyDecision {
    const env = options.env ?? process.env
    const policy = options.policy
    const applyRaw = env.HAPI_UPSTREAM_SEAL_APPLY?.trim().toLowerCase()
    if (
        applyRaw === '0'
        || applyRaw === 'false'
        || applyRaw === 'off'
        || applyRaw === 'no'
    ) {
        return {
            apply: false,
            reason: 'apply disabled via HAPI_UPSTREAM_SEAL_APPLY=0',
            policy,
        }
    }
    if (policy === 'auto') {
        return {
            apply: true,
            reason: 'fleetUpgradePolicy=auto',
            policy,
        }
    }
    return {
        apply: false,
        reason: `fleetUpgradePolicy=${policy} (materialize only when auto)`,
        policy,
    }
}

export type UpstreamSealCheckResult = {
    action: 'hold' | 'current' | 'new' | 'error'
    reason: string
    tag?: string
    remoteSha256?: string
    materialized?: boolean
}

export type UpstreamSealSubscriber = {
    stop: () => void
}

/** Map on-disk binaries[].path → GitHub release asset name. */
export function ghAssetNameForBinaryPath(path: string): string {
    const p = path.replace(/^\.\//, '')
    if (p === 'linux-x64-baseline/hapi') return 'hapi-linux-x64-baseline'
    if (p === 'linux-arm64/hapi') return 'hapi-linux-arm64'
    if (p === 'darwin-arm64/hapi') return 'hapi-darwin-arm64'
    if (p === 'darwin-x64/hapi') return 'hapi-darwin-x64'
    if (p === 'windows-x64/hapi.exe') return 'hapi-windows-x64.exe'
    return `hapi-${p.split('/')[0]}`
}

export function resolveUpstreamSealPollMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.HAPI_UPSTREAM_SEAL_POLL_MS?.trim()
    if (!raw) return 60_000
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 5_000) return 60_000
    return Math.floor(n)
}

/**
 * Resolve Layer A config. Returns null when unset (foundry / hubs that are SoT only).
 * Prefer explicit HAPI_UPSTREAM_SEAL_URL; else named GH tag via HAPI_UPSTREAM_SEAL_TAG.
 */
export function resolveUpstreamSealConfig(
    env: NodeJS.ProcessEnv = process.env,
    options: {
        execPath?: string
        /** Hub-default policy; required for apply decision (#358). */
        policy?: FleetUpgradePolicy
        dataDir?: string
    } = {},
): UpstreamSealConfig | null {
    const explicit = env.HAPI_UPSTREAM_SEAL_URL?.trim()
    const tag = env.HAPI_UPSTREAM_SEAL_TAG?.trim()
    const repo = env.HAPI_UPSTREAM_SEAL_REPO?.trim() || DEFAULT_GH_REPO

    let manifestUrl: string | null = null
    if (explicit) {
        manifestUrl = explicit
    } else if (tag) {
        if (!tag.startsWith('hapi-soup-v')) {
            console.warn('[upstream-seal] HAPI_UPSTREAM_SEAL_TAG must be hapi-soup-v*; ignoring')
            return null
        }
        manifestUrl =
            `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/manifest.json`
    }
    if (!manifestUrl) {
        return null
    }

    const policy = options.policy ?? 'auto'
    const applyDecision = resolveUpstreamSealApplyDecision({ env, policy })

    const artifactsRoot = defaultSoupArtifactsRoot()
    const publicUrl = env.HAPI_PUBLIC_URL?.trim() || null

    try {
        assertUpstreamSealUrlSafe(manifestUrl, { artifactsRoot, publicUrl })
    } catch (err) {
        console.warn(
            `[upstream-seal] disabled: ${err instanceof Error ? err.message : String(err)}`,
        )
        return null
    }

    return {
        manifestUrl,
        pollIntervalMs: resolveUpstreamSealPollMs(env),
        artifactsRoot,
        platform: process.platform,
        arch: process.arch,
        publicUrl,
        apply: applyDecision.apply,
        policy: applyDecision.policy,
        applyReason: applyDecision.reason,
        dataDir: options.dataDir,
    }
}

/**
 * Refuse ouroboros: upstream URL must not be this hub's own artifacts tree.
 */
export function assertUpstreamSealUrlSafe(
    url: string,
    options: { artifactsRoot: string; publicUrl?: string | null },
): void {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        throw new Error(`HAPI_UPSTREAM_SEAL_URL is not a valid URL: ${url}`)
    }

    if (parsed.protocol === 'file:') {
        const path = decodeURIComponent(parsed.pathname)
        const root = options.artifactsRoot.replace(/\/+$/, '')
        if (path === root || path.startsWith(`${root}/`)) {
            throw new Error(
                'HAPI_UPSTREAM_SEAL_URL must not point at this hub\'s own soup-artifacts (ouroboros)',
            )
        }
        return
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`HAPI_UPSTREAM_SEAL_URL unsupported protocol: ${parsed.protocol}`)
    }

    const publicUrl = options.publicUrl?.trim()
    if (publicUrl) {
        try {
            const pub = new URL(publicUrl)
            if (
                parsed.hostname === pub.hostname
                && parsed.port === pub.port
                && /soup-artifacts|fleet-latest/i.test(parsed.pathname)
            ) {
                throw new Error(
                    'HAPI_UPSTREAM_SEAL_URL must not point at this hub\'s own public URL soup tree (ouroboros)',
                )
            }
        } catch (err) {
            if (err instanceof Error && /ouroboros/.test(err.message)) {
                throw err
            }
        }
    }
}

export function assertManifestSchema(manifest: unknown): SoupManifest {
    if (!manifest || typeof manifest !== 'object') {
        throw new Error('upstream seal manifest missing or not an object')
    }
    const m = manifest as Record<string, unknown>
    if (typeof m.schema !== 'number' || m.schema !== SUPPORTED_SCHEMA) {
        throw new Error(`unsupported upstream seal manifest.schema (want ${SUPPORTED_SCHEMA})`)
    }
    if (typeof m.tag !== 'string' || !m.tag.startsWith('hapi-soup-v')) {
        throw new Error('upstream seal manifest.tag missing or not hapi-soup-v*')
    }
    if (!Array.isArray(m.binaries) || m.binaries.length === 0) {
        throw new Error('upstream seal manifest.binaries empty')
    }
    return m as unknown as SoupManifest
}

export async function sha256File(path: string): Promise<string> {
    const hash = createHash('sha256')
    await pipeline(createReadStream(path), hash)
    return hash.digest('hex')
}

export function pickPlatformBinary(
    manifest: SoupManifest,
    platform: string,
    arch: string,
): SoupBinaryEntry | null {
    const soupPlatform = platform === 'win32' ? 'windows' : platform
    const matches = manifest.binaries.filter((b) => b.platform === soupPlatform && b.arch === arch)
    if (matches.length === 0) return null
    return matches.find((b) => (b.variant ?? '') === 'baseline')
        ?? matches.find((b) => !(b.variant && b.variant.length > 0))
        ?? matches[0]!
}

export function resolveBinaryDownloadUrl(manifestUrl: string, entry: SoupBinaryEntry): string {
    const base = new URL(manifestUrl)
    if (base.hostname === 'github.com' && /\/releases\/download\//.test(base.pathname)) {
        const asset = ghAssetNameForBinaryPath(entry.path)
        const parts = base.pathname.split('/')
        parts[parts.length - 1] = asset
        base.pathname = parts.join('/')
        return base.toString()
    }
    const dir = dirname(base.pathname)
    const rel = entry.path.replace(/^\.\//, '')
    base.pathname = `${dir}/${rel}`.replace(/\/{2,}/g, '/')
    return base.toString()
}

export function decideUpstreamSealNewness(options: {
    manifest: SoupManifest
    platform: string
    arch: string
    onDiskSha256: string | null
}): UpstreamSealCheckResult & { binary?: SoupBinaryEntry } {
    let manifest: SoupManifest
    try {
        manifest = assertManifestSchema(options.manifest)
    } catch (err) {
        return { action: 'error', reason: err instanceof Error ? err.message : String(err) }
    }

    const bin = pickPlatformBinary(manifest, options.platform, options.arch)
    if (!bin?.sha256) {
        return {
            action: 'error',
            reason: `no seal binary for platform ${options.platform}/${options.arch}`,
        }
    }

    const sealSha = bin.sha256.toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(sealSha)) {
        return { action: 'error', reason: 'seal sha256 malformed' }
    }

    const disk = (options.onDiskSha256 ?? '').toLowerCase()
    if (!disk) {
        return {
            action: 'new',
            reason: 'no local staged binary — materialize seal tip',
            tag: manifest.tag,
            remoteSha256: sealSha,
            binary: bin,
        }
    }
    if (!/^[0-9a-f]{64}$/.test(disk)) {
        return { action: 'error', reason: 'on-disk sha256 malformed' }
    }
    if (sealSha === disk) {
        return {
            action: 'current',
            reason: 'digest match — tag/date/NOTES ignored (stale-tag class)',
            tag: manifest.tag,
            remoteSha256: sealSha,
            // Keep binary so callers can still promote secondaries / tag
            // without re-picking when hub digest alone matches (#360 P2).
            binary: bin,
        }
    }
    return {
        action: 'new',
        reason: 'platform binary sha256 differs from local staged bytes',
        tag: manifest.tag,
        remoteSha256: sealSha,
        binary: bin,
    }
}

const DEFAULT_UPSTREAM_SEAL_FETCH_TIMEOUT_MS = 300_000

/** Abort covering headers and body so a hung seal poll cannot pin inFlight. */
export function resolveUpstreamSealFetchTimeoutMs(
    env: NodeJS.ProcessEnv = process.env,
): number {
    const raw = env.HAPI_UPSTREAM_SEAL_FETCH_TIMEOUT_MS?.trim()
    const parsed = raw ? Number(raw) : DEFAULT_UPSTREAM_SEAL_FETCH_TIMEOUT_MS
    return Number.isFinite(parsed) && parsed > 0
        ? parsed
        : DEFAULT_UPSTREAM_SEAL_FETCH_TIMEOUT_MS
}

function upstreamSealFetchSignal(): AbortSignal {
    return AbortSignal.timeout(resolveUpstreamSealFetchTimeoutMs())
}

export async function fetchUpstreamManifest(url: string): Promise<SoupManifest> {
    const res = await fetch(url, {
        headers: { 'User-Agent': 'hapi-hub-upstream-seal' },
        redirect: 'follow',
        signal: upstreamSealFetchSignal(),
    })
    if (!res.ok) {
        throw new Error(`upstream seal manifest fetch failed: HTTP ${res.status}`)
    }
    return assertManifestSchema(await res.json())
}

async function downloadToFile(
    url: string,
    destPath: string,
    expectedSha256?: string,
): Promise<void> {
    mkdirSync(dirname(destPath), { recursive: true })
    const res = await fetch(url, {
        headers: { 'User-Agent': 'hapi-hub-upstream-seal' },
        redirect: 'follow',
        signal: upstreamSealFetchSignal(),
    })
    if (!res.ok || !res.body) {
        throw new Error(`upstream download failed: HTTP ${res.status} ${url}`)
    }
    const tmp = `${destPath}.partial`
    const nodeBody = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream)
    await pipeline(nodeBody, createWriteStream(tmp))
    // Same-tag seal refresh keeps fleet-latest → tipDir; renaming into that
    // tree before digest check lets Layer B install rejected bytes (#360 P2).
    if (expectedSha256) {
        const got = await sha256File(tmp)
        if (got.toLowerCase() !== expectedSha256.toLowerCase()) {
            rmSync(tmp, { force: true })
            throw new Error(
                `digest mismatch after download: got ${got} want ${expectedSha256} (${destPath})`,
            )
        }
    }
    renameSync(tmp, destPath)
}

/** GitHub channel / fleet-latest NOTES.md next to the polled manifest (canon). */
export function resolveFleetNotesUrl(manifestUrl: string): string {
    const notesUrl = new URL(manifestUrl)
    if (notesUrl.hostname === 'github.com' && /\/releases\/download\//.test(notesUrl.pathname)) {
        const parts = notesUrl.pathname.split('/')
        parts[parts.length - 1] = 'NOTES.md'
        notesUrl.pathname = parts.join('/')
    } else {
        notesUrl.pathname = `${dirname(notesUrl.pathname)}/NOTES.md`.replace(/\/{2,}/g, '/')
    }
    return notesUrl.toString()
}

export function tipHasReleaseNotes(tipDir: string): boolean {
    const notesPath = join(tipDir, 'NOTES.md')
    if (!existsSync(notesPath)) {
        return false
    }
    try {
        return readFileSync(notesPath, 'utf8').trim().length > 0
    } catch {
        return false
    }
}

/**
 * Fleet notes live on GitHub (`hapi-fleet` / sealed tip). Local NOTES.md is a
 * cache — never optional for a tip that pets will show in the skew/applied banner.
 * Retries through GH CDN lag (#304 / Ian empty "what's new").
 */
export async function downloadFleetNotesToTip(
    manifestUrl: string,
    tipDir: string,
    attempts = 5,
): Promise<void> {
    const notesUrl = resolveFleetNotesUrl(manifestUrl)
    const dest = join(tipDir, 'NOTES.md')
    let lastErr: unknown
    for (let i = 1; i <= attempts; i += 1) {
        try {
            await downloadToFile(notesUrl, dest)
            if (!tipHasReleaseNotes(tipDir)) {
                throw new Error(`NOTES.md empty after download from ${notesUrl}`)
            }
            return
        } catch (err) {
            lastErr = err
            console.warn(
                `[upstream-seal] NOTES.md download failed (try ${i}/${attempts}):`,
                err instanceof Error ? err.message : err,
            )
            if (i < attempts) {
                await new Promise((r) => setTimeout(r, 1000 * i))
            }
        }
    }
    throw new Error(
        `fleet NOTES.md required but unavailable from ${notesUrl}: ${
            lastErr instanceof Error ? lastErr.message : String(lastErr)
        }`,
    )
}

export async function materializeUpstreamSeal(options: {
    manifestUrl: string
    manifest: SoupManifest
    binary: SoupBinaryEntry
    artifactsRoot: string
    dataDir?: string
}): Promise<{ tipDir: string; onDiskSha256: string }> {
    const tag = options.manifest.tag
    const tipDir = join(options.artifactsRoot, tag)
    mkdirSync(tipDir, { recursive: true })

    // Same-tag seal refresh keeps fleet-latest → tipDir. Publishing the new
    // manifest before verified binaries land advertises digests that still
    // resolve to the previous bytes; ensureSoupCliArtifact then mirrors those
    // stale bytes under the new sha forever (#360 P2). Stage binaries (+ notes)
    // first; write manifest.json only when the hub platform is verified.
    const downloadAndVerify = async (entry: SoupBinaryEntry): Promise<string> => {
        const destBinary = join(tipDir, entry.path)
        const downloadUrl = resolveBinaryDownloadUrl(options.manifestUrl, entry)
        await downloadToFile(downloadUrl, destBinary, entry.sha256)
        try {
            chmodSync(destBinary, 0o755)
        } catch {
            // best-effort
        }
        return (await sha256File(destBinary)).toLowerCase()
    }

    // Hub platform first (drives Layer A "current" comparison).
    const got = await downloadAndVerify(options.binary)

    // Also fetch other platforms in the seal so mixed-fleet runners get
    // artifacts — otherwise arm64 offers have no digest and never upgrade (#360 P2).
    // Transient secondary failures are swallowed here so the hub platform can
    // still seal; {@link refillMissingSealBinaries} retries on later ticks.
    // Skip its tip-manifest rewrite — we publish a disk-consistent manifest
    // below once staging is done. Incomplete secondaries keep their previous
    // bytes+digest rather than advertising a remote digest the file cannot
    // satisfy.
    await refillMissingSealBinaries({
        manifestUrl: options.manifestUrl,
        manifest: options.manifest,
        tipDir,
        skipPaths: new Set([options.binary.path]),
        downloadAndVerify,
        deferManifestWrite: true,
    })

    // Notes ride inside the manifest we already hold, so by the time a host
    // knows this tip exists it also has the notes — no second request, nothing
    // to lag or 404. That is the whole point: artifact availability and notes
    // availability are the same event.
    //
    // The network fetch remains only for manifests published before the field
    // existed. It was the sole path until 2026-11-12, which is why a host could
    // end up with the software installed and the banner saying no notes had
    // been published (#304, twice).
    const manifestNotes = typeof options.manifest.releaseNotes === 'string'
        ? options.manifest.releaseNotes.trim()
        : ''
    if (manifestNotes.length > 0) {
        writeFileSync(join(tipDir, 'NOTES.md'), `${manifestNotes}\n`)
    } else {
        await downloadFleetNotesToTip(options.manifestUrl, tipDir)
    }

    publishConsistentSealManifest(tipDir, options.manifest)

    for (const name of ['latest', 'fleet-latest']) {
        const link = join(options.artifactsRoot, name)
        try {
            rmSync(link, { force: true })
        } catch {
            // ignore
        }
        symlinkSync(tag, link)
    }
    writeFileSync(join(options.artifactsRoot, 'latest-tag.txt'), `${tag}\n`)
    writeFileSync(join(options.artifactsRoot, 'fleet-latest-tag.txt'), `${tag}\n`)

    pruneMaterializedSealGenerations({
        artifactsRoot: options.artifactsRoot,
        dataDir: options.dataDir,
        preserveSha256: got,
    })

    return { tipDir, onDiskSha256: got }
}

function pointerTargetTag(artifactsRoot: string, name: string): string | null {
    const link = join(artifactsRoot, name)
    try {
        const st = lstatSync(link)
        if (!st.isSymbolicLink()) return null
        const target = readlinkSync(link).replace(/\/+$/, '')
        const tag = target.includes('/') ? target.slice(target.lastIndexOf('/') + 1) : target
        return tag || null
    } catch {
        return null
    }
}

/**
 * Reclaim older materialized seal generations after a successful publish.
 * Keeps the current pointers, a bounded set of recent tag directories, and
 * digest-pinned mirrors still inside the offer retention window.
 */
export function pruneMaterializedSealGenerations(options: {
    artifactsRoot: string
    dataDir?: string
    keepGenerations?: number
    preserveSha256?: string
    now?: number
}): { removedDirs: string[]; removedMirrors: string[] } {
    const keep = options.keepGenerations ?? RETAINED_ARTIFACT_GENERATIONS
    const now = options.now ?? Date.now()
    const preserveSha = options.preserveSha256?.trim().toLowerCase() ?? ''
    const removedDirs: string[] = []
    const removedMirrors: string[] = []
    const keepTags = new Set<string>()
    for (const name of ['fleet-latest', 'latest']) {
        const tag = pointerTargetTag(options.artifactsRoot, name)
        if (tag) keepTags.add(tag)
    }

    type TagDir = { tag: string; path: string; mtimeMs: number }
    const tagDirs: TagDir[] = []
    let entries: string[] = []
    try {
        entries = readdirSync(options.artifactsRoot)
    } catch {
        return { removedDirs, removedMirrors }
    }
    for (const name of entries) {
        if (name === 'latest' || name === 'fleet-latest' || name.endsWith('.txt')) continue
        const path = join(options.artifactsRoot, name)
        try {
            const st = lstatSync(path)
            if (!st.isDirectory()) continue
            tagDirs.push({ tag: name, path, mtimeMs: st.mtimeMs })
        } catch {
            // skip unreadable
        }
    }
    tagDirs.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const dir of tagDirs) {
        if (keepTags.has(dir.tag)) continue
        if (keepTags.size < keep) {
            keepTags.add(dir.tag)
            continue
        }
        try {
            rmSync(dir.path, { recursive: true, force: true })
            removedDirs.push(dir.path)
        } catch {
            // best-effort GC
        }
    }

    if (options.dataDir) {
        const mirrorRoot = join(options.dataDir, 'upgrade-artifacts')
        if (existsSync(mirrorRoot)) {
            let mirrorEntries: string[] = []
            try {
                mirrorEntries = readdirSync(mirrorRoot)
            } catch {
                mirrorEntries = []
            }
            for (const name of mirrorEntries) {
                if (!name.endsWith('.json')) continue
                const metaPath = join(mirrorRoot, name)
                try {
                    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as ArtifactMeta
                    const tag = typeof meta.sourceFingerprint === 'string' ? meta.sourceFingerprint : meta.version
                    if (typeof tag !== 'string' || !tag.startsWith('hapi-soup-v')) continue
                    const sha = typeof meta.sha256 === 'string' ? meta.sha256.toLowerCase() : ''
                    if (keepTags.has(tag) || sha === preserveSha || isArtifactOfferRetained(sha, now)) {
                        continue
                    }
                    if (typeof meta.path === 'string' && existsSync(meta.path)) {
                        unlinkSync(meta.path)
                    }
                    unlinkSync(metaPath)
                    removedMirrors.push(meta.path)
                } catch {
                    // skip corrupt
                }
            }
        }
    }

    return { removedDirs, removedMirrors }
}

/**
 * Layer A on-disk digest for seal convergence — **fleet-latest only**.
 * Dogfood `latest` matching the remote seal must NOT report `current` while
 * `fleet-latest` is missing/stale; Layer B reads only the sealed pointer (#360 P2).
 */
export function readLocalPlatformSha256(
    artifactsRoot: string,
    platform: string,
    arch: string,
): string | null {
    const tip = readSealedFleetSoupTip(artifactsRoot)
    if (!tip) return null
    const found = findSoupBinary(tip, platform, arch)
    if (!found) return null
    try {
        return createHash('sha256').update(readFileSync(found.absolutePath)).digest('hex')
    } catch {
        return null
    }
}

/**
 * Seal binaries that are missing or digest-mismatched under tipDir.
 * Used so a transient secondary-platform download failure does not permanently
 * converge Layer A while arm64 (etc.) artifacts stay absent (#360 P2).
 */
export function listMissingSealBinaryEntries(
    tipDir: string,
    manifest: SoupManifest,
): SoupBinaryEntry[] {
    const missing: SoupBinaryEntry[] = []
    for (const entry of manifest.binaries ?? []) {
        if (!entry?.sha256 || !entry.path) continue
        const dest = join(tipDir, entry.path)
        if (!existsSync(dest)) {
            missing.push(entry)
            continue
        }
        try {
            const got = createHash('sha256').update(readFileSync(dest)).digest('hex')
            if (got.toLowerCase() !== entry.sha256.toLowerCase()) missing.push(entry)
        } catch {
            missing.push(entry)
        }
    }
    return missing
}

async function refillMissingSealBinaries(options: {
    manifestUrl: string
    manifest: SoupManifest
    tipDir: string
    skipPaths?: Set<string>
    downloadAndVerify?: (entry: SoupBinaryEntry) => Promise<string>
    /** Caller publishes tipDir/manifest.json after staging (materialize path). */
    deferManifestWrite?: boolean
}): Promise<{ attempted: number; filled: number; manifestUpdated: boolean }> {
    const missing = listMissingSealBinaryEntries(options.tipDir, options.manifest)
        .filter((entry) => !(options.skipPaths?.has(entry.path)))

    const downloadAndVerify = options.downloadAndVerify ?? (async (entry: SoupBinaryEntry) => {
        const destBinary = join(options.tipDir, entry.path)
        const downloadUrl = resolveBinaryDownloadUrl(options.manifestUrl, entry)
        await downloadToFile(downloadUrl, destBinary, entry.sha256)
        try {
            chmodSync(destBinary, 0o755)
        } catch {
            // best-effort
        }
        return (await sha256File(destBinary)).toLowerCase()
    })

    let filled = 0
    for (const entry of missing) {
        try {
            await downloadAndVerify(entry)
            filled += 1
        } catch (err) {
            console.warn(
                '[upstream-seal] secondary platform binary fetch failed:',
                entry.path,
                err instanceof Error ? err.message : err,
            )
        }
    }
    // Advertise each on-disk binary with the digest that actually matches those
    // bytes. A same-tag refill can succeed for Windows while ARM64 still 404s;
    // waiting for every platform leaves the new Windows file under the old
    // advertised digest. Failed platforms keep their previous bytes+digest.
    let manifestUpdated = false
    if (options.deferManifestWrite) {
        return { attempted: missing.length, filled, manifestUpdated }
    }
    manifestUpdated = publishConsistentSealManifest(options.tipDir, options.manifest)
    return { attempted: missing.length, filled, manifestUpdated }
}

function readTipManifest(tipDir: string): SoupManifest | null {
    const path = join(tipDir, 'manifest.json')
    if (!existsSync(path)) return null
    try {
        return JSON.parse(readFileSync(path, 'utf8')) as SoupManifest
    } catch {
        return null
    }
}

function diskSha256(path: string): string | null {
    if (!existsSync(path)) return null
    try {
        return createHash('sha256').update(readFileSync(path)).digest('hex')
    } catch {
        return null
    }
}

/** Publish a tip manifest whose binary digests match the bytes currently on disk. */
function publishConsistentSealManifest(tipDir: string, remote: SoupManifest): boolean {
    const local = readTipManifest(tipDir)
    const localByPath = new Map(
        (local?.binaries ?? [])
            .filter((entry) => entry?.path)
            .map((entry) => [entry.path, entry]),
    )
    const binaries: SoupBinaryEntry[] = []
    let allMatchRemote = true
    for (const remoteEntry of remote.binaries ?? []) {
        if (!remoteEntry?.path || !remoteEntry.sha256) continue
        const got = diskSha256(join(tipDir, remoteEntry.path))
        if (got && got === remoteEntry.sha256.toLowerCase()) {
            binaries.push(remoteEntry)
            continue
        }
        allMatchRemote = false
        const localEntry = localByPath.get(remoteEntry.path)
        if (localEntry?.sha256 && got && got === localEntry.sha256.toLowerCase()) {
            binaries.push(localEntry)
        }
        // Missing or corrupt bytes: omit rather than advertise a digest the
        // file cannot satisfy. Later refill ticks put the platform back.
    }
    const published: SoupManifest = {
        ...(local ?? remote),
        schema: remote.schema,
        tag: remote.tag,
        composedTipSha: allMatchRemote
            ? remote.composedTipSha
            : (local?.composedTipSha ?? remote.composedTipSha),
        binaries,
        ...(allMatchRemote && remote.releaseNotes !== undefined
            ? { releaseNotes: remote.releaseNotes }
            : {}),
    }
    const next = `${JSON.stringify(published, null, 2)}\n`
    const path = join(tipDir, 'manifest.json')
    const prev = existsSync(path) ? readFileSync(path, 'utf8') : ''
    if (prev === next) return false
    writeFileSync(path, next)
    return true
}

/**
 * Hub-platform digest can match while a new seal advances the fleet tag (and
 * other platforms). Same-tag missing secondaries stay on the in-place refill
 * path; a tag move needs full materialize so `fleet-latest` advances (#360 P2).
 */
export function sealedTipNeedsTagPromote(
    artifactsRoot: string,
    remote: SoupManifest,
): { needed: boolean; reason: string } {
    const local = readSealedFleetSoupTip(artifactsRoot)
    if (!local) {
        return { needed: true, reason: 'no sealed fleet-latest tip on disk' }
    }
    if (local.tag !== remote.tag) {
        return {
            needed: true,
            reason: `sealed tip tag ${local.tag} behind remote ${remote.tag} (hub digest may still match)`,
        }
    }
    return { needed: false, reason: 'sealed tip tag matches remote' }
}

export async function runUpstreamSealTick(options: {
    config: UpstreamSealConfig
    fetchManifest?: (url: string) => Promise<SoupManifest>
    materialize?: typeof materializeUpstreamSeal
}): Promise<UpstreamSealCheckResult> {
    const { config } = options
    const fetchManifest = options.fetchManifest ?? fetchUpstreamManifest
    const materialize = options.materialize ?? materializeUpstreamSeal

    const manifest = await fetchManifest(config.manifestUrl)
    const onDiskSha256 = readLocalPlatformSha256(
        config.artifactsRoot,
        config.platform,
        config.arch,
    )
    const decision = decideUpstreamSealNewness({
        manifest,
        platform: config.platform,
        arch: config.arch,
        onDiskSha256,
    })

    if (decision.action !== 'new' || !decision.binary) {
        // Hub digest-current: still promote when tag/secondaries moved, else
        // refill NOTES / missing bytes under the same tip dir.
        let notesRefilled = false
        let secondariesFilled = 0
        let manifestUpdated = false
        if (decision.action === 'current' && decision.tag && decision.binary && config.apply) {
            const promote = sealedTipNeedsTagPromote(config.artifactsRoot, manifest)
            if (promote.needed) {
                await materialize({
                    manifestUrl: config.manifestUrl,
                    manifest,
                    binary: decision.binary,
                    artifactsRoot: config.artifactsRoot,
                    dataDir: config.dataDir,
                })
                return {
                    action: 'current',
                    reason: `${decision.reason}; ${promote.reason}`,
                    tag: decision.tag,
                    remoteSha256: decision.remoteSha256,
                    materialized: true,
                }
            }
            const tipDir = join(config.artifactsRoot, decision.tag)
            if (existsSync(tipDir) && !tipHasReleaseNotes(tipDir)) {
                try {
                    await downloadFleetNotesToTip(config.manifestUrl, tipDir)
                    notesRefilled = tipHasReleaseNotes(tipDir)
                } catch (err) {
                    console.warn(
                        '[upstream-seal] NOTES.md refill on current tip failed:',
                        err instanceof Error ? err.message : err,
                    )
                }
            }
            if (existsSync(tipDir)) {
                const refill = await refillMissingSealBinaries({
                    manifestUrl: config.manifestUrl,
                    manifest,
                    tipDir,
                })
                secondariesFilled = refill.filled
                manifestUpdated = refill.manifestUpdated
            }
        }
        const extras: string[] = []
        if (notesRefilled) extras.push('refilled NOTES.md from fleet channel')
        if (secondariesFilled > 0) {
            extras.push(`refilled ${secondariesFilled} missing secondary platform binary(ies)`)
        }
        if (manifestUpdated && secondariesFilled === 0) {
            extras.push('synced tip manifest.json to remote seal')
        }
        return {
            action: decision.action,
            reason: extras.length > 0
                ? `${decision.reason}; ${extras.join('; ')}`
                : decision.reason,
            tag: decision.tag,
            remoteSha256: decision.remoteSha256,
            materialized: notesRefilled || secondariesFilled > 0 || manifestUpdated,
        }
    }

    if (!config.apply) {
        return {
            action: 'new',
            reason: `${decision.reason} (${config.applyReason || 'apply disabled'})`,
            tag: decision.tag,
            remoteSha256: decision.remoteSha256,
            materialized: false,
        }
    }

    await materialize({
        manifestUrl: config.manifestUrl,
        manifest,
        binary: decision.binary,
        artifactsRoot: config.artifactsRoot,
        dataDir: config.dataDir,
    })

    return {
        action: 'new',
        reason: decision.reason,
        tag: decision.tag,
        remoteSha256: decision.remoteSha256,
        materialized: true,
    }
}

export function startUpstreamSealSubscriber(options: {
    config: UpstreamSealConfig
    /**
     * Re-resolve hub policy each poll so Settings auto↔alert/silent takes effect
     * without a hub restart (#360 P1). Defaults to the startup snapshot in config.
     */
    getPolicy?: () => FleetUpgradePolicy
    invalidateOfferCache?: () => void
    onResult?: (result: UpstreamSealCheckResult) => void
    onError?: (error: unknown) => void
    /**
     * Optional override for alert external notify (defaults to emitFleetUpgradeAlert).
     * Deduped per tag so poll interval does not spam the sink.
     */
    onAlert?: (event: Parameters<typeof emitFleetUpgradeAlert>[0]) => void | Promise<void>
    /** Test seam — defaults to {@link runUpstreamSealTick}. */
    runTick?: (args: { config: UpstreamSealConfig }) => Promise<UpstreamSealCheckResult>
}): UpstreamSealSubscriber {
    let stopped = false
    let inFlight = false
    let lastAlertedTag: string | null = null
    const notifyAlert = options.onAlert ?? emitFleetUpgradeAlert
    const runTick = options.runTick ?? runUpstreamSealTick

    const tick = async () => {
        if (stopped || inFlight) return
        inFlight = true
        try {
            let config = options.config
            if (options.getPolicy) {
                const policy = options.getPolicy()
                const applyDecision = resolveUpstreamSealApplyDecision({ policy })
                config = {
                    ...options.config,
                    policy: applyDecision.policy,
                    apply: applyDecision.apply,
                    applyReason: applyDecision.reason,
                }
            }
            const result = await runTick({ config })
            options.onResult?.(result)
            if (result.materialized) {
                options.invalidateOfferCache?.()
            }
            // alert: digest-new, not materialized — tell external consumers once per tag
            if (
                result.action === 'new'
                && !result.materialized
                && config.policy === 'alert'
                && result.tag
                && result.tag !== lastAlertedTag
            ) {
                lastAlertedTag = result.tag
                await notifyAlert({
                    kind: 'upstream-seal-new',
                    tag: result.tag,
                    remoteSha256: result.remoteSha256,
                    manifestUrl: config.manifestUrl,
                    reason: result.reason,
                    policy: 'alert',
                    at: new Date().toISOString(),
                })
            }
        } catch (err) {
            options.onError?.(err)
        } finally {
            inFlight = false
        }
    }

    void tick()
    const handle = setInterval(() => {
        void tick()
    }, options.config.pollIntervalMs)

    return {
        stop: () => {
            stopped = true
            clearInterval(handle)
        },
    }
}
