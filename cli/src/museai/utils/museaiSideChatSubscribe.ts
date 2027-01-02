import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type MuseaiSubscribeMessage = {
    seq: number
    role: 'user' | 'assistant'
    text: string
    final: boolean
    sessionId: string | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

export function parseMuseaiSubscribeRecord(raw: unknown): MuseaiSubscribeMessage | null {
    const event = asRecord(raw)
    if (!event) return null
    const name = typeof event.event === 'string'
        ? event.event
        : typeof event.event_name === 'string'
            ? event.event_name
            : ''
    if (name !== 'message.user' && name !== 'message.assistant') return null
    const payload = asRecord(event.payload) ?? {}
    const textValue = payload.display_text ?? payload.content ?? event.display_text ?? event.content
    const text = typeof textValue === 'string' ? textValue : ''
    if (!text.trim()) return null
    const seq = typeof event.seq === 'number' ? event.seq : Number(event.seq)
    if (!Number.isFinite(seq)) return null
    const role = name === 'message.assistant' ? 'assistant' : 'user'
    const sessionId = typeof payload.session_id === 'string'
        ? payload.session_id
        : typeof event.session_id === 'string'
            ? event.session_id
            : null
    return {
        seq,
        role,
        text,
        final: role === 'user' || Boolean(payload.status),
        sessionId
    }
}

function eventName(event: Record<string, unknown>): string {
    return typeof event.event === 'string'
        ? event.event
        : typeof event.event_name === 'string'
            ? event.event_name
            : ''
}

function finiteNumber(value: unknown): number | null {
    const seq = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(seq) ? seq : null
}

function transcriptText(payload: Record<string, unknown>): string {
    const transcript = asRecord(payload.transcript)
    const messages = Array.isArray(transcript?.messages) ? transcript.messages : []
    const parts: string[] = []
    for (const message of messages) {
        const row = asRecord(message)
        if (!row || row.role !== 'assistant') continue
        const content = row.content
        if (typeof content === 'string') {
            parts.push(content)
            continue
        }
        if (!Array.isArray(content)) continue
        for (const item of content) {
            if (typeof item === 'string') {
                parts.push(item)
                continue
            }
            const block = asRecord(item)
            if (!block) continue
            const text = block.text ?? block.display_text ?? block.content
            if (typeof text === 'string') parts.push(text)
        }
    }
    return parts.join('')
}

export function createMuseaiSubscribeAssembler(): {
    push: (raw: unknown) => MuseaiSubscribeMessage | null
} {
    const drafts = new Map<string, { seq: number; sessionId: string | null; text: string }>()

    const draftFor = (payload: Record<string, unknown>, event: Record<string, unknown>) => {
        const messageId = typeof payload.message_id === 'string' ? payload.message_id : ''
        if (!messageId) return null
        const existing = drafts.get(messageId)
        if (existing) return existing
        const seq = finiteNumber(payload.message_seq) ?? finiteNumber(event.seq) ?? 0
        const sessionId = typeof payload.session_id === 'string'
            ? payload.session_id
            : typeof event.session_id === 'string'
                ? event.session_id
                : null
        const created = { seq, sessionId, text: '' }
        drafts.set(messageId, created)
        return created
    }

    const seenEventSeqs = new Set<number>()

    return {
        push(raw: unknown): MuseaiSubscribeMessage | null {
            const event = asRecord(raw)
            const eventSeq = event ? finiteNumber(event.seq) : null
            if (eventSeq !== null) {
                if (seenEventSeqs.has(eventSeq)) return null
                seenEventSeqs.add(eventSeq)
            }
            const parsed = parseMuseaiSubscribeRecord(raw)
            if (parsed) return parsed
            if (!event) return null
            const name = eventName(event)
            const payload = asRecord(event.payload) ?? {}
            if (name === 'delta.message_start' || name === 'delta.text_append') {
                const draft = draftFor(payload, event)
                if (!draft) return null
                if (name === 'delta.text_append' && typeof payload.text === 'string') {
                    draft.text += payload.text
                }
                const seq = finiteNumber(payload.message_seq)
                if (seq !== null) draft.seq = seq
                if (typeof payload.session_id === 'string') draft.sessionId = payload.session_id
                return null
            }
            if (name !== 'delta.message_done') return null
            const draft = draftFor(payload, event)
            const messageId = typeof payload.message_id === 'string' ? payload.message_id : ''
            if (messageId) drafts.delete(messageId)
            const status = typeof payload.status === 'string' ? payload.status : ''
            if (status && status !== 'completed' && status !== 'done') return null
            const text = (draft?.text || transcriptText(payload)).trim() ? (draft?.text || transcriptText(payload)) : ''
            if (!text.trim()) return null
            const seq = finiteNumber(payload.message_seq) ?? draft?.seq ?? finiteNumber(event.seq)
            if (seq === null) return null
            const sessionId = typeof payload.session_id === 'string'
                ? payload.session_id
                : draft?.sessionId ?? null
            return {
                seq,
                role: 'assistant',
                text,
                final: true,
                sessionId
            }
        }
    }
}

export function shouldRunMuseaiSubscribedPeerTools(input: {
    message: MuseaiSubscribeMessage
    baselineSeq: number
    handledSeqs: Set<number>
    handledTexts: Set<string>
    promptInFlight: boolean
    boundSideChatId: string | null
    operatingMode?: string
}): boolean {
    const { message } = input
    // local_coding already executes MCP tags in the adapter. Replaying those
    // tags here runs the cloud_muse allowlist and duplicates successful calls.
    if (input.operatingMode !== 'cloud_muse') return false
    if (message.role !== 'assistant' || !message.final) return false
    if (message.seq <= input.baselineSeq) return false
    if (input.handledSeqs.has(message.seq)) return false
    if (input.handledTexts.has(message.text) || input.handledTexts.has(message.text.trim())) return false
    if (input.promptInFlight) return false
    if (message.sessionId && input.boundSideChatId && message.sessionId !== input.boundSideChatId) {
        return false
    }
    return message.text.includes('<muse_tool')
}

function resolveMusePython(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.HAPI_MUSEAI_PYTHON?.trim()
    if (explicit) return explicit
    const besideTool = join(homedir(), '.local/share/uv/tools/museai-acp/bin/python')
    if (existsSync(besideTool)) return besideTool
    return 'python3'
}

const SUBSCRIBE_SCRIPT = `
import json, os, sys, time
site = os.environ.get("HAPI_MUSEAI_SITE")
if site:
    sys.path.insert(0, site)
from muse_cli.cli import load_config, connect

side = sys.argv[1]
while True:
    gw = connect(load_config())
    try:
        def on_record(line):
            text = line.decode("utf-8", "replace") if isinstance(line, (bytes, bytearray)) else str(line)
            sys.stdout.write(text if text.endswith("\\n") else text + "\\n")
            sys.stdout.flush()
        gw.subscribe_raw(
            "chat.subscribe",
            body={"capabilities": ["chat_cancel", "delta_stream"], "session_id": side},
            max_records=100000,
            idle_timeout=3600,
            overall_timeout=3600,
            on_record=on_record,
        )
    except Exception as exc:
        sys.stderr.write(str(exc) + "\\n")
        sys.stderr.flush()
        time.sleep(2)
    finally:
        close = getattr(gw, "close", None)
        if callable(close):
            close()
    time.sleep(0.2)
`

export type MuseaiSideChatSubscription = {
    stop: () => void
}

export function startMuseaiSideChatSubscription(
    sideChatId: string,
    onRecord: (record: unknown) => void,
    onError?: (message: string) => void
): MuseaiSideChatSubscription {
    const python = resolveMusePython()
    const site = process.env.HAPI_MUSEAI_SITE?.trim()
        || join(homedir(), '.local/share/uv/tools/museai-acp/lib/python3.13/site-packages')
    let stopped = false
    let child: ChildProcess | null = null
    let buffer = ''

    const start = () => {
        if (stopped) return
        child = spawn(python, ['-c', SUBSCRIBE_SCRIPT, sideChatId], {
            env: { ...process.env, HAPI_MUSEAI_SITE: site },
            stdio: ['ignore', 'pipe', 'pipe']
        })
        child.stdout?.on('data', (chunk) => {
            buffer += String(chunk)
            const lines = buffer.split('\n')
            buffer = lines.pop() ?? ''
            for (const line of lines) {
                const trimmed = line.trim()
                if (!trimmed) continue
                try {
                    onRecord(JSON.parse(trimmed))
                } catch {
                    // Ignore non-JSON subscription noise.
                }
            }
        })
        child.stderr?.on('data', (chunk) => {
            const message = String(chunk).trim()
            if (message) onError?.(message)
        })
        child.on('exit', () => {
            child = null
            if (!stopped) setTimeout(start, 1000)
        })
        child.on('error', (error) => {
            onError?.(error.message)
        })
    }

    start()
    return {
        stop: () => {
            stopped = true
            child?.kill()
            child = null
        }
    }
}
