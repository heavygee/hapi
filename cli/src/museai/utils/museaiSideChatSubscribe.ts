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

export function shouldRunMuseaiSubscribedPeerTools(input: {
    message: MuseaiSubscribeMessage
    baselineSeq: number
    handledSeqs: Set<number>
    handledTexts: Set<string>
    promptInFlight: boolean
    boundSideChatId: string | null
}): boolean {
    const { message } = input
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
