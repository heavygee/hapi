import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HubUpgradeOffer } from '@hapi/protocol/upgradeChannel'
import {
    attachFetchedReleaseNotes,
    attachSoupTipKnowledgeWithFetch,
    peekFetchedSoupReleaseNotes,
    refreshFetchedSoupReleaseNotes,
    resetFetchedSoupReleaseNotesForTests,
    soupReleaseNotesFetchEnabled,
} from './soupReleaseNotesFetch'
import type { PublishedSoupTip } from './soupArtifact'

const CURRENT_TAG = 'hapi-soup-v2026.12.02-ad51ea7'
const OLDER_TAG = 'hapi-soup-v2026.11.12-360c9d5'
const CURRENT_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const OLDER_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const CURRENT_BODY = '### Changes since previous soup release\n\n- feat: current seal notes (#335)\n'
const OLDER_BODY = '### Changes since previous soup release\n\n- feat: older running build notes (#248)\n'
const FLEET_BODY = 'Fleet seal channel notes that must not be shown for a different build'

type FetchCall = { url: string }

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })
}

function makeFetch(handler: (url: string) => Response | Promise<Response>): {
    fetchImpl: typeof fetch
    calls: FetchCall[]
} {
    const calls: FetchCall[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
        const url = String(input)
        calls.push({ url })
        return handler(url)
    }) as typeof fetch
    return { fetchImpl, calls }
}

function fleetManifest(sha256: string, tag = CURRENT_TAG) {
    return {
        schema: 1,
        tag,
        composedTipSha: 'ad51ea7868a3920ec9021e09e85e5a255675aca1',
        binaries: [{
            target: 'bun-linux-x64-baseline',
            platform: 'linux',
            arch: 'x64',
            variant: 'baseline',
            path: 'linux-x64-baseline/hapi',
            sha256,
            sizeBytes: 12,
        }],
        releaseNotes: 'manifest notes are not the release body',
    }
}

function datedManifest(tag: string, sha256: string) {
    return {
        schema: 1,
        tag,
        composedTipSha: tag.slice(-7),
        binaries: [{
            target: 'bun-linux-x64-baseline',
            platform: 'linux',
            arch: 'x64',
            variant: 'baseline',
            path: 'linux-x64-baseline/hapi',
            sha256,
            sizeBytes: 12,
        }],
    }
}

const offOffer: HubUpgradeOffer = {
    channel: 'off',
    targetVersion: '0.37.3',
    targetCapabilities: [],
}

afterEach(() => {
    resetFetchedSoupReleaseNotesForTests()
})

describe('soupReleaseNotesFetchEnabled', () => {
    it('defaults on and honors the kill switch', () => {
        expect(soupReleaseNotesFetchEnabled({})).toBe(true)
        expect(soupReleaseNotesFetchEnabled({ HAPI_RELEASE_NOTES_FETCH: 'off' })).toBe(false)
        expect(soupReleaseNotesFetchEnabled({ HAPI_RELEASE_NOTES_FETCH: '0' })).toBe(false)
        expect(soupReleaseNotesFetchEnabled({ HAPI_RELEASE_NOTES_FETCH: 'false' })).toBe(false)
        expect(soupReleaseNotesFetchEnabled({ HAPI_RELEASE_NOTES_FETCH: 'no' })).toBe(false)
        expect(soupReleaseNotesFetchEnabled({ HAPI_RELEASE_NOTES_FETCH: '1' })).toBe(true)
    })
})

describe('attachFetchedReleaseNotes', () => {
    it('fills soupTag + releaseNotes without changing channel or artifact', () => {
        const out = attachFetchedReleaseNotes(offOffer, {
            tag: CURRENT_TAG,
            releaseNotes: CURRENT_BODY,
        })
        expect(out.channel).toBe('off')
        expect(out.artifact).toBeUndefined()
        expect(out.soupTag).toBe(CURRENT_TAG)
        expect(out.releaseNotes).toBe(CURRENT_BODY)
        expect(out.targetVersion).toBe('0.37.3')
    })

    it('does not clobber notes already on the offer', () => {
        const populated = {
            ...offOffer,
            soupTag: CURRENT_TAG,
            releaseNotes: 'already present',
        }
        expect(attachFetchedReleaseNotes(populated, {
            tag: OLDER_TAG,
            releaseNotes: OLDER_BODY,
        })).toEqual(populated)
    })
})

describe('refreshFetchedSoupReleaseNotes (#335 public release body)', () => {
    it('matches the running digest to the current fleet manifest and reads that tag body', async () => {
        const { fetchImpl, calls } = makeFetch((url) => {
            if (url.includes('/releases/download/hapi-fleet/manifest.json')) {
                return jsonResponse(fleetManifest(CURRENT_SHA))
            }
            if (url.includes(`/releases/tags/${CURRENT_TAG}`)) {
                return jsonResponse({ tag_name: CURRENT_TAG, body: CURRENT_BODY })
            }
            return jsonResponse({ message: `unexpected ${url}` }, 404)
        })

        const got = await refreshFetchedSoupReleaseNotes({
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
        }, {})

        expect(got).toEqual({ tag: CURRENT_TAG, releaseNotes: CURRENT_BODY })
        expect(peekFetchedSoupReleaseNotes()).toEqual(got)
        expect(calls.some((c) => c.url.includes('/releases/tags/hapi-fleet'))).toBe(false)
        expect(calls.some((c) => c.url.includes(`/releases/tags/${CURRENT_TAG}`))).toBe(true)
    })

    it('identifies a host behind the current seal by digest, not by the moving hapi-fleet pointer', async () => {
        const { fetchImpl, calls } = makeFetch((url) => {
            if (url.includes('/releases/download/hapi-fleet/manifest.json')) {
                return jsonResponse(fleetManifest(CURRENT_SHA))
            }
            if (url.includes('/releases?')) {
                return jsonResponse([
                    { tag_name: 'pr-attach-proof-1', body: 'ignore' },
                    { tag_name: CURRENT_TAG, body: CURRENT_BODY },
                    { tag_name: OLDER_TAG, body: OLDER_BODY },
                    { tag_name: 'hapi-fleet', body: FLEET_BODY },
                ])
            }
            if (url.includes(`/releases/download/${OLDER_TAG}/manifest.json`)) {
                return jsonResponse(datedManifest(OLDER_TAG, OLDER_SHA))
            }
            if (url.includes(`/releases/download/${CURRENT_TAG}/manifest.json`)) {
                return jsonResponse(datedManifest(CURRENT_TAG, CURRENT_SHA))
            }
            if (url.includes(`/releases/tags/${OLDER_TAG}`)) {
                return jsonResponse({ tag_name: OLDER_TAG, body: OLDER_BODY })
            }
            if (url.includes(`/releases/tags/${CURRENT_TAG}`)) {
                return jsonResponse({ tag_name: CURRENT_TAG, body: CURRENT_BODY })
            }
            if (url.includes('/releases/tags/hapi-fleet')) {
                return jsonResponse({ tag_name: 'hapi-fleet', body: FLEET_BODY })
            }
            return jsonResponse({ message: `unexpected ${url}` }, 404)
        })

        const got = await refreshFetchedSoupReleaseNotes({
            fetchImpl,
            hashFile: () => OLDER_SHA,
            execPath: '/opt/hapi',
        }, {})

        expect(got).toEqual({ tag: OLDER_TAG, releaseNotes: OLDER_BODY })
        expect(got?.releaseNotes).not.toContain('Fleet seal channel')
        expect(calls.some((c) => c.url.includes('/releases/tags/hapi-fleet'))).toBe(false)
    })

    it('does not fall back to hapi-fleet notes when the running digest matches nothing', async () => {
        const { fetchImpl, calls } = makeFetch((url) => {
            if (url.includes('/releases/download/hapi-fleet/manifest.json')) {
                return jsonResponse(fleetManifest(CURRENT_SHA))
            }
            if (url.includes('/releases?')) {
                return jsonResponse([
                    { tag_name: CURRENT_TAG, body: CURRENT_BODY },
                    { tag_name: 'hapi-fleet', body: FLEET_BODY },
                ])
            }
            if (url.includes(`/releases/download/${CURRENT_TAG}/manifest.json`)) {
                return jsonResponse(datedManifest(CURRENT_TAG, CURRENT_SHA))
            }
            if (url.includes('/releases/tags/hapi-fleet')) {
                return jsonResponse({ tag_name: 'hapi-fleet', body: FLEET_BODY })
            }
            return jsonResponse({ message: `unexpected ${url}` }, 404)
        })

        const got = await refreshFetchedSoupReleaseNotes({
            fetchImpl,
            hashFile: () => 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            execPath: '/opt/hapi',
        }, {})

        expect(got).toBeNull()
        expect(peekFetchedSoupReleaseNotes()).toBeNull()
        expect(calls.some((c) => c.url.includes('/releases/tags/hapi-fleet'))).toBe(false)
    })

    it('uses a soup-tag upgrade marker only when that tag digest matches the running binary', async () => {
        const home = mkdtempSync(join(tmpdir(), 'hapi-notes-marker-'))
        try {
            mkdirSync(join(home, 'bin'), { recursive: true })
            const markerPath = join(home, 'bin', '.hapi-upgrade-target')
            writeFileSync(markerPath, JSON.stringify({
                path: '/opt/hapi',
                targetVersion: OLDER_TAG,
                targetGeneration: OLDER_TAG,
                updatedAt: 1,
            }))

            const { fetchImpl } = makeFetch((url) => {
                if (url.includes(`/releases/download/${OLDER_TAG}/manifest.json`)) {
                    return jsonResponse(datedManifest(OLDER_TAG, OLDER_SHA))
                }
                if (url.includes('/releases/download/hapi-fleet/manifest.json')) {
                    return jsonResponse(fleetManifest(CURRENT_SHA))
                }
                if (url.includes(`/releases/tags/${OLDER_TAG}`)) {
                    return jsonResponse({ tag_name: OLDER_TAG, body: OLDER_BODY })
                }
                return jsonResponse({ message: `unexpected ${url}` }, 404)
            })

            const got = await refreshFetchedSoupReleaseNotes({
                fetchImpl,
                hashFile: () => OLDER_SHA,
                execPath: '/opt/hapi',
                markerPath,
            }, {})
            expect(got).toEqual({ tag: OLDER_TAG, releaseNotes: OLDER_BODY })
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('ignores a stale marker whose digest does not match the running binary', async () => {
        const home = mkdtempSync(join(tmpdir(), 'hapi-notes-stale-marker-'))
        try {
            mkdirSync(join(home, 'bin'), { recursive: true })
            const markerPath = join(home, 'bin', '.hapi-upgrade-target')
            writeFileSync(markerPath, JSON.stringify({
                path: '/opt/hapi',
                targetVersion: OLDER_TAG,
                updatedAt: 1,
            }))

            const { fetchImpl } = makeFetch((url) => {
                if (url.includes(`/releases/download/${OLDER_TAG}/manifest.json`)) {
                    return jsonResponse(datedManifest(OLDER_TAG, OLDER_SHA))
                }
                if (url.includes('/releases/download/hapi-fleet/manifest.json')) {
                    return jsonResponse(fleetManifest(CURRENT_SHA))
                }
                if (url.includes(`/releases/tags/${CURRENT_TAG}`)) {
                    return jsonResponse({ tag_name: CURRENT_TAG, body: CURRENT_BODY })
                }
                if (url.includes(`/releases/tags/${OLDER_TAG}`)) {
                    return jsonResponse({ tag_name: OLDER_TAG, body: OLDER_BODY })
                }
                return jsonResponse({ message: `unexpected ${url}` }, 404)
            })

            const got = await refreshFetchedSoupReleaseNotes({
                fetchImpl,
                hashFile: () => CURRENT_SHA,
                execPath: '/opt/hapi',
                markerPath,
            }, {})
            expect(got).toEqual({ tag: CURRENT_TAG, releaseNotes: CURRENT_BODY })
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('does not fetch when the kill switch is set', async () => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({}))
        const got = await refreshFetchedSoupReleaseNotes({
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
        }, { HAPI_RELEASE_NOTES_FETCH: 'off' })
        expect(got).toBeNull()
        expect(calls).toEqual([])
    })

    it('returns null on fetch failure and leaves the cache empty', async () => {
        const { fetchImpl } = makeFetch(() => jsonResponse({ message: 'nope' }, 503))
        const got = await refreshFetchedSoupReleaseNotes({
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
        }, {})
        expect(got).toBeNull()
    })

    it('fails fast on a network error and does not walk remaining release URLs', async () => {
        const { fetchImpl, calls } = makeFetch(() => {
            throw new Error('connect ETIMEDOUT')
        })
        const got = await refreshFetchedSoupReleaseNotes({
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
            nowMs: 1_000,
        }, {})
        expect(got).toBeNull()
        expect(calls.length).toBe(1)
    })

    it('caches a fetch miss so later offer polls do not retry until the interval elapses', async () => {
        let attempts = 0
        const fetchImpl = (async () => {
            attempts += 1
            throw new Error('connect ECONNREFUSED')
        }) as unknown as typeof fetch

        const first = await refreshFetchedSoupReleaseNotes({
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
            nowMs: 10_000,
        }, {})
        expect(first).toBeNull()
        expect(attempts).toBe(1)

        const second = await refreshFetchedSoupReleaseNotes({
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
            nowMs: 10_500,
        }, {})
        expect(second).toBeNull()
        expect(attempts).toBe(1)

        const third = await refreshFetchedSoupReleaseNotes({
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
            nowMs: 10_000 + 15 * 60_000 + 1,
        }, {})
        expect(third).toBeNull()
        expect(attempts).toBe(2)
    })

    it('when several tags share a digest, prefers the marker tag then the newest match', async () => {
        const SHARED = 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'
        const NEWER = 'hapi-soup-v2026.12.10-aaaaaaa'
        const OLDER = 'hapi-soup-v2026.12.01-bbbbbbb'
        const NEWER_BODY = 'newer sealed notes for the same bytes (#335 collision)'
        const OLDER_BODY = 'older sealed notes for the same bytes (#335 collision)'

        const home = mkdtempSync(join(tmpdir(), 'hapi-notes-collision-'))
        try {
            mkdirSync(join(home, 'bin'), { recursive: true })
            const markerPath = join(home, 'bin', '.hapi-upgrade-target')
            writeFileSync(markerPath, JSON.stringify({
                path: '/opt/hapi',
                targetVersion: OLDER,
                updatedAt: 1,
            }))

            const handler = (url: string) => {
                if (url.includes(`/releases/download/${OLDER}/manifest.json`)) {
                    return jsonResponse(datedManifest(OLDER, SHARED))
                }
                if (url.includes('/releases/download/hapi-fleet/manifest.json')) {
                    return jsonResponse(fleetManifest(CURRENT_SHA))
                }
                if (url.includes('/releases?')) {
                    return jsonResponse([
                        { tag_name: NEWER, body: NEWER_BODY },
                        { tag_name: OLDER, body: OLDER_BODY },
                    ])
                }
                if (url.includes(`/releases/download/${NEWER}/manifest.json`)) {
                    return jsonResponse(datedManifest(NEWER, SHARED))
                }
                if (url.includes(`/releases/tags/${OLDER}`)) {
                    return jsonResponse({ tag_name: OLDER, body: OLDER_BODY })
                }
                if (url.includes(`/releases/tags/${NEWER}`)) {
                    return jsonResponse({ tag_name: NEWER, body: NEWER_BODY })
                }
                return jsonResponse({ message: `unexpected ${url}` }, 404)
            }

            const withMarker = makeFetch(handler)
            const marked = await refreshFetchedSoupReleaseNotes({
                fetchImpl: withMarker.fetchImpl,
                hashFile: () => SHARED,
                execPath: '/opt/hapi',
                markerPath,
            }, {})
            expect(marked).toEqual({ tag: OLDER, releaseNotes: OLDER_BODY })

            resetFetchedSoupReleaseNotesForTests()
            const noMarker = makeFetch(handler)
            const newest = await refreshFetchedSoupReleaseNotes({
                fetchImpl: noMarker.fetchImpl,
                hashFile: () => SHARED,
                execPath: '/opt/hapi',
                markerPath: join(home, 'bin', 'missing-marker'),
            }, {})
            expect(newest).toEqual({ tag: NEWER, releaseNotes: NEWER_BODY })
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('does not write soup-artifacts while identifying a tag', async () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-notes-no-materialize-'))
        const previous = process.env.HAPI_SOUP_ARTIFACTS_ROOT
        process.env.HAPI_SOUP_ARTIFACTS_ROOT = root
        try {
            const { fetchImpl } = makeFetch((url) => {
                if (url.includes('/releases/download/hapi-fleet/manifest.json')) {
                    return jsonResponse(fleetManifest(CURRENT_SHA))
                }
                if (url.includes(`/releases/tags/${CURRENT_TAG}`)) {
                    return jsonResponse({ tag_name: CURRENT_TAG, body: CURRENT_BODY })
                }
                return jsonResponse({ message: `unexpected ${url}` }, 404)
            })
            await refreshFetchedSoupReleaseNotes({
                fetchImpl,
                hashFile: () => CURRENT_SHA,
                execPath: '/opt/hapi',
            }, {})
            const { readdirSync } = await import('node:fs')
            expect(readdirSync(root)).toEqual([])
        } finally {
            if (previous === undefined) delete process.env.HAPI_SOUP_ARTIFACTS_ROOT
            else process.env.HAPI_SOUP_ARTIFACTS_ROOT = previous
            rmSync(root, { recursive: true, force: true })
        }
    })
})

describe('attachSoupTipKnowledgeWithFetch', () => {
    const diskTip: PublishedSoupTip = {
        root: '/tmp/unused',
        tag: CURRENT_TAG,
        composedTipSha: 'ad51ea7',
        manifestPath: '/tmp/unused/manifest.json',
        binaries: [],
        releaseNotes: 'disk tip notes win',
    }

    it('prefers a local published tip and does not fetch', async () => {
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({}))
        const out = await attachSoupTipKnowledgeWithFetch(offOffer, diskTip, {
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
        }, {})
        expect(out.soupTag).toBe(CURRENT_TAG)
        expect(out.releaseNotes).toBe('disk tip notes win')
        expect(out.channel).toBe('off')
        expect(calls).toEqual([])
    })

    it('fetches public release notes when the local tip is null', async () => {
        const { fetchImpl } = makeFetch((url) => {
            if (url.includes('/releases/download/hapi-fleet/manifest.json')) {
                return jsonResponse(fleetManifest(CURRENT_SHA))
            }
            if (url.includes(`/releases/tags/${CURRENT_TAG}`)) {
                return jsonResponse({ tag_name: CURRENT_TAG, body: CURRENT_BODY })
            }
            return jsonResponse({ message: `unexpected ${url}` }, 404)
        })
        const out = await attachSoupTipKnowledgeWithFetch(offOffer, null, {
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
        }, {})
        expect(out.channel).toBe('off')
        expect(out.artifact).toBeUndefined()
        expect(out.soupTag).toBe(CURRENT_TAG)
        expect(out.releaseNotes).toContain('#335')
    })

    it('leaves a subscribed offer unchanged when notes are already populated', async () => {
        const subscribed: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: CURRENT_TAG,
            targetGeneration: CURRENT_TAG,
            soupTag: CURRENT_TAG,
            releaseNotes: 'already on subscribed alert host',
            targetCapabilities: ['runner-self-upgrade'],
            artifact: {
                url: '/cli/upgrade/cli-artifact?sha256=deadbeef',
                sha256: 'deadbeef',
                platform: 'linux',
                arch: 'x64',
                sizeBytes: 12,
            },
        }
        const { fetchImpl, calls } = makeFetch(() => jsonResponse({}))
        const out = await attachSoupTipKnowledgeWithFetch(subscribed, diskTip, {
            fetchImpl,
            hashFile: () => CURRENT_SHA,
            execPath: '/opt/hapi',
        }, {})
        expect(out).toEqual(subscribed)
        expect(calls).toEqual([])
    })
})
