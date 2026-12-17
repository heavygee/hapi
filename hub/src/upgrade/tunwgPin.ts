/**
 * Pinned tunwg binaries for hub-artifact compiles.
 *
 * Fleet-upgrade embeds these bytes into every upgraded runner — downloads must
 * use an immutable release tag and verified SHA-256 digests.
 */

import { createHash } from 'node:crypto'
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

/** Immutable release — bump deliberately with matching digests. */
export const TUNWG_RELEASE_TAG = 'v26.08.03+122a6d0'

/** Source commit for the LICENSE raw fetch (matches the release tag tip). */
export const TUNWG_LICENSE_COMMIT = '122a6d0e43585bed8782ceb893394104b6640589'

export type TunwgPin = {
    /** Asset name on the GitHub release. */
    asset: string
    /** Filename under shared/tools/tunwg/. */
    filename: string
    sha256: string
}

export const TUNWG_PINS: Record<string, TunwgPin> = {
    'x64-linux': {
        asset: 'tunwg',
        filename: 'tunwg-x64-linux',
        sha256: 'c1a7e08d956d9ee1087b8bf3b651d5dc32aee80eee1052c11218189fd5635768',
    },
    'arm64-linux': {
        asset: 'tunwg-arm64',
        filename: 'tunwg-arm64-linux',
        sha256: 'd2d29afda075e26bb70140184b5ee6c8a8cf56b18f1fe56db3c002d7dbe5eef9',
    },
    'x64-darwin': {
        asset: 'tunwg-darwin',
        filename: 'tunwg-x64-darwin',
        sha256: '5b354c7d071cf7c5346f446fbbec8f4fe218278c6d1d9c6dca217dcdd0b96c22',
    },
    'arm64-darwin': {
        asset: 'tunwg-darwin-arm64',
        filename: 'tunwg-arm64-darwin',
        sha256: '4ff96e3ff7271a1bb940c8e7e071900d2135b483baab387d4f8ba8dc2ddd333a',
    },
    'x64-win32': {
        asset: 'tunwg.exe',
        filename: 'tunwg-x64-win32.exe',
        sha256: 'abb6538ee38a23353fe5e5a4ba74a9d597ef1ebacdbf147df2e19325ccb8c7e8',
    },
}

export const TUNWG_LICENSE = {
    filename: 'LICENSE',
    url: `https://raw.githubusercontent.com/tiann/tunwg/${TUNWG_LICENSE_COMMIT}/LICENSE`,
    sha256: 'd8ac11fb1304443975a04293266bc30227d0dbf01a44f9d51d9ece096aadbe36',
}

export function releaseDownloadUrl(asset: string): string {
    return `https://github.com/tiann/tunwg/releases/download/${encodeURIComponent(TUNWG_RELEASE_TAG)}/${asset}`
}

export function sha256Buffer(buffer: Buffer | Uint8Array): string {
    return createHash('sha256').update(buffer).digest('hex')
}

export function assertTunwgDigest(path: string, expectedSha256: string): void {
    const actual = sha256Buffer(readFileSync(path))
    if (actual !== expectedSha256) {
        throw new Error(`tunwg digest mismatch for ${path}: got ${actual}, expected ${expectedSha256}`)
    }
}

/** Default download budget when callers do not share an end-to-end artifact deadline. */
export const TUNWG_DOWNLOAD_TIMEOUT_MS = 9 * 60_000

/**
 * Leave destPath holding bytes with the expected sha256: keep a matching
 * existing file, otherwise download to a temporary file and move it into
 * place only after its digest matches. A mismatch fails without touching
 * destPath (same contract as upstream ensureVerifiedFile).
 */
export async function ensureVerifiedPinnedFile(options: {
    url: string
    destPath: string
    sha256: string
    timeoutMs?: number
    fetchImpl?: typeof fetch
}): Promise<void> {
    const { url, destPath, sha256 } = options
    const fetchImpl = options.fetchImpl ?? fetch
    const timeoutMs = options.timeoutMs ?? TUNWG_DOWNLOAD_TIMEOUT_MS

    if (existsSync(destPath)) {
        if (sha256Buffer(readFileSync(destPath)) === sha256) {
            return
        }
    }

    const response = await fetchImpl(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
        throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`)
    }

    const buffer = Buffer.from(await response.arrayBuffer())
    const digest = sha256Buffer(buffer)
    if (digest !== sha256) {
        throw new Error(`tunwg digest mismatch for ${url}: got ${digest}, expected ${sha256}`)
    }

    mkdirSync(dirname(destPath), { recursive: true })
    const tmpPath = `${destPath}.download`
    try {
        writeFileSync(tmpPath, buffer)
        renameSync(tmpPath, destPath)
    } finally {
        rmSync(tmpPath, { force: true })
    }
}

export async function ensurePinnedTunwgBinary(options: {
    toolsDir: string
    platformKey: keyof typeof TUNWG_PINS
    /** Cap network work so callers holding artifactBuildLock can recover. */
    timeoutMs?: number
    /** Test / override seam — defaults to global fetch. */
    fetchImpl?: typeof fetch
}): Promise<string> {
    const pin = TUNWG_PINS[options.platformKey]
    if (!pin) {
        throw new Error(`Unsupported tunwg platform: ${String(options.platformKey)}`)
    }
    const destPath = join(options.toolsDir, pin.filename)
    await ensureVerifiedPinnedFile({
        url: releaseDownloadUrl(pin.asset),
        destPath,
        sha256: pin.sha256,
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
    })
    if (!options.platformKey.includes('win32')) {
        chmodSync(destPath, 0o755)
    }
    return destPath
}

/**
 * Download every pinned platform binary and the LICENSE into toolsDir.
 * Script + test entrypoint; compile path uses ensurePinnedTunwgBinary per host.
 */
export async function downloadPinnedTunwgAll(options: {
    toolsDir: string
    pins?: Record<string, TunwgPin>
    license?: { filename: string; url: string; sha256: string }
    timeoutMs?: number
    fetchImpl?: typeof fetch
}): Promise<void> {
    const pins = options.pins ?? TUNWG_PINS
    const license = options.license ?? TUNWG_LICENSE

    for (const platformKey of Object.keys(pins) as Array<keyof typeof pins>) {
        const pin = pins[platformKey]
        const destPath = join(options.toolsDir, pin.filename)
        await ensureVerifiedPinnedFile({
            url: releaseDownloadUrl(pin.asset),
            destPath,
            sha256: pin.sha256,
            timeoutMs: options.timeoutMs,
            fetchImpl: options.fetchImpl,
        })
        if (!String(platformKey).includes('win32')) {
            chmodSync(destPath, 0o755)
        }
    }

    await ensureVerifiedPinnedFile({
        url: license.url,
        destPath: join(options.toolsDir, license.filename),
        sha256: license.sha256,
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
    })
}

function platformKeyFor(platform: string, arch: string): keyof typeof TUNWG_PINS {
    if (platform === 'linux' && arch === 'x64') return 'x64-linux'
    if (platform === 'linux' && arch === 'arm64') return 'arm64-linux'
    if (platform === 'darwin' && arch === 'x64') return 'x64-darwin'
    if (platform === 'darwin' && arch === 'arm64') return 'arm64-darwin'
    if (platform === 'win32' && arch === 'x64') return 'x64-win32'
    throw new Error(`Unsupported tunwg platform/arch: ${platform}/${arch}`)
}

export async function ensurePinnedTunwgForCompile(
    monorepoRoot: string,
    platform: string,
    arch: string,
    timeoutMs?: number,
): Promise<string> {
    const toolsDir = join(monorepoRoot, 'shared', 'tools', 'tunwg')
    return ensurePinnedTunwgBinary({
        toolsDir,
        platformKey: platformKeyFor(platform, arch),
        timeoutMs,
    })
}
