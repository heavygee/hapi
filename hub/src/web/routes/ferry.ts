import { Hono } from 'hono'
import { join } from 'node:path'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { requireSyncEngine } from './guards'

type FerryBody = {
    action?: string
    path?: string
    dest?: string
    source?: string
    host?: string
    targetSessionId?: string
    sourceSessionId?: string
    includeScreenshots?: boolean
    permissionMode?: string
    confirm?: boolean
}

function needsConfirmation(permissionMode: string | undefined): boolean {
    return permissionMode !== 'yolo'
        && permissionMode !== 'safe-yolo'
        && permissionMode !== 'bypassPermissions'
        && permissionMode !== 'always-proceed'
}

function stamp(at = new Date()): string {
    const iso = at.toISOString()
    return `${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}`
}

export function createFerryRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.post('/ferry', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine

        const namespace = c.get('namespace')
        const body = await c.req.json().catch(() => null) as FerryBody | null
        if (!body || typeof body.action !== 'string') {
            return c.json({ error: 'Invalid ferry request' }, 400)
        }

        if (needsConfirmation(body.permissionMode) && body.confirm !== true && body.action !== 'list') {
            return c.json({
                error: 'Ferry transfer needs confirmation',
                needsConfirmation: true,
                action: body.action,
                path: body.path ?? null,
                source: body.source ?? null,
                dest: body.dest ?? null
            }, 409)
        }

        const sessions = engine.getSessionsByNamespace(namespace)
        const museSession = sessions.find((session) => session.metadata?.flavor === 'museai' && session.metadata?.machineId)
        const museMachineId = museSession?.metadata?.machineId
        if (!museMachineId && body.action !== 'deliver') {
            return c.json({ error: 'No Muse session machine is available to run the ferry' }, 409)
        }

        const target = body.targetSessionId
            ? engine.getSessionByNamespace(body.targetSessionId, namespace)
            : undefined
        if (body.targetSessionId && !target) {
            return c.json({ error: 'Target session not found' }, 404)
        }

        try {
            if (body.action === 'list') {
                const result = await engine.ferryArtifact(museMachineId!, { action: 'list', path: body.path })
                return c.json(result)
            }

            if (body.action === 'export') {
                const exported = await engine.ferryArtifact(museMachineId!, {
                    action: 'export',
                    path: body.path,
                    includeScreenshots: body.includeScreenshots === true,
                    includeZipBytes: true
                }) as { zipBase64?: string; files?: unknown; dest?: string; zipPath?: string }
                const targetMachineId = target?.metadata?.machineId
                const dest = body.dest?.trim()
                    || (target?.metadata?.path
                        ? join(target.metadata.path, '.hapi-ferry', `${stamp()}-handoff`)
                        : exported.dest)
                if (targetMachineId && dest && typeof exported.zipBase64 === 'string') {
                    const received = await engine.ferryArtifact(targetMachineId, {
                        action: 'receive',
                        zipBase64: exported.zipBase64,
                        dest
                    })
                    return c.json({
                        ok: true,
                        dest,
                        files: exported.files,
                        received,
                        targetSessionId: target?.id ?? null
                    })
                }
                return c.json({ ok: true, ...exported, dest: exported.dest })
            }

            if (body.action === 'deliver') {
                const sourceSession = body.sourceSessionId
                    ? engine.getSessionByNamespace(body.sourceSessionId, namespace)
                    : undefined
                const sourceMachineId = sourceSession?.metadata?.machineId ?? museMachineId
                if (!sourceMachineId || !body.source) {
                    return c.json({ error: 'deliver needs a source path on a known machine' }, 400)
                }
                const packed = await engine.ferryArtifact(sourceMachineId, {
                    action: 'pack',
                    source: body.source
                }) as { zipBase64?: string; files?: unknown }
                const targetMachineId = target?.metadata?.machineId ?? sourceMachineId
                const dest = body.dest?.trim()
                    || (target?.metadata?.path
                        ? join(target.metadata.path, '.hapi-ferry', `${stamp()}-handoff`)
                        : body.source)
                if (!dest || typeof packed.zipBase64 !== 'string') {
                    return c.json({ error: 'Ferry pack did not produce a bundle' }, 500)
                }
                const received = await engine.ferryArtifact(targetMachineId, {
                    action: 'receive',
                    zipBase64: packed.zipBase64,
                    dest
                })
                return c.json({ ok: true, dest, files: packed.files, received })
            }

            if (body.action === 'import') {
                let zipBase64: string | undefined
                let source = body.source
                if (body.sourceSessionId || (target && body.source)) {
                    const sourceSession = body.sourceSessionId
                        ? engine.getSessionByNamespace(body.sourceSessionId, namespace)
                        : undefined
                    const sourceMachineId = sourceSession?.metadata?.machineId
                    if (sourceMachineId && body.source) {
                        const packed = await engine.ferryArtifact(sourceMachineId, {
                            action: 'pack',
                            source: body.source
                        }) as { zipBase64?: string }
                        zipBase64 = packed.zipBase64
                        source = undefined
                    }
                }
                if (!body.dest) {
                    return c.json({ error: 'import needs a Muse destination path' }, 400)
                }
                const imported = await engine.ferryArtifact(museMachineId!, {
                    action: 'import',
                    source,
                    dest: body.dest,
                    zipBase64
                })
                return c.json({ ok: true, dest: body.dest, imported })
            }

            return c.json({ error: `Unknown ferry action: ${body.action}` }, 400)
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Ferry request failed'
            return c.json({ error: message }, 409)
        }
    })

    return app
}
