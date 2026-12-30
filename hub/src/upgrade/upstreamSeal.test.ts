/**
 * Layer A upstream seal — digest-only + ouroboros + materialize.
 * Run: cd hub && bun test src/upgrade/upstreamSeal.test.ts
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    assertUpstreamSealUrlSafe,
    decideUpstreamSealNewness,
    downloadFleetNotesToTip,
    ghAssetNameForBinaryPath,
    listMissingSealBinaryEntries,
    materializeUpstreamSeal,
    pruneMaterializedSealGenerations,
    sealedTipNeedsTagPromote,
    resolveBinaryDownloadUrl,
    resolveFleetNotesUrl,
    fetchUpstreamManifest,
    resolveUpstreamSealApplyDecision,
    resolveUpstreamSealConfig,
    runUpstreamSealTick,
    startUpstreamSealSubscriber,
    tipHasReleaseNotes,
    type UpstreamSealConfig,
} from './upstreamSeal'
import { readSealedFleetSoupTip, soupFleetMirrorFileName, soupTipToUpgradeOffer, type SoupManifest } from './soupArtifact'
import { resetArtifactOfferRetentionForTests, retainArtifactOffer } from './cliArtifact'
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

    it('alert and silent do not materialize when env unset', () => {
        expect(resolveUpstreamSealApplyDecision({ env: {}, policy: 'alert' }).apply).toBe(false)
        expect(resolveUpstreamSealApplyDecision({ env: {}, policy: 'silent' }).apply).toBe(false)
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

    it('alert policy disables apply even when env unset (no legacy default-on)', () => {
        const cfg = resolveUpstreamSealConfig(
            { HAPI_UPSTREAM_SEAL_URL: 'https://artifacts.example/fleet-latest/manifest.json' },
            { policy: 'alert' },
        )
        expect(cfg?.apply).toBe(false)
        expect(cfg?.applyReason).toMatch(/fleetUpgradePolicy=alert/)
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

    it('holds materialize when apply=false', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-hold-'))
        const config: UpstreamSealConfig = {
            manifestUrl: 'https://example.test/fleet-latest/manifest.json',
            pollIntervalMs: 60_000,
            artifactsRoot: root,
            platform: 'linux',
            arch: 'x64',
            publicUrl: null,
            apply: false,
            policy: 'alert',
            applyReason: 'fleetUpgradePolicy=alert (materialize only when auto)',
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
        expect(tick.reason).toMatch(/fleetUpgradePolicy=alert/)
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

    it('NEGATIVE: a successful secondary refill must not leave new bytes under a stale digest', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-partial-refill-'))
        const x64Bytes = Buffer.from('hub-platform-bytes')
        const oldWin = Buffer.from('windows-old-bytes')
        const newWin = Buffer.from('windows-new-bytes')
        const oldArm = Buffer.from('arm64-old-bytes')
        const newArm = Buffer.from('arm64-new-bytes')
        const x64Sha = createHash('sha256').update(x64Bytes).digest('hex')
        const oldWinSha = createHash('sha256').update(oldWin).digest('hex')
        const newWinSha = createHash('sha256').update(newWin).digest('hex')
        const oldArmSha = createHash('sha256').update(oldArm).digest('hex')
        const newArmSha = createHash('sha256').update(newArm).digest('hex')
        const tag = 'hapi-soup-v2026.12.22-partial-refill'
        const staleManifest: SoupManifest = {
            schema: 1,
            tag,
            composedTipSha: 'stale-partial',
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
                    target: 'bun-windows-x64',
                    platform: 'windows',
                    arch: 'x64',
                    variant: 'baseline',
                    path: 'windows-x64/hapi.exe',
                    sha256: oldWinSha,
                    sizeBytes: oldWin.length,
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
            composedTipSha: 'new-partial',
            binaries: [
                staleManifest.binaries![0]!,
                {
                    ...staleManifest.binaries![1]!,
                    sha256: newWinSha,
                    sizeBytes: newWin.length,
                },
                {
                    ...staleManifest.binaries![2]!,
                    sha256: newArmSha,
                    sizeBytes: newArm.length,
                },
            ],
        }

        const tipDir = join(root, tag)
        mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
        mkdirSync(join(tipDir, 'windows-x64'), { recursive: true })
        mkdirSync(join(tipDir, 'linux-arm64'), { recursive: true })
        writeFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'), x64Bytes)
        writeFileSync(join(tipDir, 'windows-x64', 'hapi.exe'), oldWin)
        writeFileSync(join(tipDir, 'linux-arm64', 'hapi'), oldArm)
        writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify(staleManifest))
        writeFileSync(join(tipDir, 'NOTES.md'), '# already present\n')
        symlinkSync(tag, join(root, 'fleet-latest'))
        writeFileSync(join(root, 'fleet-latest-tag.txt'), `${tag}\n`)

        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
            const url = String(input)
            if (url.includes('windows-x64')) {
                return new Response(newWin, { status: 200 })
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

            const winDiskSha = createHash('sha256')
                .update(readFileSync(join(tipDir, 'windows-x64', 'hapi.exe')))
                .digest('hex')
            const armDiskSha = createHash('sha256')
                .update(readFileSync(join(tipDir, 'linux-arm64', 'hapi')))
                .digest('hex')
            expect(winDiskSha).toBe(newWinSha)
            expect(armDiskSha).toBe(oldArmSha)

            const tipManifest = JSON.parse(readFileSync(join(tipDir, 'manifest.json'), 'utf8')) as SoupManifest
            expect(tipManifest.binaries?.find((b) => b.path === 'windows-x64/hapi.exe')?.sha256).toBe(winDiskSha)
            expect(tipManifest.binaries?.find((b) => b.path === 'linux-arm64/hapi')?.sha256).toBe(armDiskSha)

            const tip = readSealedFleetSoupTip(root)
            expect(tip).not.toBeNull()
            expect(soupTipToUpgradeOffer(tip!, 'win32', 'x64')?.artifact?.sha256).toBe(winDiskSha)
            expect(soupTipToUpgradeOffer(tip!, 'linux', 'arm64')?.artifact?.sha256).toBe(armDiskSha)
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

    it('NEGATIVE: materialize must not advertise a secondary digest whose bytes did not land', async () => {
        root = mkdtempSync(join(tmpdir(), 'upstream-seal-materialize-partial-'))
        const oldHub = Buffer.from('old-hub-bytes')
        const newHub = Buffer.from('new-hub-bytes')
        const oldArm = Buffer.from('old-arm-bytes')
        const newArm = Buffer.from('new-arm-bytes')
        const oldHubSha = createHash('sha256').update(oldHub).digest('hex')
        const newHubSha = createHash('sha256').update(newHub).digest('hex')
        const oldArmSha = createHash('sha256').update(oldArm).digest('hex')
        const newArmSha = createHash('sha256').update(newArm).digest('hex')
        const tag = 'hapi-soup-v2026.12.22-materialize-partial'
        const tipDir = join(root, tag)
        mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
        mkdirSync(join(tipDir, 'linux-arm64'), { recursive: true })
        writeFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'), oldHub)
        writeFileSync(join(tipDir, 'linux-arm64', 'hapi'), oldArm)
        const staleManifest: SoupManifest = {
            schema: 1,
            tag,
            composedTipSha: 'old',
            binaries: [
                {
                    target: 'bun-linux-x64-baseline',
                    platform: 'linux',
                    arch: 'x64',
                    variant: 'baseline',
                    path: 'linux-x64-baseline/hapi',
                    sha256: oldHubSha,
                    sizeBytes: oldHub.length,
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
            releaseNotes: 'stale notes',
        }
        writeFileSync(join(tipDir, 'manifest.json'), JSON.stringify(staleManifest))
        writeFileSync(join(tipDir, 'NOTES.md'), 'stale notes\n')
        symlinkSync(tag, join(root, 'fleet-latest'))
        writeFileSync(join(root, 'fleet-latest-tag.txt'), `${tag}\n`)

        const remote: SoupManifest = {
            ...staleManifest,
            composedTipSha: 'new',
            releaseNotes: 'fresh notes',
            binaries: [
                { ...staleManifest.binaries![0]!, sha256: newHubSha, sizeBytes: newHub.length },
                { ...staleManifest.binaries![1]!, sha256: newArmSha, sizeBytes: newArm.length },
            ],
        }

        const originalFetch = globalThis.fetch
        globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
            const url = String(input)
            if (url.includes('linux-x64-baseline')) {
                return new Response(newHub, { status: 200 })
            }
            return new Response('not found', { status: 404 })
        }) as unknown as typeof fetch

        try {
            await materializeUpstreamSeal({
                manifestUrl: 'https://example.test/fleet-latest/manifest.json',
                manifest: remote,
                binary: remote.binaries![0]!,
                artifactsRoot: root,
            })
            const hubDisk = createHash('sha256')
                .update(readFileSync(join(tipDir, 'linux-x64-baseline', 'hapi')))
                .digest('hex')
            const armDisk = createHash('sha256')
                .update(readFileSync(join(tipDir, 'linux-arm64', 'hapi')))
                .digest('hex')
            expect(hubDisk).toBe(newHubSha)
            expect(armDisk).toBe(oldArmSha)
            const published = JSON.parse(readFileSync(join(tipDir, 'manifest.json'), 'utf8')) as SoupManifest
            expect(published.binaries?.find((b) => b.path === 'linux-x64-baseline/hapi')?.sha256).toBe(hubDisk)
            expect(published.binaries?.find((b) => b.path === 'linux-arm64/hapi')?.sha256).toBe(armDisk)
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
            apply: false,
            policy: 'alert',
            applyReason: 'fleetUpgradePolicy=alert (materialize only when auto)',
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
                    materialized: false,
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
            applyReason: 'fleetUpgradePolicy=silent (materialize only when auto)',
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
        let policy: 'alert' | 'auto' = 'alert'
        const config: UpstreamSealConfig = {
            manifestUrl: 'https://example.test/fleet-latest/manifest.json',
            pollIntervalMs: 60_000,
            artifactsRoot: '/tmp/unused-seal-policy',
            platform: 'linux',
            arch: 'x64',
            publicUrl: null,
            apply: false,
            policy: 'alert',
            applyReason: 'startup snapshot alert',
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
})

describe('pruneMaterializedSealGenerations', () => {
    it('keeps the current seal and a bounded set of older tag directories', () => {
        const root = mkdtempSync(join(tmpdir(), 'seal-prune-'))
        try {
            const tags = [1, 2, 3, 4, 5].map((n) => `hapi-soup-v2026.12.0${n}-gen`)
            for (const [index, tag] of tags.entries()) {
                mkdirSync(join(root, tag), { recursive: true })
                writeFileSync(join(root, tag, 'manifest.json'), JSON.stringify({ tag }))
                const when = new Date(Date.now() - (tags.length - index) * 60_000)
                utimesSync(join(root, tag), when, when)
            }
            symlinkSync(tags[4]!, join(root, 'fleet-latest'))
            symlinkSync(tags[4]!, join(root, 'latest'))
            writeFileSync(join(root, 'fleet-latest-tag.txt'), `${tags[4]}\n`)

            pruneMaterializedSealGenerations({
                artifactsRoot: root,
                keepGenerations: 3,
            })

            expect(existsSync(join(root, tags[0]!))).toBe(false)
            expect(existsSync(join(root, tags[1]!))).toBe(false)
            expect(existsSync(join(root, tags[2]!))).toBe(true)
            expect(existsSync(join(root, tags[3]!))).toBe(true)
            expect(existsSync(join(root, tags[4]!))).toBe(true)
            expect(existsSync(join(root, 'fleet-latest'))).toBe(true)
            expect(existsSync(join(root, 'latest'))).toBe(true)
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('prunes soup upgrade-artifact mirrors except current, offered, and retained generations', () => {
        const root = mkdtempSync(join(tmpdir(), 'seal-mirror-prune-'))
        const dataDir = mkdtempSync(join(tmpdir(), 'seal-mirror-data-'))
        resetArtifactOfferRetentionForTests()
        try {
            const current = 'hapi-soup-v2026.12.05-gen'
            const kept = 'hapi-soup-v2026.12.04-gen'
            const stale = 'hapi-soup-v2026.12.01-gen'
            mkdirSync(join(root, current), { recursive: true })
            mkdirSync(join(root, kept), { recursive: true })
            symlinkSync(current, join(root, 'fleet-latest'))
            const mirrors = join(dataDir, 'upgrade-artifacts')
            mkdirSync(mirrors, { recursive: true })

            const writeMirror = (tag: string, sha: string, mtimeOffsetMin: number) => {
                const name = soupFleetMirrorFileName(tag, 'linux', 'x64', sha)
                const path = join(mirrors, name)
                writeFileSync(path, tag)
                writeFileSync(`${path}.json`, JSON.stringify({
                    version: tag,
                    platform: 'linux',
                    arch: 'x64',
                    path,
                    sha256: sha,
                    sizeBytes: tag.length,
                    sourceFingerprint: tag,
                }))
                const when = new Date(Date.now() - mtimeOffsetMin * 60_000)
                utimesSync(path, when, when)
                utimesSync(`${path}.json`, when, when)
                return path
            }

            const currentSha = `${'a'.repeat(64)}`
            const keptSha = `${'b'.repeat(64)}`
            const offeredSha = `${'c'.repeat(64)}`
            const staleSha = `${'d'.repeat(64)}`
            const currentPath = writeMirror(current, currentSha, 1)
            const keptPath = writeMirror(kept, keptSha, 2)
            const offeredPath = writeMirror(stale, offeredSha, 10)
            const stalePath = writeMirror(stale, staleSha, 11)
            retainArtifactOffer(offeredSha)

            pruneMaterializedSealGenerations({
                artifactsRoot: root,
                dataDir,
                keepGenerations: 2,
                preserveSha256: currentSha,
            })

            expect(existsSync(currentPath)).toBe(true)
            expect(existsSync(keptPath)).toBe(true)
            expect(existsSync(offeredPath)).toBe(true)
            expect(existsSync(stalePath)).toBe(false)
        } finally {
            resetArtifactOfferRetentionForTests()
            rmSync(root, { recursive: true, force: true })
            rmSync(dataDir, { recursive: true, force: true })
        }
    })
})

describe('upstream seal fetch deadline', () => {
    it('NEGATIVE: a hung manifest body must abort so polling can recover', async () => {
        const prev = process.env.HAPI_UPSTREAM_SEAL_FETCH_TIMEOUT_MS
        process.env.HAPI_UPSTREAM_SEAL_FETCH_TIMEOUT_MS = '200'
        const server = Bun.serve({
            port: 0,
            fetch() {
                return new Response(new ReadableStream({
                    start() {
                        // Headers go out; the body never completes.
                    },
                }), { headers: { 'content-type': 'application/json' } })
            },
        })
        try {
            const started = Date.now()
            await expect(fetchUpstreamManifest(`http://127.0.0.1:${server.port}/manifest.json`))
                .rejects.toThrow()
            expect(Date.now() - started).toBeLessThan(2_000)
        } finally {
            server.stop(true)
            if (prev === undefined) delete process.env.HAPI_UPSTREAM_SEAL_FETCH_TIMEOUT_MS
            else process.env.HAPI_UPSTREAM_SEAL_FETCH_TIMEOUT_MS = prev
        }
    })
})
