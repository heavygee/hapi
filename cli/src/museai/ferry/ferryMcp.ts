import { resolve } from 'node:path'
import axios from 'axios'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import {
    defaultDeliveryPath,
    defaultInboundPath,
    exportMusePath,
    ferryNeedsConfirmation,
    handleFerryRpc,
    importMusePath,
    listMusePath,
    museLoginAvailable,
    spaceSourcePath
} from './artifactFerry'

export const FERRY_TOOL_NAMES = [
    'ferry_list',
    'ferry_export',
    'ferry_import',
    'ferry_deliver'
] as const

export type FerryToolName = typeof FERRY_TOOL_NAMES[number]

export const FERRY_TOOL_DESCRIPTION = [
    'HAPI artifact ferry for Muse workspace files.',
    'Nothing moves unless an agent or the operator asks for that handoff.',
    'Export a named Muse path or Space, deliver the copy onto the receiving session machine, and import returned files into the Muse inbound staging folder.',
    'Audit screenshots stay out unless includeScreenshots is true.',
    'Default permission mode asks first: call again with confirm true after reading the named files.',
    'YOLO and safe-yolo proceed without that extra confirmation.',
    'Delivered bundles stay until an agent or the operator deletes them.'
].join(' ')

type FerryToolArgs = Record<string, unknown>

async function postHubFerry(body: Record<string, unknown>): Promise<unknown> {
    const apiUrl = configuration.apiUrl.trim().replace(/\/+$/, '')
    const accessToken = getAuthToken()
    const auth = await axios.post(`${apiUrl}/api/auth`, { accessToken }, {
        headers: buildHubRequestHeaders({ 'Content-Type': 'application/json' }),
        timeout: 10_000
    })
    const token = typeof auth.data?.token === 'string' ? auth.data.token : ''
    if (!token) throw new Error('Ferry hub auth failed')
    const response = await axios.post(`${apiUrl}/api/ferry`, body, {
        headers: buildHubRequestHeaders({
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
        }),
        timeout: 180_000,
        validateStatus: () => true
    })
    if (response.status >= 400) {
        const message = typeof response.data?.error === 'string' ? response.data.error : `Ferry hub returned ${response.status}`
        const error = new Error(message) as Error & { status?: number; data?: unknown }
        error.status = response.status
        error.data = response.data
        throw error
    }
    return response.data
}

function textResult(value: unknown, isError = false) {
    return {
        content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
        isError
    }
}

export async function handleFerryTool(
    name: FerryToolName,
    args: FerryToolArgs,
    context: {
        workingDirectory?: string
        permissionMode?: string
    }
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError: boolean }> {
    try {
        const permissionMode = typeof args.permissionMode === 'string' ? args.permissionMode : context.permissionMode
        const confirm = args.confirm === true
        const needsConfirm = ferryNeedsConfirmation(permissionMode) && !confirm
        const cwd = context.workingDirectory || process.cwd()

        if (name === 'ferry_list') {
            const path = String(args.path ?? '')
            if (args.targetSessionId || !museLoginAvailable()) {
                return textResult(await postHubFerry({ action: 'list', path, permissionMode, confirm: true }))
            }
            return textResult(await listMusePath(path))
        }

        if (name === 'ferry_export') {
            const spaceSlug = typeof args.spaceSlug === 'string' ? args.spaceSlug : undefined
            const path = typeof args.path === 'string' && args.path.trim()
                ? args.path
                : spaceSlug
                    ? spaceSourcePath(spaceSlug)
                    : ''
            if (!path) return textResult('ferry_export needs path or spaceSlug', true)
            const dest = typeof args.dest === 'string' && args.dest.trim()
                ? resolve(cwd, args.dest)
                : defaultDeliveryPath(cwd, typeof args.topic === 'string' ? args.topic : 'export')
            if (needsConfirm) {
                const listing = museLoginAvailable()
                    ? await listMusePath(path)
                    : await postHubFerry({ action: 'list', path, permissionMode, confirm: true })
                return textResult({
                    needsConfirmation: true,
                    action: 'export',
                    path,
                    dest,
                    targetSessionId: args.targetSessionId ?? null,
                    listing,
                    next: 'Call ferry_export again with confirm true to move these files.'
                })
            }
            if (typeof args.targetSessionId === 'string' || !museLoginAvailable()) {
                return textResult(await postHubFerry({
                    action: 'export',
                    path,
                    dest,
                    targetSessionId: args.targetSessionId,
                    includeScreenshots: args.includeScreenshots === true,
                    permissionMode,
                    confirm: true
                }))
            }
            const exported = await exportMusePath({
                path,
                dest,
                includeScreenshots: args.includeScreenshots === true
            })
            return textResult(exported)
        }

        if (name === 'ferry_deliver') {
            const source = typeof args.source === 'string' ? resolve(cwd, args.source) : ''
            const dest = typeof args.dest === 'string' ? args.dest : ''
            if (!source || !dest) return textResult('ferry_deliver needs source and dest', true)
            if (needsConfirm) {
                return textResult({
                    needsConfirmation: true,
                    action: 'deliver',
                    source,
                    dest,
                    host: args.host ?? null,
                    targetSessionId: args.targetSessionId ?? null,
                    next: 'Call ferry_deliver again with confirm true to copy these files.'
                })
            }
            if (typeof args.targetSessionId === 'string') {
                return textResult(await postHubFerry({
                    action: 'deliver',
                    source,
                    dest,
                    targetSessionId: args.targetSessionId,
                    host: args.host,
                    permissionMode,
                    confirm: true
                }))
            }
            return textResult(await handleFerryRpc({
                action: 'deliver',
                source,
                dest,
                host: typeof args.host === 'string' ? args.host : undefined
            }))
        }

        if (name === 'ferry_import') {
            const source = typeof args.source === 'string' ? resolve(cwd, args.source) : ''
            if (!source) return textResult('ferry_import needs source', true)
            const dest = typeof args.dest === 'string' && args.dest.trim()
                ? args.dest
                : defaultInboundPath({
                    goalSlug: typeof args.goalSlug === 'string' ? args.goalSlug : undefined,
                    projectSlug: typeof args.projectSlug === 'string' ? args.projectSlug : undefined,
                    sender: typeof args.sender === 'string' ? args.sender : 'agent',
                    topic: typeof args.topic === 'string' ? args.topic : 'handoff'
                })
            if (needsConfirm) {
                return textResult({
                    needsConfirmation: true,
                    action: 'import',
                    source,
                    dest,
                    next: 'Call ferry_import again with confirm true to write these files into Muse.'
                })
            }
            if (!museLoginAvailable() || typeof args.sourceSessionId === 'string') {
                return textResult(await postHubFerry({
                    action: 'import',
                    source,
                    dest,
                    sourceSessionId: args.sourceSessionId,
                    permissionMode,
                    confirm: true
                }))
            }
            return textResult(await importMusePath({ source, dest }))
        }

        return textResult(`Unknown ferry tool ${name}`, true)
    } catch (error) {
        return textResult(error instanceof Error ? error.message : String(error), true)
    }
}
