import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'

const SKIP_DIRECTORIES = new Set(['node_modules', '.space-build', '.space-build-cvm'])
const AUTO_APPROVE_MODES = new Set(['yolo', 'safe-yolo', 'bypassPermissions', 'always-proceed'])
export const FERRY_ZIP_LIMIT_BYTES = 40 * 1024 * 1024
/** Raw bytes per fs.write. Base64 of this size stays under the 65535-byte Noise message limit. */
export const FERRY_WRITE_CHUNK_BYTES = 24_000

export type FerryWritePiece = {
    offset: number
    length: number
    overwrite: boolean
    append: boolean
}

export function ferryWritePlan(byteLength: number): FerryWritePiece[] {
    if (byteLength <= 0) {
        return [{ offset: 0, length: 0, overwrite: true, append: false }]
    }
    const plan: FerryWritePiece[] = []
    for (let offset = 0; offset < byteLength; offset += FERRY_WRITE_CHUNK_BYTES) {
        const first = offset === 0
        plan.push({
            offset,
            length: Math.min(FERRY_WRITE_CHUNK_BYTES, byteLength - offset),
            overwrite: first,
            append: !first
        })
    }
    return plan
}

export type FerrySkipOptions = {
    includeScreenshots?: boolean
}

export function shouldSkipFerryEntry(
    name: string,
    kind: 'file' | 'directory',
    options: FerrySkipOptions = {}
): boolean {
    if (kind === 'directory' && SKIP_DIRECTORIES.has(name)) return true
    if (kind === 'directory' && name === 'audits' && options.includeScreenshots !== true) return true
    return false
}

export function shouldExportFerryEntry(
    name: string,
    type: string,
    options: FerrySkipOptions = {}
): boolean {
    if (type !== 'file' && type !== 'directory') return false
    return !shouldSkipFerryEntry(name, type, options)
}

export function ferryNeedsConfirmation(permissionMode: string | undefined): boolean {
    return !AUTO_APPROVE_MODES.has(permissionMode ?? '')
}

export function spaceSourcePath(slug: string): string {
    const clean = slug.trim().replace(/^\/+|\/+$/g, '')
    if (!clean || clean.includes('..') || clean.includes('/')) {
        throw new Error('Space slug must be a single path segment')
    }
    return `workspace/ts-spaces/${clean}`
}

export function assertMuseWorkspacePath(path: string): string {
    const clean = path.trim().replace(/^\/+/, '')
    if (!clean.startsWith('workspace/') || clean.split('/').includes('..')) {
        throw new Error('Muse path must stay inside workspace/')
    }
    return clean
}

function stamp(at: Date): string {
    const iso = at.toISOString()
    return `${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}`
}

function slugPart(value: string, fallback: string): string {
    const clean = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
    return clean || fallback
}

export function defaultInboundPath(input: {
    goalSlug?: string
    projectSlug?: string
    sender: string
    topic: string
    at?: Date
}): string {
    const folder = `${stamp(input.at ?? new Date())}-${slugPart(input.sender, 'agent')}-${slugPart(input.topic, 'handoff')}`
    if (input.goalSlug?.trim()) {
        return `workspace/goals/${slugPart(input.goalSlug, 'goal')}/hidden_files/inbound/${folder}`
    }
    return `workspace/handoffs/inbound/${slugPart(input.projectSlug ?? 'project', 'project')}/${folder}`
}

/** Muse lists hidden_files but refuses writes there. Keep the handoff under the same goal. */
export function writableInboundFallback(dest: string): string | null {
    const marker = '/hidden_files/inbound/'
    const index = dest.indexOf(marker)
    if (index < 0) return null
    return `${dest.slice(0, index)}/hapi-ferry-inbound/${dest.slice(index + marker.length)}`
}

function isInaccessibleMusePath(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    return message.includes('path is not accessible') || message.includes('forbidden')
}

export function defaultDeliveryPath(cwd: string, topic: string, at: Date = new Date()): string {
    return join(cwd, '.hapi-ferry', `${stamp(at)}-${slugPart(topic, 'handoff')}`)
}

export function resolveMusePython(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.HAPI_MUSEAI_PYTHON?.trim()
    if (explicit) return explicit
    const besideTool = join(homedir(), '.local/share/uv/tools/museai-acp/bin/python')
    if (existsSync(besideTool)) return besideTool
    return 'python3'
}

export function museLoginAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
    return existsSync(resolveMusePython(env)) || existsSync(join(homedir(), '.config/muse-cli/cookies.txt'))
}

const GATEWAY_SCRIPT = `
import base64, json, os, sys, zipfile
from pathlib import Path

site = os.environ.get("HAPI_MUSEAI_SITE")
if site:
    sys.path.insert(0, site)

from muse_cli.cli import load_config, connect

SKIP = {"node_modules", ".space-build", ".space-build-cvm"}

def skip(name, kind, include_screenshots):
    if kind not in ("file", "directory"):
        return True
    if kind == "directory" and name in SKIP:
        return True
    if kind == "directory" and name == "audits" and not include_screenshots:
        return True
    return False

def list_dir(gw, path):
    return gw.call_json("fs.list", body={"path": path})

def read_raw(gw, path):
    return gw.request("fs.raw", path_params={"path": path})

def walk(gw, root, rel, dest, include_screenshots, files):
    current = root if not rel else root.rstrip("/") + "/" + rel
    listing = list_dir(gw, current)
    for entry in listing.get("entries") or []:
        name = entry.get("name") or ""
        kind = entry.get("type") or ""
        if not name or name in (".", "..") or "/" in name or skip(name, kind, include_screenshots):
            continue
        child_rel = name if not rel else rel + "/" + name
        if kind == "directory":
            walk(gw, root, child_rel, dest, include_screenshots, files)
            continue
        data = read_raw(gw, current.rstrip("/") + "/" + name)
        target = Path(dest) / child_rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        files.append({"path": child_rel, "bytes": len(data)})

def write_file(gw, path, data):
    chunk = ${FERRY_WRITE_CHUNK_BYTES}
    def send(piece, first, binary):
        body = {
            "path": path,
            "overwrite": first,
            "append": not first,
            "create_parent": True,
        }
        if binary:
            body["data_base64"] = base64.b64encode(piece).decode("ascii")
        else:
            body["text"] = piece.decode("utf-8")
        gw.call_json("fs.write", body=body)

    if not data:
        send(b"", True, False)
        return

    binary = True
    try:
        text = data.decode("utf-8")
        if "\\x00" not in text:
            binary = False
    except Exception:
        binary = True

    if len(data) <= chunk and not binary:
        send(data, True, False)
        return

    offset = 0
    first = True
    while offset < len(data):
        send(data[offset:offset + chunk], first, True)
        first = False
        offset += chunk

def safe_extract(zip_path, dest):
    dest_path = Path(dest).resolve()
    dest_path.mkdir(parents=True, exist_ok=True)
    written = []
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            name = info.filename.replace("\\\\", "/")
            if not name or name.endswith("/"):
                continue
            parts = Path(name).parts
            if name.startswith("/") or ".." in parts:
                raise SystemExit("zip entry escapes destination")
            target = (dest_path / name).resolve()
            if dest_path not in target.parents and target != dest_path:
                raise SystemExit("zip entry escapes destination")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(zf.read(info))
            written.append(str(target))
    return written

def pack_path(source, zip_path):
    source_path = Path(source)
    files = []
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        if source_path.is_file():
            zf.write(source_path, source_path.name)
            files.append({"path": source_path.name, "bytes": source_path.stat().st_size})
        else:
            for path in source_path.rglob("*"):
                if not path.is_file():
                    continue
                rel = path.relative_to(source_path).as_posix()
                if any(part in SKIP or part == "audits" for part in Path(rel).parts[:-1]):
                    continue
                zf.write(path, rel)
                files.append({"path": rel, "bytes": path.stat().st_size})
    return files

def main():
    req = json.load(sys.stdin)
    op = req.get("op")
    if op in ("pack", "receive"):
        if op == "pack":
            zip_path = req["zipPath"]
            files = pack_path(req["source"], zip_path)
            data = Path(zip_path).read_bytes()
            print(json.dumps({"ok": True, "files": files, "zipPath": zip_path, "zipBase64": base64.b64encode(data).decode("ascii"), "bytes": len(data)}))
            return
        dest = req["dest"]
        zip_path = Path(dest) / "bundle.zip"
        Path(dest).mkdir(parents=True, exist_ok=True)
        zip_path.write_bytes(base64.b64decode(req["zipBase64"]))
        written = safe_extract(zip_path, dest)
        print(json.dumps({"ok": True, "dest": dest, "written": written, "zipPath": str(zip_path)}))
        return

    gw = connect(load_config())
    try:
        if op == "list":
            print(json.dumps(list_dir(gw, req["path"])))
            return
        if op == "export":
            dest = req["dest"]
            Path(dest).mkdir(parents=True, exist_ok=True)
            files = []
            source = req["path"]
            listing_error = None
            try:
                listing = list_dir(gw, source)
            except Exception as error:
                listing = None
                listing_error = str(error)
            if listing and isinstance(listing.get("entries"), list):
                walk(gw, source, "", dest, bool(req.get("includeScreenshots")), files)
            else:
                data = read_raw(gw, source)
                name = source.rstrip("/").split("/")[-1]
                Path(dest, name).write_bytes(data)
                files.append({"path": name, "bytes": len(data)})
            manifest = Path(dest) / "HAPI-FERRY-MANIFEST.txt"
            manifest.write_text("\\n".join(item["path"] for item in files) + "\\n", encoding="utf-8")
            zip_path = req.get("zipPath")
            zip_b64 = None
            zip_bytes = 0
            if zip_path:
                with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                    for item in files:
                        zf.write(Path(dest) / item["path"], item["path"])
                    zf.write(manifest, "HAPI-FERRY-MANIFEST.txt")
                raw = Path(zip_path).read_bytes()
                zip_bytes = len(raw)
                if req.get("includeZipBytes"):
                    zip_b64 = base64.b64encode(raw).decode("ascii")
            print(json.dumps({
                "ok": True,
                "path": source,
                "dest": dest,
                "zipPath": zip_path,
                "zipBase64": zip_b64,
                "zipBytes": zip_bytes,
                "files": files,
                "listingError": listing_error
            }))
            return
        if op == "import":
            dest = req["dest"].rstrip("/")
            written = []
            if req.get("zipBase64"):
                raw = base64.b64decode(req["zipBase64"])
                write_file(gw, dest + "/bundle.zip", raw)
                written.append(dest + "/bundle.zip")
            source = Path(req["source"]) if req.get("source") else None
            if source and source.is_file():
                write_file(gw, dest + "/" + source.name, source.read_bytes())
                written.append(dest + "/" + source.name)
            elif source and source.is_dir():
                zip_path = Path(req.get("zipPath") or (str(source) + ".zip"))
                pack_path(source, zip_path)
                write_file(gw, dest + "/bundle.zip", zip_path.read_bytes())
                written.append(dest + "/bundle.zip")
                for path in source.rglob("*"):
                    if path.is_file():
                        rel = path.relative_to(source).as_posix()
                        target = dest + "/" + rel
                        write_file(gw, target, path.read_bytes())
                        written.append(target)
            print(json.dumps({"ok": True, "dest": dest, "written": written}))
            return
        raise SystemExit("unknown ferry op")
    finally:
        close = getattr(gw, "close", None)
        if callable(close):
            close()

if __name__ == "__main__":
    main()
`

export type FerryGatewayResult = Record<string, unknown>

export async function callMuseGateway(
    payload: Record<string, unknown>,
    env: NodeJS.ProcessEnv = process.env
): Promise<FerryGatewayResult> {
    const python = resolveMusePython(env)
    const site = env.HAPI_MUSEAI_SITE?.trim()
        || join(homedir(), '.local/share/uv/tools/museai-acp/lib/python3.13/site-packages')
    return await new Promise((resolvePromise, reject) => {
        const child = spawn(python, ['-c', GATEWAY_SCRIPT], {
            env: { ...env, HAPI_MUSEAI_SITE: site },
            stdio: ['pipe', 'pipe', 'pipe']
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => { stdout += String(chunk) })
        child.stderr.on('data', (chunk) => { stderr += String(chunk) })
        child.on('error', reject)
        child.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(stderr.trim() || `Muse ferry helper exited ${code}`))
                return
            }
            try {
                resolvePromise(JSON.parse(stdout) as FerryGatewayResult)
            } catch (error) {
                reject(error instanceof Error ? error : new Error('Muse ferry helper returned invalid JSON'))
            }
        })
        child.stdin.end(JSON.stringify(payload))
    })
}

export async function listMusePath(path: string): Promise<FerryGatewayResult> {
    return await callMuseGateway({ op: 'list', path: assertMuseWorkspacePath(path) })
}

export async function exportMusePath(input: {
    path: string
    dest: string
    includeScreenshots?: boolean
    includeZipBytes?: boolean
}): Promise<FerryGatewayResult> {
    const dest = resolve(input.dest)
    await mkdir(dest, { recursive: true })
    const zipPath = `${dest}.zip`
    const result = await callMuseGateway({
        op: 'export',
        path: assertMuseWorkspacePath(input.path),
        dest,
        zipPath,
        includeScreenshots: input.includeScreenshots === true,
        includeZipBytes: input.includeZipBytes === true
    })
    if (typeof result.zipBytes === 'number' && result.zipBytes > FERRY_ZIP_LIMIT_BYTES) {
        throw new Error(`Ferry zip is larger than ${FERRY_ZIP_LIMIT_BYTES} bytes`)
    }
    return result
}

export async function importMusePath(input: {
    source?: string
    dest: string
    zipBase64?: string
}): Promise<FerryGatewayResult> {
    const dest = assertMuseWorkspacePath(input.dest)
    const payload = {
        op: 'import',
        source: input.source ? resolve(input.source) : undefined,
        dest,
        zipBase64: input.zipBase64,
        zipPath: input.source ? `${resolve(input.source)}.zip` : undefined
    }
    try {
        const result = await callMuseGateway(payload)
        return { ...result, dest }
    } catch (error) {
        const fallback = writableInboundFallback(dest)
        if (!fallback || !isInaccessibleMusePath(error)) throw error
        const result = await callMuseGateway({ ...payload, dest: fallback })
        return {
            ...result,
            dest: fallback,
            requestedDest: dest,
            fallbackReason: 'hidden_files is not writable from the ferry login'
        }
    }
}

export async function packLocalPath(source: string, zipPath?: string): Promise<FerryGatewayResult> {
    const resolved = resolve(source)
    const targetZip = zipPath ?? `${resolved}.zip`
    return await callMuseGateway({
        op: 'pack',
        source: resolved,
        zipPath: targetZip
    })
}

export async function receiveFerryZip(input: {
    zipBase64: string
    dest: string
}): Promise<FerryGatewayResult> {
    const dest = resolve(input.dest)
    await mkdir(dest, { recursive: true })
    return await callMuseGateway({
        op: 'receive',
        zipBase64: input.zipBase64,
        dest
    })
}

export async function copyDeliveredTree(source: string, dest: string): Promise<string[]> {
    const written: string[] = []
    async function walk(current: string): Promise<void> {
        const entries = await readdir(current, { withFileTypes: true })
        for (const entry of entries) {
            const from = join(current, entry.name)
            const rel = relative(source, from)
            if (rel.split(sep).includes('..')) continue
            const to = join(dest, rel)
            if (entry.isDirectory()) {
                await mkdir(to, { recursive: true })
                await walk(from)
                continue
            }
            if (!entry.isFile()) continue
            await mkdir(dirname(to), { recursive: true })
            await writeFile(to, await readFile(from))
            written.push(to)
        }
    }
    const info = await stat(source)
    await mkdir(dest, { recursive: true })
    if (info.isFile()) {
        const to = join(dest, source.split(sep).pop() || 'artifact')
        await writeFile(to, await readFile(source))
        return [to]
    }
    await walk(source)
    return written
}

function runCommand(command: string, args: string[], input?: Buffer): Promise<void> {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
        let stderr = ''
        child.stderr.on('data', (chunk) => { stderr += String(chunk) })
        child.on('error', reject)
        child.on('close', (code) => {
            if (code === 0) resolvePromise()
            else reject(new Error(stderr.trim() || `${command} exited ${code}`))
        })
        if (input) child.stdin.end(input)
        else child.stdin.end()
    })
}

export async function deliverFerryBundle(input: {
    source: string
    dest: string
    host?: string
}): Promise<{ dest: string; host?: string; files: string[] }> {
    const source = resolve(input.source)
    const dest = input.dest
    const host = input.host?.trim()
    if (!host || host === 'localhost' || host === hostname()) {
        const files = await copyDeliveredTree(source, resolve(dest))
        const zip = `${source}.zip`
        if (existsSync(zip)) {
            await mkdir(dirname(resolve(dest)), { recursive: true })
            await writeFile(`${resolve(dest)}.zip`, await readFile(zip))
        }
        return { dest: resolve(dest), files }
    }
    if (!/^[A-Za-z0-9._-]+$/.test(host)) {
        throw new Error('Delivery host must be a simple SSH alias')
    }
    await runCommand('ssh', [host, 'mkdir', '-p', dest])
    const tar = spawn('tar', ['-C', source, '-cf', '-', '.'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    await new Promise<void>((resolvePromise, reject) => {
        tar.stdout.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        tar.on('error', reject)
        tar.on('close', (code) => code === 0 ? resolvePromise() : reject(new Error('tar failed')))
    })
    await runCommand('ssh', [host, 'tar', '-C', dest, '-xf', '-'], Buffer.concat(chunks))
    return { dest, host, files: [dest] }
}

export async function handleFerryRpc(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const action = typeof params.action === 'string' ? params.action : ''
    if (action === 'list') {
        return await listMusePath(String(params.path ?? ''))
    }
    if (action === 'export') {
        const dest = typeof params.dest === 'string' && params.dest.trim()
            ? params.dest
            : join(homedir(), '.hapi', 'ferry', `export-${Date.now()}`)
        return await exportMusePath({
            path: String(params.path ?? ''),
            dest,
            includeScreenshots: params.includeScreenshots === true,
            includeZipBytes: params.includeZipBytes !== false
        })
    }
    if (action === 'import') {
        return await importMusePath({
            source: typeof params.source === 'string' ? params.source : undefined,
            dest: String(params.dest ?? ''),
            zipBase64: typeof params.zipBase64 === 'string' ? params.zipBase64 : undefined
        })
    }
    if (action === 'pack') {
        return await packLocalPath(String(params.source ?? ''))
    }
    if (action === 'receive') {
        return await receiveFerryZip({
            zipBase64: String(params.zipBase64 ?? ''),
            dest: String(params.dest ?? '')
        })
    }
    if (action === 'deliver') {
        return await deliverFerryBundle({
            source: String(params.source ?? ''),
            dest: String(params.dest ?? ''),
            host: typeof params.host === 'string' ? params.host : undefined
        })
    }
    throw new Error(`Unknown ferry action: ${action || '(missing)'}`)
}
