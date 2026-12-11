/**
 * Layer A upstream seal — digest-only + ouroboros + materialize.
 * Run: cd hub && bun test src/upgrade/upstreamSeal.test.ts
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    assertUpstreamSealUrlSafe,
    decideUpstreamSealNewness,
    downloadFleetNotesToTip,
    ghAssetNameForBinaryPath,
    listMissingSealBinaryEntries,
    materializeUpstreamSeal,
    sealedTipNeedsTagPromote,
    resolveBinaryDownloadUrl,
    resolveFleetNotesUrl,
    resolveUpstreamSealApplyDecision,
    resolveUpstreamSealConfig,
    runUpstreamSealTick,
    startUpstreamSealSubscriber,
    tipHasReleaseNotes,
    type UpstreamSealConfig,
} from './upstreamSeal'
import { readSealedFleetSoupTip, soupTipToUpgradeOffer, type SoupManifest } from './soupArtifact'
import { clearFleetUpgradeAlertNotifiersForTests } from './fleetUpgradeNotify'

const tipSha = 'a'.repeat(64)
const diskSha = 'b'.repeat(64)

const manifest: SoupManifest = {
    schema: 1,
    tag: 'hapi-soup-v2026.10.13-deadbeef',
    composedTipSha: 'deadbeef',
    binaries: [
        {
            target: 'bun-linux-x64-baseline',
            platform: 'linux',
            arch: 'x64',
            variant: 'baseline',
            path: 'linux-x64-baseline/hapi',
            sha256: tipSha,
            sizeBytes: 12,
        },
    ],
}

describe('resolveFleetNotesUrl', () => {
    it('maps GH releases/download manifest to sibling NOTES.md', () => {
        expect(
            resolveFleetNotesUrl(
                'https://github.com/heavygee/hapi/releases/download/hapi-fleet/manifest.json',
            ),
        ).toBe('https://github.com/heavygee/hapi/releases/download/hapi-fleet/NOTES.md')
    })
})

describe('tipHasReleaseNotes', () => {
    it('is false when NOTES.md missing or blank', () => {
        const dir = mkdtempSync(join(tmpdir(), 'notes-check-'))
        try {
            expect(tipHasReleaseNotes(dir)).toBe(false)
            writeFileSync(join(dir, 'NOTES.md'), '  \n')
            expect(tipHasReleaseNotes(dir)).toBe(false)
            writeFileSync(join(dir, 'NOTES.md'), '### Changes\n\n- feat\n')
            expect(tipHasReleaseNotes(dir)).toBe(true)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('downloadFleetNotesToTip', () => {
    it('fail-closes when NOTES stay unavailable (#304)', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'notes-dl-'))
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async () =>
            new Response('gone', { status: 404 })) as unknown as typeof fetch
        try {
            await expect(
                downloadFleetNotesToTip(
                    'https://github.com/heavygee/hapi/releases/download/hapi-fleet/manifest.json',
                    dir,
                    1,
                ),
            ).rejects.toThrow(/NOTES\.md required/)
            expect(tipHasReleaseNotes(dir)).toBe(false)
        } finally {
            globalThis.fetch = originalFetch
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('writes NOTES.md when the channel serves them', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'notes-ok-'))
        const body = '### Changes\n\n- feat: notes required (#304)\n'
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async () =>
            new Response(body, { status: 200 })) as unknown as typeof fetch
        try {
            await downloadFleetNotesToTip(
                'https://github.com/heavygee/hapi/releases/download/hapi-fleet/manifest.json',
                dir,
                1,
            )
            expect(tipHasReleaseNotes(dir)).toBe(true)
            expect(readFileSync(join(dir, 'NOTES.md'), 'utf8')).toContain('#304')
        } finally {
            globalThis.fetch = originalFetch
            rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('resolveUpstreamSealApplyDecision', () => {
    it('env kill-switch wins over auto policy', () => {
        const d = resolveUpstreamSealApplyDecision({
            env: { HAPI_UPSTREAM_SEAL_APPLY: '0' },
            policy: 'auto',
        })
        expect(d.apply).toBe(false)
        expect(d.reason).toMatch(/HAPI_UPSTREAM_SEAL_APPLY/)
    })

    it('auto policy materializes when env unset', () => {
        const d = resolveUpstreamSealApplyDecision({ env: {}, policy: 'auto' })
        expect(d.apply).toBe(true)
    })

    it('alert stages tip when env unset (offer notes; no auto-apply)', () => {
        const d = resolveUpstreamSealApplyDecision({ env: {}, policy: 'alert' })
        expect(d.apply).toBe(true)
        expect(d.reason).toMatch(/stage tip for offer/)
    })

    it('silent does not materialize when env unset', () => {
        expect(resolveUpstreamSealApplyDecision({ env: {}, policy: 'silent' }).apply).toBe(false)
    })

    it('env kill-switch wins over alert staging', () => {
        const d = resolveUpstreamSealApplyDecision({
            env: { HAPI_UPSTREAM_SEAL_APPLY: '0' },
            policy: 'alert',
        })
        expect(d.apply).toBe(false)
        expect(d.reason).toMatch(/HAPI_UPSTREAM_SEAL_APPLY/)
    })
})

describe('resolveUpstreamSealConfig', () => {
    it('returns null when unset', () => {
        expect(resolveUpstreamSealConfig({})).toBeNull()
    })

    it('builds GH manifest URL from named seal tag', () => {
        const cfg = resolveUpstreamSealConfig(
            { HAPI_UPSTREAM_SEAL_TAG: 'hapi-soup-v2026.10.13-bc936f2' },
            { policy: 'auto' },
        )
        expect(cfg?.manifestUrl).toContain(
            'releases/download/hapi-soup-v2026.10.13-bc936f2/manifest.json',
        )
        expect(cfg?.apply).toBe(true)
        expect(cfg?.policy).toBe('auto')
    })

    it('prefers explicit URL over tag', () => {
        const cfg = resolveUpstreamSealConfig({
            HAPI_UPSTREAM_SEAL_URL: 'https://artifacts.example/fleet-latest/manifest.json',
            HAPI_UPSTREAM_SEAL_TAG: 'hapi-soup-v2026.10.13-bc936f2',
        }, { policy: 'auto' })
        expect(cfg?.manifestUrl).toBe('https://artifacts.example/fleet-latest/manifest.json')
    })

    it('alert policy stages tip when env unset (offer notes path)', () => {
        const cfg = resolveUpstreamSealConfig(
            { HAPI_UPSTREAM_SEAL_URL: 'https://artifacts.example/fleet-latest/manifest.json' },
            { policy: 'alert' },
        )
        expect(cfg?.apply).toBe(true)
        expect(cfg?.applyReason).toMatch(/fleetUpgradePolicy=alert/)
        expect(cfg?.applyReason).toMatch(/stage tip for offer/)
    })

    it('silent policy disables apply even when env unset', () => {
        const cfg = resolveUpstreamSealConfig(
            { HAPI_UPSTREAM_SEAL_URL: 'https://artifacts.example/fleet-latest/manifest.json' },
            { policy: 'silent' },
        )
        expect(cfg?.apply).toBe(false)
        expect(cfg?.applyReason).toMatch(/fleetUpgradePolicy=silent/)
    })
})

describe('assertUpstreamSealUrlSafe', () => {
    it('refuses file: under local artifacts root', () => {
        expect(() =>
            assertUpstreamSealUrlSafe('file:///var/lib/hapi/soup-artifacts/fleet-latest/manifest.json', {
                artifactsRoot: '/var/lib/hapi/soup-artifacts',
            }),
        ).toThrow(/ouroboros/)
    })

    it('allows remote https', () => {
        expect(() =>
            assertUpstreamSealUrlSafe('https://oos.example/soup-artifacts/fleet-latest/manifest.json', {
                artifactsRoot: '/var/lib/hapi/soup-artifacts',
                publicUrl: 'https://ninja.example',
            }),
        ).not.toThrow()
    })

    it('refuses same-host public URL soup path', () => {
        expect(() =>
            assertUpstreamSealUrlSafe('https://hub.example/soup-artifacts/fleet-latest/manifest.json', {
                artifactsRoot: '/var/lib/hapi/soup-artifacts',
                publicUrl: 'https://hub.example',
            }),
        ).toThrow(/ouroboros/)
    })
})

describe('decideUpstreamSealNewness', () => {
    it('is new when digests differ', () => {
        const d = decideUpstreamSealNewness({
            manifest,
            platform: 'linux',
            arch: 'x64',
            onDiskSha256: diskSha,
        })
        expect(d.action).toBe('new')
        expect(d.remoteSha256).toBe(tipSha)
    })

    it('is current when digests match even if tags differ', () => {
        const d = decideUpstreamSealNewness({
            manifest: { ...manifest, tag: 'hapi-soup-v2099.01.01-fffff' },
            platform: 'linux',
            arch: 'x64',
            onDiskSha256: tipSha,
        })
        expect(d.action).toBe('current')
    })

    it('fails closed on bad schema', () => {
        const d = decideUpstreamSealNewness({
            manifest: { ...manifest, schema: 99 },
            platform: 'linux',
            arch: 'x64',
            onDiskSha256: tipSha,
        })
        expect(d.action).toBe('error')
    })
})

describe('gh / binary URL mapping', () => {
    it('maps linux baseline path to GH asset', () => {
        expect(ghAssetNameForBinaryPath('linux-x64-baseline/hapi')).toBe('hapi-linux-x64-baseline')
    })

    it('rewrites GH release download URL to asset name', () => {
        const url = resolveBinaryDownloadUrl(
            'https://github.com/heavygee/hapi/releases/download/hapi-soup-v1/manifest.json',
            manifest.binaries[0]!,
        )
        expect(url).toContain('/hapi-linux-x64-baseline')
        expect(url).not.toContain('manifest.json')
    })

    it('uses tip-relative path for HTTP mirrors', () => {
        const url = resolveBinaryDownloadUrl(
            'https://artifacts.example/fleet-latest/manifest.json',
            manifest.binaries[0]!,
        )
        expect(url).toBe('https://artifacts.example/fleet-latest/linux-x64-baseline/hapi')
    })
})

describe('runUpstreamSealTick', () => {
    let root = ''

    afterEach(() => {
        if (root) {
            rmSync(root, { recursive: true, force: true })
            root = ''
        }
    })

    it('materializes when digest-new', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-'))
        const bytes = Buffer.from('seal-payload-xyz')
        const sha = createHash('sha256').update(bytes).digest('hex')
        const m: SoupManifest = {
            schema: 1,
            tag: 'hapi-soup-v2026.10.13-ticktest',
            composedTipSha: 'tick',
            binaries: [
                {
                    target: 'bun-linux-x64-baseline',
                    platform: 'linux',
                    arch: 'x64',
                    variant: 'baseline',
                    path: 'linux-x64-baseline/hapi',
                    sha256: sha,
                    sizeBytes: bytes.length,
                },
            ],
        }

        const oldTag = 'hapi-soup-v2026.10.13-oldold'
        const oldDir = join(root, oldTag, 'linux-x64-baseline')
        mkdirSync(oldDir, { recursive: true })
        writeFileSync(join(oldDir, 'hapi'), 'old-bytes')
        writeFileSync(
            join(root, oldTag, 'manifest.json'),
            JSON.stringify({
                schema: 1,
                tag: oldTag,
                composedTipSha: 'old',
                binaries: [
                    {
                        target: 'bun-linux-x64-baseline',
                        platform: 'linux',
                        arch: 'x64',
                        variant: 'baseline',
                        path: 'linux-x64-baseline/hapi',
                        sha256: 'c'.repeat(64),
                        sizeBytes: 9,
                    },
                ],
            }),
        )
        symlinkSync(oldTag, join(root, 'latest'))
        writeFileSync(join(root, 'latest-tag.txt'), `${oldTag}\n`)

        const config: UpstreamSealConfig = {
            manifestUrl: 'https://example.test/fleet-latest/manifest.json',
            pollIntervalMs: 60_000,
            artifactsRoot: root,
            platform: 'linux',
            arch: 'x64',
            publicUrl: null,
            apply: true,
            policy: 'auto',
            applyReason: 'fleetUpgradePolicy=auto',
        }

        const tick = await runUpstreamSealTick({
            config,
            fetchManifest: async () => m,
            materialize: async (opts) => {
                const tipDir = join(opts.artifactsRoot, opts.manifest.tag)
                mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
                writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify(opts.manifest))
                writeFileSync(join(tipDir, opts.binary.path), bytes)
                const got = createHash('sha256').update(bytes).digest('hex')
                if (got !== opts.binary.sha256) throw new Error('digest mismatch')
                for (const name of ['latest', 'fleet-latest']) {
                    try {
                        rmSync(join(opts.artifactsRoot, name), { force: true })
                    } catch {
                        /* */
                    }
                    symlinkSync(opts.manifest.tag, join(opts.artifactsRoot, name))
                }
                writeFileSync(join(opts.artifactsRoot, 'latest-tag.txt'), `${opts.manifest.tag}\n`)
                writeFileSync(join(opts.artifactsRoot, 'fleet-latest-tag.txt'), `${opts.manifest.tag}\n`)
                return { tipDir, onDiskSha256: got }
            },
        })

        expect(tick.action).toBe('new')
        expect(tick.materialized).toBe(true)
        expect(readFileSync(join(root, 'fleet-latest-tag.txt'), 'utf8').trim()).toBe(
            'hapi-soup-v2026.10.13-ticktest',
        )
    })

    it('holds materialize when apply=false (silent / kill-switch)', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-hold-'))
        const config: UpstreamSealConfig = {
            manifestUrl: 'https://example.test/fleet-latest/manifest.json',
            pollIntervalMs: 60_000,
            artifactsRoot: root,
            platform: 'linux',
            arch: 'x64',
            publicUrl: null,
            apply: false,
            policy: 'silent',
            applyReason: 'fleetUpgradePolicy=silent (materialize only when auto or alert)',
        }
        const tick = await runUpstreamSealTick({
            config,
            fetchManifest: async () => manifest,
            materialize: async () => {
                throw new Error('must not materialize')
            },
        })
        expect(tick.action).toBe('new')
        expect(tick.materialized).toBe(false)
        expect(tick.reason).toMatch(/fleetUpgradePolicy=silent/)
    })

    it('stages tip under alert policy so offer can carry release notes', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-alert-stage-'))
        let materializeCalls = 0
        const config: UpstreamSealConfig = {
            manifestUrl: 'https://example.test/fleet-latest/manifest.json',
            pollIntervalMs: 60_000,
            artifactsRoot: root,
            platform: 'linux',
            arch: 'x64',
            publicUrl: null,
            apply: true,
            policy: 'alert',
            applyReason: 'fleetUpgradePolicy=alert (stage tip for offer; no auto-apply)',
        }
        const tick = await runUpstreamSealTick({
            config,
            fetchManifest: async () => manifest,
            materialize: async (opts) => {
                materializeCalls += 1
                const tipDir = join(opts.artifactsRoot, opts.manifest.tag)
                mkdirSync(tipDir, { recursive: true })
                writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify(opts.manifest))
                writeFileSync(join(tipDir, 'NOTES.md'), '# offered tip\n')
                return { tipDir, onDiskSha256: tipSha }
            },
        })
        expect(tick.action).toBe('new')
        expect(tick.materialized).toBe(true)
        expect(materializeCalls).toBe(1)
        expect(tick.tag).toBe(manifest.tag)
    })

    it('promotes fleet-latest when hub digest matches but remote tag/secondaries moved', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-promote-'))
        const x64Bytes = Buffer.from('same-hub-bytes')
        const oldArm = Buffer.from('old-arm-bytes')
        const newArm = Buffer.from('new-arm-bytes')
        const x64Sha = createHash('sha256').update(x64Bytes).digest('hex')
        const oldArmSha = createHash('sha256').update(oldArm).digest('hex')
        const newArmSha = createHash('sha256').update(newArm).digest('hex')
        const oldTag = 'hapi-soup-v2026.12.05-old'
        const newTag = 'hapi-soup-v2026.12.05-new'

        const oldDir = join(root, oldTag)
        mkdirSync(join(oldDir, 'linux-x64-baseline'), { recursive: true })
        mkdirSync(join(oldDir, 'linux-arm64'), { recursive: true })
        writeFileSync(join(oldDir, 'linux-x64-baseline', 'hapi'), x64Bytes)
        writeFileSync(join(oldDir, 'linux-arm64', 'hapi'), oldArm)
        writeFileSync(join(oldDir, 'manifest.json'), JSON.stringify({
            schema: 1, tag: oldTag, composedTipSha: 'old',
            binaries: [
                { target: 'bun-linux-x64-baseline', platform: 'linux', arch: 'x64', variant: 'baseline', path: 'linux-x64-baseline/hapi', sha256: x64Sha, sizeBytes: x64Bytes.length },
                { target: 'bun-linux-arm64', platform: 'linux', arch: 'arm64', variant: 'baseline', path: 'linux-arm64/hapi', sha256: oldArmSha, sizeBytes: oldArm.length },
            ],
        }))
        writeFileSync(join(oldDir, 'NOTES.md'), '# old\n')
        symlinkSync(oldTag, join(root, 'fleet-latest'))
        writeFileSync(join(root, 'fleet-latest-tag.txt'), `${oldTag}\n`)

        const remote: SoupManifest = {
            schema: 1,
            tag: newTag,
            composedTipSha: 'new',
            binaries: [
                { target: 'bun-linux-x64-baseline', platform: 'linux', arch: 'x64', variant: 'baseline', path: 'linux-x64-baseline/hapi', sha256: x64Sha, sizeBytes: x64Bytes.length },
                { target: 'bun-linux-arm64', platform: 'linux', arch: 'arm64', variant: 'baseline', path: 'linux-arm64/hapi', sha256: newArmSha, sizeBytes: newArm.length },
            ],
        }
        expect(sealedTipNeedsTagPromote(root, remote).needed).toBe(true)

        let materializeCalls = 0
        const tick = await runUpstreamSealTick({
            config: {
                manifestUrl: 'https://example.test/fleet-latest/manifest.json',
                pollIntervalMs: 60_000,
                artifactsRoot: root,
                platform: 'linux',
                arch: 'x64',
                publicUrl: null,
                apply: true,
                policy: 'auto',
                applyReason: 'fleetUpgradePolicy=auto',
            },
            fetchManifest: async () => remote,
            materialize: async (opts) => {
                materializeCalls += 1
                const tipDir = join(opts.artifactsRoot, opts.manifest.tag)
                mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
                mkdirSync(join(tipDir, 'linux-arm64'), { recursive: true })
                writeFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'), x64Bytes)
                writeFileSync(join(tipDir, 'linux-arm64', 'hapi'), newArm)
                writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify(opts.manifest))
                writeFileSync(join(tipDir, 'NOTES.md'), '# new\n')
                for (const name of ['latest', 'fleet-latest']) {
                    try { rmSync(join(opts.artifactsRoot, name), { force: true }) } catch { /* */ }
                    symlinkSync(opts.manifest.tag, join(opts.artifactsRoot, name))
                }
                writeFileSync(join(opts.artifactsRoot, 'fleet-latest-tag.txt'), `${opts.manifest.tag}\n`)
                return { tipDir, onDiskSha256: x64Sha }
            },
        })
        expect(tick.action).toBe('current')
        expect(tick.materialized).toBe(true)
        expect(materializeCalls).toBe(1)
        expect(readFileSync(join(root, 'fleet-latest-tag.txt'), 'utf8').trim()).toBe(newTag)
    })

    it('retries missing secondary platform binaries on a current tip', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-secondary-'))
        const x64Bytes = Buffer.from('hub-platform-bytes')
        const armBytes = Buffer.from('arm64-platform-bytes')
        const x64Sha = createHash('sha256').update(x64Bytes).digest('hex')
        const armSha = createHash('sha256').update(armBytes).digest('hex')
        const tag = 'hapi-soup-v2026.12.05-secondary'
        const multi: SoupManifest = {
            schema: 1,
            tag,
            composedTipSha: 'secondary',
            binaries: [
                {
                    target: 'bun-linux-x64-baseline',
                    platform: 'linux',
                    arch: 'x64',
                    variant: 'baseline',
                    path: 'linux-x64-baseline/hapi',
                    sha256: x64Sha,
                    sizeBytes: x64Bytes.length,
                },
                {
                    target: 'bun-linux-arm64',
                    platform: 'linux',
                    arch: 'arm64',
                    variant: 'baseline',
                    path: 'linux-arm64/hapi',
                    sha256: armSha,
                    sizeBytes: armBytes.length,
                },
            ],
        }

        const tipDir = join(root, tag)
        mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
        writeFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'), x64Bytes)
        writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify(multi))
        writeFileSync(join(tipDir, 'NOTES.md'), '# already present\n')
        symlinkSync(tag, join(root, 'fleet-latest'))
        writeFileSync(join(root, 'fleet-latest-tag.txt'), `${tag}\n`)

        expect(listMissingSealBinaryEntries(tipDir, multi).map((e) => e.path)).toEqual([
            'linux-arm64/hapi',
        ])

        const originalFetch = globalThis.fetch
        let armFetches = 0
        globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
            const url = String(input)
            if (url.includes('linux-arm64')) {
                armFetches += 1
                return new Response(armBytes, { status: 200 })
            }
            return new Response('not found', { status: 404 })
        }) as unknown as typeof fetch

        try {
            const config: UpstreamSealConfig = {
                manifestUrl: 'https://example.test/fleet-latest/manifest.json',
                pollIntervalMs: 60_000,
                artifactsRoot: root,
                platform: 'linux',
                arch: 'x64',
                publicUrl: null,
                apply: true,
                policy: 'auto',
                applyReason: 'fleetUpgradePolicy=auto',
            }

            const first = await runUpstreamSealTick({
                config,
                fetchManifest: async () => multi,
                materialize: async () => {
                    throw new Error('must not re-materialize whole tip')
                },
            })
            expect(first.action).toBe('current')
            expect(first.materialized).toBe(true)
            expect(first.reason).toMatch(/secondary platform/)
            expect(armFetches).toBe(1)
            expect(existsSync(join(tipDir, 'linux-arm64', 'hapi'))).toBe(true)

            // Second poll: secondary present → no further fetch, still current.
            const second = await runUpstreamSealTick({
                config,
                fetchManifest: async () => multi,
                materialize: async () => {
                    throw new Error('must not re-materialize whole tip')
                },
            })
            expect(second.action).toBe('current')
            expect(second.materialized).toBe(false)
            expect(armFetches).toBe(1)
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('updates tip manifest.json when a same-tag secondary digest changes (#360 P2)', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-secondary-digest-'))
        const x64Bytes = Buffer.from('hub-platform-bytes')
        const oldArm = Buffer.from('arm64-old-bytes')
        const newArm = Buffer.from('arm64-new-bytes')
        const x64Sha = createHash('sha256').update(x64Bytes).digest('hex')
        const oldArmSha = createHash('sha256').update(oldArm).digest('hex')
        const newArmSha = createHash('sha256').update(newArm).digest('hex')
        const tag = 'hapi-soup-v2026.12.07-secondary-digest'
        const staleManifest: SoupManifest = {
            schema: 1,
            tag,
            composedTipSha: 'stale-arm',
            binaries: [
                {
                    target: 'bun-linux-x64-baseline',
                    platform: 'linux',
                    arch: 'x64',
                    variant: 'baseline',
                    path: 'linux-x64-baseline/hapi',
                    sha256: x64Sha,
                    sizeBytes: x64Bytes.length,
                },
                {
                    target: 'bun-linux-arm64',
                    platform: 'linux',
                    arch: 'arm64',
                    variant: 'baseline',
                    path: 'linux-arm64/hapi',
                    sha256: oldArmSha,
                    sizeBytes: oldArm.length,
                },
            ],
        }
        const remoteManifest: SoupManifest = {
            ...staleManifest,
            composedTipSha: 'new-arm',
            binaries: [
                staleManifest.binaries![0]!,
                {
                    ...staleManifest.binaries![1]!,
                    sha256: newArmSha,
                    sizeBytes: newArm.length,
                },
            ],
        }

        const tipDir = join(root, tag)
        mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
        mkdirSync(join(tipDir, 'linux-arm64'), { recursive: true })
        writeFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'), x64Bytes)
        writeFileSync(join(tipDir, 'linux-arm64', 'hapi'), oldArm)
        writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify(staleManifest))
        writeFileSync(join(tipDir, 'NOTES.md'), '# already present\n')
        symlinkSync(tag, join(root, 'fleet-latest'))
        writeFileSync(join(root, 'fleet-latest-tag.txt'), `${tag}\n`)

        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
            const url = String(input)
            if (url.includes('linux-arm64')) {
                return new Response(newArm, { status: 200 })
            }
            return new Response('not found', { status: 404 })
        }) as unknown as typeof fetch

        try {
            const config: UpstreamSealConfig = {
                manifestUrl: 'https://example.test/fleet-latest/manifest.json',
                pollIntervalMs: 60_000,
                artifactsRoot: root,
                platform: 'linux',
                arch: 'x64',
                publicUrl: null,
                apply: true,
                policy: 'auto',
                applyReason: 'fleetUpgradePolicy=auto',
            }

            const tick = await runUpstreamSealTick({
                config,
                fetchManifest: async () => remoteManifest,
                materialize: async () => {
                    throw new Error('must not re-materialize whole tip')
                },
            })
            expect(tick.action).toBe('current')
            expect(tick.materialized).toBe(true)
            expect(createHash('sha256').update(readFileSync(join(tipDir, 'linux-arm64', 'hapi'))).digest('hex'))
                .toBe(newArmSha)

            const tipManifest = JSON.parse(readFileSync(join(tipDir, 'manifest.json'), 'utf8')) as SoupManifest
            expect(tipManifest.binaries?.find((b) => b.path === 'linux-arm64/hapi')?.sha256).toBe(newArmSha)

            const tip = readSealedFleetSoupTip(root)
            expect(tip).not.toBeNull()
            const offer = soupTipToUpgradeOffer(tip!, 'linux', 'arm64')
            expect(offer?.artifact?.sha256).toBe(newArmSha)
            expect(offer?.targetGeneration).toBe(`${tip!.tag}:${newArmSha}`)
        } finally {
            globalThis.fetch = originalFetch
        }
    })
})

describe('materializeUpstreamSeal publish order (#360 P2)', () => {
    let root = ''
    afterEach(() => {
        if (root) rmSync(root, { recursive: true, force: true })
        root = ''
    })

    it('keeps the prior tip manifest until the refreshed binary is verified', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-publish-order-'))
        const oldBytes = Buffer.from('old-same-tag-bytes')
        const newBytes = Buffer.from('new-same-tag-bytes')
        const oldSha = createHash('sha256').update(oldBytes).digest('hex')
        const newSha = createHash('sha256').update(newBytes).digest('hex')
        const tag = 'hapi-soup-v2026.12.08-same-tag-refresh'
        const tipDir = join(root, tag)
        mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
        writeFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'), oldBytes)
        const staleManifest: SoupManifest = {
            schema: 1,
            tag,
            composedTipSha: 'old',
            binaries: [{
                target: 'bun-linux-x64-baseline',
                platform: 'linux',
                arch: 'x64',
                variant: 'baseline',
                path: 'linux-x64-baseline/hapi',
                sha256: oldSha,
                sizeBytes: oldBytes.length,
            }],
            releaseNotes: 'stale notes',
        }
        writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify(staleManifest))
        writeFileSync(join(tipDir, 'NOTES.md'), 'stale notes\n')
        symlinkSync(tag, join(root, 'fleet-latest'))
        writeFileSync(join(root, 'fleet-latest-tag.txt'), `${tag}\n`)

        let sawManifestDuringDownload = ''
        const originalFetch = globalThis.fetch
        globalThis.fetch = (async () => {
            sawManifestDuringDownload = readFileSync(join(tipDir, 'manifest.json'), 'utf8')
            return new Response(newBytes, { status: 200 })
        }) as unknown as typeof fetch

        try {
            const remote: SoupManifest = {
                ...staleManifest,
                composedTipSha: 'new',
                releaseNotes: 'fresh notes',
                binaries: [{
                    ...staleManifest.binaries![0]!,
                    sha256: newSha,
                    sizeBytes: newBytes.length,
                }],
            }
            await materializeUpstreamSeal({
                manifestUrl: 'https://example.test/fleet-latest/manifest.json',
                manifest: remote,
                binary: remote.binaries![0]!,
                artifactsRoot: root,
            })
            expect(JSON.parse(sawManifestDuringDownload).binaries[0].sha256).toBe(oldSha)
            const published = JSON.parse(readFileSync(join(tipDir, 'manifest.json'), 'utf8')) as SoupManifest
            expect(published.binaries![0]!.sha256).toBe(newSha)
            expect(createHash('sha256').update(readFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'))).digest('hex'))
                .toBe(newSha)
        } finally {
            globalThis.fetch = originalFetch
        }
    })
})

describe('startUpstreamSealSubscriber alert notify', () => {
    afterEach(() => {
        clearFleetUpgradeAlertNotifiersForTests()
    })

    it('fires external alert once per tag when policy is alert and tip is new', async () => {
        const alerts: (string | undefined)[] = []
        const config: UpstreamSealConfig = {
            manifestUrl: 'https://example.test/fleet-latest/manifest.json',
            pollIntervalMs: 60_000,
            artifactsRoot: '/tmp/unused-seal-alert',
            platform: 'linux',
            arch: 'x64',
            publicUrl: null,
            apply: true,
            policy: 'alert',
            applyReason: 'fleetUpgradePolicy=alert (stage tip for offer; no auto-apply)',
        }
        let ticks = 0
        const sub = startUpstreamSealSubscriber({
            config,
            runTick: async () => {
                ticks += 1
                return {
                    action: 'new',
                    reason: 'digest differs (fleetUpgradePolicy=alert)',
                    tag: manifest.tag,
                    remoteSha256: tipSha,
                    // Staging for offer notes must not suppress external notify
                    materialized: true,
                }
            },
            onAlert: async (event) => {
                alerts.push(event.tag)
            },
        })
        // Initial tick is async; wait for it (+ a second manual interval is not needed —
        // call stop after the first settle, then prove dedupe by running another tick via
        // a fresh subscriber would re-alert; instead wait and assert single fire).
        await new Promise((r) => setTimeout(r, 30))
        expect(ticks).toBeGreaterThanOrEqual(1)
        expect(alerts).toEqual([manifest.tag])
        // Second in-process tick with same tag must not re-alert (dedupe).
        // Force another tick by constructing a second subscriber that shares no state —
        // dedupe is per-subscriber. Re-check by awaiting a bit: interval is 60s so no
        // second tick. Stop.
        sub.stop()
        expect(alerts).toEqual([manifest.tag])
    })

    it('does not alert when policy is silent', async () => {
        const alerts: (string | undefined)[] = []
        const config: UpstreamSealConfig = {
            manifestUrl: 'https://example.test/fleet-latest/manifest.json',
            pollIntervalMs: 60_000,
            artifactsRoot: '/tmp/unused-seal-silent',
            platform: 'linux',
            arch: 'x64',
            publicUrl: null,
            apply: false,
            policy: 'silent',
            applyReason: 'fleetUpgradePolicy=silent (materialize only when auto or alert)',
        }
        const sub = startUpstreamSealSubscriber({
            config,
            runTick: async () => ({
                action: 'new',
                reason: 'digest differs',
                tag: manifest.tag,
                remoteSha256: tipSha,
                materialized: false,
            }),
            onAlert: async (event) => {
                alerts.push(event.tag)
            },
        })
        await new Promise((r) => setTimeout(r, 30))
        sub.stop()
        expect(alerts).toEqual([])
    })

    it('getPolicy re-evaluates apply each tick (#360 P1)', async () => {
        const seen: boolean[] = []
        let policy: 'silent' | 'auto' = 'silent'
        const config: UpstreamSealConfig = {
            manifestUrl: 'https://example.test/fleet-latest/manifest.json',
            pollIntervalMs: 60_000,
            artifactsRoot: '/tmp/unused-seal-policy',
            platform: 'linux',
            arch: 'x64',
            publicUrl: null,
            apply: false,
            policy: 'silent',
            applyReason: 'startup snapshot silent',
        }
        const sub = startUpstreamSealSubscriber({
            config,
            getPolicy: () => policy,
            runTick: async ({ config: cfg }) => {
                seen.push(cfg.apply)
                return {
                    action: 'new',
                    reason: cfg.applyReason,
                    tag: manifest.tag,
                    remoteSha256: tipSha,
                    materialized: false,
                }
            },
        })
        await new Promise((r) => setTimeout(r, 30))
        expect(seen[0]).toBe(false)
        policy = 'auto'
        // Force another tick via a second subscriber-shaped call: stop and start
        // with shared getPolicy — use runTick capture by stopping and recreating.
        sub.stop()
        const seen2: boolean[] = []
        const sub2 = startUpstreamSealSubscriber({
            config,
            getPolicy: () => policy,
            runTick: async ({ config: cfg }) => {
                seen2.push(cfg.apply)
                return {
                    action: 'new',
                    reason: cfg.applyReason,
                    tag: manifest.tag,
                    remoteSha256: tipSha,
                    materialized: cfg.apply,
                }
            },
        })
        await new Promise((r) => setTimeout(r, 30))
        sub2.stop()
        expect(seen2[0]).toBe(true)
    })

    it('getPolicy alert stages tip (apply=true) without requiring auto', async () => {
        const seen: { apply: boolean; policy: string }[] = []
        const config: UpstreamSealConfig = {
            manifestUrl: 'https://example.test/fleet-latest/manifest.json',
            pollIntervalMs: 60_000,
            artifactsRoot: '/tmp/unused-seal-alert-policy',
            platform: 'linux',
            arch: 'x64',
            publicUrl: null,
            apply: false,
            policy: 'silent',
            applyReason: 'startup snapshot',
        }
        const sub = startUpstreamSealSubscriber({
            config,
            getPolicy: () => 'alert',
            runTick: async ({ config: cfg }) => {
                seen.push({ apply: cfg.apply, policy: cfg.policy })
                return {
                    action: 'new',
                    reason: cfg.applyReason,
                    tag: manifest.tag,
                    remoteSha256: tipSha,
                    materialized: cfg.apply,
                }
            },
        })
        await new Promise((r) => setTimeout(r, 30))
        sub.stop()
        expect(seen[0]).toEqual({ apply: true, policy: 'alert' })
    })
})
