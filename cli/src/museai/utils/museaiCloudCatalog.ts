import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function resolveMusePython(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.HAPI_MUSEAI_PYTHON?.trim()
    if (explicit) return explicit
    const besideTool = join(homedir(), '.local/share/uv/tools/museai-acp/bin/python')
    if (existsSync(besideTool)) return besideTool
    return 'python3'
}

const CATALOG_SCRIPT = `
import json, os, sys
site = os.environ.get("HAPI_MUSEAI_SITE")
if site:
    sys.path.insert(0, site)
from muse_cli.cli import load_config, connect
req = json.loads(sys.stdin.read())
kind = str(req.get("kind") or "")
query = str(req.get("query") or "")
gw = connect(load_config())
try:
    if kind == "muse_goals":
        data = gw.call_json("goals.list")
    elif kind == "muse_tasks":
        data = gw.call_json("tasks.list")
    elif kind == "muse_library":
        data = gw.call_json("fs.library", body={})
    elif kind == "muse_mail":
        mailbox = gw.call_json("email.mailbox.get")
        threads = gw.call_json("email.threads.list", body={})
        data = {"mailbox": mailbox, "threads": threads}
    elif kind == "muse_spaces":
        data = gw.call_json("spaces.list")
    elif kind == "muse_memory":
        data = gw.call_json("memory.search", body={"query": query} if query else {"query": ""})
    else:
        raise SystemExit("unknown Muse catalog")
    print(json.dumps(data))
finally:
    close = getattr(gw, "close", None)
    if callable(close):
        close()
`

export async function callMuseaiCloudSurface(kind: string, query?: string): Promise<unknown> {
    const python = resolveMusePython()
    const site = process.env.HAPI_MUSEAI_SITE?.trim()
        || join(homedir(), '.local/share/uv/tools/museai-acp/lib/python3.13/site-packages')
    return await new Promise((resolvePromise, reject) => {
        const child = spawn(python, ['-c', CATALOG_SCRIPT], {
            env: { ...process.env, HAPI_MUSEAI_SITE: site },
            stdio: ['pipe', 'pipe', 'pipe']
        })
        let stdout = ''
        let stderr = ''
        const timer = setTimeout(() => {
            child.kill()
            reject(new Error('Muse catalog lookup timed out'))
        }, 20000)
        child.stdout.on('data', (chunk) => { stdout += String(chunk) })
        child.stderr.on('data', (chunk) => { stderr += String(chunk) })
        child.on('error', (error) => {
            clearTimeout(timer)
            reject(error)
        })
        child.on('close', (code) => {
            clearTimeout(timer)
            if (code !== 0) {
                reject(new Error(stderr.trim() || `Muse catalog lookup exited ${code}`))
                return
            }
            try {
                const parsed = JSON.parse(stdout) as unknown
                const text = JSON.stringify(parsed)
                resolvePromise(text.length > 12000 ? `${text.slice(0, 12000)}…` : parsed)
            } catch (error) {
                reject(error instanceof Error ? error : new Error('Muse catalog lookup returned invalid JSON'))
            }
        })
        child.stdin.end(JSON.stringify({ kind, query: query ?? '' }))
    })
}
