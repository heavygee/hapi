import { randomUUID } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import axios from 'axios'
import {
    buildGithubPrExternalRef,
    isSameGithubPrIdentity,
    parseGithubPrInput,
    toSessionSummaryMetadata
} from '@hapi/protocol'
import { normalizeSessionIdPrefix } from '@hapi/protocol/sessionCitation'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { upsertSessionExternalRef } from '@/api/upsertSessionExternalRef'
import { fetchGithubPrAwarenessEnabled } from '@/api/fetchGithubPrAwareness'
import {
    detectDisplayMediaMimeType,
    detectImageMimeType,
    detectVideoMimeType,
    readBoundedRegularFile,
    registerGeneratedImage
} from '@/modules/common/generatedImages'
import { resolveSkill } from '@/modules/common/skills'
import {
    applySessionDisplayRename,
    normalizeSessionDisplayTitle
} from '@/agent/sessionDisplayRename'
import {
    listPeerSessions,
    resolvePeerSessionLabel,
    resolveSessionByPrefix
} from '@/modules/pingPeer/pingPeer'
import { spawnPeer } from '@/modules/spawnPeer/spawnPeer'
import { handleSessionJobTool, type SessionJobToolArgs } from '@/modules/sessionJob/sessionJobMcp'
import { handleSessionWaitingTool, type SessionWaitingToolArgs } from '@/modules/sessionWaiting/sessionWaitingMcp'
import { handleFerryTool, type FerryToolName } from '../ferry/ferryMcp'
import type { MuseaiSession } from '../session'
import { callMuseaiCloudSurface } from './museaiCloudCatalog'

export type MuseaiHapiToolContext = {
    session: MuseaiSession
    workingDirectory: string
    permissionMode: string | undefined
    onTitleChanged?: (title: string) => Promise<void> | void
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
    const value = args[key]
    return typeof value === 'string' ? value : undefined
}

function textOf(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

async function displayMedia(
    session: MuseaiSession,
    args: Record<string, unknown>,
    kind: 'image' | 'video' | 'media',
    toolName: 'display_image' | 'display_video' | 'display_media',
    workingDirectory: string
): Promise<string> {
    const rawPath = stringArg(args, 'path')
    if (!rawPath) throw new Error(`${toolName} requires path`)
    const path = isAbsolute(rawPath) ? rawPath : resolve(workingDirectory, rawPath)
    const bytes = await readBoundedRegularFile(path, 25 * 1024 * 1024)
    const mimeType = kind === 'video'
        ? detectVideoMimeType(bytes)
        : kind === 'image'
            ? detectImageMimeType(bytes)
            : detectDisplayMediaMimeType(bytes)
    if (!mimeType) throw new Error(kind === 'video' ? 'Unsupported video content' : 'Unsupported media content')
    const media = registerGeneratedImage({
        id: randomUUID(),
        path,
        fileName: stringArg(args, 'title'),
        mimeType,
        bytes
    })
    session.sendAgentMessage({
        type: 'generated-image',
        imageId: media.id,
        fileName: media.fileName,
        mimeType: media.mimeType,
        id: randomUUID(),
        source: { ingress: 'mcp', toolName }
    })
    return `Displayed ${kind}: ${media.fileName}`
}

async function archivePeerSession(sessionIdPrefix: string): Promise<string> {
    const prefix = normalizeSessionIdPrefix(sessionIdPrefix)
    if (!prefix) throw new Error('session id prefix is required')
    const sessions = await listPeerSessions({ limit: 200, includeInactive: true })
    const matched = resolveSessionByPrefix(sessions, prefix)
    const apiUrl = configuration.apiUrl.trim().replace(/\/+$/, '')
    const accessToken = getAuthToken()
    const auth = await axios.post(`${apiUrl}/api/auth`, { accessToken }, {
        headers: buildHubRequestHeaders({ 'Content-Type': 'application/json' }),
        timeout: 10_000
    })
    const token = typeof auth.data?.token === 'string' ? auth.data.token : ''
    if (!token) throw new Error('Archive hub auth failed')
    const response = await axios.post(
        `${apiUrl}/api/sessions/${encodeURIComponent(matched.id)}/archive`,
        {},
        {
            headers: buildHubRequestHeaders({
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            }),
            timeout: 60_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300 || response.data?.ok !== true) {
        const detail = typeof response.data?.error === 'string' ? response.data.error : `HTTP ${response.status}`
        throw new Error(`archive failed: ${detail}`)
    }
    const verb = response.data?.alreadyArchived === true ? 'Already archived' : 'Archived'
    return `${verb} ${matched.id} (${resolvePeerSessionLabel(matched)})`
}

async function searchPeers(query: string, includeInactive: boolean): Promise<string> {
    const needle = query.trim().toLowerCase()
    if (!needle) throw new Error('search_peers requires query')
    const sessions = await listPeerSessions({ limit: 200, includeInactive })
    const hits = sessions.filter((session) => {
        const haystack = [
            session.id,
            session.metadata?.name ?? '',
            session.metadata?.path ?? '',
            session.metadata?.flavor ?? '',
            session.metadata?.summary?.text ?? ''
        ].join('\n').toLowerCase()
        return haystack.includes(needle)
    }).slice(0, 30)
    if (hits.length === 0) return `No sessions matched ${query}`
    return hits.map((session) => {
        const name = session.metadata?.name?.trim() || session.id.slice(0, 8)
        return `${session.id} ${session.active ? 'active' : 'inactive'} ${session.metadata?.flavor ?? ''} ${name}`
    }).join('\n')
}

async function searchContent(root: string, query: string): Promise<string> {
    const needle = query.trim()
    if (!needle) throw new Error('search_content requires query')
    const hits: string[] = []
    async function walk(current: string): Promise<void> {
        if (hits.length >= 30) return
        const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
            if (hits.length >= 30) return
            if (entry.name === 'node_modules' || entry.name === '.git') continue
            const path = join(current, entry.name)
            if (entry.isDirectory()) {
                await walk(path)
                continue
            }
            if (!entry.isFile()) continue
            const info = await stat(path).catch(() => null)
            if (!info || info.size > 256 * 1024) continue
            const text = await readFile(path, 'utf8').catch(() => '')
            if (!text.includes(needle)) continue
            const line = text.split('\n').findIndex((row) => row.includes(needle)) + 1
            hits.push(`${relative(root, path)}:${line}`)
        }
    }
    await walk(root)
    return hits.length > 0 ? hits.join('\n') : `No files matched ${needle}`
}

export async function runMuseaiHapiTool(
    name: string,
    args: Record<string, unknown>,
    context: MuseaiHapiToolContext
): Promise<string> {
    if (name === 'spawn_peer') {
        const directory = stringArg(args, 'directory')
        const message = stringArg(args, 'message')
        if (!directory || !message) throw new Error('spawn_peer requires directory and message')
        const metadata = context.session.client.getMetadata()
        const summaryMeta = toSessionSummaryMetadata(metadata)
        const result = await spawnPeer({
            directory,
            cwd: context.workingDirectory,
            message,
            name: stringArg(args, 'name'),
            machine: stringArg(args, 'machine'),
            agent: stringArg(args, 'agent') as Parameters<typeof spawnPeer>[0]['agent'],
            model: stringArg(args, 'model'),
            effort: stringArg(args, 'effort'),
            sessionType: args.sessionType === 'worktree' ? 'worktree' : args.sessionType === 'simple' ? 'simple' : undefined,
            permissionMode: stringArg(args, 'permissionMode') as Parameters<typeof spawnPeer>[0]['permissionMode'],
            parent: {
                sessionId: context.session.client.sessionId,
                name: metadata?.name ?? null,
                agentSessionId: summaryMeta?.agentSessionId ?? null
            },
            requireParent: true
        })
        return `Spawned ${result.sessionId} (${result.name})`
    }
    if (name === 'archive_peer') {
        const sessionIdPrefix = stringArg(args, 'sessionIdPrefix')
        if (!sessionIdPrefix) throw new Error('archive_peer requires sessionIdPrefix')
        return await archivePeerSession(sessionIdPrefix)
    }
    if (name === 'search_peers') {
        return await searchPeers(stringArg(args, 'query') ?? '', args.includeInactive === true)
    }
    if (name === 'search_content') {
        return await searchContent(context.workingDirectory, stringArg(args, 'query') ?? '')
    }
    if (name === 'change_title') {
        const title = stringArg(args, 'title')
        const normalized = normalizeSessionDisplayTitle(title)
        if (!normalized) throw new Error('Title must not be empty')
        if (!applySessionDisplayRename(context.session.client, normalized)) {
            throw new Error('Title must not be empty')
        }
        if (typeof context.session.client.flushMetadata === 'function') {
            const flushed = await context.session.client.flushMetadata()
            if (!flushed) throw new Error('Title update could not be confirmed by the Hub.')
        }
        await context.onTitleChanged?.(normalized)
        return `Successfully changed chat title to: "${normalized}"`
    }
    if (name === 'link_pr') {
        if (!await fetchGithubPrAwarenessEnabled()) {
            throw new Error('GitHub PR awareness is disabled in hub settings')
        }
        const raw = stringArg(args, 'url')?.trim()
            || (stringArg(args, 'repo') && typeof args.number === 'number' ? `${stringArg(args, 'repo')}#${args.number}` : '')
        const parsed = parseGithubPrInput(raw)
        if (!parsed.ok) throw new Error(parsed.error)
        const ref = buildGithubPrExternalRef({
            repo: parsed.repo,
            number: parsed.number,
            url: parsed.url,
            role: args.role === 'secondary' ? 'secondary' : 'primary',
            source: 'agent',
            linkedAt: Date.now()
        })
        const response = await upsertSessionExternalRef(context.session.client.sessionId, ref)
        if (!response.ok) throw new Error(response.error ?? `HTTP ${response.status}`)
        const persisted = response.externalRefs?.some((candidate) =>
            candidate.kind === 'github_pr'
            && isSameGithubPrIdentity(candidate, ref.repo, ref.number, new URL(ref.url).host)
            && candidate.role === ref.role
        )
        if (!persisted) throw new Error('Hub did not persist the PR link')
        return `Linked ${parsed.repo}#${parsed.number} to this session`
    }
    if (name === 'display_image') return await displayMedia(context.session, args, 'image', 'display_image', context.workingDirectory)
    if (name === 'display_video') return await displayMedia(context.session, args, 'video', 'display_video', context.workingDirectory)
    if (name === 'display_media') return await displayMedia(context.session, args, 'media', 'display_media', context.workingDirectory)
    if (name === 'session_job') {
        const result = await handleSessionJobTool(args as SessionJobToolArgs, context.session.client.sessionId)
        if (result.isError) throw new Error(result.text)
        return result.text
    }
    if (name === 'session_waiting') {
        const result = await handleSessionWaitingTool(args as SessionWaitingToolArgs, context.session.client)
        if (result.isError) throw new Error(result.text)
        return result.text
    }
    if (name === 'skill_lookup') {
        const skillName = stringArg(args, 'name')
        if (!skillName) throw new Error('skill_lookup requires name')
        const skill = await resolveSkill(skillName, context.workingDirectory, { flavor: 'museai' })
        if (!skill) throw new Error(`Skill not found: ${skillName}`)
        return [`Skill: ${skill.name}`, ...(skill.description ? [`Description: ${skill.description}`] : []), '', skill.body].join('\n')
    }
    if (name === 'ferry_list' || name === 'ferry_export' || name === 'ferry_import' || name === 'ferry_deliver') {
        const result = await handleFerryTool(name as FerryToolName, args, {
            workingDirectory: context.workingDirectory,
            permissionMode: context.permissionMode
        })
        const text = result.content.map((item) => item.text).join('\n')
        if (result.isError) throw new Error(text)
        return text
    }
    if (name === 'muse_goals' || name === 'muse_tasks' || name === 'muse_library' || name === 'muse_mail' || name === 'muse_spaces' || name === 'muse_memory') {
        return textOf(await callMuseaiCloudSurface(name, stringArg(args, 'query')))
    }
    throw new Error(`${name} is not available on this Muse turn.`)
}

export function resolveMuseaiToolPath(cwd: string, path: string): string {
    const resolved = resolve(cwd, path)
    const root = resolve(cwd)
    if (resolved !== root && !resolved.startsWith(root + sep)) {
        throw new Error('Path must stay inside the session directory')
    }
    return resolved
}
