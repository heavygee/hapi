/**
 * Overseer entity — hub service (Step 3 / Stage 1 keystone).
 *
 * Implements the read tools the Overseer uses to reason about the fleet,
 * plus `convo_turn` writeback, plus writes: `record_disposition`, `ping_session`,
 * and `spawn_session` (superset-by-delegation). No Bash/Edit behind the brain —
 * execution stays in the session model. Reads are against events + inbox +
 * sessions + messages; disposition writes funnel through `recordOperatorAction`.
 */

import {
    OVERSEER_CONVO_TURN_EVENT_TYPE,
    OVERSEER_LOOP_CLOSED_EVENT_TYPE,
    OVERSEER_STALE_SILENCE_MS,
    buildOverseerConvoTurnEventInput,
    buildOverseerDispatchedEventInput,
    buildOverseerIdentity,
    buildOverseerSystemPrompt,
    deriveObservedWorkerState,
    inferWorkerState,
    isNoOpAction,
    mapEventTypeToWorkerState,
    openLoopBucket,
    OVERSEER_DISPOSITION_ACTIONS,
    DISPOSITION_PREDICATE_COLUMNS,
    type DispositionPredicateColumn,
    type OverseerActiveWorker,
    type OverseerConvoTurnInput,
    type OverseerExplainPriority,
    type OverseerIdentity,
    type OverseerToolName,
    type OverseerDispositionCluster,
    type OverseerDispositionResult,
    type OverseerDispositionRow,
    type OverseerDispositionsResult,
    type OverseerOpenLoop,
    type OverseerOpenLoopsResult,
    type OverseerRecentOutputChunk,
    type OverseerSessionStateView,
    type OverseerWorkerHealth,
    type OverseerWorkerState,
    type QueryDispositionsArgs,
    type QueryEventsArgs,
    type QueryInboxArgs,
    type QueryOpenLoopsArgs,
    type RecordDispositionArgs,
    type PingSessionArgs,
    type OverseerPingResult,
    type SpawnSessionArgs,
    type OverseerSpawnResult,
    type ListActiveWorkersArgs
} from '@hapi/protocol'
import { buildOverseerSessionIdentity } from '@hapi/protocol'
import { extractAssistantPlainText, unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import type { Session } from '@hapi/protocol/types'
import type { EventStore, StoredSystemEvent } from '../store'
import type { InboxStore, StoredInboxItem } from '../store/inboxStore'
import type { QueryDispositionsFilter, StoredInboxOperatorAction } from '../store/inboxItems'
import type { MessageStore } from '../store/messageStore'

export type OverseerEntityDeps = {
    events: EventStore
    inbox: InboxStore
    messages: MessageStore
    getSession: (sessionId: string) => Session | undefined
    getSessions: () => Session[]
    /**
     * JWT / SyncEngine namespace this entity serves. Session-less events
     * (convo_turns without relatedSessionId) are only visible to `default`
     * until the event store grows a namespace column (#107 / #360 P1).
     */
    namespace?: string
    /**
     * Stage 1.5 relay (R5): resume if inactive, then enqueue a user message.
     * Injected from SyncEngine — never shell out to `hapi-ping-peer`.
     */
    relayToSession?: (args: {
        sessionId: string
        message: string
        namespace?: string
    }) => Promise<{ ok: boolean; resumed: boolean; sessionId?: string; error?: string }>
    /**
     * Stage 2 dispatch: spawn a worker + deliver remit (fail-closed if remit does not land).
     * Injected from SyncEngine — never shell out to `hapi spawn-peer`.
     */
    spawnWorkerSession?: (args: {
        directory: string
        message: string
        name?: string
        machine?: string
        agent?: string
        model?: string
        permissionMode?: string
        sessionType?: 'simple' | 'worktree'
        namespace?: string
    }) => Promise<{
        ok: boolean
        sessionId?: string
        sessionName?: string | null
        flavor?: string | null
        permissionMode?: string | null
        error?: string
    }>
    now?: () => number
    staleSilenceMs?: number
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deriveIdentity(session: Session): { name: string | null; project: string | null; flavor: string | null } {
    const identity = buildOverseerSessionIdentity({
        id: session.id,
        flavor: session.metadata?.flavor ?? 'unknown',
        tag: null,
        metadata: session.metadata ?? undefined
    })
    return {
        name: identity.name,
        project: identity.project,
        flavor: session.metadata?.flavor ?? null
    }
}

function pendingRequestCount(session: Session): number {
    const requests = session.agentState?.requests
    return requests ? Object.keys(requests).length : 0
}

export class OverseerEntity {
    private readonly events: EventStore
    private readonly inbox: InboxStore
    private readonly messages: MessageStore
    private readonly getSession: (sessionId: string) => Session | undefined
    private readonly getSessions: () => Session[]
    private readonly namespace: string
    private readonly relayToSession: OverseerEntityDeps['relayToSession']
    private readonly spawnWorkerSession: OverseerEntityDeps['spawnWorkerSession']
    private readonly now: () => number
    private readonly staleSilenceMs: number

    constructor(deps: OverseerEntityDeps) {
        this.events = deps.events
        this.inbox = deps.inbox
        this.messages = deps.messages
        this.getSession = deps.getSession
        this.getSessions = deps.getSessions
        this.namespace = (deps.namespace?.trim() || 'default')
        this.relayToSession = deps.relayToSession
        this.spawnWorkerSession = deps.spawnWorkerSession
        this.now = deps.now ?? (() => Date.now())
        this.staleSilenceMs = deps.staleSilenceMs ?? OVERSEER_STALE_SILENCE_MS
    }

    identity(): OverseerIdentity {
        return buildOverseerIdentity()
    }

    systemPrompt(): string {
        return buildOverseerSystemPrompt()
    }

    // --- Tool 1: query_events ------------------------------------------------

    queryEvents(args: QueryEventsArgs): { events: StoredSystemEvent[]; total: number; hasMore: boolean; nextCursor?: number | null } {
        // Resolve unique prefixes before querying — brain (and operators) often
        // pass the short form. Ambiguous / unknown prefix → empty result (same
        // as "no events for that session"), never a partial match.
        let sessionId = args.sessionId ?? null
        if (sessionId) {
            const resolved = this.resolveSession(sessionId)
            if (!resolved) return { events: [], total: 0, hasMore: false, nextCursor: null }
            sessionId = resolved.id
        }
        const result = this.events.query({
            sessionId,
            project: args.project ?? null,
            eventType: args.eventType ?? null,
            sourceKind: args.sourceKind ?? null,
            attentionCandidate: args.attentionCandidate ?? null,
            severityMin: args.severityMin ?? null,
            sinceTs: args.sinceTs ?? null,
            untilTs: args.untilTs ?? null,
            beforeId: args.beforeId ?? null,
            limit: args.limit ?? 50
        })
        
        // Apply scope filtering
        const filteredEvents = result.events.filter((event) => this.eventInCallerScope(event))
        
        return {
            events: filteredEvents,
            total: result.total, // Note: total is before scope filtering
            hasMore: result.hasMore,
            nextCursor: result.nextCursor
        }
    }

    // --- Tool 2: query_inbox -------------------------------------------------

    /**
     * Returns inbox items grouped into candidates (`new`), surfaced, and held.
     * Defaults to the operator-relevant set (active + held) when no statuses
     * are supplied.
     */
    queryInbox(args: QueryInboxArgs): {
        items: StoredInboxItem[]
        candidates: StoredInboxItem[]
        surfaced: StoredInboxItem[]
        held: StoredInboxItem[]
    } {
        const statusesExplicit = Boolean(args.statuses && args.statuses.length > 0)
        const statuses = statusesExplicit
            ? args.statuses!
            : ['new', 'surfaced', 'deferred', 'snoozed', 'held']
        // Namespace before LIMIT — filter-after-page returns empty when the
        // first N rows belong to other tenants (#360 P2). itemInCallerScope
        // remains as belt-and-suspenders for session-less ownership edge cases.
        const items = this.inbox.list({
            statuses,
            sessionId: args.sessionId ?? null,
            category: args.category ?? null,
            limit: args.limit ?? 50,
            includeSleepingSnoozed: statusesExplicit && statuses.includes('snoozed'),
            namespace: this.namespace,
        }).filter((item) => this.itemInCallerScope(item))
        return {
            items,
            candidates: items.filter((item) => item.status === 'new'),
            surfaced: items.filter((item) => item.status === 'surfaced'),
            held: items.filter((item) => item.status === 'held')
        }
    }

    // --- Tool 3: get_session_state ------------------------------------------

    getSessionState(sessionId: string): OverseerSessionStateView | null {
        const session = this.resolveSession(sessionId)
        if (!session) return null

        const resolvedId = session.id
        const now = this.now()
        const { name, project, flavor } = deriveIdentity(session)
        const latestEvent = this.events.query({ sessionId: resolvedId, limit: 1 }).events[0] ?? null
        const lastActivityAt = this.computeLastActivityAt(session, latestEvent)
        const silenceMs = lastActivityAt !== null ? Math.max(0, now - lastActivityAt) : null
        const pending = pendingRequestCount(session)

        const observedState = deriveObservedWorkerState({
            active: session.active,
            thinking: session.thinking,
            silenceMs,
            pendingRequestCount: pending,
            staleSilenceMs: this.staleSilenceMs
        })

        const lastToolCall = this.events.query({ sessionId: resolvedId, eventType: 'tool_call', limit: 1 }).events[0]
            ?? this.events.query({ sessionId: resolvedId, eventType: 'tool_result', limit: 1 }).events[0]
            ?? null

        return {
            sessionId: resolvedId,
            name,
            project,
            flavor,
            active: session.active,
            thinking: session.thinking,
            observedState,
            workerReportedState: this.deriveReportedState(resolvedId),
            lastActivityAt,
            silenceMs,
            lastToolCallAgeMs: lastToolCall ? Math.max(0, now - lastToolCall.ts) : null,
            pendingRequestCount: pending
        }
    }

    // --- Tool 4: get_session_recent_output ----------------------------------

    getSessionRecentOutput(sessionId: string, n = 10): OverseerRecentOutputChunk[] {
        const session = this.resolveSession(sessionId)
        if (!session) return []
        const limit = Math.min(Math.max(n, 1), 50)
        const messages = this.messages.getMessages(session.id, limit)
        const chunks: OverseerRecentOutputChunk[] = []
        for (const message of messages) {
            const text = this.extractMessageText(message.content)
            if (!text) continue
            chunks.push({
                messageId: message.id,
                role: this.classifyRole(message.content),
                text,
                createdAt: message.createdAt
            })
        }
        return chunks
    }

    // --- Tool 5: get_worker_health ------------------------------------------

    getWorkerHealth(sessionId: string): OverseerWorkerHealth | null {
        const session = this.resolveSession(sessionId)
        if (!session) return null

        const resolvedId = session.id
        const now = this.now()
        const { name, project, flavor } = deriveIdentity(session)
        const latestEvent = this.events.query({ sessionId: resolvedId, limit: 1 }).events[0] ?? null
        const lastActivityAt = this.computeLastActivityAt(session, latestEvent)
        const silenceMs = lastActivityAt !== null ? Math.max(0, now - lastActivityAt) : null
        const pending = pendingRequestCount(session)

        const observedState = deriveObservedWorkerState({
            active: session.active,
            thinking: session.thinking,
            silenceMs,
            pendingRequestCount: pending,
            staleSilenceMs: this.staleSilenceMs
        })
        const reportedState = this.deriveReportedState(resolvedId)
        const inferred = inferWorkerState({
            reported: reportedState,
            observed: observedState,
            silenceMs,
            staleSilenceMs: this.staleSilenceMs
        })

        const signals: string[] = []
        signals.push(`hub-observed: ${observedState}`)
        signals.push(reportedState ? `worker-reported: ${reportedState}` : 'worker-reported: (none)')
        if (silenceMs !== null) {
            signals.push(`silent for ${Math.round(silenceMs / 60_000)} min`)
        }
        if (pending > 0) {
            signals.push(`${pending} pending permission request(s)`)
        }
        if (latestEvent) {
            signals.push(`last event #${latestEvent.id} (${latestEvent.eventType}): ${latestEvent.summary}`)
        }
        signals.push(inferred.note)

        return {
            sessionId: resolvedId,
            name,
            project,
            flavor,
            reportedState: reportedState ?? 'unknown',
            observedState,
            inferredState: inferred.state,
            inferredConfidence: inferred.confidence,
            signals,
            lastActivityAt,
            silenceMs,
            pendingRequestCount: pending
        }
    }

    // --- Tool 6: explain_priority -------------------------------------------

    explainPriority(itemId: number): OverseerExplainPriority | null {
        const item = this.inbox.getById(itemId)
        if (!item || !this.itemInCallerScope(item)) return null

        const sourceEvents = item.sourceEventIds
            .map((id) => this.events.getById(id))
            .filter((event): event is StoredSystemEvent => event !== null)
            .filter((event) => this.eventInCallerScope(event))
            .map((event) => ({
                id: event.id,
                eventType: event.eventType,
                summary: event.summary,
                ts: event.ts,
                severity: event.severity,
                sourceKind: event.sourceKind
            }))

        const relatedSessionId = item.relatedSessionId
        const related = relatedSessionId ? this.resolveSession(relatedSessionId) : null
        const identity = related ? deriveIdentity(related) : null

        return {
            inboxItemId: item.id,
            title: item.title,
            category: item.category,
            status: item.status,
            priority: item.priority,
            basePriority: item.basePriority,
            agingFactor: item.agingFactor,
            timeCriticality: item.timeCriticality,
            // Recite the stored provenance — do NOT recompute (substrate authored it).
            reasonForPriority: item.reasonForPriority,
            sourceEventIds: item.sourceEventIds,
            relatedSessionId,
            relatedSessionName: identity?.name ?? null,
            relatedSessionActive: related ? related.active : null,
            summary: item.summary,
            sourceEvents
        }
    }

    // --- Tool 7: list_active_workers ----------------------------------------

    listActiveWorkers(args: ListActiveWorkersArgs = {}): OverseerActiveWorker[] {
        const now = this.now()
        const limit = Math.min(Math.max(args.limit ?? 100, 1), 200)
        const roster: OverseerActiveWorker[] = []

        for (const session of this.getSessions()) {
            const { name, project, flavor } = deriveIdentity(session)
            const latestEvent = this.events.query({ sessionId: session.id, limit: 1 }).events[0] ?? null
            const lastActivityAt = this.computeLastActivityAt(session, latestEvent)
            const silenceMs = lastActivityAt !== null ? Math.max(0, now - lastActivityAt) : null
            const observedState = deriveObservedWorkerState({
                active: session.active,
                thinking: session.thinking,
                silenceMs,
                pendingRequestCount: pendingRequestCount(session),
                staleSilenceMs: this.staleSilenceMs
            })
            const ageMs = lastActivityAt !== null ? Math.max(0, now - lastActivityAt) : null

            if (args.project && project !== args.project) continue
            if (args.state && observedState !== args.state) continue
            if (args.minAgeMs !== undefined && (ageMs === null || ageMs < args.minAgeMs)) continue

            roster.push({
                sessionId: session.id,
                name,
                project,
                flavor,
                observedState,
                active: session.active,
                lastActivityAt,
                ageMs
            })
        }

        roster.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
        return roster.slice(0, limit)
    }

    // --- Tool 8: query_open_loops -------------------------------------------

    /**
     * The "what am I forgetting?" lens (neglect axis, not urgency). For each
     * session takes its latest status-bearing worker event; a loop is OPEN when
     * that latest event is not `completed`. No-op `action` placeholders are
     * nulled (status≠done is the strong filter; action is only a tiebreak).
     * Presents "Waiting on You" (operator owes a decision) before half-finished
     * work, each coldest-first.
     *
     * Spans ALL non-deleted sessions (active AND archived) — it reads only the
     * events table and never filters on `session.active`. Deleted sessions drop
     * out automatically because `deleteSession` detaches their events
     * (`related_session_id = NULL`) and the substrate query requires it non-null.
     */
    queryOpenLoops(args: QueryOpenLoopsArgs = {}): OverseerOpenLoopsResult {
        const now = this.now()
        const minAgeMs = args.minAgeMs ?? 0
        const limit = Math.min(Math.max(args.limit ?? 50, 1), 100)

        const loops: OverseerOpenLoop[] = []
        for (const event of this.events.latestWorkerStatusPerSession()) {
            // Shared-store scan — apply the same scope gate as query_events so a
            // tenant JWT cannot enumerate other namespaces' open loops (#360 P1).
            if (!this.eventInCallerScope(event)) continue
            if (event.eventType === OVERSEER_LOOP_CLOSED_EVENT_TYPE) continue // loop closed by a later done turn

            const payload = this.parseEventPayload(event.payloadJson)
            const notify = payload && isObjectRecord(payload.notify_summary)
                ? payload.notify_summary as { status?: unknown; action?: unknown }
                : null
            const status = typeof notify?.status === 'string' && notify.status.length > 0
                ? notify.status
                : event.eventType
            const rawAction = typeof notify?.action === 'string'
                ? notify.action
                : typeof payload?.suggested_action === 'string'
                    ? payload.suggested_action
                    : null
            const action = rawAction && !isNoOpAction(rawAction) ? rawAction.trim() : null

            const identity = this.openLoopIdentity(event)
            if (args.project && identity.project !== args.project) continue

            const ageMs = Math.max(0, now - event.ts)
            if (ageMs < minAgeMs) continue

            const bucket = openLoopBucket(event.eventType)
            if (args.bucket && bucket !== args.bucket) continue

            loops.push({
                sessionId: event.relatedSessionId ?? '',
                name: identity.name,
                project: identity.project,
                flavor: identity.flavor,
                status,
                eventType: event.eventType,
                eventId: event.id,
                action,
                summary: event.summary,
                lastTs: event.ts,
                ageMs,
                ageDays: Math.round((ageMs / 86_400_000) * 10) / 10,
                bucket
            })
        }

        // Waiting-on-You first, then half-finished; each coldest (oldest) first.
        const bucketRank = (b: OverseerOpenLoop['bucket']): number => (b === 'waiting_on_you' ? 0 : 1)
        loops.sort((a, b) => bucketRank(a.bucket) - bucketRank(b.bucket) || b.ageMs - a.ageMs)

        const waitingOnYou = loops.filter((l) => l.bucket === 'waiting_on_you').length
        return {
            openLoops: loops.slice(0, limit),
            counts: {
                total: loops.length,
                waitingOnYou,
                halfFinished: loops.length - waitingOnYou
            }
        }
    }

    // --- Tool 9: query_dispositions (read) ----------------------------------

    /**
     * R3 shared reader — one reader, two modes on the disposition row shape.
     *  - default: list recent disposition rows (thinned to the predicate vocabulary + as-seen title).
     *  - `groupBy` set: cluster mode (`GROUP BY` + `HAVING count>=minCount`) — the discovery watcher shape.
     */
    queryDispositions(args: QueryDispositionsArgs = {}): OverseerDispositionsResult {
        const filter = {
            action: args.action ?? null,
            actionsAllowlist: args.action ? null : [...OVERSEER_DISPOSITION_ACTIONS],
            sourceKind: args.sourceKind ?? null,
            sourceRef: args.sourceRef ?? null,
            eventType: args.eventType ?? null,
            category: args.category ?? null,
            project: args.project ?? null,
            artifactKind: args.artifactKind ?? null,
            repo: args.repo ?? null,
            sinceTs: args.sinceTs ?? null,
            limit: args.limit ?? 50
        }

        if (args.groupBy && args.groupBy.length > 0) {
            // Scope before aggregate — SQL clusterDispositions scans the shared
            // table with no namespace predicate (#360 P1). Page the full matching
            // history (not a LIMIT 200 sample) then limit the resulting clusters
            // (#360 P2).
            const cols = args.groupBy.filter((c): c is DispositionPredicateColumn =>
                (DISPOSITION_PREDICATE_COLUMNS as readonly string[]).includes(c)
            )
            const { limit: _clusterResultLimit, ...scanFilter } = filter
            const scopedRows = this.listAllScopedDispositions(scanFilter)
            const clusters = this.clusterScopedDispositions(
                scopedRows,
                cols,
                args.minCount ?? 1,
                filter.limit ?? 50
            )
            return { mode: 'cluster', clusters, total: clusters.length }
        }

        // Scope before limit — same footgun as cluster mode / query_inbox:
        // SQL LIMIT on the shared table can return only out-of-namespace rows
        // and hide the caller's older dispositions (#360 P2).
        const { limit: listLimit, ...scanFilter } = filter
        const scopedRows = this.listAllScopedDispositions(scanFilter)
        const limited = scopedRows.slice(0, listLimit ?? 50)
        const rows = limited.map(
            (r): OverseerDispositionRow => ({
                id: r.id,
                itemId: r.inboxItemId,
                action: r.action,
                statusAfter: r.statusAfter,
                feedback: r.feedback,
                createdAt: r.createdAt,
                sourceKind: r.sourceKind,
                sourceRef: r.sourceRef,
                eventType: r.eventType,
                category: r.category,
                project: r.project,
                artifactKind: r.artifactKind,
                repo: r.repo,
                title: r.contextSnapshot?.title ?? null
            })
        )
        return { mode: 'list', rows, total: rows.length }
    }

    // --- Tool 10: record_disposition (WRITE — the Stage 1 keystone) ----------

    /**
     * The single mutation the Overseer performs on the substrate: record the operator's explicit
     * decision on one inbox item, freezing the R8 as-seen snapshot, and return a tombstone. Goes
     * through the shared `recordOperatorAction` store method (the same path a Phase 3 standing-order
     * enactment will use). F5 auto-decay does NOT produce dispositions — it is bulk plumbing, kept
     * out of the decisions table so discovery does not eat its own tail (see buildDispositionSnapshot).
     */
    recordDisposition(args: RecordDispositionArgs): OverseerDispositionResult {
        const item = this.inbox.getById(args.itemId)
        if (!item || !this.itemInCallerScope(item)) {
            return {
                ok: false,
                itemId: args.itemId,
                action: args.action,
                statusAfter: 'unknown',
                tombstone: `No inbox item #${args.itemId} — nothing recorded.`
            }
        }
        if (args.action === 'snooze' && args.snoozedUntil == null) {
            return {
                ok: false,
                itemId: args.itemId,
                action: args.action,
                statusAfter: item.status,
                tombstone: `Snooze needs a snoozedUntil timestamp — nothing recorded for #${args.itemId}.`
            }
        }

        const updated = this.inbox.recordOperatorAction(
            args.itemId,
            args.action,
            args.feedback ?? null,
            args.snoozedUntil ?? null
        )
        const statusAfter = updated?.status ?? item.status
        return {
            ok: true,
            itemId: args.itemId,
            action: args.action,
            statusAfter,
            tombstone: this.buildTombstone(args.action, statusAfter, item)
        }
    }

    /**
     * Stage 1.5 write — relay an operator-directed message to one worker session (R5).
     * Resolves sessionId (full or unique prefix) and/or itemId → relatedSessionId, then
     * calls the injected SyncEngine resume+send primitive.
     */
    async pingSession(args: PingSessionArgs): Promise<OverseerPingResult> {
        const resolved = this.resolvePingTarget(args)
        if (!resolved.ok) {
            return {
                ok: false,
                sessionId: resolved.sessionId ?? '',
                sessionName: null,
                project: null,
                resumed: false,
                tombstone: resolved.error,
                error: resolved.error
            }
        }

        if (!this.relayToSession) {
            return {
                ok: false,
                sessionId: resolved.sessionId,
                sessionName: resolved.sessionName,
                project: resolved.project,
                resumed: false,
                tombstone: 'Relay not wired on this hub — nothing sent.',
                error: 'relay_not_configured'
            }
        }

        const result = await this.relayToSession({
            sessionId: resolved.sessionId,
            message: args.message,
            namespace: resolved.namespace
        })

        // After resume+merge the hub may have remapped to a replacement session id.
        const deliveredSessionId = result.sessionId ?? resolved.sessionId
        const label = resolved.sessionName ?? resolved.project ?? deliveredSessionId.slice(0, 8)
        const snippet = args.message.length > 80 ? `${args.message.slice(0, 77)}…` : args.message
        if (!result.ok) {
            return {
                ok: false,
                sessionId: deliveredSessionId,
                sessionName: resolved.sessionName,
                project: resolved.project,
                resumed: result.resumed,
                tombstone: `Failed to relay to ${label}: ${result.error ?? 'unknown error'}`,
                error: result.error
            }
        }

        const tombstone = `Relayed to ${label} (${deliveredSessionId.slice(0, 8)})${result.resumed ? ' [resumed]' : ''}: "${snippet}"`
        try {
            this.recordDispatchedRelay({
                sessionId: deliveredSessionId,
                message: args.message,
                resumed: result.resumed,
                tombstone
            })
        } catch {
            // Delivery already succeeded — audit failure must not flip ok or invite retry.
        }
        return {
            ok: true,
            sessionId: deliveredSessionId,
            sessionName: resolved.sessionName,
            project: resolved.project,
            resumed: result.resumed,
            tombstone
        }
    }

    /**
     * Stage 2 write — spawn a worker with a required remit (superset-by-delegation).
     * Stamps optional evidenceContract into the remit, then calls the injected
     * SyncEngine spawn+deliver primitive.
     */
    async spawnSession(args: SpawnSessionArgs): Promise<OverseerSpawnResult> {
        const directory = args.directory.trim()
        if (!directory) {
            return {
                ok: false,
                sessionId: '',
                sessionName: null,
                flavor: null,
                permissionMode: null,
                tombstone: 'Spawn refused — directory is required.',
                error: 'directory_required'
            }
        }
        const permissionMode = (args.permissionMode ?? '').trim()
        if (!permissionMode) {
            return {
                ok: false,
                sessionId: '',
                sessionName: null,
                flavor: null,
                permissionMode: null,
                tombstone: 'Spawn refused — permissionMode is required (yolo only when named explicitly).',
                error: 'permissionMode_required'
            }
        }
        const remit = stampEvidenceContract(args.message, args.evidenceContract)
        if (!this.spawnWorkerSession) {
            return {
                ok: false,
                sessionId: '',
                sessionName: null,
                flavor: null,
                permissionMode: null,
                tombstone: 'Spawn not wired on this hub — nothing started.',
                error: 'spawn_not_configured'
            }
        }

        const result = await this.spawnWorkerSession({
            directory,
            message: remit,
            name: args.name,
            machine: args.machine,
            agent: args.agent,
            model: args.model,
            permissionMode,
            sessionType: args.sessionType,
            namespace: this.namespace
        })

        if (!result.ok || !result.sessionId) {
            return {
                ok: false,
                sessionId: result.sessionId ?? '',
                sessionName: result.sessionName ?? null,
                flavor: result.flavor ?? null,
                permissionMode: result.permissionMode ?? null,
                tombstone: result.error
                    ? `Failed to spawn in ${directory}: ${result.error}`
                    : `Failed to spawn in ${directory}.`,
                error: result.error ?? 'spawn_failed'
            }
        }

        const label = result.sessionName ?? args.name ?? result.sessionId.slice(0, 8)
        const snippet = remit.length > 80 ? `${remit.slice(0, 77)}…` : remit
        const modeNote = result.permissionMode ? ` mode=${result.permissionMode}` : ''
        const tombstone = `Spawned ${label} (${result.sessionId.slice(0, 8)})${modeNote} in ${directory}: "${snippet}"`
        try {
            this.recordDispatchedRelay({
                sessionId: result.sessionId,
                message: remit,
                resumed: false,
                tombstone
            })
        } catch {
            // Delivery already succeeded — audit failure must not flip ok.
        }
        return {
            ok: true,
            sessionId: result.sessionId,
            sessionName: result.sessionName ?? args.name ?? null,
            flavor: result.flavor ?? null,
            permissionMode: result.permissionMode ?? null,
            tombstone
        }
    }

    private recordDispatchedRelay(args: {
        sessionId: string
        message: string
        resumed: boolean
        tombstone: string
    }): void {
        this.events.insert(buildOverseerDispatchedEventInput({
            sessionId: args.sessionId,
            message: args.message,
            resumed: args.resumed,
            tombstone: args.tombstone,
            ts: this.now()
        }))
    }

    private resolvePingTarget(args: PingSessionArgs): {
        ok: true
        sessionId: string
        sessionName: string | null
        project: string | null
        namespace: string
    } | { ok: false; sessionId?: string; error: string } {
        const rawSessionId = args.sessionId?.trim() || null
        let sessionIdFromItem: string | null = null

        if (args.itemId != null) {
            const item = this.inbox.getById(args.itemId)
            if (!item || !this.itemInCallerScope(item)) {
                return { ok: false, error: `No inbox item #${args.itemId} — nothing relayed.` }
            }
            sessionIdFromItem = item.relatedSessionId?.trim() || null
            if (!sessionIdFromItem) {
                return {
                    ok: false,
                    error: `Inbox item #${args.itemId} has no related session — nothing relayed.`
                }
            }
        }

        if (rawSessionId && sessionIdFromItem) {
            const fromSession = this.matchSessions(rawSessionId)
            const fromItem = this.matchSessions(sessionIdFromItem)
            if (fromSession.length !== 1) {
                return {
                    ok: false,
                    sessionId: rawSessionId,
                    error: fromSession.length > 1
                        ? `Ambiguous session prefix "${rawSessionId}" (${fromSession.length} matches) — nothing relayed.`
                        : `No session matching "${rawSessionId}" — nothing relayed.`
                }
            }
            if (fromItem.length !== 1) {
                return {
                    ok: false,
                    sessionId: sessionIdFromItem,
                    error: `Inbox item #${args.itemId} related session unresolved — nothing relayed.`
                }
            }
            if (fromSession[0]!.id !== fromItem[0]!.id) {
                return {
                    ok: false,
                    sessionId: fromSession[0]!.id,
                    error: `Conflicting relay targets: sessionId resolves to ${fromSession[0]!.id.slice(0, 8)}… but item #${args.itemId} points at ${fromItem[0]!.id.slice(0, 8)}… — nothing relayed.`
                }
            }
            const session = fromSession[0]!
            const identity = deriveIdentity(session)
            return {
                ok: true,
                sessionId: session.id,
                sessionName: identity.name,
                project: identity.project,
                namespace: session.namespace || 'default'
            }
        }

        const sessionId = rawSessionId ?? sessionIdFromItem
        if (!sessionId) {
            return { ok: false, error: 'sessionId or itemId is required — nothing relayed.' }
        }

        // Exact match first, then unique prefix (same as hapi-ping-peer / resolveSession).
        const matches = this.matchSessions(sessionId)
        if (matches.length === 1) {
            const session = matches[0]!
            const identity = deriveIdentity(session)
            return {
                ok: true,
                sessionId: session.id,
                sessionName: identity.name,
                project: identity.project,
                namespace: session.namespace || 'default'
            }
        }
        if (matches.length > 1) {
            return {
                ok: false,
                sessionId,
                error: `Ambiguous session prefix "${sessionId}" (${matches.length} matches) — nothing relayed.`
            }
        }
        return {
            ok: false,
            sessionId,
            error: `No session matching "${sessionId}" — nothing relayed.`
        }
    }

    private buildTombstone(action: string, statusAfter: string, item: StoredInboxItem): string {
        const verb =
            action === 'done'
                ? 'Resolved'
                : action === 'dismiss'
                    ? 'Dismissed'
                    : action === 'snooze'
                        ? 'Snoozed'
                        : action === 'open'
                            ? 'Reopened'
                            : `Recorded ${action} on`
        const session = item.relatedSessionId ? this.getSession(item.relatedSessionId) : undefined
        const project = session ? deriveIdentity(session).project : null
        const where = [item.category, project]
            .filter((s): s is string => typeof s === 'string' && s.length > 0)
            .join(' / ')
        const title = item.title.length > 80 ? `${item.title.slice(0, 77)}…` : item.title
        const tail = where ? ` — ${where}` : ''
        return `${verb} #${item.id} (${statusAfter})${tail}: ${title}`
    }

    // --- convo_turn writeback -----------------------------------------------

    /**
     * Pure ownership check for convo_turn writes (and converse preflight).
     * Session-less → default namespace only; session-linked → unique resolve in
     * this entity's session list (#360 P1).
     */
    canWriteConvoTurn(relatedSessionId?: string | null): boolean {
        return this.eventInCallerScope({ relatedSessionId: relatedSessionId ?? null })
    }

    recordConvoTurn(input: OverseerConvoTurnInput): StoredSystemEvent | null {
        if (!this.canWriteConvoTurn(input.relatedSessionId ?? null)) return null
        const eventInput = buildOverseerConvoTurnEventInput({ ...input, ts: input.ts ?? this.now() })
        return this.events.insert(eventInput)
    }

    /**
     * Fill in overseerText on an existing operator-only convo_turn row (retry /
     * dedup path — avoids inserting a second operator line).
     */
    completeConvoTurn(input: {
        eventId: number
        overseerText: string
        toolCalls?: Array<{ tool: OverseerToolName; argsSummary?: string }>
    }): StoredSystemEvent | null {
        const existing = this.events.getById(input.eventId)
        if (!existing || existing.eventType !== OVERSEER_CONVO_TURN_EVENT_TYPE) return null
        if (!this.eventInCallerScope(existing)) return null
        let operatorText = ''
        try {
            const parsed: unknown = existing.payloadJson ? JSON.parse(existing.payloadJson) : null
            if (isObjectRecord(parsed) && typeof parsed.operatorText === 'string') {
                operatorText = parsed.operatorText
            }
        } catch {
            return null
        }
        const overseerText = input.overseerText.trim()
        const toolCalls = input.toolCalls ?? []
        const payloadJson = JSON.stringify({ operatorText, overseerText, toolCalls })
        const summary = operatorText.length > 0
            ? `Operator: ${operatorText.slice(0, 160)}`
            : 'Overseer conversation turn'
        return this.events.updatePayload(input.eventId, payloadJson, summary)
    }

    // --- internals -----------------------------------------------------------

    /**
     * Fail-closed for cross-namespace: a related session must resolve uniquely
     * inside this entity's injected session list (already namespace-scoped).
     * Session-less rows (convo_turns / orphan inbox) are hub-global today — only
     * the default-namespace Overseer may see them until #107 adds ownership.
     */
    private itemInCallerScope(item: { relatedSessionId: string | null }): boolean {
        const related = item.relatedSessionId?.trim()
        if (!related) return this.namespace === 'default'
        return this.matchSessions(related).length === 1
    }

    private eventInCallerScope(event: { relatedSessionId: string | null }): boolean {
        const related = event.relatedSessionId?.trim()
        if (!related) return this.namespace === 'default'
        return this.matchSessions(related).length === 1
    }

    /**
     * Page every matching disposition through the store keyset, keep only
     * caller-scoped rows. Cluster mode must aggregate full history, not a
     * 200-row newest sample (#360 P2).
     */
    private listAllScopedDispositions(
        filter: QueryDispositionsFilter
    ): StoredInboxOperatorAction[] {
        const pageSize = 200
        const scoped: StoredInboxOperatorAction[] = []
        let beforeCreatedAt: number | null = null
        let beforeId: number | null = null
        for (;;) {
            const page = this.inbox.listDispositions({
                ...filter,
                limit: pageSize,
                beforeCreatedAt,
                beforeId
            })
            if (page.length === 0) break
            for (const row of page) {
                const item = this.inbox.getById(row.inboxItemId)
                if (item != null && this.itemInCallerScope(item)) {
                    scoped.push(row)
                }
            }
            if (page.length < pageSize) break
            const last = page[page.length - 1]!
            beforeCreatedAt = last.createdAt
            beforeId = last.id
        }
        return scoped
    }

    /**
     * In-memory stand-in for inbox.clusterDispositions after caller-scope
     * filtering — keeps keys/counts namespace-local (#360 P1).
     */
    private clusterScopedDispositions(
        rows: StoredInboxOperatorAction[],
        groupBy: DispositionPredicateColumn[],
        minCount: number,
        limit: number
    ): OverseerDispositionCluster[] {
        if (groupBy.length === 0) return []
        const valueFor = (row: StoredInboxOperatorAction, col: DispositionPredicateColumn): string | null => {
            switch (col) {
                case 'action': return row.action
                case 'source_kind': return row.sourceKind
                case 'source_ref': return row.sourceRef
                case 'event_type': return row.eventType
                case 'category': return row.category
                case 'project': return row.project
                case 'artifact_kind': return row.artifactKind
                case 'repo': return row.repo
                default: return null
            }
        }
        const byKey = new Map<string, OverseerDispositionCluster>()
        for (const row of rows) {
            const keys: Partial<Record<DispositionPredicateColumn, string | null>> = {}
            for (const col of groupBy) keys[col] = valueFor(row, col)
            const keyId = groupBy.map((col) => `${col}=${keys[col] ?? '∅'}`).join('|')
            let cluster = byKey.get(keyId)
            if (!cluster) {
                cluster = { keys, count: 0, actions: {}, lastCreatedAt: 0 }
                byKey.set(keyId, cluster)
            }
            cluster.actions[row.action] = (cluster.actions[row.action] ?? 0) + 1
            cluster.count += 1
            cluster.lastCreatedAt = Math.max(cluster.lastCreatedAt, row.createdAt)
        }
        return Array.from(byKey.values())
            .filter((c) => c.count >= Math.max(1, minCount))
            .sort((a, b) => b.count - a.count)
            .slice(0, Math.max(1, Math.min(limit, 200)))
    }

    /**
     * Exact session id, else unique prefix (hapi-ping-peer / loomux / pi pattern).
     * Ambiguous or unknown → undefined. Never silently picks among collisions.
     */
    private resolveSession(sessionId: string): Session | undefined {
        const matches = this.matchSessions(sessionId)
        return matches.length === 1 ? matches[0] : undefined
    }

    /** Exact hit as a singleton, else all prefix matches (may be 0/1/many). */
    private matchSessions(sessionId: string): Session[] {
        const trimmed = sessionId.trim()
        if (!trimmed) return []
        const exact = this.getSession(trimmed)
        if (exact) return [exact]
        return this.getSessions().filter((s) => s.id.startsWith(trimmed))
    }

    private parseEventPayload(payloadJson: string | null): {
        notify_summary?: unknown
        suggested_action?: unknown
        session?: { id?: string; name?: string | null; project?: string | null; flavor?: string | null }
    } | null {
        if (!payloadJson) return null
        try {
            const parsed: unknown = JSON.parse(payloadJson)
            return isObjectRecord(parsed) ? parsed : null
        } catch {
            return null
        }
    }

    /** Identity for an open loop — prefer the event's denormalized session (survives session deletion). */
    private openLoopIdentity(event: StoredSystemEvent): { name: string | null; project: string | null; flavor: string | null } {
        const payload = this.parseEventPayload(event.payloadJson)
        const denorm = payload?.session
        if (denorm && (denorm.name || denorm.project || denorm.flavor)) {
            return {
                name: denorm.name ?? null,
                project: denorm.project ?? null,
                flavor: denorm.flavor ?? null
            }
        }
        const session = event.relatedSessionId ? this.getSession(event.relatedSessionId) : undefined
        if (session) return deriveIdentity(session)
        return { name: null, project: null, flavor: null }
    }

    private computeLastActivityAt(session: Session, latestEvent: StoredSystemEvent | null): number | null {
        const candidates = [session.activeAt, session.updatedAt, latestEvent?.ts]
            .filter((value): value is number => typeof value === 'number' && value > 0)
        return candidates.length > 0 ? Math.max(...candidates) : null
    }

    private deriveReportedState(sessionId: string): OverseerWorkerState | null {
        const workerEvent = this.events.query({ sessionId, sourceKind: 'worker', limit: 1 }).events[0] ?? null
        if (!workerEvent) return null
        return mapEventTypeToWorkerState(workerEvent.eventType)
    }

    private extractMessageText(content: unknown): string | null {
        const record = unwrapRoleWrappedRecordEnvelope(content)
        if (record?.role === 'agent') {
            return extractAssistantPlainText(record.content)
        }
        const direct = extractAssistantPlainText(content)
        if (direct) return direct
        // Operator/user messages: best-effort plain text.
        if (record?.role === 'user' && typeof record.content === 'string') {
            return record.content
        }
        return null
    }

    private classifyRole(content: unknown): 'operator' | 'worker' | 'unknown' {
        const record = unwrapRoleWrappedRecordEnvelope(content)
        if (record?.role === 'agent') return 'worker'
        if (record?.role === 'user') return 'operator'
        return 'unknown'
    }
}

/** Stamp optional evidence instructions into a spawn remit (receipts > claims). */
export function stampEvidenceContract(message: string, evidenceContract?: string): string {
    const contract = evidenceContract?.trim()
    if (!contract) return message
    return [
        '[Overseer evidence contract]',
        contract,
        '',
        '---',
        message
    ].join('\n')
}
