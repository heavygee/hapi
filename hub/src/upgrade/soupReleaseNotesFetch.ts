/**
 * Read-only GitHub release-body knowledge path (#335).
 *
 * Not Layer A / #255: that polls a seal manifest, materializes
 * soup-artifacts/<tag>/, and retargets local latest. This module hashes the
 * running executable, matches that digest against public release manifests
 * for identity only, then reads the public release body for the tag this
 * host is actually on. Nothing is written under soup-artifacts.
 *
 * Running binaries do not embed composedTipSha (verified on sealed
 * linux-x64-baseline). digest match is the identity route. The moving
 * hapi-fleet pointer is used only as the current-seal manifest, never as a
 * notes fallback for a build this host may not have.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { HubUpgradeOffer } from '@hapi/protocol/upgradeChannel'
import { attachSoupTipKnowledge, type PublishedSoupTip } from './soupArtifact'

export type FetchedSoupReleaseNotes = {
    tag: string
    releaseNotes: string
}

export type SoupReleaseNotesFetchDeps = {
    fetchImpl?: typeof fetch
    execPath?: string
    hashFile?: (path: string) => string | null
    markerPath?: string
    nowMs?: number
}

type SoupManifestIdentity = {
    tag?: unknown
    binaries?: Array<{ sha256?: unknown }>
}

const CACHE_TTL_MS = 15 * 60_000
const FETCH_TIMEOUT_MS = 1_500
const RELEASE_LIST_LIMIT = 40
const USER_AGENT = 'hapi-hub-release-notes'

/** Network / timeout / 5xx — abort the attempt instead of walking more URLs. */
class ReleaseNotesFetchAbort extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'ReleaseNotesFetchAbort'
    }
}

let cached: { at: number; value: FetchedSoupReleaseNotes | null; digest: string | null } | null = null
let inflight: Promise<FetchedSoupReleaseNotes | null> | null = null
let testDeps: SoupReleaseNotesFetchDeps | null = null
let digestCache: { path: string; digest: string | null } | null = null

export function setSoupReleaseNotesFetchDepsForTests(deps: SoupReleaseNotesFetchDeps | null): void {
    testDeps = deps
}

export function soupReleaseNotesFetchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = env.HAPI_RELEASE_NOTES_FETCH
    if (raw == null || raw.trim() === '') {
        return true
    }
    const value = raw.trim().toLowerCase()
    return value !== '0' && value !== 'false' && value !== 'off' && value !== 'no'
}

export function attachFetchedReleaseNotes(
    offer: HubUpgradeOffer,
    fetched: FetchedSoupReleaseNotes | null | undefined,
): HubUpgradeOffer {
    if (!fetched) {
        return offer
    }
    const soupTag = offer.soupTag?.trim() ? offer.soupTag : fetched.tag
    const releaseNotes = offer.releaseNotes?.trim()
        ? offer.releaseNotes
        : fetched.releaseNotes.trim()
            ? fetched.releaseNotes
            : undefined
    return {
        ...offer,
        soupTag,
        ...(releaseNotes ? { releaseNotes } : {}),
    }
}

export function peekFetchedSoupReleaseNotes(): FetchedSoupReleaseNotes | null {
    return cached?.value ?? null
}

export function resetFetchedSoupReleaseNotesForTests(): void {
    cached = null
    inflight = null
    testDeps = null
    digestCache = null
}

function githubRepo(env: NodeJS.ProcessEnv): string {
    const raw = env.HAPI_SOUP_GITHUB_REPO?.trim()
    return raw && raw.length > 0 ? raw : 'heavygee/hapi'
}

function fleetChannelTag(env: NodeJS.ProcessEnv): string {
    const raw = env.HAPI_FLEET_GH_CHANNEL_TAG?.trim()
    return raw && raw.length > 0 ? raw : 'hapi-fleet'
}

function defaultMarkerPath(env: NodeJS.ProcessEnv): string {
    const home = env.HAPI_HOME?.trim()
        ? env.HAPI_HOME.replace(/^~/, homedir())
        : join(homedir(), '.hapi')
    return join(home, 'bin', '.hapi-upgrade-target')
}

function hashFileSync(path: string): string | null {
    try {
        if (!existsSync(path)) {
            return null
        }
        if (digestCache?.path === path) {
            return digestCache.digest
        }
        const digest = createHash('sha256').update(readFileSync(path)).digest('hex')
        digestCache = { path, digest }
        return digest
    } catch {
        return null
    }
}

function digestMatches(manifest: SoupManifestIdentity, digest: string): boolean {
    if (!Array.isArray(manifest.binaries)) {
        return false
    }
    const want = digest.trim().toLowerCase()
    return manifest.binaries.some((entry) => (
        typeof entry.sha256 === 'string' && entry.sha256.trim().toLowerCase() === want
    ))
}

function soupTagOf(manifest: SoupManifestIdentity): string | null {
    return typeof manifest.tag === 'string' && manifest.tag.startsWith('hapi-soup-v')
        ? manifest.tag
        : null
}

function readMarkerSoupTag(markerPath: string): string | null {
    try {
        if (!existsSync(markerPath)) {
            return null
        }
        const parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as { targetVersion?: unknown }
        return typeof parsed.targetVersion === 'string' && parsed.targetVersion.startsWith('hapi-soup-v')
            ? parsed.targetVersion
            : null
    } catch {
        return null
    }
}

async function fetchJson(
    fetchImpl: typeof fetch,
    url: string,
): Promise<unknown | null> {
    let res: Response
    try {
        res = await fetchImpl(url, {
            headers: {
                Accept: 'application/vnd.github+json',
                'User-Agent': USER_AGENT,
            },
            redirect: 'follow',
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new ReleaseNotesFetchAbort(message)
    }
    if (res.status >= 500 || res.status === 401 || res.status === 403 || res.status === 429) {
        throw new ReleaseNotesFetchAbort(`HTTP ${res.status}`)
    }
    if (!res.ok) {
        return null
    }
    try {
        return await res.json()
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new ReleaseNotesFetchAbort(message)
    }
}

async function fetchManifest(
    fetchImpl: typeof fetch,
    url: string,
): Promise<SoupManifestIdentity | null> {
    const parsed = await fetchJson(fetchImpl, url)
    if (!parsed || typeof parsed !== 'object') {
        return null
    }
    return parsed as SoupManifestIdentity
}

async function fetchReleaseBody(
    fetchImpl: typeof fetch,
    repo: string,
    tag: string,
): Promise<string | null> {
    const url = `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    const parsed = await fetchJson(fetchImpl, url)
    if (!parsed || typeof parsed !== 'object') {
        return null
    }
    const body = (parsed as { body?: unknown }).body
    return typeof body === 'string' && body.trim().length > 0 ? body : null
}

async function identifyRunningSoupTag(
    fetchImpl: typeof fetch,
    env: NodeJS.ProcessEnv,
    digest: string,
    markerPath: string,
): Promise<string | null> {
    const repo = githubRepo(env)
    const matches: string[] = []

    const markerTag = readMarkerSoupTag(markerPath)
    if (markerTag) {
        const markerManifest = await fetchManifest(
            fetchImpl,
            `https://github.com/${repo}/releases/download/${encodeURIComponent(markerTag)}/manifest.json`,
        )
        if (markerManifest && digestMatches(markerManifest, digest)) {
            const tag = soupTagOf(markerManifest) ?? markerTag
            return tag
        }
    }

    const channel = fleetChannelTag(env)
    const fleetManifest = await fetchManifest(
        fetchImpl,
        `https://github.com/${repo}/releases/download/${encodeURIComponent(channel)}/manifest.json`,
    )
    if (fleetManifest && digestMatches(fleetManifest, digest)) {
        const tag = soupTagOf(fleetManifest)
        if (tag) {
            return tag
        }
    }

    const listed = await fetchJson(
        fetchImpl,
        `https://api.github.com/repos/${repo}/releases?per_page=${RELEASE_LIST_LIMIT}`,
    )
    if (!Array.isArray(listed)) {
        return matches[0] ?? null
    }

    for (const entry of listed) {
        if (!entry || typeof entry !== 'object') {
            continue
        }
        const tag = (entry as { tag_name?: unknown }).tag_name
        if (typeof tag !== 'string' || !tag.startsWith('hapi-soup-v')) {
            continue
        }
        const manifest = await fetchManifest(
            fetchImpl,
            `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/manifest.json`,
        )
        if (manifest && digestMatches(manifest, digest)) {
            matches.push(soupTagOf(manifest) ?? tag)
        }
    }

    if (matches.length === 0) {
        return null
    }
    if (markerTag && matches.includes(markerTag)) {
        return markerTag
    }
    // Digest reuse is not an error: the same bytes can be sealed under more
    // than one tag, so the release bodies may legitimately differ. Prefer the
    // marker tag when it names one of the matches (operator-installed identity);
    // otherwise take the newest matching hapi-soup-v* (GitHub lists newest first).
    return matches[0] ?? null
}

export async function refreshFetchedSoupReleaseNotes(
    deps: SoupReleaseNotesFetchDeps = {},
    env: NodeJS.ProcessEnv = process.env,
): Promise<FetchedSoupReleaseNotes | null> {
    deps = { ...(testDeps ?? {}), ...deps }
    if (!soupReleaseNotesFetchEnabled(env)) {
        cached = { at: deps.nowMs ?? Date.now(), value: null, digest: null }
        return null
    }

    const execPath = deps.execPath ?? process.env.HAPI_CLI_EXECUTABLE?.trim() ?? process.execPath
    const hashFile = deps.hashFile ?? hashFileSync
    const digest = hashFile(execPath)
    const now = deps.nowMs ?? Date.now()
    if (
        cached
        && cached.digest === digest
        && now - cached.at < CACHE_TTL_MS
    ) {
        return cached.value
    }

    if (!digest) {
        cached = { at: now, value: null, digest: null }
        return null
    }

    const run = async (): Promise<FetchedSoupReleaseNotes | null> => {
        const fetchImpl = deps.fetchImpl ?? fetch
        const markerPath = deps.markerPath ?? defaultMarkerPath(env)
        try {
            const tag = await identifyRunningSoupTag(fetchImpl, env, digest, markerPath)
            if (!tag) {
                cached = { at: now, value: null, digest }
                return null
            }
            const body = await fetchReleaseBody(fetchImpl, githubRepo(env), tag)
            const next = body ? { tag, releaseNotes: body } : null
            cached = { at: now, value: next, digest }
            return next
        } catch (error) {
            if (!(error instanceof ReleaseNotesFetchAbort)) {
                throw error
            }
            cached = { at: now, value: null, digest }
            return null
        }
    }

    if (inflight) {
        return inflight
    }
    inflight = run().finally(() => {
        inflight = null
    })
    return inflight
}

export async function attachSoupTipKnowledgeWithFetch(
    offer: HubUpgradeOffer,
    tip: PublishedSoupTip | null | undefined,
    deps: SoupReleaseNotesFetchDeps = {},
    env: NodeJS.ProcessEnv = process.env,
): Promise<HubUpgradeOffer> {
    if (tip) {
        return attachSoupTipKnowledge(offer, tip)
    }
    if (offer.soupTag?.trim() && offer.releaseNotes?.trim()) {
        return offer
    }
    const fetched = await refreshFetchedSoupReleaseNotes(deps, env)
    return attachFetchedReleaseNotes(offer, fetched)
}

export async function attachTipKnowledgeOrFetchedNotes(
    offer: HubUpgradeOffer,
    tip: PublishedSoupTip | null | undefined,
): Promise<HubUpgradeOffer> {
    return attachSoupTipKnowledgeWithFetch(offer, tip)
}

export function attachSoupTipKnowledgeFromFetchCache(
    offer: HubUpgradeOffer,
    tip: PublishedSoupTip | null | undefined,
): HubUpgradeOffer {
    if (tip) {
        return attachSoupTipKnowledge(offer, tip)
    }
    if (offer.soupTag?.trim() && offer.releaseNotes?.trim()) {
        return offer
    }
    return attachFetchedReleaseNotes(offer, peekFetchedSoupReleaseNotes())
}
