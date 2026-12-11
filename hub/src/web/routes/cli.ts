import { Hono } from 'hono'
import { compress } from 'hono/compress'
import { z } from 'zod'
import {
    CliPeerDeliverRequestSchema,
    CreateOrLoadMachineRequestSchema,
    CreateOrLoadSessionRequestSchema,
    ClearOpencodeSessionCallbackRequestSchema,
    CursorMigrateToAcpRequestSchema,
    PROTOCOL_VERSION,
    SetExternalRefsRequestSchema,
    UpsertExternalRefRequestSchema,
    upsertGithubPrIntoExternalRefs,
    withoutArchivedLifecycleFields,
} from '@hapi/protocol'
import { resolvePeerMetaFromSourceSession } from './messages'
import { readGithubPrAwareness } from './features'
import { getConfiguration, type ConfigSource } from '../../configuration'
import { mapExternalRefRouteError } from '../../sync/externalRefErrors'
import { readAutoBridgeTransientModelErrorsEnabled } from '../../config/autoBridgeTransientModelErrors'
import { readAgentTitlePolicy } from '../../config/agentTitlePolicy'
import { readSessionSummaryContractEnabled } from '../../config/sessionSummaryContract'
import { stripExternalRefsWhenAwarenessDisabled, externalRefsInMetadataValid } from '../../sync/externalRefsPolicy'
import { cliMetadataWaitingValid } from '../../sync/waitingMetadataPolicy'
import { constantTimeEquals } from '../../utils/crypto'
import { verifyRunnerProof } from '../../utils/runnerProof'
import { parseAccessToken } from '../../utils/accessToken'
import { acceptsGzip } from '../sseCompression'
import type { Machine, Session, SyncEngine } from '../../sync/syncEngine'
import { MachineTagConflictError } from '../../store/machines'
import { SessionIdentityConflictError, SessionNotAdoptableError } from '../../store/sessions'

const bearerSchema = z.string().regex(/^Bearer\s+(.+)$/i)

const getMessagesQuerySchema = z.object({
    afterSeq: z.coerce.number().int().min(0),
    limit: z.coerce.number().int().min(1).max(200).optional()
})

type CliEnv = {
    Variables: {
        namespace: string
    }
}

function resolveSessionForNamespace(
    engine: SyncEngine,
    sessionId: string,
    namespace: string
): { ok: true; session: Session; sessionId: string } | { ok: false; status: 403 | 404; error: string } {
    // CLI callers continue with the returned id (e.g. a runner reopen of a merged-away id).
    const access = engine.resolveSessionAccess(sessionId, namespace, { followRedirects: true })
    if (access.ok) {
        return { ok: true, session: access.session, sessionId: access.sessionId }
    }
    return {
        ok: false,
        status: access.reason === 'access-denied' ? 403 : 404,
        error: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found'
    }
}

function resolveMachineForNamespace(
    engine: SyncEngine,
    machineId: string,
    namespace: string
): { ok: true; machine: Machine } | { ok: false; status: 403 | 404; error: string } {
    const machine = engine.getMachineByNamespace(machineId, namespace)
    if (machine) {
        return { ok: true, machine }
    }
    if (engine.getMachine(machineId)) {
        return { ok: false, status: 403, error: 'Machine access denied' }
    }
    return { ok: false, status: 404, error: 'Machine not found' }
}

function clearErrorStatus(code: string): 403 | 404 | 409 | 500 {
    return code === 'access_denied' ? 403
        : code === 'session_not_found' ? 404
            : code === 'clear_unavailable' ? 409
                : 500
}

type CliRouteConfiguration = {
    cliApiToken: string
    dataDir: string
    githubPrAwareness: boolean
    sources: { githubPrAwareness: ConfigSource }
}

export function createCliRoutes(
    getSyncEngine: () => SyncEngine | null,
    readConfiguration: () => CliRouteConfiguration = getConfiguration
): Hono<CliEnv> {
    const app = new Hono<CliEnv>()

    const gzipCompress = compress({ encoding: 'gzip' })
    app.use('*', async (c, next) => {
        if (acceptsGzip(c.req.header('Accept-Encoding'))) {
            await gzipCompress(c, next)
        } else {
            await next()
        }
        const vary = c.res.headers.get('Vary')
        if (!vary) {
            c.res.headers.set('Vary', 'Accept-Encoding')
        } else if (!vary.split(',').some((token) => token.trim().toLowerCase() === 'accept-encoding')) {
            c.res.headers.set('Vary', `${vary}, Accept-Encoding`)
        }
    })

    app.use('*', async (c, next) => {
        c.header('X-Hapi-Protocol-Version', String(PROTOCOL_VERSION))

        const raw = c.req.header('authorization')
        if (!raw) {
            return c.json({ error: 'Missing Authorization header' }, 401)
        }

        const parsed = bearerSchema.safeParse(raw)
        if (!parsed.success) {
            return c.json({ error: 'Invalid Authorization header' }, 401)
        }

        const token = parsed.data.replace(/^Bearer\s+/i, '')
        const configuration = readConfiguration()
        const parsedToken = parseAccessToken(token)
        if (!parsedToken || !constantTimeEquals(parsedToken.baseToken, configuration.cliApiToken)) {
            return c.json({ error: 'Invalid token' }, 401)
        }

        c.set('namespace', parsedToken.namespace)
        return await next()
    })

    // Read-only feature flags for the CLI. The CLI resolves this as
    // `${apiUrl}/cli/features` (apiUrl defaults to the hub root, no /api
    // prefix) to decide whether MCP `link_pr` may be enabled, and
    // fetchGithubPrAwarenessEnabled fails closed on any non-2xx. Until
    // 2026-11-12 this route did not exist: the features router was mounted
    // under /api only, so every CLI probe 404'd, the gate resolved false
    // forever, and `link_pr` stayed disabled on every session even with
    // githubPrAwareness enabled in settings. Nothing logged it, because
    // failing closed is the designed behaviour for an unreachable hub.
    //
    // GET only, and deliberately not a second mount of createFeaturesRoutes():
    // that router also serves PATCH, which belongs behind the web JWT, not the
    // CLI token.
    app.get('/features', (c) => {
        return c.json({ githubPrAwareness: readGithubPrAwareness() })
    })

    app.post('/sessions', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = CreateOrLoadSessionRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const namespace = c.get('namespace')
        const machineInput = parsed.data.machine
        if (machineInput) {
            const existingMachine = engine.getMachine(machineInput.id)
            if (existingMachine && existingMachine.namespace !== namespace) {
                return c.json({ error: 'Machine access denied' }, 403)
            }
            try {
                engine.getOrCreateMachine(
                    machineInput.id,
                    machineInput.metadata,
                    machineInput.runnerState ?? null,
                    namespace,
                    machineInput.tag,
                    machineInput.runnerProof
                )
            } catch (error) {
                if (error instanceof MachineTagConflictError) {
                    return c.json({ error: error.message }, 409)
                }
                throw error
            }
        }

        try {
            let metadata = stripExternalRefsWhenAwarenessDisabled(
                parsed.data.metadata,
                readConfiguration().githubPrAwareness
            )
            // The hub alone decides group membership (machine spawn). Dropping
            // the key lets the store carry the stub's own value forward.
            // #2839: strip forged archived on *create* only when the incoming
            // state is archived. Ordinary `running` (+ since) must pass through
            // so idle transitions still work. Adopt keeps lifecycle metadata
            // intact for the store's transactional stripIncoming against the stub.
            if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
                const record = { ...(metadata as Record<string, unknown>) }
                delete record.groupLeaderId
                const isAdopt = parsed.data.adopt === true && Boolean(parsed.data.id)
                metadata = !isAdopt && record.lifecycleState === 'archived'
                    ? withoutArchivedLifecycleFields(record)
                    : record
            }
            if (!externalRefsInMetadataValid(metadata)) {
                return c.json({ error: 'Invalid metadata.externalRefs' }, 400)
            }
            if (!cliMetadataWaitingValid(metadata)) {
                return c.json({ error: 'Invalid metadata.waiting' }, 400)
            }
            const session = parsed.data.adopt === true && parsed.data.id
                ? engine.adoptPreallocatedSession(
                    parsed.data.id,
                    parsed.data.tag,
                    metadata,
                    parsed.data.agentState ?? null,
                    namespace,
                    parsed.data.model,
                    parsed.data.effort,
                    parsed.data.modelReasoningEffort
                )
                : engine.getOrCreateSession(
                    parsed.data.tag,
                    metadata,
                    parsed.data.agentState ?? null,
                    namespace,
                    parsed.data.model,
                    parsed.data.effort,
                    parsed.data.modelReasoningEffort,
                    parsed.data.id
                )
            const dataDir = readConfiguration().dataDir
            const sessionSummaryContract = await readSessionSummaryContractEnabled(dataDir)
            // Owner-only hub setting — never enable auto-bridge for tenant namespaces.
            const autoBridgeTransientModelErrors = namespace === 'default'
                ? await readAutoBridgeTransientModelErrorsEnabled(dataDir)
                : false
            return c.json({ session, sessionSummaryContract, autoBridgeTransientModelErrors })
            const agentTitlePolicy = await readAgentTitlePolicy(dataDir)
            return c.json({ session, sessionSummaryContract, agentTitlePolicy })
        } catch (error) {
            if (error instanceof SessionIdentityConflictError) {
                return c.json({ error: error.message }, 409)
            }
            if (error instanceof SessionNotAdoptableError) {
                const status = error.message === 'Session not found' ? 404 : 409
                return c.json({ error: error.message }, status)
            }
            throw error
        }
    })

    app.get('/sessions/resumable', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const namespace = c.get('namespace')
        const machineId = c.req.query('machineId') || undefined
        const sessions = engine.listLocalResumableSessions(namespace, { machineId })
        return c.json({ sessions })
    })

    // Registered before `/sessions/:id/*` so the literal segment wins.
    app.get('/sessions/resume-target-by-agent', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const flavor = c.req.query('flavor')
        const agentSessionId = c.req.query('agentSessionId')?.trim()
        if (flavor !== 'claude' || !agentSessionId) {
            return c.json({ error: 'Invalid query' }, 400)
        }

        const namespace = c.get('namespace')
        const machineId = c.req.query('machineId') || undefined
        const result = engine.resolveLocalResumeTargetByAgentSessionId(agentSessionId, namespace, { machineId })
        if (result.type === 'error') {
            return c.json({ error: result.message, code: result.code }, 409)
        }
        return c.json({ target: result.target, historical: result.historical })
    })

    app.get('/sessions/:id/resume-target', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const namespace = c.get('namespace')
        const result = engine.resolveLocalResumeTarget(c.req.param('id'), namespace)
        if (result.type === 'error') {
            const status = result.code === 'access_denied' ? 403
                : result.code === 'session_not_found' ? 404
                    : 409
            return c.json({ error: result.message, code: result.code }, status)
        }

        return c.json({ target: result.target })
    })

app.post('/sessions/:id/prepare-local-resume', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const namespace = c.get('namespace')
        let result: Awaited<ReturnType<SyncEngine['prepareLocalResume']>>
        try {
            result = await engine.prepareLocalResume(c.req.param('id'), namespace)
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to prepare session', code: 'prepare_failed' }, 409)
        }
        if (result.type === 'error') {
            const status = result.code === 'access_denied' ? 403
                : result.code === 'session_not_found' ? 404
                    : 409
            return c.json({ error: result.message, code: result.code }, status)
        }
        return c.json({ ok: true, revived: result.revived })
    })

    app.post('/sessions/:id/opencode-rewind', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not ready' }, 503)
        const { OpenCodeRewindReportSchema } = await import('@hapi/protocol/apiTypes')
        const parsed = z.object({ report: OpenCodeRewindReportSchema, expectedVersion: z.number().int().nonnegative() }).safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid rewind report' }, 400)
        try {
            const operation = engine.reportOpenCodeRewind(c.req.param('id'), c.get('namespace'), parsed.data.report, parsed.data.expectedVersion)
            return c.json({ operation })
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : String(error) }, 409)
        }
    })

    app.post('/sessions/:id/prepare-stop', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not ready' }, 503)
        const access = resolveSessionForNamespace(engine, c.req.param('id'), c.get('namespace'))
        if (!access.ok) return c.json({ error: access.error }, access.status)
        const body = z.object({ machineId: z.string().min(1), pid: z.number().int().positive(),
            processStartMarker: z.string().min(1), preparationLease: z.object({ id: z.string().min(1),
                expiresAt: z.number().int().positive() }) }).safeParse(await c.req.json().catch(() => null))
        if (!body.success) return c.json({ error: 'Invalid body' }, 400)
        if (access.session.metadata?.machineId !== body.data.machineId) {
            return c.json({ error: 'Session machine does not match runner' }, 403)
        }
        try {
            const status = await engine.prepareOpenCodeSessionStop(access.sessionId, body.data.pid, body.data.processStartMarker, body.data.preparationLease, body.data.machineId)
            return c.json({ status, ...(status === 'ready' ? { preparationLease: body.data.preparationLease } : {}) })
        } catch {
            return c.json({ error: 'Session shutdown preparation was not confirmed' }, 503)
        }
    })

    app.post('/sessions/:id/handoff-local', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const namespace = c.get('namespace')
        const result = await engine.handoffSessionToLocal(c.req.param('id'), namespace)
        if (result.type === 'error') {
            const status = result.code === 'access_denied' ? 403
                : result.code === 'session_not_found' ? 404
                    : result.code === 'already_local' || result.code === 'control_mode_not_applicable' ? 409
                        : 500
            return c.json({ error: result.message, code: result.code }, status)
        }

        return c.json({ ok: true })
    })

    app.post('/sessions/:id/clear-opencode', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const result = await engine.clearOpenCodeSession(c.req.param('id'), c.get('namespace'))
        if (result.type === 'error') {
            const status = result.code === 'access_denied' ? 403
                : result.code === 'session_not_found' ? 404
                    : result.code === 'clear_unavailable' ? 409
                        : 500
            return c.json({ error: result.message, code: result.code }, status)
        }
        return c.json({ ok: true, sessionId: result.sessionId })
    })

    app.post('/sessions/:id/clear-opencode/reserve', (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not ready' }, 503)
        const result = engine.reserveOpenCodeClearSession(c.req.param('id'), c.get('namespace'))
        if (result.type === 'error') {
            const status = result.code === 'access_denied' ? 403 : result.code === 'session_not_found' ? 404 : result.code === 'clear_unavailable' ? 409 : 500
            return c.json({ error: result.message, code: result.code }, status)
        }
        return c.json({ ok: true, sessionId: result.sessionId })
    })

    app.post('/sessions/:id/clear-opencode/abort', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not ready' }, 503)
        const parsed = ClearOpencodeSessionCallbackRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid clear callback request' }, 400)
        const result = engine.abortOpenCodeClearSession(c.req.param('id'), c.get('namespace'), parsed.data.replacementSessionId)
        if (result.type === 'error') return c.json({ error: result.message, code: result.code }, clearErrorStatus(result.code))
        return c.json({ ok: true, sessionId: result.sessionId })
    })

    app.post('/sessions/:id/clear-opencode/confirm-cleanup', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not ready' }, 503)
        const parsed = ClearOpencodeSessionCallbackRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid clear callback request' }, 400)
        const result = engine.confirmOpenCodeClearCleanup(c.req.param('id'), c.get('namespace'), parsed.data.replacementSessionId)
        if (result.type === 'error') return c.json({ error: result.message, code: result.code }, clearErrorStatus(result.code))
        return c.json({ ok: true, sessionId: result.sessionId })
    })

    app.get('/sessions/:id', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        const dataDir = readConfiguration().dataDir
        const sessionSummaryContract = await readSessionSummaryContractEnabled(dataDir)
        const autoBridgeTransientModelErrors = namespace === 'default'
            ? await readAutoBridgeTransientModelErrorsEnabled(dataDir)
            : false
        const agentTitlePolicy = await readAgentTitlePolicy(dataDir)
        return c.json({
            session: resolved.session,
            sessionSummaryContract,
            autoBridgeTransientModelErrors,
            agentTitlePolicy
        })
    })

    app.get('/sessions/:id/external-refs', (c) => {
        if (!getConfiguration().githubPrAwareness) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        return c.json({ externalRefs: resolved.session.metadata?.externalRefs ?? [] })
    })

    app.put('/sessions/:id/external-refs', async (c) => {
        if (!getConfiguration().githubPrAwareness) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }

        const parsed = SetExternalRefsRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: externalRefs is required' }, 400)
        }

        try {
            await engine.setSessionExternalRefs(resolved.sessionId, parsed.data.externalRefs)
            return c.json({ ok: true, externalRefs: parsed.data.externalRefs })
        } catch (error) {
            const mapped = mapExternalRefRouteError(error, 'Failed to update external refs')
            return c.json({ error: mapped.message }, mapped.status)
        }
    })

    app.post('/sessions/:id/external-refs/upsert', async (c) => {
        if (!getConfiguration().githubPrAwareness) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }

        const parsed = UpsertExternalRefRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: ref is required' }, 400)
        }

        const ref = parsed.data.ref
        try {
            const externalRefs = await engine.mutateSessionExternalRefs(resolved.sessionId, (current) =>
                upsertGithubPrIntoExternalRefs(current, ref)
            )
            return c.json({ ok: true, externalRefs })
        } catch (error) {
            const mapped = mapExternalRefRouteError(error, 'Failed to upsert external ref')
            return c.json({ error: mapped.message }, mapped.status)
        }
    })

    app.post('/sessions/:id/external-refs/remove-primary', async (c) => {
        if (!getConfiguration().githubPrAwareness) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }

        try {
            const externalRefs = await engine.mutateSessionExternalRefs(resolved.sessionId, (current) =>
                current.filter((candidate) => candidate.kind !== 'github_pr' || candidate.role !== 'primary')
            )
            return c.json({ ok: true, externalRefs })
        } catch (error) {
            const mapped = mapExternalRefRouteError(error, 'Failed to remove primary external ref')
            return c.json({ error: mapped.message }, mapped.status)
        }
    })

    app.get('/sessions/:id/messages', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }

        const parsed = getMessagesQuerySchema.safeParse(c.req.query())
        if (!parsed.success) {
            return c.json({ error: 'Invalid query' }, 400)
        }

        const limit = parsed.data.limit ?? 200
        // Future-scheduled rows are excluded from CLI backfill — see
        // messages.ts:getDeliverableMessagesAfter for the rationale.  The
        // mature-scan path (releaseMatureScheduledMessages) is the sole
        // emit channel for scheduled rows.
        const messages = engine.getDeliverableMessagesAfter(resolved.sessionId, {
            afterSeq: parsed.data.afterSeq,
            limit,
            now: Date.now()
        })
        return c.json({ messages })
    })

    /**
     * Soft peer nametag delivery (#1203). Path `:id` is the claimed source for
     * chip / From: UX under shared CLI_API_TOKEN trust (same as other
     * `/cli/sessions/:id/*` routes). Not a crypto identity proof.
     */
    app.post('/sessions/:id/peer-messages', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const sourceSessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const source = resolveSessionForNamespace(engine, sourceSessionId, namespace)
        if (!source.ok) {
            return c.json({ error: source.error }, source.status)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = CliPeerDeliverRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const target = resolveSessionForNamespace(engine, parsed.data.targetSessionId, namespace)
        if (!target.ok) {
            return c.json({ error: target.error }, target.status)
        }
        if (!target.session.active) {
            return c.json({ error: 'Session is not active' }, 409)
        }

        const peer = resolvePeerMetaFromSourceSession(engine, namespace, source.sessionId)
        // Do not forward deliveryMode: peer-messages + /steer confirmation
        // (CLI ping_peer) expect a normal queue row. Pi native-steers body
        // deliveryMode=steer on emit and breaks that ACK path (#1203).
        await engine.sendMessage(target.sessionId, {
            text: parsed.data.text,
            localId: parsed.data.localId,
            sentFrom: 'peer',
            peer,
        })
        return c.json({ ok: true })
    })

    app.get('/sessions/:id/external-refs', async (c) => {
        const configuration = readConfiguration()
        if (!configuration.githubPrAwareness) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }

        const externalRefs = resolved.session.metadata?.externalRefs ?? []
        return c.json({ externalRefs })
    })

    app.put('/sessions/:id/external-refs', async (c) => {
        const configuration = readConfiguration()
        if (!configuration.githubPrAwareness) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SetExternalRefsRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: externalRefs is required' }, 400)
        }

        try {
            await engine.setSessionExternalRefs(resolved.sessionId, parsed.data.externalRefs)
            return c.json({ ok: true, externalRefs: parsed.data.externalRefs })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to update external refs'
            if (message.includes('concurrently') || message.includes('version')) {
                return c.json({ error: message }, 409)
            }
            return c.json({ error: message }, 500)
        }
    })

    app.post('/sessions/:id/external-refs/upsert', async (c) => {
        const configuration = readConfiguration()
        if (!configuration.githubPrAwareness) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = UpsertExternalRefRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: ref is required' }, 400)
        }

        const ref = parsed.data.ref
        if (ref.kind !== 'github_pr') {
            return c.json({ error: 'Invalid body: ref must be a github_pr reference' }, 400)
        }
        try {
            const externalRefs = await engine.mutateSessionExternalRefs(resolved.sessionId, (current) =>
                upsertGithubPrIntoExternalRefs(current, ref)
            )
            return c.json({ ok: true, externalRefs })
        } catch (error) {
            const mapped = mapExternalRefRouteError(error, 'Failed to upsert external ref')
            return c.json({ error: mapped.message }, mapped.status)
        }
    })

    app.post('/sessions/:id/external-refs/remove-primary', async (c) => {
        const configuration = readConfiguration()
        if (!configuration.githubPrAwareness) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }

        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }

        try {
            const externalRefs = await engine.mutateSessionExternalRefs(resolved.sessionId, (current) =>
                current.filter((candidate) => candidate.kind !== 'github_pr' || candidate.role !== 'primary')
            )
            return c.json({ ok: true, externalRefs })
        } catch (error) {
            const mapped = mapExternalRefRouteError(error, 'Failed to remove primary external ref')
            return c.json({ error: mapped.message }, mapped.status)
        }
    })

    app.post('/sessions/:id/migrate-to-acp', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const sessionId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveSessionForNamespace(engine, sessionId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        // Codex #34 P2 (round 13): mirror the sessions.ts route hardening —
        // distinguish "no body" from "malformed JSON". A silent fallback to
        // {} would run the migration with destructive defaults even when
        // the operator's intended body was mangled in transit.
        const rawBody = await c.req.text()
        let body: unknown = {}
        if (rawBody.trim().length > 0) {
            try {
                body = JSON.parse(rawBody)
            } catch {
                return c.json({ error: 'Invalid JSON body' }, 400)
            }
        }
        const parsed = CursorMigrateToAcpRequestSchema.safeParse(body ?? {})
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400)
        }
        const outcome = await engine.migrateLegacyCursorSession(resolved.sessionId, namespace, parsed.data)
        const status = outcome.ok ? 200
            : outcome.reason === 'already_acp' || outcome.reason === 'not_cursor_session' || outcome.reason === 'no_cursor_session_id' ? 409
                : outcome.reason === 'running_refused' ? 409
                    : outcome.reason === 'target_already_exists' ? 409
                        : outcome.reason === 'no_legacy_store_on_disk' ? 404
                            : 500
        return c.json(outcome, status)
    })

    app.post('/machines', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = CreateOrLoadMachineRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const namespace = c.get('namespace')
        const existing = engine.getMachine(parsed.data.id)
        if (existing && existing.namespace !== namespace) {
            return c.json({ error: 'Machine access denied' }, 403)
        }
        try {
            const machine = engine.getOrCreateMachine(
                parsed.data.id,
                parsed.data.metadata,
                parsed.data.runnerState ?? null,
                namespace,
                parsed.data.tag,
                parsed.data.runnerProof
            )
            return c.json({ machine })
        } catch (error) {
            // Enrollment conflicts are client-correctable; never bare 500 (#2038 / #287).
            if (error instanceof MachineTagConflictError) {
                return c.json({ error: error.message }, 409)
            }
            throw error
        }
    })

    app.get('/machines/:id', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const machineId = c.req.param('id')
        const namespace = c.get('namespace')
        const resolved = resolveMachineForNamespace(engine, machineId, namespace)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        return c.json({ machine: resolved.machine })
    })

    // Read-only. GET /machines/:id does not return the stored tag, and a
    // proof-less POST can create or refresh a row (#288).
    app.post('/machines/:id/check-tag', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const machineId = c.req.param('id')
        const namespace = c.get('namespace')
        const json = await c.req.json().catch(() => null)
        const tag = json && typeof json === 'object' && typeof json.tag === 'string'
            ? json.tag.trim()
            : ''
        if (!tag) {
            return c.json({ error: 'tag is required' }, 400)
        }
        const material = engine.getMachineAuthMaterial(machineId)
        if (!material) {
            return c.json({ error: 'Machine not found' }, 404)
        }
        if (material.namespace !== namespace) {
            return c.json({ error: 'Machine access denied' }, 403)
        }
        if (!material.tag) {
            return c.json({ error: 'Legacy machine must be re-enrolled with a new machine id' }, 409)
        }
        if (!constantTimeEquals(material.tag, tag)) {
            return c.json({ error: 'Machine tag mismatch' }, 409)
        }
        return c.json({ ok: true })
    })

    // Destination tag + runner proof authorize the move. Proof-less source
    // migration is only for missing/legacy/unbound rows. A live tagged source
    // needs its own tag+proof so one runner cannot pull another machine's
    // sessions (#288).
    app.post('/machines/:id/migrate-sessions', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not ready' }, 503)
        }
        const toMachineId = c.req.param('id')
        const namespace = c.get('namespace')
        const json = await c.req.json().catch(() => null)
        const fromMachineId = json && typeof json === 'object' && typeof json.fromMachineId === 'string'
            ? json.fromMachineId.trim()
            : ''
        const tag = json && typeof json === 'object' && typeof json.machineTag === 'string'
            ? json.machineTag.trim()
            : ''
        const runnerProof = json && typeof json === 'object' && typeof json.runnerProof === 'string'
            ? json.runnerProof.trim()
            : ''
        const sourceTag = json && typeof json === 'object' && typeof json.sourceMachineTag === 'string'
            ? json.sourceMachineTag.trim()
            : ''
        const sourceRunnerProof = json && typeof json === 'object' && typeof json.sourceRunnerProof === 'string'
            ? json.sourceRunnerProof.trim()
            : ''
        if (!fromMachineId || !tag || !runnerProof) {
            return c.json({ error: 'fromMachineId, machineTag, and runnerProof are required' }, 400)
        }
        if (fromMachineId === toMachineId) {
            return c.json({ migrated: 0 })
        }
        const material = engine.getMachineAuthMaterial(toMachineId)
        if (!material) {
            return c.json({ error: 'Machine not found' }, 404)
        }
        if (material.namespace !== namespace) {
            return c.json({ error: 'Machine access denied' }, 403)
        }
        if (!material.tag || !constantTimeEquals(material.tag, tag)) {
            return c.json({ error: 'Machine tag mismatch' }, 409)
        }
        if (!verifyRunnerProof(runnerProof, material.runnerProofHash)) {
            return c.json({ error: 'Runner proof mismatch' }, 403)
        }
        const source = engine.getMachineAuthMaterial(fromMachineId)
        if (source) {
            if (source.namespace !== namespace) {
                return c.json({ error: 'Machine access denied' }, 403)
            }
            const sourceBound = Boolean(source.tag && source.runnerProofHash)
            if (sourceBound) {
                if (
                    !sourceTag
                    || !sourceRunnerProof
                    || !source.tag
                    || !constantTimeEquals(source.tag, sourceTag)
                    || !verifyRunnerProof(sourceRunnerProof, source.runnerProofHash)
                ) {
                    return c.json({ error: 'Source machine continuity not proven' }, 403)
                }
            }
        }
        const migrated = engine.migrateSessionsMachineId(fromMachineId, toMachineId, namespace)
        return c.json({ migrated })
    })

    return app
}
