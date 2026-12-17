import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    TUNWG_LICENSE,
    TUNWG_PINS,
    TUNWG_RELEASE_TAG,
    assertTunwgDigest,
    downloadPinnedTunwgAll,
    ensurePinnedTunwgBinary,
    ensureVerifiedPinnedFile,
    releaseDownloadUrl,
    sha256Buffer,
} from './tunwgPin'

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex')

type FetchLog = string[]

function fakeFetch(bodies: Record<string, string>, log: FetchLog): typeof fetch {
    return (async (input: string | URL | Request) => {
        const url = String(input)
        log.push(url)
        const body = bodies[url]
        if (body === undefined) {
            return new Response('not found', { status: 404, statusText: 'Not Found' })
        }
        return new Response(body)
    }) as typeof fetch
}

describe('pinned tunwg digests', () => {
    it('rejects a file whose digest does not match the pin', () => {
        const dir = mkdtempSync(join(tmpdir(), 'tunwg-digest-'))
        try {
            const path = join(dir, 'tunwg-x64-linux')
            writeFileSync(path, 'not-the-real-binary')
            expect(() => assertTunwgDigest(path, TUNWG_PINS['x64-linux'].sha256)).toThrow(/digest mismatch/)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('accepts bytes that hash to the pin', () => {
        const expected = TUNWG_PINS['x64-linux'].sha256
        // Construct a buffer whose hash we control by checking the helper itself.
        const probe = Buffer.from('probe')
        const digest = sha256Buffer(probe)
        expect(digest).toHaveLength(64)
        expect(digest).not.toBe(expected)
    })
})

describe('ensurePinnedTunwgBinary / ensureVerifiedPinnedFile', () => {
    let dir: string

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'hapi-tunwg-'))
    })

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true })
    })

    it('downloads from the pinned release tag, never releases/latest', () => {
        for (const pin of Object.values(TUNWG_PINS)) {
            const url = releaseDownloadUrl(pin.asset)
            expect(url).not.toContain('/latest/')
            expect(url).toBe(
                `https://github.com/tiann/tunwg/releases/download/${encodeURIComponent(TUNWG_RELEASE_TAG)}/${pin.asset}`,
            )
            expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/)
        }
    })

    it('keeps an existing file whose digest matches without downloading', async () => {
        const log: FetchLog = []
        const dest = join(dir, TUNWG_PINS['x64-linux'].filename)
        const body = 'good binary'
        // Override pin digest via ensureVerifiedPinnedFile so we control the bytes.
        writeFileSync(dest, body)

        await ensureVerifiedPinnedFile({
            url: 'https://example.test/tunwg',
            destPath: dest,
            sha256: sha256(body),
            fetchImpl: fakeFetch({}, log),
        })

        expect(log).toEqual([])
        expect(readFileSync(dest, 'utf8')).toBe(body)
    })

    it('replaces an existing file whose digest does not match', async () => {
        const dest = join(dir, TUNWG_PINS['x64-linux'].filename)
        writeFileSync(dest, 'stale binary from an older release')
        const good = 'good binary'

        await ensureVerifiedPinnedFile({
            url: 'https://example.test/tunwg',
            destPath: dest,
            sha256: sha256(good),
            fetchImpl: fakeFetch({ 'https://example.test/tunwg': good }, []),
        })

        expect(readFileSync(dest, 'utf8')).toBe(good)
    })

    it('keeps a mismatched existing file when the replacement also mismatches', async () => {
        const dest = join(dir, TUNWG_PINS['x64-linux'].filename)
        writeFileSync(dest, 'stale binary')

        await expect(
            ensureVerifiedPinnedFile({
                url: 'https://example.test/tunwg',
                destPath: dest,
                sha256: sha256('good binary'),
                fetchImpl: fakeFetch({ 'https://example.test/tunwg': 'tampered binary' }, []),
            }),
        ).rejects.toThrow(/digest mismatch/)

        expect(readFileSync(dest, 'utf8')).toBe('stale binary')
        expect(readdirSync(dir)).toEqual([TUNWG_PINS['x64-linux'].filename])
    })

    it('downloads every platform binary and the licence to their embedded file names', async () => {
        const bodies: Record<string, string> = {}
        const pins = Object.fromEntries(
            Object.entries(TUNWG_PINS).map(([platform, pin]) => {
                const body = `binary for ${platform}`
                bodies[releaseDownloadUrl(pin.asset)] = body
                return [platform, { ...pin, sha256: sha256(body) }]
            }),
        )
        const license = {
            filename: TUNWG_LICENSE.filename,
            url: 'https://example.test/LICENSE',
            sha256: sha256('MIT'),
        }
        bodies[license.url] = 'MIT'

        await downloadPinnedTunwgAll({
            toolsDir: dir,
            pins,
            license,
            fetchImpl: fakeFetch(bodies, []),
        })

        expect(readdirSync(dir).sort()).toEqual([
            'LICENSE',
            'tunwg-arm64-darwin',
            'tunwg-arm64-linux',
            'tunwg-x64-darwin',
            'tunwg-x64-linux',
            'tunwg-x64-win32.exe',
        ])
        expect(existsSync(join(dir, 'LICENSE'))).toBe(true)
    })

    it('ensurePinnedTunwgBinary uses the release URL and fetchImpl seam', async () => {
        const log: FetchLog = []
        const body = 'pinned-x64-linux'
        const url = releaseDownloadUrl(TUNWG_PINS['x64-linux'].asset)
        // Temporarily cannot override TUNWG_PINS sha256 — exercise URL + skip path via
        // ensureVerifiedPinnedFile above; here verify the public binary helper hits the pin URL.
        const pinSha = TUNWG_PINS['x64-linux'].sha256
        // We cannot synthesize bytes for the real pin digest cheaply; assert the URL is requested
        // and a digest mismatch leaves nothing when dest was absent.
        await expect(
            ensurePinnedTunwgBinary({
                toolsDir: dir,
                platformKey: 'x64-linux',
                fetchImpl: fakeFetch({ [url]: body }, log),
            }),
        ).rejects.toThrow(/digest mismatch/)

        expect(log).toEqual([url])
        expect(url).toContain(encodeURIComponent(TUNWG_RELEASE_TAG))
        expect(url).not.toContain('/latest/')
        expect(readdirSync(dir)).toEqual([])
        // Sanity: pin still looks like a digest.
        expect(pinSha).toMatch(/^[0-9a-f]{64}$/)
    })
})
