import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { WebAppEnv } from '../middleware/auth'
import { createUpgradeRoutes } from './upgrade'
import {
    initFleetUpgradePolicy,
    resetFleetUpgradePolicyForTests,
} from '../../upgrade/fleetUpgradePolicy'
import {
    resetFetchedSoupReleaseNotesForTests,
    setSoupReleaseNotesFetchDepsForTests,
} from '../../upgrade/soupReleaseNotesFetch'

const tmpDirs: string[] = []
const previousSoupRoot = process.env.HAPI_SOUP_ARTIFACTS_ROOT
const previousNotesFetch = process.env.HAPI_RELEASE_NOTES_FETCH

beforeEach(() => {
    // Keep route tests hermetic: a missing local tip must not hit GitHub.
    process.env.HAPI_RELEASE_NOTES_FETCH = 'off'
    resetFetchedSoupReleaseNotesForTests()
})

function makeApp(namespace = 'default') {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        c.set('userId', 1)
        await next()
    })
    app.route('/api', createUpgradeRoutes(() => null))
    return app
}

/** Tip with distinct linux vs windows digests — kill-criterion for #284. */
function writeDualPlatformTip(root: string): { tag: string; linuxSha: string; winSha: string } {
    const tag = 'hapi-soup-v2026.10.15-platform284'
    const tipDir = join(root, tag)
    const linuxBytes = 'linux-x64-baseline-bytes-for-284'
    const winBytes = 'windows-x64-bytes-for-284-a0025e8d'
    const linuxSha = createHash('sha256').update(linuxBytes).digest('hex')
    const winSha = createHash('sha256').update(winBytes).digest('hex')
    mkdirSync(join(tipDir, 'linux-x64-baseline'), { recursive: true })
    mkdirSync(join(tipDir, 'windows-x64'), { recursive: true })
    writeFileSync(join(tipDir, 'linux-x64-baseline', 'hapi'), linuxBytes)
    writeFileSync(join(tipDir, 'windows-x64', 'hapi.exe'), winBytes)
    writeFileSync(join(tipDir, 'manifest.json'), `${JSON.stringify({
        schema: 1,
        tag,
        composedTipSha: 'deadbeefplatform284',
        binaries: [
            {
                target: 'bun-linux-x64-baseline',
                platform: 'linux',
                arch: 'x64',
                variant: 'baseline',
                path: 'linux-x64-baseline/hapi',
                sha256: linuxSha,
                sizeBytes: Buffer.byteLength(linuxBytes),
            },
            {
                target: 'bun-windows-x64',
                platform: 'windows',
                arch: 'x64',
                path: 'windows-x64/hapi.exe',
                sha256: winSha,
                sizeBytes: Buffer.byteLength(winBytes),
            },
        ],
    }, null, 2)}\n`)
    symlinkSync(tag, join(root, 'latest'))
    return { tag, linuxSha, winSha }
}

afterEach(() => {
    resetFleetUpgradePolicyForTests()
    resetFetchedSoupReleaseNotesForTests()
    setSoupReleaseNotesFetchDepsForTests(null)
    if (previousSoupRoot === undefined) {
        delete process.env.HAPI_SOUP_ARTIFACTS_ROOT
    } else {
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = previousSoupRoot
    }
    if (previousNotesFetch === undefined) delete process.env.HAPI_RELEASE_NOTES_FETCH
    else process.env.HAPI_RELEASE_NOTES_FETCH = previousNotesFetch
    for (const dir of tmpDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('upgrade routes', () => {
    it('GET /upgrade/offer includes the current policy', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-'))
        tmpDirs.push(dir)
        initFleetUpgradePolicy({ dataDir: dir, persisted: 'alert' })

        const res = await makeApp().request('/api/upgrade/offer')
        expect(res.status).toBe(200)
        const body = await res.json() as { offer: { targetVersion: string }; policy: string }
        expect(body.policy).toBe('alert')
        expect(typeof body.offer.targetVersion).toBe('string')
    })

    it('PUT /upgrade/policy updates a valid policy in the default namespace', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-'))
        tmpDirs.push(dir)
        initFleetUpgradePolicy({ dataDir: dir, persisted: 'auto' })

        const res = await makeApp('default').request('/api/upgrade/policy', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ policy: 'silent' }),
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ policy: 'silent' })

        const after = await makeApp().request('/api/upgrade/offer')
        expect((await after.json() as { policy: string }).policy).toBe('silent')
    })

    it('PUT /upgrade/policy rejects non-default namespaces', async () => {
        const res = await makeApp('tenant-a').request('/api/upgrade/policy', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ policy: 'silent' }),
        })
        expect(res.status).toBe(403)
    })

    it('PUT /upgrade/policy rejects an invalid policy', async () => {
        const res = await makeApp().request('/api/upgrade/policy', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ policy: 'turbo' }),
        })
        expect(res.status).toBe(400)
    })

    it('PUT /upgrade/machine-policies/:id sets per-machine auto without changing hub default', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-'))
        tmpDirs.push(dir)
        initFleetUpgradePolicy({ dataDir: dir, persisted: 'alert' })

        const res = await makeApp('default').request('/api/upgrade/machine-policies/ninja', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ policy: 'auto' }),
        })
        expect(res.status).toBe(200)
        const body = await res.json() as {
            machineId: string
            policy: string
            effective: string
            machines: Record<string, string>
        }
        expect(body.machineId).toBe('ninja')
        expect(body.policy).toBe('auto')
        expect(body.effective).toBe('auto')
        expect(body.machines.ninja).toBe('auto')

        const offer = await makeApp().request('/api/upgrade/offer')
        expect((await offer.json() as { policy: string }).policy).toBe('alert')

        const list = await makeApp().request('/api/upgrade/machine-policies')
        expect(list.status).toBe(200)
        const listed = await list.json() as {
            hubPolicy: string
            machines: Record<string, string>
        }
        expect(listed.hubPolicy).toBe('alert')
        expect(listed.machines.ninja).toBe('auto')
    })

    it('POST /fleet/push-upgrade returns 503 when sync engine is unavailable', async () => {
        const res = await makeApp('default').request('/api/fleet/push-upgrade', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ machineIds: ['ninja'] }),
        })
        expect(res.status).toBe(503)
    })

    it('POST /fleet/push-upgrade rejects non-default namespaces', async () => {
        const res = await makeApp('tenant-a').request('/api/fleet/push-upgrade', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ machineIds: ['ninja'] }),
        })
        expect(res.status).toBe(403)
    })

    it('GET /upgrade/offer?platform=win32 returns windows tip sha, not hub linux (#284)', async () => {
        const soupRoot = mkdtempSync(join(tmpdir(), 'hapi-soup-284-'))
        const policyDir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-284-'))
        tmpDirs.push(soupRoot, policyDir)
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = soupRoot
        const { tag, linuxSha, winSha } = writeDualPlatformTip(soupRoot)
        expect(linuxSha).not.toBe(winSha)
        initFleetUpgradePolicy({ dataDir: policyDir, persisted: 'alert' })

        const linuxRes = await makeApp().request('/api/upgrade/offer?platform=linux&arch=x64')
        expect(linuxRes.status).toBe(200)
        const linuxBody = await linuxRes.json() as {
            offer: {
                targetVersion: string
                artifact?: { platform: string; arch: string; sha256: string }
            }
            availablePlatforms?: Array<{ platform: string; arch: string }>
        }
        expect(linuxBody.offer.targetVersion).toBe(tag)
        expect(linuxBody.offer.artifact?.platform).toBe('linux')
        expect(linuxBody.offer.artifact?.sha256).toBe(linuxSha)

        const winRes = await makeApp().request('/api/upgrade/offer?platform=win32&arch=x64')
        expect(winRes.status).toBe(200)
        const winBody = await winRes.json() as {
            offer: {
                targetVersion: string
                artifact?: { platform: string; arch: string; sha256: string }
            }
            availablePlatforms?: Array<{ platform: string; arch: string }>
        }
        expect(winBody.offer.targetVersion).toBe(tag)
        expect(winBody.offer.artifact?.platform).toBe('win32')
        expect(winBody.offer.artifact?.arch).toBe('x64')
        expect(winBody.offer.artifact?.sha256).toBe(winSha)
        expect(winBody.offer.artifact?.sha256).not.toBe(linuxSha)

        // Alias: platform=windows must normalize to win32 Node token
        const aliasRes = await makeApp().request('/api/upgrade/offer?platform=windows&arch=x64')
        const aliasBody = await aliasRes.json() as {
            offer: { artifact?: { platform: string; sha256: string } }
        }
        expect(aliasBody.offer.artifact?.platform).toBe('win32')
        expect(aliasBody.offer.artifact?.sha256).toBe(winSha)

        const platforms = winBody.availablePlatforms ?? []
        expect(platforms.some((p) => p.platform === 'linux' && p.arch === 'x64')).toBe(true)
        expect(platforms.some((p) => p.platform === 'win32' && p.arch === 'x64')).toBe(true)
    })

    it('GET /upgrade/offer with X-Hapi-Platform header selects win32 artifact', async () => {
        const soupRoot = mkdtempSync(join(tmpdir(), 'hapi-soup-284h-'))
        const policyDir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-284h-'))
        tmpDirs.push(soupRoot, policyDir)
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = soupRoot
        const { winSha } = writeDualPlatformTip(soupRoot)
        initFleetUpgradePolicy({ dataDir: policyDir, persisted: 'alert' })

        const res = await makeApp().request('/api/upgrade/offer', {
            headers: {
                'X-Hapi-Platform': 'win32',
                'X-Hapi-Arch': 'x64',
            },
        })
        expect(res.status).toBe(200)
        const body = await res.json() as {
            offer: { artifact?: { platform: string; sha256: string } }
        }
        expect(body.offer.artifact?.platform).toBe('win32')
        expect(body.offer.artifact?.sha256).toBe(winSha)
    })

    it('fail-closed: win32 query never returns linux artifact when tip has windows (#284)', async () => {
        const soupRoot = mkdtempSync(join(tmpdir(), 'hapi-soup-284fc-'))
        const policyDir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-284fc-'))
        tmpDirs.push(soupRoot, policyDir)
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = soupRoot
        const { linuxSha } = writeDualPlatformTip(soupRoot)
        initFleetUpgradePolicy({ dataDir: policyDir, persisted: 'alert' })

        const res = await makeApp().request('/api/upgrade/offer?platform=win32&arch=x64')
        const body = await res.json() as {
            offer: { artifact?: { platform: string; sha256: string } }
        }
        // Kill-criterion: hub-OS-only regression would return linux sha here.
        expect(body.offer.artifact?.platform).not.toBe('linux')
        expect(body.offer.artifact?.sha256).not.toBe(linuxSha)
    })

    it('unsubscribed channel=off still receives tip identity + notes (#335)', async () => {
        const soupRoot = mkdtempSync(join(tmpdir(), 'hapi-soup-335-off-'))
        const policyDir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-335-off-'))
        tmpDirs.push(soupRoot, policyDir)
        const previousChannel = process.env.HAPI_UPGRADE_CHANNEL
        const previousSeal = process.env.HAPI_UPSTREAM_SEAL_URL
        const previousSealTag = process.env.HAPI_UPSTREAM_SEAL_TAG
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = soupRoot
        process.env.HAPI_UPGRADE_CHANNEL = 'off'
        delete process.env.HAPI_UPSTREAM_SEAL_URL
        delete process.env.HAPI_UPSTREAM_SEAL_TAG
        try {
            const { tag } = writeDualPlatformTip(soupRoot)
            writeFileSync(
                join(soupRoot, tag, 'NOTES.md'),
                '### Changes\n\n- unsubscribed host knowledge path (#335)\n',
            )
            initFleetUpgradePolicy({ dataDir: policyDir, persisted: 'alert' })

            const res = await makeApp().request('/api/upgrade/offer?platform=linux&arch=x64')
            expect(res.status).toBe(200)
            const body = await res.json() as {
                offer: {
                    channel: string
                    soupTag?: string
                    releaseNotes?: string
                    artifact?: { sha256: string }
                }
            }
            expect(body.offer.channel).toBe('off')
            expect(body.offer.artifact).toBeUndefined()
            expect(body.offer.soupTag).toBe(tag)
            expect(body.offer.releaseNotes).toContain('#335')
        } finally {
            if (previousChannel === undefined) delete process.env.HAPI_UPGRADE_CHANNEL
            else process.env.HAPI_UPGRADE_CHANNEL = previousChannel
            if (previousSeal === undefined) delete process.env.HAPI_UPSTREAM_SEAL_URL
            else process.env.HAPI_UPSTREAM_SEAL_URL = previousSeal
            if (previousSealTag === undefined) delete process.env.HAPI_UPSTREAM_SEAL_TAG
            else process.env.HAPI_UPSTREAM_SEAL_TAG = previousSealTag
        }
    })

    it('subscribed alert host still gets hub-artifact tip + notes (#335 must-not-regress)', async () => {
        const soupRoot = mkdtempSync(join(tmpdir(), 'hapi-soup-335-alert-'))
        const policyDir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-335-alert-'))
        tmpDirs.push(soupRoot, policyDir)
        const previousChannel = process.env.HAPI_UPGRADE_CHANNEL
        const previousSeal = process.env.HAPI_UPSTREAM_SEAL_URL
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = soupRoot
        delete process.env.HAPI_UPGRADE_CHANNEL
        process.env.HAPI_UPSTREAM_SEAL_URL = 'https://example.test/hapi-fleet/manifest.json'
        try {
            const { tag, linuxSha } = writeDualPlatformTip(soupRoot)
            // Seal-subscribed hubs read fleet-latest, not dogfood latest.
            symlinkSync(tag, join(soupRoot, 'fleet-latest'))
            writeFileSync(
                join(soupRoot, tag, 'NOTES.md'),
                '### Changes\n\n- subscribed alert pet still works (#335 guard)\n',
            )
            initFleetUpgradePolicy({ dataDir: policyDir, persisted: 'alert' })

            const res = await makeApp().request('/api/upgrade/offer?platform=linux&arch=x64')
            expect(res.status).toBe(200)
            const body = await res.json() as {
                offer: {
                    channel: string
                    soupTag?: string
                    releaseNotes?: string
                    artifact?: { sha256: string }
                }
                policy: string
            }
            expect(body.policy).toBe('alert')
            expect(body.offer.channel).toBe('hub-artifact')
            expect(body.offer.soupTag).toBe(tag)
            expect(body.offer.releaseNotes).toContain('#335 guard')
            expect(body.offer.artifact?.sha256).toBe(linuxSha)
        } finally {
            if (previousChannel === undefined) delete process.env.HAPI_UPGRADE_CHANNEL
            else process.env.HAPI_UPGRADE_CHANNEL = previousChannel
            if (previousSeal === undefined) delete process.env.HAPI_UPSTREAM_SEAL_URL
            else process.env.HAPI_UPSTREAM_SEAL_URL = previousSeal
        }
    })

    it('tipless channel=off host gets public release notes without apply (#335 fetch)', async () => {
        const soupRoot = mkdtempSync(join(tmpdir(), 'hapi-soup-335-fetch-'))
        const policyDir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-335-fetch-'))
        tmpDirs.push(soupRoot, policyDir)
        const previousChannel = process.env.HAPI_UPGRADE_CHANNEL
        const previousSeal = process.env.HAPI_UPSTREAM_SEAL_URL
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = soupRoot
        process.env.HAPI_UPGRADE_CHANNEL = 'off'
        delete process.env.HAPI_UPSTREAM_SEAL_URL
        delete process.env.HAPI_RELEASE_NOTES_FETCH
        const sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        const tag = 'hapi-soup-v2026.12.02-ad51ea7'
        const body = '### Changes\n\n- fetched public release body (#335)\n'
        const calls: string[] = []
        setSoupReleaseNotesFetchDepsForTests({
            hashFile: () => sha,
            execPath: '/opt/hapi',
            markerPath: join(soupRoot, 'missing-marker'),
            fetchImpl: (async (input: string | URL | Request) => {
                const url = String(input)
                calls.push(url)
                if (url.includes('/releases/download/hapi-fleet/manifest.json')) {
                    return new Response(JSON.stringify({
                        tag,
                        binaries: [{ sha256: sha }],
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
                }
                if (url.includes(`/releases/tags/${tag}`)) {
                    return new Response(JSON.stringify({ tag_name: tag, body }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                    })
                }
                return new Response(JSON.stringify({ message: 'unexpected' }), { status: 404 })
            }) as typeof fetch,
        })
        try {
            initFleetUpgradePolicy({ dataDir: policyDir, persisted: 'alert' })
            const res = await makeApp().request('/api/upgrade/offer?platform=linux&arch=x64')
            expect(res.status).toBe(200)
            const payload = await res.json() as {
                offer: {
                    channel: string
                    soupTag?: string
                    releaseNotes?: string
                    artifact?: { sha256: string }
                }
            }
            expect(payload.offer.channel).toBe('off')
            expect(payload.offer.artifact).toBeUndefined()
            expect(payload.offer.soupTag).toBe(tag)
            expect(payload.offer.releaseNotes).toContain('#335')
            expect(calls.length).toBeGreaterThan(0)
        } finally {
            if (previousChannel === undefined) delete process.env.HAPI_UPGRADE_CHANNEL
            else process.env.HAPI_UPGRADE_CHANNEL = previousChannel
            if (previousSeal === undefined) delete process.env.HAPI_UPSTREAM_SEAL_URL
            else process.env.HAPI_UPSTREAM_SEAL_URL = previousSeal
        }
    })

    it('tipless channel=off host stays empty when HAPI_RELEASE_NOTES_FETCH is off (#335 kill switch)', async () => {
        const soupRoot = mkdtempSync(join(tmpdir(), 'hapi-soup-335-kill-'))
        const policyDir = mkdtempSync(join(tmpdir(), 'hapi-upgrade-335-kill-'))
        tmpDirs.push(soupRoot, policyDir)
        const previousChannel = process.env.HAPI_UPGRADE_CHANNEL
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = soupRoot
        process.env.HAPI_UPGRADE_CHANNEL = 'off'
        process.env.HAPI_RELEASE_NOTES_FETCH = 'off'
        const calls: string[] = []
        setSoupReleaseNotesFetchDepsForTests({
            hashFile: () => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            execPath: '/opt/hapi',
            fetchImpl: (async (input: string | URL | Request) => {
                calls.push(String(input))
                return new Response('{}', { status: 200 })
            }) as typeof fetch,
        })
        try {
            initFleetUpgradePolicy({ dataDir: policyDir, persisted: 'alert' })
            const res = await makeApp().request('/api/upgrade/offer?platform=linux&arch=x64')
            expect(res.status).toBe(200)
            const payload = await res.json() as {
                offer: {
                    channel: string
                    soupTag?: string
                    releaseNotes?: string
                    artifact?: { sha256: string }
                }
            }
            expect(payload.offer.channel).toBe('off')
            expect(payload.offer.artifact).toBeUndefined()
            expect(payload.offer.soupTag).toBeUndefined()
            expect(payload.offer.releaseNotes).toBeUndefined()
            expect(calls).toEqual([])
        } finally {
            if (previousChannel === undefined) delete process.env.HAPI_UPGRADE_CHANNEL
            else process.env.HAPI_UPGRADE_CHANNEL = previousChannel
        }
    })
})
