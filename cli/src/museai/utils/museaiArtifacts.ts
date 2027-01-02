import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
    detectDisplayMediaMimeType,
    detectImageMimeType,
    detectVideoMimeType,
    registerGeneratedImage
} from '@/modules/common/generatedImages'
import type { MuseaiSession } from '../session'

const ARTIFACT_REF = /(?:sandbox:\/\/[^\s)\]>'"]+|https?:\/\/[^\s)\]>'"]*\/media\/raw\/[^\s)\]>'"]+|\/media\/raw\/[^\s)\]>'"]+)/g
const MAX_ARTIFACTS_PER_TURN = 8
const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024

export function extractMuseaiArtifactRefs(text: string): string[] {
    const found: string[] = []
    for (const match of text.matchAll(ARTIFACT_REF)) {
        const ref = match[0]?.replace(/[.,;:]+$/, '')
        if (!ref || found.includes(ref)) continue
        found.push(ref)
        if (found.length >= MAX_ARTIFACTS_PER_TURN) break
    }
    return found
}

export function museaiArtifactFileName(ref: string): string {
    const clean = ref.split('?')[0] ?? ref
    if (clean.split(/[\\/]/).some((part) => part === '..')) return 'artifact'
    const name = basename(clean.replace(/\/+$/, ''))
    if (!name || name === '.' || name === '..' || name.includes('..')) return 'artifact'
    return name.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 120) || 'artifact'
}

function resolveMusePython(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.HAPI_MUSEAI_PYTHON?.trim()
    if (explicit) return explicit
    const besideTool = join(homedir(), '.local/share/uv/tools/museai-acp/bin/python')
    if (existsSync(besideTool)) return besideTool
    return 'python3'
}

const DOWNLOAD_SCRIPT = `
import base64, json, os, sys
site = os.environ.get("HAPI_MUSEAI_SITE")
if site:
    sys.path.insert(0, site)
from muse_cli.cli import load_config, connect
req = json.loads(sys.stdin.read())
gw = connect(load_config())
try:
    data = gw.download_file(str(req.get("ref") or ""))
    if not isinstance(data, (bytes, bytearray)):
        raise SystemExit("download returned no bytes")
    print(json.dumps({"ok": True, "base64": base64.b64encode(data).decode("ascii"), "bytes": len(data)}))
finally:
    close = getattr(gw, "close", None)
    if callable(close):
        close()
`

async function downloadMuseaiArtifact(ref: string): Promise<Buffer> {
    const python = resolveMusePython()
    const site = process.env.HAPI_MUSEAI_SITE?.trim()
        || join(homedir(), '.local/share/uv/tools/museai-acp/lib/python3.13/site-packages')
    return await new Promise((resolvePromise, reject) => {
        const child = spawn(python, ['-c', DOWNLOAD_SCRIPT], {
            env: { ...process.env, HAPI_MUSEAI_SITE: site },
            stdio: ['pipe', 'pipe', 'pipe']
        })
        let stdout = ''
        let stderr = ''
        const timer = setTimeout(() => {
            child.kill()
            reject(new Error('Muse artifact download timed out'))
        }, 60000)
        child.stdout.on('data', (chunk) => { stdout += String(chunk) })
        child.stderr.on('data', (chunk) => { stderr += String(chunk) })
        child.on('error', (error) => {
            clearTimeout(timer)
            reject(error)
        })
        child.on('close', (code) => {
            clearTimeout(timer)
            if (code !== 0) {
                reject(new Error(stderr.trim() || `Muse artifact download exited ${code}`))
                return
            }
            try {
                const parsed = JSON.parse(stdout) as { base64?: unknown; bytes?: unknown }
                if (typeof parsed.base64 !== 'string') {
                    reject(new Error('Muse artifact download returned no data'))
                    return
                }
                const bytes = Buffer.from(parsed.base64, 'base64')
                if (bytes.length > MAX_ARTIFACT_BYTES) {
                    reject(new Error('Muse artifact is larger than the inline display limit'))
                    return
                }
                resolvePromise(bytes)
            } catch (error) {
                reject(error instanceof Error ? error : new Error('Muse artifact download returned invalid JSON'))
            }
        })
        child.stdin.end(JSON.stringify({ ref }))
    })
}

export async function collectMuseaiArtifacts(input: {
    text: string
    sessionPath: string
    session: MuseaiSession
    onNotice?: (message: string) => void
}): Promise<string[]> {
    const refs = extractMuseaiArtifactRefs(input.text)
    if (refs.length === 0) return []
    const destDir = join(input.sessionPath, '.hapi-muse-artifacts')
    await mkdir(destDir, { recursive: true })
    const written: string[] = []
    for (const ref of refs) {
        try {
            const bytes = await downloadMuseaiArtifact(ref)
            const fileName = museaiArtifactFileName(ref)
            const path = join(destDir, fileName)
            await writeFile(path, bytes)
            written.push(path)
            const mimeType = detectImageMimeType(bytes) ?? detectVideoMimeType(bytes) ?? detectDisplayMediaMimeType(bytes)
            if (mimeType) {
                const media = registerGeneratedImage({
                    id: randomUUID(),
                    path,
                    fileName,
                    mimeType,
                    bytes
                })
                input.session.sendAgentMessage({
                    type: 'generated-image',
                    imageId: media.id,
                    fileName: media.fileName,
                    mimeType: media.mimeType,
                    id: randomUUID(),
                    source: { ingress: 'mcp', toolName: 'display_media' }
                })
            }
            input.onNotice?.(`Downloaded Muse artifact ${fileName}`)
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            input.onNotice?.(`Could not download Muse artifact ${museaiArtifactFileName(ref)}: ${message}`)
        }
    }
    return written
}
