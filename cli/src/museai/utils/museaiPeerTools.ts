import { resolveToolAutoApprovalDecision } from '@/modules/common/permission/BasePermissionHandler'
import type { PermissionMode } from '@hapi/protocol/types'
import {
    formatInspectPeerReport,
    formatPeerSessionsList,
    inspectPeer,
    listPeerSessions,
    peerListFetchLimit,
    pingPeer,
    PingPeerError
} from '@/modules/pingPeer/pingPeer'
import type { PeerDeliveryMode } from '@/modules/pingPeer/deliveryMode'

const ALLOWED_PEER_TOOLS = new Set(['list_peers', 'inspect_peer', 'ping_peer'])
const TOOL_TAG = /<muse_tool\s+name\s*=\s*(?:"([^"]+)"|'([^']+)')\s*>([\s\S]*?)<\/muse_tool\s*>/g

export type MuseaiPeerToolCall = {
    name: string
    arguments: Record<string, unknown>
    error: string | null
}

export type MuseaiPeerToolResult = {
    name: string
    ok: boolean
    text: string
}

export type MuseaiPeerToolRuntime = {
    permissionMode: string | undefined
    callerSessionId: string | undefined
    approve: (toolName: string, args: Record<string, unknown>) => Promise<boolean>
    listPeers: (input: { limit: number; includeInactive: boolean; callerSessionId: string | undefined }) => Promise<string>
    inspectPeer: (input: { sessionIdPrefix: string; messageLimit?: number }) => Promise<string>
    pingPeer: (input: {
        sessionIdPrefix: string
        message: string
        deliveryMode?: PeerDeliveryMode
        wake?: boolean
    }) => Promise<string>
}

export function formatMuseaiPeerToolInstructions(): string {
    return [
        'HAPI peer tools are available on this turn. Use them only when the operator has asked you to reach another agent, or when the current request cannot be completed without doing so.',
        'Emit one tag per call, then stop and wait for the result. Do not say a message was delivered unless the result says the hub accepted it.',
        'Available calls:',
        '<muse_tool name="mcp__hapi__list_peers">{"limit":30}</muse_tool>',
        '<muse_tool name="mcp__hapi__inspect_peer">{"sessionIdPrefix":"<session-id>","messageLimit":30}</muse_tool>',
        '<muse_tool name="mcp__hapi__ping_peer">{"sessionIdPrefix":"<session-id>","message":"<text>"}</muse_tool>',
        'ping_peer may also take deliveryMode auto, queue, or steer, and wake true or false. inspect_peer first when the target is unfamiliar.',
        'spawn_peer and archive_peer are not available here. A file written in the Muse workspace is not a message to another agent.'
    ].join('\n')
}

export function shouldOfferMuseaiPeerTools(operatingMode: string | undefined, text: string): boolean {
    if (operatingMode !== 'cloud_muse') return false
    return !text.trimStart().startsWith('/')
}

export function prependMuseaiPeerToolInstructions(operatingMode: string | undefined, text: string): string {
    if (!shouldOfferMuseaiPeerTools(operatingMode, text)) return text
    return `${formatMuseaiPeerToolInstructions()}\n\n${text}`
}

function bareToolName(raw: string): string {
    const trimmed = raw.trim()
    const marker = '__'
    const last = trimmed.lastIndexOf(marker)
    if (trimmed.startsWith('mcp__') && last >= 0) return trimmed.slice(last + marker.length)
    return trimmed
}

export type MuseaiHistoryRow = {
    seq: number
    role: string
    text: string
}

/** Assistant text from the current Muse turn, after the latest user message. */
export function museaiAssistantTextAfterLastUser(rows: MuseaiHistoryRow[]): string {
    let lastUser = -1
    for (let index = 0; index < rows.length; index++) {
        if (rows[index]?.role === 'user') lastUser = index
    }
    return rows
        .slice(lastUser + 1)
        .filter((row) => row.role === 'assistant' && row.text.trim())
        .map((row) => row.text)
        .join('\n\n')
}

/**
 * The adapter can stream a partial `<muse_tool` draft and then drop the
 * rewritten final reply. Prefer a complete streamed tag; otherwise use the
 * side-chat history, which keeps the finished assistant text.
 */
export function chooseMuseaiPeerToolText(streamed: string, historyText: string): string {
    if (parseMuseaiPeerToolCalls(streamed).length > 0) return streamed
    if (parseMuseaiPeerToolCalls(historyText).length > 0) return historyText
    return streamed
}

export function parseMuseaiPeerToolCalls(text: string): MuseaiPeerToolCall[] {
    const calls: MuseaiPeerToolCall[] = []
    for (const match of text.matchAll(TOOL_TAG)) {
        const rawName = match[1] ?? match[2] ?? ''
        const name = bareToolName(rawName)
        const body = (match[3] ?? '').trim()
        if (!ALLOWED_PEER_TOOLS.has(name)) {
            calls.push({
                name,
                arguments: {},
                error: `${name} is not available on this Muse turn.`
            })
            continue
        }
        try {
            const parsed = body ? JSON.parse(body) as unknown : {}
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                calls.push({ name, arguments: {}, error: `${name} arguments must be a JSON object.` })
                continue
            }
            calls.push({ name, arguments: parsed as Record<string, unknown>, error: null })
        } catch {
            calls.push({ name, arguments: {}, error: `${name} arguments must be valid JSON.` })
        }
    }
    return calls
}

function needsApproval(toolName: string, permissionMode: string | undefined): boolean {
    return resolveToolAutoApprovalDecision(
        permissionMode as PermissionMode | undefined,
        toolName,
        toolName
    ) === null
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
    const value = args[key]
    return typeof value === 'string' ? value : undefined
}

export async function runMuseaiPeerToolCalls(
    calls: MuseaiPeerToolCall[],
    runtime: MuseaiPeerToolRuntime
): Promise<MuseaiPeerToolResult[]> {
    const results: MuseaiPeerToolResult[] = []
    for (const call of calls) {
        if (call.error) {
            results.push({ name: call.name, ok: false, text: call.error })
            continue
        }
        try {
            if (call.name === 'list_peers') {
                const limit = typeof call.arguments.limit === 'number' ? call.arguments.limit : 30
                const includeInactive = call.arguments.includeInactive === true
                const text = await runtime.listPeers({
                    limit,
                    includeInactive,
                    callerSessionId: runtime.callerSessionId
                })
                results.push({ name: call.name, ok: true, text })
                continue
            }
            if (call.name === 'inspect_peer' || call.name === 'ping_peer') {
                if (needsApproval(call.name, runtime.permissionMode)) {
                    const approved = await runtime.approve(call.name, call.arguments)
                    if (!approved) {
                        results.push({
                            name: call.name,
                            ok: false,
                            text: call.name === 'ping_peer'
                                ? 'ping_peer was not approved, so no message was sent.'
                                : 'inspect_peer was not approved, so the peer was not read.'
                        })
                        continue
                    }
                }
            }
            if (call.name === 'inspect_peer') {
                const sessionIdPrefix = stringArg(call.arguments, 'sessionIdPrefix')
                if (!sessionIdPrefix) {
                    results.push({ name: call.name, ok: false, text: 'inspect_peer requires sessionIdPrefix.' })
                    continue
                }
                const messageLimit = typeof call.arguments.messageLimit === 'number'
                    ? call.arguments.messageLimit
                    : undefined
                const text = await runtime.inspectPeer({ sessionIdPrefix, messageLimit })
                results.push({ name: call.name, ok: true, text })
                continue
            }
            if (call.name === 'ping_peer') {
                const sessionIdPrefix = stringArg(call.arguments, 'sessionIdPrefix')
                const message = stringArg(call.arguments, 'message')
                if (!sessionIdPrefix || !message) {
                    results.push({ name: call.name, ok: false, text: 'ping_peer requires sessionIdPrefix and message.' })
                    continue
                }
                const deliveryMode = stringArg(call.arguments, 'deliveryMode')
                const text = await runtime.pingPeer({
                    sessionIdPrefix,
                    message,
                    ...(deliveryMode === 'auto' || deliveryMode === 'queue' || deliveryMode === 'steer'
                        ? { deliveryMode }
                        : {}),
                    ...(call.arguments.wake === true ? { wake: true } : {})
                })
                results.push({ name: call.name, ok: true, text })
            }
        } catch (error) {
            const message = error instanceof PingPeerError || error instanceof Error
                ? error.message
                : String(error)
            results.push({ name: call.name, ok: false, text: message })
        }
    }
    return results
}

export function formatMuseaiPeerToolResults(results: MuseaiPeerToolResult[]): string {
    const lines = results.map((result) => `${result.ok ? '[OK]' : '[ERROR]'} ${result.name}: ${result.text}`)
    return [
        'Tool results from HAPI (these are real; continue the task and do not claim a send that failed):',
        ...lines
    ].join('\n\n')
}

export function createMuseaiPeerToolRuntime(input: {
    permissionMode: string | undefined
    callerSessionId: string | undefined
    approve: (toolName: string, args: Record<string, unknown>) => Promise<boolean>
}): MuseaiPeerToolRuntime {
    return {
        permissionMode: input.permissionMode,
        callerSessionId: input.callerSessionId,
        approve: input.approve,
        listPeers: async ({ limit, includeInactive, callerSessionId }) => {
            const sessions = await listPeerSessions({
                limit: peerListFetchLimit(limit, { excludeCaller: true }),
                includeInactive
            })
            const peerCount = sessions.filter((session) => session.id !== callerSessionId).length
            return formatPeerSessionsList(sessions, {
                maxRows: limit,
                hasMore: peerCount > limit,
                excludeSessionId: callerSessionId,
                includeInactive
            })
        },
        inspectPeer: async ({ sessionIdPrefix, messageLimit }) => {
            return formatInspectPeerReport(await inspectPeer({ sessionIdPrefix, messageLimit }))
        },
        pingPeer: async (args) => {
            const result = await pingPeer(args)
            return result.delivery === 'accepted'
                ? `Accepted for ${result.sessionId}${result.resumed ? ' (resumed)' : ''} (${result.name}) localId=${result.localId}`
                : `${result.delivery} to ${result.sessionId}${result.resumed ? ' (resumed)' : ''} (${result.name}) localId=${result.localId}`
        }
    }
}

export const MUSEAI_PEER_TOOL_ROUND_LIMIT = 8
