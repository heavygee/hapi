import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { museaiAssistantTextAfterLastUser, type MuseaiHistoryRow } from './museaiPeerTools'

const SIDE_CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ACP_SESSION_ID = /^sess-[A-Za-z0-9_-]{1,128}$/

export type MuseaiSideChatBinding = {
    acpSessionId: string
    sideChatId: string
}

export type MuseaiSideChatRecord = {
    id: string
    title: string
    updatedAtMs: number | null
}

export function parseMuseaiSideChatBinding(line: string): MuseaiSideChatBinding | null {
    const match = line.match(/session\/new id=(sess-[A-Za-z0-9_-]+) .*thread=([0-9a-f-]{36})/i)
    if (!match) return null
    const acpSessionId = match[1]
    const sideChatId = match[2]
    if (!ACP_SESSION_ID.test(acpSessionId) || !SIDE_CHAT_ID.test(sideChatId)) return null
    return { acpSessionId, sideChatId }
}

export function museaiSideChatTitle(currentTitle: string, sessionLabel: string | null | undefined): string {
    const label = sessionLabel?.trim()
    if (label) return label.slice(0, 120)
    return currentTitle.trim() || 'museai-acp'
}

export function museaiSideChatListed(
    title: string,
    id: string,
    includeIds: readonly string[] = [],
    includeTitles: readonly string[] = []
): boolean {
    if (title.startsWith('museai-acp ')) return true
    if (includeIds.includes(id)) return true
    if (includeTitles.includes(title)) return true
    return false
}

export function pickMuseaiSideChatAfterTurn(
    chats: MuseaiSideChatRecord[],
    currentId: string | null,
    sinceMs: number
): MuseaiSideChatRecord | null {
    const recent = chats.filter((chat) => chat.updatedAtMs !== null && chat.updatedAtMs >= sinceMs)
    const current = currentId ? recent.find((chat) => chat.id === currentId) : undefined
    if (current) return current
    return recent.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))[0] ?? null
}

function resolveMusePython(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.HAPI_MUSEAI_PYTHON?.trim()
    if (explicit) return explicit
    const besideTool = join(homedir(), '.local/share/uv/tools/museai-acp/bin/python')
    if (existsSync(besideTool)) return besideTool
    return 'python3'
}

const SIDE_CHAT_SCRIPT = `
import json, os, sys
site = os.environ.get("HAPI_MUSEAI_SITE")
if site:
    sys.path.insert(0, site)
from muse_cli.cli import load_config, connect, session_op

req = json.loads(sys.stdin.read())
gw = connect(load_config())
try:
    if req.get("op") == "list":
        data = gw.call_json("sessions.list")
        rows = []
        for item in data.get("sessions", []):
            if not isinstance(item, dict):
                continue
            title = str(item.get("title") or "")
            sid = item.get("session_id") or item.get("id")
            if not sid or item.get("is_thread") is not True or item.get("is_primary") is True:
                continue
            include_ids = set(str(value) for value in (req.get("includeIds") or []) if value)
            include_titles = set(str(value) for value in (req.get("includeTitles") or []) if value)
            if not title.startswith("museai-acp ") and str(sid) not in include_ids and title not in include_titles:
                continue
            updated = item.get("updated_at_ms")
            rows.append({
                "id": str(sid),
                "title": title,
                "updatedAtMs": int(updated) if isinstance(updated, (int, float)) else None,
            })
        print(json.dumps(rows))
    elif req.get("op") == "lookup":
        data = gw.call_json("sessions.list")
        found = None
        wanted = str(req.get("id") or "")
        for item in data.get("sessions", []):
            sid = str(item.get("session_id") or item.get("id") or "")
            if sid == wanted:
                found = {"id": sid, "title": str(item.get("title") or "")}
                break
        print(json.dumps(found))
    elif req.get("op") == "history":
        wanted = str(req.get("id") or "")
        data = gw.call_json("chat.history", body={"limit": 20, "session_id": wanted})
        rows = []
        for event in data.get("chat_events", []):
            if not isinstance(event, dict):
                continue
            payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
            text = payload.get("display_text") or payload.get("content") or ""
            if not isinstance(text, str) or not text:
                continue
            role = payload.get("role") or event.get("event_name") or ""
            rows.append({
                "seq": int(event.get("seq") or 0),
                "role": str(role),
                "text": text,
            })
        print(json.dumps(rows))
    elif req.get("op") == "rename":
        session_op(gw, "rename", str(req.get("id") or ""), str(req.get("title") or ""))
        print(json.dumps({"ok": True}))
    else:
        raise SystemExit("unknown side chat op")
finally:
    close = getattr(gw, "close", None)
    if callable(close):
        close()
`

async function callSideChatHelper(payload: Record<string, unknown>): Promise<unknown> {
    const python = resolveMusePython()
    const site = process.env.HAPI_MUSEAI_SITE?.trim()
        || join(homedir(), '.local/share/uv/tools/museai-acp/lib/python3.13/site-packages')
    return await new Promise((resolvePromise, reject) => {
        const child = spawn(python, ['-c', SIDE_CHAT_SCRIPT], {
            env: { ...process.env, HAPI_MUSEAI_SITE: site },
            stdio: ['pipe', 'pipe', 'pipe']
        })
        let stdout = ''
        let stderr = ''
        const timer = setTimeout(() => {
            child.kill()
            reject(new Error('Muse side chat lookup timed out'))
        }, 15000)
        child.stdout.on('data', (chunk) => { stdout += String(chunk) })
        child.stderr.on('data', (chunk) => { stderr += String(chunk) })
        child.on('error', (error) => {
            clearTimeout(timer)
            reject(error)
        })
        child.on('close', (code) => {
            clearTimeout(timer)
            if (code !== 0) {
                reject(new Error(stderr.trim() || `Muse side chat helper exited ${code}`))
                return
            }
            try {
                resolvePromise(JSON.parse(stdout))
            } catch (error) {
                reject(error)
            }
        })
        child.stdin.end(JSON.stringify(payload))
    })
}

export async function lookupMuseaiSideChat(id: string): Promise<{ id: string; title: string } | null> {
    const found = await callSideChatHelper({ op: 'lookup', id })
    if (!found || typeof found !== 'object') return null
    const record = found as { id?: unknown; title?: unknown }
    if (typeof record.id !== 'string') return null
    return { id: record.id, title: typeof record.title === 'string' ? record.title : '' }
}

export async function listMuseaiSideChats(options: {
    includeIds?: readonly string[]
    includeTitles?: readonly string[]
} = {}): Promise<MuseaiSideChatRecord[]> {
    const rows = await callSideChatHelper({
        op: 'list',
        includeIds: [...(options.includeIds ?? [])],
        includeTitles: [...(options.includeTitles ?? [])]
    })
    if (!Array.isArray(rows)) return []
    return rows.filter((row): row is MuseaiSideChatRecord => {
        return !!row && typeof row === 'object' && typeof (row as MuseaiSideChatRecord).id === 'string'
    })
}

export async function renameMuseaiSideChat(id: string, title: string): Promise<void> {
    await callSideChatHelper({ op: 'rename', id, title })
}

export async function readMuseaiSideChatLatestSeq(id: string): Promise<number> {
    const rows = await callSideChatHelper({ op: 'history', id })
    if (!Array.isArray(rows)) return 0
    let latest = 0
    for (const row of rows) {
        if (!row || typeof row !== 'object') continue
        const seq = (row as { seq?: unknown }).seq
        if (typeof seq === 'number' && seq > latest) latest = seq
    }
    return latest
}

export async function readMuseaiSideChatTurnText(id: string): Promise<string> {
    const rows = await callSideChatHelper({ op: 'history', id })
    if (!Array.isArray(rows)) return ''
    const history = rows.filter((row): row is MuseaiHistoryRow => {
        return !!row
            && typeof row === 'object'
            && typeof (row as MuseaiHistoryRow).role === 'string'
            && typeof (row as MuseaiHistoryRow).text === 'string'
    }).map((row) => ({
        seq: typeof row.seq === 'number' ? row.seq : 0,
        role: row.role,
        text: row.text
    }))
    history.sort((a, b) => a.seq - b.seq)
    return museaiAssistantTextAfterLastUser(history)
}
