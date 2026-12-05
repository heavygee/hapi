import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, relative } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'
import {
    AGENT_MESSAGE_PAYLOAD_TYPE,
    deduplicateCodexTranscriptMessages,
    shouldIgnoreInjectedResponseUserMessage,
    type CodexImportedMessageContent,
    type CodexImportedMessageEntry,
    type CodexImportedMessageSource
} from '@hapi/protocol'
import { isCodexSubagentSource } from '@/codex/utils/codexSessionMetadata'
import { logger } from '@/ui/logger'

const DEFAULT_CODEX_SESSION_SCAN_LIMIT = 200
/** Head/tail window for summary listing — enough for session_meta + recent title/user events. */
const CODEX_SUMMARY_HEAD_BYTES = 256 * 1024
const CODEX_SUMMARY_TAIL_BYTES = CODEX_SUMMARY_HEAD_BYTES

type CodexSessionIndexTitle = {
    threadName: string
    updatedAt: string
}

export type LocalCodexSessionSummary = {
    id: string
    title: string
    lastUserMessage?: string | null
    cwd?: string | null
    file: string
    modifiedAt: number
    originator?: string | null
    cliVersion?: string | null
    source?: string | null
    threadSource?: string | null
    forkedFromId?: string | null
}

export type LocalCodexSessionWithMessages = LocalCodexSessionSummary & {
    messages: CodexImportedMessageContent[]
}

export type ArchiveLocalCodexSessionOptions = {
    canArchive?: (session: LocalCodexSessionSummary) => boolean | Promise<boolean>
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function asString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null
}

function extractCodexText(value: unknown): string {
    if (typeof value === 'string') return value.trim()
    if (Array.isArray(value)) {
        return value.map((item) => {
            const record = asRecord(item)
            if (record?.type === 'text' && typeof record.text === 'string') return record.text
            if (record?.type === 'input_text' && typeof record.text === 'string') return record.text
            if (record?.type === 'output_text' && typeof record.text === 'string') return record.text
            return null
        }).filter((part): part is string => Boolean(part)).join(' ').trim()
    }
    const record = asRecord(value)
    if (record?.type === 'text' && typeof record.text === 'string') return record.text.trim()
    if (record?.type === 'input_text' && typeof record.text === 'string') return record.text.trim()
    if (record?.type === 'output_text' && typeof record.text === 'string') return record.text.trim()
    return ''
}

function truncateText(value: string, maxLength: number): string {
    return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value
}

function shouldIgnoreSyntheticUserMessage(text: string): boolean {
    const normalized = text.trim()
    return normalized.startsWith('# AGENTS.md instructions') || normalized.startsWith('<environment_context>')
}

function inferSessionIdFromFileName(filePath: string): string | null {
    // Basename only: parent dirs (e.g. CODEX_HOME) may contain unrelated UUIDs.
    return /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/
        .exec(basename(filePath))?.[1] ?? null
}

function collectJsonlFiles(root: string, files: string[]): void {
    let entries: import('node:fs').Dirent[]
    try {
        entries = readdirSync(root, { withFileTypes: true })
    } catch {
        return
    }
    for (const entry of entries) {
        const fullPath = join(root, entry.name)
        if (entry.isDirectory()) collectJsonlFiles(fullPath, files)
        else if (entry.isFile() && fullPath.toLowerCase().endsWith('.jsonl')) files.push(fullPath)
    }
}

function readFileHead(filePath: string, maxBytes: number): string | null {
    let fd: number | undefined
    try {
        fd = openSync(filePath, 'r')
        const buffer = Buffer.alloc(Math.max(1, maxBytes))
        const bytesRead = readSync(fd, buffer, 0, buffer.length, 0)
        return buffer.subarray(0, bytesRead).toString('utf-8')
    } catch {
        return null
    } finally {
        if (fd !== undefined) {
            try { closeSync(fd) } catch { /* ignore */ }
        }
    }
}

function getCodexHome(): string {
    return process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
}

function getCodexSessionRoots(): string[] {
    const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
    return [join(codexHome, 'sessions')]
}

function getCodexSessionIndexPath(): string {
    return join(getCodexHome(), 'session_index.jsonl')
}

function readCodexSessionIndexTitles(): Map<string, CodexSessionIndexTitle> {
    let content: string
    try {
        content = readFileSync(getCodexSessionIndexPath(), 'utf-8')
    } catch {
        return new Map()
    }

    const titles = new Map<string, CodexSessionIndexTitle>()
    for (const line of content.split(/\r?\n/).filter(Boolean)) {
        try {
            const record = asRecord(JSON.parse(line))
            const id = typeof record?.id === 'string' ? record.id : null
            const threadName = typeof record?.thread_name === 'string' && record.thread_name.trim()
                ? record.thread_name.trim()
                : null
            const updatedAt = typeof record?.updated_at === 'string' && record.updated_at.trim()
                ? record.updated_at.trim()
                : null
            if (!id || !threadName || !updatedAt) continue

            const previous = titles.get(id)
            if (!previous || previous.updatedAt < updatedAt) {
                titles.set(id, { threadName, updatedAt })
            }
        } catch {
            continue
        }
    }
    return titles
}

function extractCodexChangedTitle(record: Record<string, unknown>): string | null {
    if (record.type === 'response_item') {
        const payload = asRecord(record.payload)
        if (payload?.type === 'function_call' && payload.name === 'change_title' && typeof payload.arguments === 'string') {
            try {
                const parsed = JSON.parse(payload.arguments) as { title?: unknown }
                return typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null
            } catch { return null }
        }
    }
    if (record.type === 'event_msg') {
        const payload = asRecord(record.payload)
        const invocation = asRecord(payload?.invocation)
        const args = asRecord(invocation?.arguments)
        if (payload?.type === 'mcp_tool_call_end' && invocation?.tool === 'change_title' && typeof args?.title === 'string' && args.title.trim()) {
            return args.title.trim()
        }
    }
    return null
}

function getLatestCodexChangedTitle(lines: string[]): string | null {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
            const record = asRecord(JSON.parse(lines[index]))
            if (!record) continue
            const title = extractCodexChangedTitle(record)
            if (title) return title
        } catch { continue }
    }
    return null
}

function getLatestCodexUserMessage(lines: string[]): string | null {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
            const record = asRecord(JSON.parse(lines[index]))
            if (!record || record.type !== 'response_item') continue
            const payload = asRecord(record.payload)
            if (payload?.type !== 'message' || payload.role !== 'user') continue
            const text = extractCodexText(payload.content)
            if (text && !shouldIgnoreInjectedResponseUserMessage(text)) return truncateText(text, 140)
        } catch { continue }
    }
    return null
}

function noteCodexSummaryFieldsFromLine(
    line: string,
    state: { changedTitle: string | null; lastUserMessage: string | null }
): void {
    if (!line.trim()) return
    try {
        const record = asRecord(JSON.parse(line))
        if (!record) return
        if (state.changedTitle === null) {
            const title = extractCodexChangedTitle(record)
            if (title) state.changedTitle = title
        }
        if (state.lastUserMessage === null && record.type === 'response_item') {
            const payload = asRecord(record.payload)
            if (payload?.type === 'message' && payload.role === 'user') {
                const text = extractCodexText(payload.content)
                if (text && !shouldIgnoreSyntheticUserMessage(text)) {
                    state.lastUserMessage = truncateText(text, 140)
                }
            }
        }
    } catch {
        // ignore malformed transcript lines
    }
}

/** Walk the last `chunkBytes` of the transcript from EOF toward the scan start. */
function scanCodexSummaryFieldsBackward(
    filePath: string,
    chunkBytes: number
): { changedTitle: string | null; lastUserMessage: string | null } {
    const state = { changedTitle: null as string | null, lastUserMessage: null as string | null }
    let fd: number | undefined
    try {
        const size = statSync(filePath).size
        if (size <= 0) return state

        fd = openSync(filePath, 'r')
        let position = size
        // Total scan budget is `chunkBytes` from EOF; read in smaller chunks inside it.
        const scanStart = Math.max(0, size - Math.max(1, chunkBytes))
        const readChunkBytes = Math.min(64 * 1024, Math.max(1, chunkBytes))
        // Keep the unfinished leading line as raw bytes so UTF-8 code points can
        // straddle chunk boundaries without being decoded to replacement chars.
        let incompletePrefix = Buffer.alloc(0)

        while (position > scanStart && (state.changedTitle === null || state.lastUserMessage === null)) {
            const length = Math.min(position - scanStart, readChunkBytes)
            position -= length
            const buffer = Buffer.alloc(length)
            const bytesRead = readSync(fd, buffer, 0, length, position)
            const combined = Buffer.concat([buffer.subarray(0, bytesRead), incompletePrefix])

            let complete = combined
            if (position > scanStart) {
                const firstNewline = combined.indexOf(0x0a)
                if (firstNewline < 0) {
                    incompletePrefix = combined
                    continue
                }
                incompletePrefix = combined.subarray(0, firstNewline)
                complete = combined.subarray(firstNewline + 1)
            } else {
                incompletePrefix = Buffer.alloc(0)
            }

            const lines = complete.toString('utf8').split(/\r?\n/)
            for (let index = lines.length - 1; index >= 0; index -= 1) {
                noteCodexSummaryFieldsFromLine(lines[index] ?? '', state)
                if (state.changedTitle !== null && state.lastUserMessage !== null) break
            }
        }

        if (
            scanStart === 0
            && incompletePrefix.length > 0
            && (state.changedTitle === null || state.lastUserMessage === null)
        ) {
            noteCodexSummaryFieldsFromLine(incompletePrefix.toString('utf8'), state)
        }
        return state
    } catch {
        return { changedTitle: null, lastUserMessage: null }
    } finally {
        if (fd !== undefined) {
            try { closeSync(fd) } catch { /* ignore */ }
        }
    }
}

function getCodexSessionTitle(cwd: string | null | undefined, sessionId: string, sessionIndexTitle: string | null, changedTitle: string | null, firstUserMessage: string | null): string {
    if (sessionIndexTitle) return truncateText(sessionIndexTitle, 80)
    if (changedTitle) return changedTitle
    if (firstUserMessage) return truncateText(firstUserMessage, 80)
    if (cwd) return basename(cwd) || cwd
    return sessionId.slice(0, 8)
}

function parseCodexFunctionArguments(value: unknown): unknown {
    if (typeof value !== 'string') return value
    const trimmed = value.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value
    try { return JSON.parse(trimmed) } catch { return value }
}

function extractCodexToolCallId(payload: Record<string, unknown>): string | null {
    for (const key of ['call_id', 'callId', 'tool_call_id', 'toolCallId', 'id']) {
        const value = payload[key]
        if (typeof value === 'string' && value.length > 0) return value
    }
    return null
}

function buildImportedUserMessage(text: string): CodexImportedMessageContent {
    return { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'cli' } }
}

function buildImportedAgentMessage(data: unknown): CodexImportedMessageContent {
    return { role: 'agent', content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data }, meta: { sentFrom: 'cli' } }
}

function convertCodexRecordToImportedMessage(
    record: Record<string, unknown>,
    parentSessionId: string | null = null
): CodexImportedMessageEntry | null {
    const type = asString(record.type)
    const payload = asRecord(record.payload)
    if (!type || !payload) return null
    if (type === 'event_msg') {
        const source: CodexImportedMessageSource = 'event_msg'
        const eventType = asString(payload.type)
        if (eventType === 'user_message') {
            const text = asString(payload.message) ?? asString(payload.text) ?? asString(payload.content)
            return text ? { source, message: buildImportedUserMessage(text) } : null
        }
        if (eventType === 'agent_message') {
            const message = asString(payload.message)
            return message ? { source, message: buildImportedAgentMessage({ type: 'message', message, id: randomUUID() }) } : null
        }
        if (eventType === 'token_count') {
            const rawInfo = asRecord(payload.info)
            const info = rawInfo ? { ...rawInfo } : null
            if (!info) return null
            if (info.rate_limits === undefined && info.rateLimits === undefined) {
                const rateLimits = payload.rate_limits ?? payload.rateLimits
                if (rateLimits !== undefined) info.rate_limits = rateLimits
            }
            const threadId = asString(record.thread_id ?? record.threadId)
                ?? asString(payload.thread_id ?? payload.threadId)
            const explicitScopeRole = asString(payload.scope_role ?? payload.scopeRole)
                ?? asString(asRecord(payload.scope)?.role)
            const scopeRole = explicitScopeRole
                ?? (threadId && parentSessionId && threadId !== parentSessionId ? 'child' : null)
            return { source, message: buildImportedAgentMessage({
                type: 'token_count',
                info,
                id: randomUUID(),
                ...(threadId ? { thread_id: threadId, threadId } : {}),
                ...(scopeRole ? { scope_role: scopeRole, scopeRole } : {})
            }) }
        }
        return null
    }
    if (type !== 'response_item') return null
    const source: CodexImportedMessageSource = 'response_item'
    const itemType = asString(payload.type)
    if (itemType === 'message') {
        const role = asString(payload.role)
        const text = extractCodexText(payload.content)
        if (!text) return null
        if (role === 'user') {
            return shouldIgnoreInjectedResponseUserMessage(text) ? null : { source, message: buildImportedUserMessage(text) }
        }
        if (role === 'assistant') {
            return { source, message: buildImportedAgentMessage({ type: 'message', message: text, id: randomUUID() }) }
        }
    }
    if (itemType === 'function_call') {
        const name = asString(payload.name)
        const callId = extractCodexToolCallId(payload)
        return name && callId ? { source, message: buildImportedAgentMessage({ type: 'tool-call', name, callId, input: parseCodexFunctionArguments(payload.arguments), id: randomUUID() }) } : null
    }
    if (itemType === 'function_call_output') {
        const callId = extractCodexToolCallId(payload)
        return callId ? { source, message: buildImportedAgentMessage({ type: 'tool-call-result', callId, output: payload.output, id: randomUUID() }) } : null
    }
    return null
}

function parseCodexRolloutRecords(content: string): Record<string, unknown>[] {
    const records: Record<string, unknown>[] = []
    for (const line of content.split(/\r?\n/)) {
        if (!line) continue
        try {
            const record = asRecord(JSON.parse(line))
            if (record) records.push(record)
        } catch { continue }
    }
    return records
}

function findCodexSessionMeta(records: Record<string, unknown>[]): Record<string, unknown> | null {
    return asRecord(records.find((record) => record.type === 'session_meta')?.payload)
}

function readCodexRolloutById(rolloutId: string): Buffer | null {
    // Codex prefers the plain file over a compressed sibling.
    for (const suffix of [`${rolloutId}.jsonl`, `${rolloutId}.jsonl.zst`]) {
        const files = [join(getCodexHome(), 'sessions'), join(getCodexHome(), 'archived_sessions')].flatMap((root) => {
            try {
                return readdirSync(root, { recursive: true, encoding: 'utf8' })
                    .filter((name) => name.endsWith(suffix))
                    .map((name) => ({ file: join(root, name), modifiedAt: statSync(join(root, name)).mtimeMs }))
            } catch { return [] }
        })
        if (files.length === 0) continue
        // Like the listing, the newest file wins when several share an id.
        const raw = readFileSync(files.sort((a, b) => b.modifiedAt - a.modifiedAt)[0].file)
        return suffix.endsWith('.zst') ? zstdDecompressSync(raw) : raw
    }
    return null
}

// A Codex fork rollout holds only its own records. session_meta.history_base names the
// parent rollout, the exclusive ordinal up to which its records are inherited and the byte
// length the parent had at the fork; the parent may itself be a fork. Throws rather than
// return a partial history, which the hub would import as a new session that hides the
// original (#2044).
function readInheritedCodexRecords(meta: Record<string, unknown> | null, seen = new Set<string>()): Record<string, unknown>[] {
    if (meta?.history_base == null) return []
    const base = asRecord(meta.history_base)
    const rolloutId = asString(base?.thread_id)
    const end = base?.end_ordinal_exclusive
    const endByte = base?.end_byte_offset
    const fail = (reason: string): never => { throw new Error(`Codex fork history is incomplete: ${reason}`) }
    if (!rolloutId || !Number.isSafeInteger(end) || (end as number) <= 0
        || !Number.isSafeInteger(endByte) || (endByte as number) < 0) return fail('invalid history_base')
    if (seen.has(rolloutId)) return fail(`cyclic lineage at rollout ${rolloutId}`)
    seen.add(rolloutId)
    const raw = readCodexRolloutById(rolloutId) ?? fail(`missing parent rollout ${rolloutId}`)
    if (raw.length < (endByte as number)) return fail(`parent rollout ${rolloutId} ends before the saved byte boundary`)
    if (endByte !== 0 && raw[(endByte as number) - 1] !== 0x0a) return fail(`saved byte boundary splits a record in rollout ${rolloutId}`)
    // Records the parent appended after the fork lie past the boundary, whatever their ordinals.
    const records = parseCodexRolloutRecords(raw.subarray(0, endByte as number).toString('utf-8'))
    // A fork point inside the parent's inherited range can leave even its session_meta past the boundary.
    const isMeta = (record: Record<string, unknown>) => record.type === 'session_meta'
    const metaRecord = records.find(isMeta) ?? parseCodexRolloutRecords(raw.toString('utf-8')).find(isMeta)
    const parentMeta = asRecord(metaRecord?.payload)
    const metaOrdinal = metaRecord?.ordinal
    if (parentMeta?.history_mode !== 'paginated' || typeof metaOrdinal !== 'number') return fail(`parent rollout ${rolloutId} has no ordinals`)
    // The parent's own records up to the cutoff must all lie inside the byte range: the last
    // one is there, or the first record past the boundary is the cutoff itself (a gap).
    const nextOrdinal = parseCodexRolloutRecords(raw.subarray(endByte as number, raw.indexOf(0x0a, endByte as number) + 1 || raw.length).toString('utf-8'))[0]?.ordinal
    if ((end as number) > metaOrdinal
        && !records.some((record) => record.ordinal === (end as number) - 1) && nextOrdinal !== end) {
        return fail(`parent rollout ${rolloutId} is missing records before the fork point`)
    }
    // Workspace roots are checked against the fork's cwd only, so inherit only from the same cwd.
    const cwd = asString(meta.cwd)
    if (!cwd || asString(parentMeta.cwd) !== cwd) return fail(`parent rollout ${rolloutId} has a different cwd`)
    // Ordinals continue across the lineage, so the cutoff also bounds what the parent inherited.
    return [...readInheritedCodexRecords(parentMeta, seen), ...records]
        .filter((record) => typeof record.ordinal === 'number' && record.ordinal < (end as number))
}

function parseCodexLocalSession(
    filePath: string,
    includeMessages: boolean,
    sessionIndexTitles = new Map<string, CodexSessionIndexTitle>(),
    scanSummaryFields = true
): LocalCodexSessionWithMessages | LocalCodexSessionSummary | null {
    // Summary listing must not load entire transcripts into memory — only a head window.
    // Full-file reads are reserved for explicit import (includeMessages=true).
    const content = includeMessages
        ? (() => { try { return readFileSync(filePath, 'utf-8') } catch { return null } })()
        : readFileHead(filePath, CODEX_SUMMARY_HEAD_BYTES)
    if (content === null) return null
    const lines = content.split(/\r?\n/).filter(Boolean)
    const headLines = lines.slice(0, 200)
    let sessionId: string | null = null
    let cwd: string | null = null
    let originator: string | null = null
    let cliVersion: string | null = null
    let source: string | null = null
    let threadSource: string | null = null
    let forkedFromId: string | null = null
    let firstUserMessage: string | null = null
    const entries: CodexImportedMessageEntry[] = []
    let lineageFailed = false

    if (includeMessages) {
        const records = parseCodexRolloutRecords(content)
        const meta = findCodexSessionMeta(records)
        let inherited: Record<string, unknown>[] = []
        if (!isCodexSubagentSource(meta?.source)) {
            // Return this fork without messages: it is not imported, an older rollout of
            // the same thread does not stand in for it, and the rest of a batch still loads.
            try { inherited = readInheritedCodexRecords(meta) } catch (error) {
                logger.debug(`[codexSessions] Not importing ${filePath}: ${error instanceof Error ? error.message : error}`)
                lineageFailed = true
            }
        }
        // FORK: scope_role stamping needs the parent session id so a foreign
        // thread_id can be recognised as a child. Upstream's refactor dropped
        // the fork's hand-rolled scan; findCodexSessionMeta already returns the
        // session_meta PAYLOAD, so meta.id is the same value, with the original
        // filename fallback preserved.
        const parentSessionId = asString(meta?.id) ?? inferSessionIdFromFileName(filePath)
        for (const record of [...inherited, ...records]) {
            const entry = convertCodexRecordToImportedMessage(record, parentSessionId)
            if (entry) entries.push(entry)
        }
    }

    for (const line of headLines) {
        try {
            const record = asRecord(JSON.parse(line))
            if (!record) continue
            if (record.type === 'session_meta') {
                const payload = asRecord(record.payload)
                if (isCodexSubagentSource(payload?.source)) return null
                if (!sessionId && typeof payload?.id === 'string') sessionId = payload.id
                if (!cwd && typeof payload?.cwd === 'string') cwd = payload.cwd
                if (!originator && typeof payload?.originator === 'string') originator = payload.originator
                if (!cliVersion && typeof payload?.cli_version === 'string') cliVersion = payload.cli_version
                if (!source && typeof payload?.source === 'string') source = payload.source
                if (!threadSource && typeof payload?.thread_source === 'string') threadSource = payload.thread_source
                if (!forkedFromId && typeof payload?.forked_from_id === 'string') forkedFromId = payload.forked_from_id
            }
            if (!firstUserMessage && record.type === 'response_item') {
                const payload = asRecord(record.payload)
                if (payload?.type === 'message' && payload.role === 'user') {
                    const text = extractCodexText(payload.content)
                    if (text && !shouldIgnoreInjectedResponseUserMessage(text)) firstUserMessage = text
                }
            }
        } catch { continue }
    }

    sessionId = sessionId ?? inferSessionIdFromFileName(filePath)
    if (!sessionId) return null
    const sessionIndexTitle = sessionIndexTitles.get(sessionId)?.threadName ?? null
    // Title/last-user: full lines when importing; reverse-chunk for listing; skip for id/path lookup.
    const summaryFields = includeMessages
        ? {
            changedTitle: getLatestCodexChangedTitle(lines),
            lastUserMessage: getLatestCodexUserMessage(lines)
        }
        : scanSummaryFields
            ? scanCodexSummaryFieldsBackward(filePath, CODEX_SUMMARY_TAIL_BYTES)
            : { changedTitle: null, lastUserMessage: null }
    const { changedTitle, lastUserMessage } = summaryFields
    let modifiedAt = Date.now()
    try { modifiedAt = statSync(filePath).mtimeMs } catch {}
    const summary = {
        id: sessionId,
        title: getCodexSessionTitle(cwd, sessionId, sessionIndexTitle, changedTitle, firstUserMessage),
        lastUserMessage,
        cwd,
        file: filePath,
        modifiedAt,
        originator,
        cliVersion,
        source,
        threadSource,
        forkedFromId
    }
    return includeMessages && !lineageFailed ? { ...summary, messages: deduplicateCodexTranscriptMessages(entries) } : summary
}

function listLocalCodexSessions(includeMessages: false, limit?: number): LocalCodexSessionSummary[]
function listLocalCodexSessions(includeMessages: true, limit?: number): LocalCodexSessionWithMessages[]
function listLocalCodexSessions(includeMessages: boolean, limit = DEFAULT_CODEX_SESSION_SCAN_LIMIT): Array<LocalCodexSessionSummary | LocalCodexSessionWithMessages> {
    const files: string[] = []
    for (const root of getCodexSessionRoots()) collectJsonlFiles(root, files)
    const sessionIndexTitles = readCodexSessionIndexTitles()
    const deduped = new Map<string, LocalCodexSessionSummary | LocalCodexSessionWithMessages>()
    for (const file of files) {
        const session = parseCodexLocalSession(file, includeMessages, sessionIndexTitles)
        if (!session) continue
        const previous = deduped.get(session.id)
        if (!previous || previous.modifiedAt < session.modifiedAt) deduped.set(session.id, session)
    }
    return Array.from(deduped.values()).filter((session) => !includeMessages || 'messages' in session)
        .sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, limit)
}

export function listLocalCodexSessionSummaries(limit = DEFAULT_CODEX_SESSION_SCAN_LIMIT): LocalCodexSessionSummary[] {
    return listLocalCodexSessions(false, limit)
}

export function listLocalCodexSessionsWithMessages(limit = DEFAULT_CODEX_SESSION_SCAN_LIMIT): LocalCodexSessionWithMessages[] {
    return listLocalCodexSessions(true, limit)
}

export function listLocalCodexSessionsWithMessagesByIds(ids: Set<string>): LocalCodexSessionWithMessages[] {
    if (ids.size === 0) return []
    const sessionIndexTitles = readCodexSessionIndexTitles()
    const files: string[] = []
    for (const root of getCodexSessionRoots()) collectJsonlFiles(root, files)
    const candidates = new Map<string, Array<{ file: string; modifiedAt: number }>>()
    for (const file of files) {
        let fd: number | undefined
        let identity: string | null = null
        let rejected = false
        try {
            // 先读取有限的元数据，再完整加载被选中的会话记录。
            fd = openSync(file, 'r')
            const buffer = Buffer.alloc(1024 * 1024)
            const size = readSync(fd, buffer, 0, buffer.length, 0)
            const prefix = buffer.subarray(0, size).toString('utf8')
            const lines = prefix.split(/\r?\n/)
            if (size === buffer.length && !prefix.endsWith('\n')) lines.pop()
            for (const line of lines.filter(Boolean).slice(0, 200)) {
                try {
                    const record = asRecord(JSON.parse(line))
                    if (record?.type !== 'session_meta') continue
                    const payload = asRecord(record.payload)
                    if (isCodexSubagentSource(payload?.source)) { rejected = true; break }
                    if (!identity && typeof payload?.id === 'string') identity = payload.id
                } catch { continue }
            }
            if (!identity && !rejected) {
                // 对异常或过大的文件头保留原有解析行为。
                const fallback = parseCodexLocalSession(file, false, sessionIndexTitles)
                identity = fallback?.id ?? null
            }
            if (!identity || rejected || !ids.has(identity)) continue
            const entries = candidates.get(identity) ?? []
            entries.push({ file, modifiedAt: statSync(file).mtimeMs })
            candidates.set(identity, entries)
        } catch { continue }
        finally { if (fd !== undefined) closeSync(fd) }
    }
    const result: LocalCodexSessionWithMessages[] = []
    for (const [id, entries] of candidates) {
        entries.sort((a, b) => b.modifiedAt - a.modifiedAt)
        for (const entry of entries) {
            const session = parseCodexLocalSession(entry.file, true, sessionIndexTitles)
            if (session?.id !== id) continue
            if ('messages' in session) result.push(session)
            break
        }
    }
    return result.sort((a, b) => b.modifiedAt - a.modifiedAt)
}

/** Resolve a Codex thread's workspace cwd without loading the full transcript body. */
export function findCodexSessionPath(sessionId: string): string | null {
    return findCodexSessionSummary(sessionId)?.cwd ?? null
}

/** Resolve the on-disk transcript path for a Codex thread id (head-parse only). */
export function findCodexSessionFile(sessionId: string): string | null {
    return findCodexSessionSummary(sessionId)?.file ?? null
}

function findCodexSessionSummary(sessionId: string): LocalCodexSessionSummary | null {
    const normalized = sessionId.trim()
    if (!normalized) return null

    const files: string[] = []
    for (const root of getCodexSessionRoots()) {
        collectJsonlFiles(root, files)
    }

    let best: LocalCodexSessionSummary | null = null
    for (const file of files) {
        const idFromName = inferSessionIdFromFileName(file)
        if (idFromName && idFromName !== normalized) continue
        // Head-only: path/cwd lookup must not reverse-scan titles (blocks the event loop).
        const summary = parseCodexLocalSession(file, false, new Map(), false)
        if (!summary || summary.id !== normalized) continue
        if (!best || best.modifiedAt < summary.modifiedAt) {
            best = summary
        }
    }
    return best
}


export async function archiveLocalCodexSession(sessionId: string, options: ArchiveLocalCodexSessionOptions = {}): Promise<{ success: true; archivedPath: string } | { success: false; error: string }> {
    const normalizedId = sessionId.trim()
    if (!normalizedId) return { success: false, error: 'sessionId is required' }

    const sessionsRoot = getCodexSessionRoots()[0]
    const archivedRoot = join(getCodexHome(), 'archived_sessions')
    const sessions = listLocalCodexSessionSummaries(DEFAULT_CODEX_SESSION_SCAN_LIMIT * 5)
    const target = sessions.find((session) => session.id === normalizedId)
    if (!target) return { success: false, error: 'Codex session not found' }
    if (options.canArchive && !(await options.canArchive(target))) {
        return { success: false, error: 'Codex session is outside workspace roots' }
    }

    const relativePath = relative(sessionsRoot, target.file)
    if (!relativePath || relativePath.startsWith('..')) {
        return { success: false, error: 'Codex session file is outside local sessions root' }
    }

    const archivedPath = join(archivedRoot, relativePath)
    try {
        mkdirSync(dirname(archivedPath), { recursive: true })
        if (existsSync(archivedPath)) {
            return { success: false, error: 'Archived Codex session already exists' }
        }
        renameSync(target.file, archivedPath)
        return { success: true, archivedPath }
    } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Failed to archive Codex session' }
    }
}
