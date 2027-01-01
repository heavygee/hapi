import { getNativeIdFields, getNativeSessionIdField, type NativeSessionIdField } from '@hapi/protocol'
import type { Database } from 'bun:sqlite'
import { prepareCached } from './statementCache'
import { bumpSessionDeletionEpoch } from './sessionInvalidation'
import { randomUUID } from 'node:crypto'
import { MAX_EXTERNAL_REFS, reconcileExternalRefs, toValidExternalRefs, type ExternalRef } from '@hapi/protocol/schemas'
import { preserveSessionTitle } from './sessionTitleLock'
import { stripIncomingArchivedLifecycle } from '@hapi/protocol'

import type { StoredSession, VersionedUpdateResult } from './types'
import { safeJsonParse } from './json'
import { updateVersionedField } from './versionedUpdates'
import { buildOverseerSessionIdentity, preserveGithubPrStatusCache } from '@hapi/protocol'
import type { Metadata } from '@hapi/protocol/types'
import { detachSessionEvents, tombstoneDeletedSession } from './events'
import { detachSessionInboxItems } from './inboxItems'
import { removeMessageContentSearchForSession } from './messageContentSearch'
import { findStoredClaudeToolUseIds, invalidateClaudeToolUseScans } from './messages'
import { SUPPORTED_LIVE_DISMISSAL_CAP } from '@hapi/protocol'

function runInTransaction<T>(db: Database, operation: () => T): T {
    return db.inTransaction ? operation() : db.transaction(operation)()
}

// Carry-forward fields that the hub preserves across any metadata
// replacement when the incoming write omits them.
//
// The CLI's archive transition (cli/src/agent/runnerLifecycle.ts
// archiveAndClose) spreads `currentMetadata` from the session client's
// local cache; if that cache is `null` (e.g. the row's metadata failed
// Zod parse at bootstrap and got nulled out in cli/src/api/api.ts) or
// stale, the resulting payload is sparse and the unconditional REPLACE
// in updateSessionMetadata wipes whatever it omits. That breaks resume
// even though the on-disk chat data still exists.
//
// Three preservation tiers cover the failure modes:
//
//   - PARSE_IDENTITY_FIELDS: required by MetadataSchema in
//     shared/src/schemas.ts. Without these, hub session cache and CLI
//     getSession reject the row with safeParse → metadata becomes null
//     downstream and resume cannot find a path even when the resume
//     token survived.
//
//   - ROUTING_FIELDS: flavor + machineId. `flavor` is what
//     hub/src/web/routes/sessions.ts and hub/src/sync/syncEngine.ts use
//     to pick which session id field to read; if it's dropped, the
//     `?? 'claude'` fallback misroutes a Cursor/Codex/Gemini session as
//     Claude and the preserved token is ignored. `machineId` is the
//     filter the CLI's resumable listing uses to scope rows to the
//     current host; without it the row drops out of the resume picker.
//
//   - SIMPLE_RESUME_TOKENS: flavor-specific resume identifiers that are
//     write-once-keep semantics. Mirror of pickExistingSessionMetadata
//     in cli/src/agent/sessionFactory.ts.
//
//   - CONTRIBUTION_FIELDS: structured session↔PR/issue links (externalRefs).
//     Sparse resume/bootstrap writes must not wipe a prior primary PR
//     association. tiann/hapi#1160 / PR #1161. A write reaching this generic
//     merge path with its own nonempty externalRefs is virtually always a
//     CLI metadata sync spreading a (possibly stale) local cache snapshot,
//     not a deliberate "replace with exactly this" call — those go through
//     the dedicated external-refs routes/sessionCache methods instead, which
//     never reach this function. So a present-but-incomplete next array is
//     reconciled (unioned by identity, freshest field-level state per
//     identity) rather than treated as the new complete truth, matching the
//     same reasoning `mergeSessionMetadataForSessionMerge` in
//     hub/src/sync/sessionCache.ts applies (hapi#238).
//
//   - ALERT_STATE_FIELDS: durable operator-facing alert state that must
//     survive sparse metadata writes (e.g. archive). Without this,
//     lastModelError (banner / amber dot / ack) vanishes when a write
//     omits it — the user never dismissed the error.
//
//   - externalRefs: issue/PR links written via `hapi link-issue`/the MCP
//     `link_issue` tool (hub/src/sync/sessionCache.ts linkIssue). Those
//     writes go through this same updateSessionMetadata/mergeSessionMetadata
//     path, so a CLI's own routine metadata write — built from a sparse or
//     stale local cache that predates the link — would otherwise silently
//     wipe it, the same failure mode PARSE_IDENTITY_FIELDS exists to guard
//     against (Codex review, hapi#238). Merged, not just carried-forward-if-
//     missing like the tiers above: a sparse `next.externalRefs` can be a
//     present-but-incomplete array rather than strictly `undefined`, so
//     reconcileExternalRefs unions both sides instead of only covering the
//     all-or-nothing case (explicit [] still clears). PR status cache on
//     those refs is then preserved via preserveExternalRefsStatusCache (soup).
//
// `cursorSessionProtocol` is paired with `cursorSessionId`: protocol is
// tied to a specific chat id, so a write that explicitly sets a new
// `cursorSessionId` must drop a stale prior protocol. Handled in
// preserveCursorProtocolPair below.
//
// Explicit-clear sentinel: when `next` sets a carry-forward field to
// `null`, the merge drops the key entirely from the output (the
// resulting blob has neither the prior value nor `null`). This lets
// callers intentionally remove a preserved field — e.g.
// `cli/src/codex/session.ts` `resetCodexThread()` clears the codex
// thread id with `codexSessionId: null` so a `/clear` command actually
// drops the persisted thread. `undefined` (key missing from `next`)
// continues to mean "carry forward".
const PARSE_IDENTITY_FIELDS = ['path', 'host'] as const

const ROUTING_FIELDS = ['flavor', 'machineId'] as const

// grokCommand travels with grokSessionId: reopen must use the same executable.
const SIMPLE_RESUME_TOKENS: ReadonlyArray<NativeSessionIdField | 'grokCommand'> = [...getNativeIdFields(), 'grokCommand']

const ALERT_STATE_FIELDS = ['lastModelError'] as const
// Hub-owned metadata that must survive sparse CLI metadata replacements.
// `null` remains the explicit-clear sentinel handled by carryForwardIfMissing.
const HUB_OWNED_METADATA_FIELDS = [
    'codexArchivedFork',
    'codexResumePending',
    'titleSuggestionAutoAttemptedAt',
    'titleSuggestionTurn',
    'promptTitle',
    'translateInput',
    'forkedFrom',
    'groupLeaderId',
    'conversationBranch'
] as const

const CONTRIBUTION_FIELDS = ['externalRefs'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function carryForwardIfMissing(
    prior: Record<string, unknown>,
    next: Record<string, unknown>,
    merged: Record<string, unknown> | null,
    fields: ReadonlyArray<string>
): Record<string, unknown> | null {
    let result = merged
    for (const field of fields) {
        // Explicit-clear sentinel: `null` in next means "drop this field".
        // Strip it from the merged output so the persisted blob stays
        // schema-clean (MetadataSchema fields are `string().optional()`
        // — string|undefined, not nullable).
        if (next[field] === null) {
            if (result === null) {
                result = { ...next }
            }
            delete result[field]
            continue
        }
        if (next[field] === undefined && prior[field] !== undefined) {
            if (result === null) {
                result = { ...next }
            }
            result[field] = prior[field]
        }
    }
    return result
}

// Named CONTRIBUTION_FIELDS (matching scripts/tooling/verify-
// externalrefs-preserve.mjs's incident-driven check for this exact field +
// name). Omitted-key sparse writes use carryForwardIfMissing; present-but-
// incomplete arrays union via reconcileExternalRefs (Codex review, hapi#238).
// Explicit `[]` clears win (do not resurrect prior refs); a nonempty-but-
// fully-malformed write preserves prior instead of wiping it. The one
// invariant a union must not violate: ExternalRefsSchema allows at most one
// primary github_pr, so if combining would produce two, next's own primary
// wins and prior's is dropped rather than left to fail downstream validation.
function mergeContributionFields(
    prior: Record<string, unknown>,
    next: Record<string, unknown>,
    merged: Record<string, unknown> | null,
    options?: { replaceExternalRefs?: boolean }
): Record<string, unknown> | null {
    merged = carryForwardIfMissing(prior, next, merged, CONTRIBUTION_FIELDS)
    // Omitted key — carryForwardIfMissing above already handled it.
    if (next.externalRefs === undefined) {
        return merged
    }

    // Dedicated mutation callers (mutateSessionExternalRefs: link_issue,
    // link_pr, remove-primary, ...) already read the session's current refs
    // fresh and apply a pure transform inside the metadata-version retry
    // loop — the array they pass here IS the full intended result, not a
    // possibly-sparse snapshot. Routing it through the union-with-prior
    // logic below would silently resurrect whatever it just removed (review
    // finding: removing a primary PR while an issue ref is also attached
    // restored the PR, since the issue-only result looked exactly like a
    // sparse/stale write missing the PR it didn't know about).
    if (options?.replaceExternalRefs) {
        merged = merged ?? { ...next }
        merged.externalRefs = toValidExternalRefs(next.externalRefs)
        return merged
    }

    const priorRefs = toValidExternalRefs(prior.externalRefs)
    // An explicit, genuinely empty `next.externalRefs: []` is a deliberate
    // unlink-to-empty, not a sparse/stale write merely missing some refs it
    // didn't know about yet — checked against the raw input, before
    // sanitization, so it can't be confused with the all-elements-rejected
    // case below.
    const isDeliberateClear = Array.isArray(next.externalRefs) && next.externalRefs.length === 0
    const nextRefs = toValidExternalRefs(next.externalRefs)

    merged = merged ?? { ...next }
    if (isDeliberateClear) {
        merged.externalRefs = []
        return merged
    }
    if (nextRefs.length === 0) {
        // Something nonempty was sent (or next.externalRefs wasn't even an
        // array), but nothing in it survived validation. Treating this the
        // same as a deliberate clear would unlink every valid ref over one
        // malformed element or a wholly garbage payload. Preserve what's
        // already persisted instead.
        merged.externalRefs = priorRefs
        return merged
    }
    let combined = reconcileExternalRefs(priorRefs, nextRefs)
    const primaries = combined.filter(ref => ref.kind === 'github_pr' && ref.role === 'primary')
    if (primaries.length > 1) {
        const nextPrimary = nextRefs.find(ref => ref.kind === 'github_pr' && ref.role === 'primary')
        combined = combined.filter(ref => !(ref.kind === 'github_pr' && ref.role === 'primary') || ref === nextPrimary)
    }
    // Two independently-valid writers can each sit near MAX_EXTERNAL_REFS;
    // their union has no upper bound of its own and ExternalRefsSchema does
    // (review finding). Persisting an over-limit array doesn't just reject
    // the extra refs — it fails MetadataSchema validation on the *next*
    // read, nulling out the whole metadata object (name, path, flavor,
    // resume ids, every ref), not just externalRefs. Falling back to
    // priorRefs — the same "can't trust this union" response the
    // all-malformed branch above already uses — preserves everything
    // already safely persisted.
    if (combined.length > MAX_EXTERNAL_REFS) {
        combined = priorRefs
    }
    merged.externalRefs = combined
    return merged
}

function preserveCursorProtocolPair(
    prior: Record<string, unknown>,
    next: Record<string, unknown>,
    merged: Record<string, unknown> | null
): Record<string, unknown> | null {
    // If next explicitly sets the declared cursor id field, the protocol is
    // tied to the new id. Never carry over the prior protocol; the next
    // write can include its own cursorSessionProtocol if it knows it.
    const cursorIdField = getNativeSessionIdField('cursor')
    if (next[cursorIdField] !== undefined) {
        return merged
    }
    // Otherwise next is silent on the id (and possibly the protocol);
    // carry over the prior protocol so it stays paired with the prior id
    // (which is preserved via SIMPLE_RESUME_TOKENS above).
    if (next.cursorSessionProtocol === undefined && prior.cursorSessionProtocol !== undefined) {
        const result = merged ?? { ...next }
        result.cursorSessionProtocol = prior.cursorSessionProtocol
        return result
    }
    return merged
}

function preserveExternalRefsStatusCache(
    prior: Record<string, unknown>,
    next: Record<string, unknown>,
    merged: Record<string, unknown> | null
): Record<string, unknown> | null {
    if (!Object.prototype.hasOwnProperty.call(next, 'externalRefs')) {
        return merged
    }
    if (!Array.isArray(next.externalRefs) || !Array.isArray(prior.externalRefs)) {
        return merged
    }

    const base = merged ?? { ...next }
    const incoming = (base.externalRefs ?? next.externalRefs) as ExternalRef[]
    base.externalRefs = preserveGithubPrStatusCache(
        prior.externalRefs as ExternalRef[],
        incoming
    )
    return base
}

function preserveForkSummary(
    prior: Record<string, unknown>,
    next: Record<string, unknown>,
    merged: Record<string, unknown> | null
): Record<string, unknown> | null {
    // A fork or branch's provisional title is Hub-generated. CLI bootstrap
    // writes are sparse and historically drop it, leaving the child titled by
    // its path. Explicit `summary: null` or a replacement summary still wins.
    if (next.summary !== undefined) return merged
    const summary = prior.summary
    if (!isPlainObject(summary) || typeof summary.text !== 'string'
        || !(summary.text.startsWith('Fork: ') || summary.text.startsWith('Branch: '))) {
        return merged
    }
    const result = merged ?? { ...next }
    result.summary = summary
    return result
}

/**
 * Hub-owned fields on lastModelError (ack + delivery watermark) must survive
 * stale CLI metadata rewrites of the same eventId. Web ack / NotificationHub
 * write these on the hub copy; the CLI's local snapshot often lacks them.
 * Identity is eventId — wall-clock atTs is display-only.
 */
function preserveModelErrorHubFields(
    prior: Record<string, unknown>,
    next: Record<string, unknown>,
    merged: Record<string, unknown> | null
): Record<string, unknown> | null {
    const oldError = isPlainObject(prior.lastModelError) ? prior.lastModelError : null
    const newError = isPlainObject(next.lastModelError) ? next.lastModelError : null
    if (
        !oldError
        || !newError
        || typeof oldError.eventId !== 'string'
        || oldError.eventId !== newError.eventId
    ) {
        return merged
    }

    const preserved: Record<string, unknown> = { ...newError }
    let changed = false
    if (typeof oldError.acknowledgedAt === 'number' && newError.acknowledgedAt === undefined) {
        preserved.acknowledgedAt = oldError.acknowledgedAt
        changed = true
    }
    if (typeof oldError.notifiedAt === 'number' && newError.notifiedAt === undefined) {
        preserved.notifiedAt = oldError.notifiedAt
        changed = true
    }
    if (typeof oldError.bridgedForEventId === 'string' && newError.bridgedForEventId === undefined) {
        preserved.bridgedForEventId = oldError.bridgedForEventId
        changed = true
    }
    if (oldError.retriedAndFailed === true && newError.retriedAndFailed !== true) {
        preserved.retriedAndFailed = true
        changed = true
    }
    if (oldError.supersededByUserTurn === true && newError.supersededByUserTurn !== true) {
        preserved.supersededByUserTurn = true
        changed = true
    }
    if (oldError.bridgeable === false && newError.bridgeable !== false) {
        preserved.bridgeable = false
        changed = true
    }
    if (typeof oldError.lastUserMessage === 'string' && newError.lastUserMessage === undefined) {
        preserved.lastUserMessage = oldError.lastUserMessage
        changed = true
    }
    if (!changed) {
        return merged
    }

    const result = merged ?? { ...next }
    result.lastModelError = preserved
    return result
}

// Hub-owned metadata that must survive sparse CLI metadata replacements.
// `null` remains the explicit-clear sentinel handled by carryForwardIfMissing.

export function mergeSessionMetadata(prior: unknown, next: unknown, options?: { replaceExternalRefs?: boolean }): unknown {
    if (!isPlainObject(prior) || !isPlainObject(next)) {
        return next
    }
    let merged: Record<string, unknown> | null = null
    merged = carryForwardIfMissing(prior, next, merged, PARSE_IDENTITY_FIELDS)
    merged = carryForwardIfMissing(prior, next, merged, ROUTING_FIELDS)
    merged = carryForwardIfMissing(prior, next, merged, SIMPLE_RESUME_TOKENS)
    merged = mergeContributionFields(prior, next, merged, options)
    merged = carryForwardIfMissing(prior, next, merged, ALERT_STATE_FIELDS)
    merged = carryForwardIfMissing(prior, next, merged, HUB_OWNED_METADATA_FIELDS)
    merged = preserveForkSummary(prior, next, merged)
    // A stale CLI cache may still contain the pre-launch branch state. Once
    // delivery succeeded, sparse/full CLI updates must not regress its outcome.
    if (isPlainObject(prior.conversationBranch) && isPlainObject(next.conversationBranch)
        && prior.conversationBranch.requestFingerprint === next.conversationBranch.requestFingerprint
        && prior.conversationBranch.state === 'started') {
        merged = { ...(merged ?? next), conversationBranch: prior.conversationBranch }
    }
    merged = mergeContributionFields(prior, next, merged, options)
    merged = preserveExternalRefsStatusCache(prior, next, merged)
    merged = preserveCursorProtocolPair(prior, next, merged)
    merged = preserveModelErrorHubFields(prior, next, merged)
    return merged ?? next
}

type DbSessionRow = {
    content_revision: number
    read_revision: number
    read_state_version: number
    manual_unread: number
    id: string
    tag: string | null
    namespace: string
    machine_id: string | null
    created_at: number
    updated_at: number
    last_user_message_at: number | null
    pinned: number
    global_pinned: number
    metadata: string | null
    metadata_version: number
    agent_state: string | null
    agent_state_version: number
    model: string | null
    model_reasoning_effort: string | null
    effort: string | null
    service_tier: string | null
    todos: string | null
    todos_updated_at: number | null
    team_state: string | null
    team_state_updated_at: number | null
    last_notify_status: string | null
    last_notify_at: number | null
    last_notify_note: string | null
    last_notify_message_id: string | null
    blocked_ack_at: number | null
    blocked_ack_reason: string | null
    blocked_ack_key: string | null
    last_notify_cleared_at: number | null
    last_notify_received_at: number | null
    last_notify_cleared_author_at: number | null
    last_notify_updated_at: number | null
    active: number
    active_at: number | null
    seq: number
}

function toStoredSession(row: DbSessionRow): StoredSession {
    return {
        id: row.id,
        tag: row.tag,
        namespace: row.namespace,
        machineId: row.machine_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        // The column, its writer (sessionUserActivity.ts), the StoredSession
        // field and every reader were all present; only this mapper line was
        // missing, so lastUserMessageAt read as undefined everywhere and the
        // session order key silently fell back.
        lastUserMessageAt: row.last_user_message_at ?? undefined,
        contentRevision: row.content_revision,
        readState: { readRevision: row.read_revision, version: row.read_state_version, manualUnread: row.manual_unread === 1 },
        pinned: row.pinned === 1,
        globalPinned: row.global_pinned === 1,
        metadata: safeJsonParse(row.metadata),
        metadataVersion: row.metadata_version,
        agentState: safeJsonParse(row.agent_state),
        agentStateVersion: row.agent_state_version,
        model: row.model,
        modelReasoningEffort: row.model_reasoning_effort,
        effort: row.effort,
        serviceTier: row.service_tier,
        todos: safeJsonParse(row.todos),
        todosUpdatedAt: row.todos_updated_at,
        teamState: safeJsonParse(row.team_state),
        teamStateUpdatedAt: row.team_state_updated_at,
        lastNotifyStatus: row.last_notify_status,
        lastNotifyAt: row.last_notify_at,
        lastNotifyNote: row.last_notify_note,
        lastNotifyMessageId: row.last_notify_message_id ?? null,
        blockedAckAt: row.blocked_ack_at,
        blockedAckReason: row.blocked_ack_reason,
        blockedAckKeys: parseAckKeys(row.blocked_ack_key),
        lastNotifyClearedAt: row.last_notify_cleared_at,
        lastNotifyReceivedAt: row.last_notify_received_at,
        lastNotifyClearedAuthorAt: row.last_notify_cleared_author_at,
        lastNotifyUpdatedAt: row.last_notify_updated_at,
        active: row.active === 1,
        activeAt: row.active_at,
        seq: row.seq
    }
}

export function getOrCreateSession(
    db: Database,
    tag: string,
    metadata: unknown,
    agentState: unknown,
    namespace: string,
    model?: string,
    effort?: string,
    modelReasoningEffort?: string,
    requestedId?: string
): StoredSession {
    const existing = prepareCached(db, 
        'SELECT * FROM sessions WHERE tag = ? AND namespace = ? ORDER BY created_at DESC LIMIT 1'
    ).get(tag, namespace) as DbSessionRow | undefined

    if (existing) {
        if (requestedId && existing.id !== requestedId) {
            throw new SessionIdentityConflictError('Session tag is already bound to a different id')
        }
        return toStoredSession(existing)
    }

    const now = Date.now()
    const id = requestedId ?? randomUUID()

    if (requestedId) {
        const existingById = getSession(db, requestedId)
        if (existingById) {
            if (existingById.namespace === namespace && existingById.tag === tag) {
                return existingById
            }
            throw new SessionIdentityConflictError('Session id is already bound to a different session')
        }
    }

    // A brand-new row has no prior title owner, so a `titleLocked: true` in the
    // bootstrap metadata is forged: nothing granted it. Pass prior=null and the
    // lock is dropped unless a real rename sets it later.
    const metadataJson = JSON.stringify(preserveSessionTitle(null, metadata))
    const compactedAgentState = compactAnsweredRequestInputs(db, id, agentState)
    const agentStateJson = compactedAgentState === null || compactedAgentState === undefined ? null : JSON.stringify(compactedAgentState)

    prepareCached(db, `
        INSERT INTO sessions (
            id, tag, namespace, machine_id, created_at, updated_at,
            metadata, metadata_version,
            agent_state, agent_state_version,
            model,
            model_reasoning_effort,
            effort,
            todos, todos_updated_at,
            active, active_at, seq
        ) VALUES (
            @id, @tag, @namespace, NULL, @created_at, @updated_at,
            @metadata, 1,
            @agent_state, 1,
            @model,
            @model_reasoning_effort,
            @effort,
            NULL, NULL,
            0, @active_at, 0
        )
    `).run({
        id,
        tag,
        namespace,
        created_at: now,
        updated_at: now,
        // Never persist NULL — CLI SessionSchema requires numeric activeAt.
        // Legacy rows may still be NULL; sessionCache coerces on read.
        active_at: now,
        metadata: metadataJson,
        agent_state: agentStateJson,
        model: model ?? null,
        model_reasoning_effort: modelReasoningEffort ?? null,
        effort: effort ?? null
    })

    const row = getSession(db, id)
    if (!row) {
        throw new Error('Failed to create session')
    }
    return row
}

export class SessionIdentityConflictError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'SessionIdentityConflictError'
    }
}

export class SessionNotAdoptableError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'SessionNotAdoptableError'
    }
}

/** Hub-internal stub tag for fresh machine spawn preallocation (#1911). */
export function machineSpawnPreallocTag(sessionId: string): string {
    return `machine-spawn:${sessionId}`
}

export function isMachineSpawnPreallocatedStub(session: Pick<StoredSession, 'id' | 'tag'>): boolean {
    return session.tag === machineSpawnPreallocTag(session.id)
}

function isArchivedSessionMetadata(metadata: unknown): boolean {
    if (!isPlainObject(metadata)) return false
    return metadata.lifecycleState === 'archived'
}

/** Hub-authored archive only — CLI may archive itself on clean exit. */
function isHubArchivedSessionMetadata(metadata: unknown): boolean {
    if (!isPlainObject(metadata)) return false
    return metadata.lifecycleState === 'archived' && metadata.archivedBy === 'hub'
}

/**
 * When a CLI write would clear a hub archive, keep the forensic archive fields
 * on the merged payload so the CAS ack returns success + still-archived
 * (version-mismatch / error would spin forever in client backoff).
 */
function preserveHubArchiveOnMerged(prior: unknown, merged: unknown): unknown {
    if (!isPlainObject(prior) || !isPlainObject(merged)) return prior
    const next: Record<string, unknown> = { ...merged }
    next.lifecycleState = prior.lifecycleState
    next.archivedBy = prior.archivedBy
    if (prior.archiveReason !== undefined) next.archiveReason = prior.archiveReason
    else delete next.archiveReason
    if (prior.lifecycleStateSince !== undefined) next.lifecycleStateSince = prior.lifecycleStateSince
    return next
}

/**
 * Bind a CLI create bootstrap to a hub-preallocated stub row.
 * Overwrites tag + metadata (create-time fields) without minting a new id.
 * Rejects rows that are not machine-spawn stubs — live sessions stay protected.
 * Rejects archived stubs so adopt cannot resurrect and wipe archive metadata.
 */
export function adoptPreallocatedSession(
    db: Database,
    id: string,
    tag: string,
    metadata: unknown,
    agentState: unknown,
    namespace: string,
    model?: string,
    effort?: string,
    modelReasoningEffort?: string
): StoredSession {
    return db.transaction(() => {
        const existing = getSessionByNamespace(db, id, namespace)
        if (!existing) {
            throw new SessionNotAdoptableError('Session not found')
        }

        // Already adopted with this tag — idempotent reload (same as getOrCreate match).
        if (existing.tag === tag) {
            return existing
        }

        if (!isMachineSpawnPreallocatedStub(existing)) {
            throw new SessionNotAdoptableError('Session is not a preallocated stub')
        }

        if (isArchivedSessionMetadata(existing.metadata)) {
            throw new SessionNotAdoptableError('Session is archived')
        }

        // New tag must not already belong to another session in this namespace.
        const tagOwner = prepareCached(db,
            'SELECT id FROM sessions WHERE tag = ? AND namespace = ? LIMIT 1'
        ).get(tag, namespace) as { id: string } | undefined
        if (tagOwner && tagOwner.id !== id) {
            throw new SessionIdentityConflictError('Session tag is already bound to a different id')
        }

        const now = Date.now()
        // #2839: adopt must not let CLI introduce archived over a live stub.
        // Only object metadata is sanitised — null/undefined pass through so
        // mergeSessionMetadata keeps returning null (no {} carry-forward).
        const adoptSanitized = isPlainObject(metadata)
            ? stripIncomingArchivedLifecycle(
                { ...metadata },
                isPlainObject(existing.metadata) ? existing.metadata : {},
            )
            : metadata
        const metadataJson = JSON.stringify(preserveSessionTitle(
            existing.metadata,
            mergeSessionMetadata(existing.metadata, adoptSanitized),
        ))
        const compactedAgentState = compactAnsweredRequestInputs(db, id, agentState)
        const agentStateJson = compactedAgentState === null || compactedAgentState === undefined ? null : JSON.stringify(compactedAgentState)
        const stubTag = machineSpawnPreallocTag(id)

        // CAS on the stub tag — concurrent adopt / metadata release cannot win a race.
        const changed = prepareCached(db, `
            UPDATE sessions SET
                tag = @tag,
                metadata = @metadata,
                metadata_version = metadata_version + 1,
                agent_state = @agent_state,
                agent_state_version = agent_state_version + 1,
                model = @model,
                model_reasoning_effort = @model_reasoning_effort,
                effort = @effort,
                updated_at = @updated_at,
                seq = seq + 1
            WHERE id = @id AND namespace = @namespace AND tag = @stub_tag
        `).run({
            id,
            namespace,
            tag,
            stub_tag: stubTag,
            metadata: metadataJson,
            agent_state: agentStateJson,
            model: model ?? null,
            model_reasoning_effort: modelReasoningEffort ?? null,
            effort: effort ?? null,
            updated_at: now,
        })

        if (changed.changes !== 1) {
            throw new SessionNotAdoptableError('Session is not a preallocated stub')
        }

        const updated = getSessionByNamespace(db, id, namespace)
        if (!updated) {
            throw new Error('Failed to adopt preallocated session')
        }
        return updated
    })()
}

export function updateSessionMetadata(
    db: Database,
    id: string,
    metadata: unknown,
    expectedVersion: number,
    namespace: string,
    options?: {
        touchUpdatedAt?: boolean
        allowUnarchive?: boolean
        replaceExternalRefs?: boolean
        allowTitleUpdate?: boolean
        /** Keep machine-spawn stub tag so adoptPreallocatedSession can still bind. */
        preservePreallocation?: boolean
        titleLocked?: boolean
        inheritTitleLockFrom?: string
    }
): VersionedUpdateResult<unknown | null> {
    const now = Date.now()
    const touchUpdatedAt = options?.touchUpdatedAt !== false
    const allowUnarchive = options?.allowUnarchive === true

    try {
        return db.transaction((): VersionedUpdateResult<unknown | null> => {
            const existing = getSessionByNamespace(db, id, namespace)
            if (!existing) {
                return { result: 'error' }
            }

            const prior = existing.metadata
            // #2072 title lock: only a user title save may change the lock, and a
            // locked title survives agent metadata writes. Enforced against the
            // raw persisted row, not the merged result.
            const sourceTitle = options?.inheritTitleLockFrom
                ? getSessionByNamespace(db, options.inheritTitleLockFrom, namespace)?.metadata : null
            const titleOwner = isPlainObject(prior) && prior.titleLocked === true ? prior
                : isPlainObject(sourceTitle) && sourceTitle.titleLocked === true ? sourceTitle : prior
            let merged = preserveSessionTitle(
                titleOwner,
                mergeSessionMetadata(prior, metadata, { replaceExternalRefs: options?.replaceExternalRefs }),
                options
            )

            // #1911 M1: unauthorized un-archive of hub-archived rows.
            // Return success + merge-preserved archive fields — NOT version-mismatch
            // or error (both spin forever in CLI updateMetadata backoff).
            // Authorized revive uses allowUnarchive (clearSessionArchiveMetadata
            // before spawn). Narrow to archivedBy=hub so CLI self-archive still
            // transitions to running on clean reopen paths.
            if (
                isHubArchivedSessionMetadata(prior)
                && !isArchivedSessionMetadata(merged)
                && !allowUnarchive
            ) {
                merged = preserveHubArchiveOnMerged(prior, merged)
            }

            const result = updateVersionedField({
                db,
                table: 'sessions',
                id,
                namespace,
                field: 'metadata',
                versionField: 'metadata_version',
                expectedVersion,
                value: merged,
                encode: (value) => {
                    const json = JSON.stringify(value)
                    return json === undefined ? null : json
                },
                decode: safeJsonParse,
                setClauses: [
                    'updated_at = CASE WHEN @touch_updated_at = 1 THEN @updated_at ELSE updated_at END',
                    'seq = seq + 1'
                ],
                params: {
                    updated_at: now,
                    touch_updated_at: touchUpdatedAt ? 1 : 0
                }
            })

            // Reopen flavors (--existing-session-id) never call adopt; they only
            // updateMetadata. Release the machine-spawn stub tag here so live
            // sessions are not permanently adoptable (#1911 Overseer Major).
            // Skip when the write was a hub-archive preserve (still archived) —
            // that is refuse-in-place, not live adopt (#1911 M1).
            if (
                result.result === 'success'
                // Hub-authored writes (a rename/title lock, a PR attach) must not
                // release the stub tag — adoptPreallocatedSession still needs it.
                && !options?.allowTitleUpdate
                && !options?.preservePreallocation
                && isMachineSpawnPreallocatedStub(existing)
                && !isHubArchivedSessionMetadata(merged)
            ) {
                const liveTag = randomUUID()
                prepareCached(db, `
                    UPDATE sessions
                    SET tag = @tag,
                        updated_at = CASE WHEN @touch_updated_at = 1 THEN @updated_at ELSE updated_at END,
                        seq = seq + 1
                    WHERE id = @id
                      AND namespace = @namespace
                      AND tag = @stub_tag
                `).run({
                    id,
                    namespace,
                    tag: liveTag,
                    stub_tag: existing.tag,
                    updated_at: now,
                    touch_updated_at: touchUpdatedAt ? 1 : 0,
                })
            }

            return result
        })()
    } catch {
        return { result: 'error' }
    }
}

export function updateSessionAgentState(
    db: Database,
    id: string,
    agentState: unknown,
    expectedVersion: number,
    namespace: string
): VersionedUpdateResult<unknown | null> {
    const now = Date.now()
    const prior = prepareCached(db, 'SELECT agent_state FROM sessions WHERE id = ? AND namespace = ?')
        .get(id, namespace) as { agent_state: string | null } | undefined
    const normalized = compactAnsweredRequestInputs(db, id, agentState ?? null)

    const result = updateVersionedField({
        db,
        table: 'sessions',
        id,
        namespace,
        field: 'agent_state',
        versionField: 'agent_state_version',
        expectedVersion,
        value: normalized,
        encode: (value) => (value === null ? null : JSON.stringify(value)),
        decode: safeJsonParse,
        setClauses: ['updated_at = @updated_at', 'seq = seq + 1'],
        params: { updated_at: now }
    })
    if (result.result === 'version-mismatch') {
        return { ...result, value: compactAnsweredRequestInputs(db, id, result.value) }
    }
    return result
}

function canCompactAnsweredInput(entry: unknown): boolean {
    return isPlainObject(entry) && entry.tool === 'AskUserQuestion' && entry.inputInTranscript === true
}

// Only the producer that matched the request to a transcript tool call may mark it;
// only marked AskUserQuestion inputs whose call message is stored here are cleared.
// Preserve the arguments key as null for schema compatibility.
export function compactAnsweredRequestInputs(db: Database, sessionId: string, agentState: unknown): unknown {
    if (!isPlainObject(agentState) || !isPlainObject(agentState.completedRequests)) return agentState
    const completed = agentState.completedRequests
    const candidateToolCallIds = new Map<string, string>()
    for (const [requestKey, entry] of Object.entries(completed)) {
        if (!isPlainObject(entry) || entry.arguments == null || !canCompactAnsweredInput(entry)) continue
        const toolCallId = typeof entry.toolCallId === 'string' && entry.toolCallId.length > 0
            ? entry.toolCallId
            : requestKey
        candidateToolCallIds.set(requestKey, toolCallId)
    }
    if (candidateToolCallIds.size === 0) return agentState
    const storedToolCallIds = findStoredClaudeToolUseIds(db, sessionId, new Set(candidateToolCallIds.values()))
    if (storedToolCallIds.size === 0) return agentState
    const compacted = Object.fromEntries(Object.entries(completed).map(([requestKey, entry]) => [
        requestKey,
        storedToolCallIds.has(candidateToolCallIds.get(requestKey) ?? '')
            ? { ...(entry as Record<string, unknown>), arguments: null }
            : entry
    ]))
    return { ...agentState, completedRequests: compacted }
}




/**
 * Persist the last `AGENT_NOTIFY_SUMMARY` footer for a session (#1717).
 *
 * Monotonic on `last_notify_at` so a replayed or out-of-order older message
 * cannot resurrect a stale `blocked` over a newer `done`.
 *
 * Deliberately does NOT touch `updated_at`: the message that carried the
 * footer already advanced the session clock, and moving it again here would
 * re-sort the session list and re-trigger the unread watermark for a write
 * that carries no new conversation.
 */
export function setSessionLastNotify(
    db: Database,
    id: string,
    signal: { status: string; at: number; note: string | null; receivedAt?: number | null; messageId?: string | null },
    namespace: string
): boolean {
    try {
        const result = db.prepare(`
            UPDATE sessions
            SET last_notify_status = @status,
                last_notify_at = @at,
                last_notify_note = @note,
                last_notify_message_id = @messageId,
                last_notify_received_at = @receivedAt,
                last_notify_updated_at = MAX(COALESCE(last_notify_updated_at, 0) + 1, @rev),
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              -- Footer vs footer: both were stamped by the same agent runner
              -- inside one transcript, so authorship time IS the authoritative
              -- order between them. Insertion seq is not: it is allocated as
              -- MAX(seq)+1, so a replayed older footer arriving after a newer
              -- one carries a HIGHER seq while being older in fact.
              AND (last_notify_at IS NULL OR last_notify_at <= @at)
              -- Footer arrival vs the operator's delivery: BOTH hub stamps, so
              -- this is a single-clock comparison. The footer's own at cannot
              -- be used here (runner clock), and a position cannot either —
              -- cancelling a queued row frees its seq for reuse, and a merge
              -- renumbers positions into something synthetic.
              AND (@receivedAt IS NULL OR last_notify_cleared_at IS NULL
                   OR last_notify_cleared_at <= @receivedAt)
              -- Callers with no arrival stamp (older paths, and the ack/merge
              -- transfers) keep the original author-time comparison. It is a
              -- cross-domain guess, which is why every live path now supplies
              -- an arrival, but dropping it entirely would let those paths
              -- bypass the boundary altogether.
              AND (@receivedAt IS NOT NULL OR last_notify_cleared_at IS NULL
                   OR last_notify_cleared_at <= @at)
              -- Delayed output from the turn the delivery already answered.
              -- The clear nulls last_notify_at, so a footer authored BEFORE
              -- the reply but arriving after it for the first time otherwise
              -- has nothing to be measured against: its arrival is genuinely
              -- later, and it would walk straight back in. This keeps the
              -- superseded footer's author time, which is the same runner clock
              -- the newcomer carries.
              AND (last_notify_cleared_author_at IS NULL
                   OR @at > last_notify_cleared_author_at)
        `).run({
            id,
            status: signal.status,
            at: signal.at,
            note: signal.note,
            messageId: signal.messageId ?? null,
            receivedAt: signal.receivedAt ?? null,
            namespace, rev: Date.now() })
        return result.changes === 1
    } catch {
        return false
    }
}

/**
 * Record the operator's manual "this is not blocked" acknowledgement (#1717).
 *
 * Monotonic on `blocked_ack_at`: a replayed older ack must not un-dismiss a
 * newer one. Leaves `updated_at` alone for the same reason the notify writes
 * do — dismissing chrome is not conversation and must not re-sort the list.
 */
export function setSessionBlockedAck(
    db: Database,
    id: string,
    ack: { at: number; reason: string; keys?: string[] | null; livePendingKeys?: ReadonlySet<string> },
    namespace: string
): boolean {
    try {
        const result = db.prepare(`
            UPDATE sessions
            SET blocked_ack_at = MAX(COALESCE(blocked_ack_at, 0), @at),
                -- Reason follows the newest acknowledgement; a replayed older
                -- one must not overwrite it. The KEYS still merge below, so
                -- dismissing an older prompt is accepted on its own terms.
                blocked_ack_reason = CASE
                    WHEN blocked_ack_at IS NULL OR @at >= blocked_ack_at THEN @reason
                    ELSE blocked_ack_reason
                END,
                blocked_ack_key = @keys,
                last_notify_updated_at = MAX(COALESCE(last_notify_updated_at, 0) + 1, @at),
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              -- No monotonic guard on @at. With identities the acknowledgement
              -- is a SET, so dismissing an OLDER prompt after a newer one is
              -- legitimate — the guard rejected it and the route turned that
              -- into a 500. Ordering is carried by the keys, not the clock.
        `).run({ id, at: ack.at, reason: ack.reason, keys: serialiseAckKeys(ack.keys, ack.livePendingKeys), namespace })
        return result.changes === 1
    } catch {
        return false
    }
}

/**
 * Drop a dismissal entirely rather than writing an empty key set (#1717
 * cold-review round 36).
 *
 * `serialiseAckKeys([]) === null`, same wire value as "never dismissed" —
 * so stripping a session's LAST live key through `setSessionBlockedAck`
 * leaves `blocked_ack_key` null while `blocked_ack_at` survives untouched
 * (it only ever grows via `MAX`). A row with keys but a surviving
 * timestamp is exactly what `isAcknowledgedBlocker`'s own watermark
 * fallback exists for — rows written before keys existed — so that
 * stale timestamp still silently re-covers a DIFFERENT, genuinely
 * unresolved footer sharing the same `at`. Clearing the timestamp too
 * is what tells the fallback there is nothing here to fall back to.
 */
export function clearSessionBlockedAck(
    db: Database,
    id: string,
    namespace: string,
    at: number = Date.now()
): boolean {
    try {
        const result = db.prepare(`
            UPDATE sessions
            SET blocked_ack_at = NULL,
                blocked_ack_reason = NULL,
                blocked_ack_key = NULL,
                last_notify_updated_at = MAX(COALESCE(last_notify_updated_at, 0) + 1, @at),
                seq = seq + 1
            WHERE id = @id AND namespace = @namespace
        `).run({ id, namespace, at })
        return result.changes === 1
    } catch {
        return false
    }
}

/**
 * Drop the stored notify footer — the agent started a new turn, so its last
 * self-report no longer describes the present. No-op (returns false) when
 * nothing was stored, so callers can guard cheap.
 */
export function clearSessionLastNotify(
    db: Database,
    id: string,
    namespace: string,
    clearedAt: number = Date.now()
): boolean {
    try {
        const result = db.prepare(`
            UPDATE sessions
            SET last_notify_status = NULL,
                last_notify_at = NULL,
                last_notify_note = NULL,
                last_notify_message_id = NULL,
                last_notify_cleared_at = MAX(COALESCE(last_notify_cleared_at, 0), @clearedAt),
                -- Capture the author time of the footer being cleared, in the
                -- same move that nulls it. Delayed output from that turn is
                -- then still rejectable even though nothing is stored any more.
                --
                -- Untouched when there is no footer to capture: a 0 sentinel
                -- here would suppress every footer with a non-positive
                -- timestamp, which is exactly the kind of silent suppression
                -- this feature must not do.
                last_notify_cleared_author_at = CASE
                    WHEN last_notify_at IS NULL THEN last_notify_cleared_author_at
                    WHEN last_notify_cleared_author_at IS NULL THEN last_notify_at
                    ELSE MAX(last_notify_cleared_author_at, last_notify_at)
                END,
                last_notify_updated_at = MAX(COALESCE(last_notify_updated_at, 0) + 1, @clearedAt),
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              -- No last_notify_status IS NOT NULL guard: the clear boundary
              -- has to advance on a qualifying turn start even when no footer
              -- is stored yet, or a footer still in flight at turn start slips
              -- past it later. Still a no-op write when neither would move.
              AND (last_notify_status IS NOT NULL
                   OR last_notify_cleared_at IS NULL
                   OR last_notify_cleared_at < @clearedAt)
        `).run({ id, namespace, clearedAt })
        return result.changes === 1
    } catch {
        return false
    }
}

export function setSessionTodos(
    db: Database,
    id: string,
    todos: unknown,
    todosUpdatedAt: number,
    namespace: string
): boolean {
    try {
        const json = todos === null || todos === undefined ? null : JSON.stringify(todos)
        const result = prepareCached(db, `
            UPDATE sessions
            SET todos = @todos,
                todos_updated_at = @todos_updated_at,
                updated_at = CASE WHEN updated_at > @updated_at THEN updated_at ELSE @updated_at END,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              AND (todos_updated_at IS NULL OR todos_updated_at < @todos_updated_at)
        `).run({
            id,
            todos: json,
            todos_updated_at: todosUpdatedAt,
            updated_at: todosUpdatedAt,
            namespace
        })

        return result.changes === 1
    } catch {
        return false
    }
}

/**
 * Force-replace todos after rewind/fork (ignores the normal
 * `todos_updated_at < candidate` guard so an older remaining TodoWrite can
 * land). The watermark itself MUST still advance: SSE clients gate structured
 * todos patches on `todosUpdatedAt`, and dual EventSources can deliver a
 * buffered pre-rewind patch after the post-rewind Session. Writing the
 * remaining message's older `createdAt` here would let that stale patch win
 * and resurrect deleted todos (PR #897 HAPI Bot 2026-08-03 Major).
 *
 * Ratchet: `null → now`, else `previous + 1`. Always strictly greater than any
 * prior write on this row, so lagged pre-rewind versions are rejected.
 */
export function replaceSessionTodos(
    db: Database,
    id: string,
    todos: unknown,
    namespace: string
): boolean {
    try {
        const json = todos === null || todos === undefined ? null : JSON.stringify(todos)
        const now = Date.now()
        const result = prepareCached(db, `
            UPDATE sessions
            SET todos = @todos,
                todos_updated_at = CASE
                    WHEN todos_updated_at IS NULL THEN @now
                    ELSE todos_updated_at + 1
                END,
                updated_at = CASE WHEN updated_at > @now THEN updated_at ELSE @now END,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
        `).run({
            id,
            todos: json,
            now,
            namespace
        })
        return result.changes === 1
    } catch {
        return false
    }
}

export function setSessionTeamState(
    db: Database,
    id: string,
    teamState: unknown,
    updatedAt: number,
    namespace: string
): boolean {
    try {
        const json = teamState === null || teamState === undefined ? null : JSON.stringify(teamState)
        const result = prepareCached(db, `
            UPDATE sessions
            SET team_state = @team_state,
                team_state_updated_at = @team_state_updated_at,
                updated_at = CASE WHEN updated_at > @updated_at THEN updated_at ELSE @updated_at END,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              AND (team_state_updated_at IS NULL OR team_state_updated_at < @team_state_updated_at)
        `).run({
            id,
            team_state: json,
            team_state_updated_at: updatedAt,
            updated_at: updatedAt,
            namespace
        })

        return result.changes === 1
    } catch {
        return false
    }
}

export function setSessionModel(
    db: Database,
    id: string,
    model: string | null,
    namespace: string,
    options?: { touchUpdatedAt?: boolean }
): boolean {
    const now = Date.now()
    const touchUpdatedAt = options?.touchUpdatedAt === true

    try {
        const result = prepareCached(db, `
            UPDATE sessions
            SET model = @model,
                updated_at = CASE WHEN @touch_updated_at = 1 THEN @updated_at ELSE updated_at END,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              AND model IS NOT @model
        `).run({
            id,
            namespace,
            model,
            updated_at: now,
            touch_updated_at: touchUpdatedAt ? 1 : 0
        })

        return result.changes === 1
    } catch {
        return false
    }
}

export function setSessionModelReasoningEffort(
    db: Database,
    id: string,
    modelReasoningEffort: string | null,
    namespace: string,
    options?: { touchUpdatedAt?: boolean }
): boolean {
    const now = Date.now()
    const touchUpdatedAt = options?.touchUpdatedAt === true

    try {
        const result = prepareCached(db, `
            UPDATE sessions
            SET model_reasoning_effort = @model_reasoning_effort,
                updated_at = CASE WHEN @touch_updated_at = 1 THEN @updated_at ELSE updated_at END,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              AND model_reasoning_effort IS NOT @model_reasoning_effort
        `).run({
            id,
            namespace,
            model_reasoning_effort: modelReasoningEffort,
            updated_at: now,
            touch_updated_at: touchUpdatedAt ? 1 : 0
        })

        return result.changes === 1
    } catch {
        return false
    }
}

export function setSessionServiceTier(
    db: Database,
    id: string,
    serviceTier: string | null,
    namespace: string,
    options?: { touchUpdatedAt?: boolean }
): boolean {
    const now = Date.now()
    const touchUpdatedAt = options?.touchUpdatedAt === true

    try {
        const result = prepareCached(db, `
            UPDATE sessions
            SET service_tier = @service_tier,
                updated_at = CASE WHEN @touch_updated_at = 1 THEN @updated_at ELSE updated_at END,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              AND service_tier IS NOT @service_tier
        `).run({
            id,
            namespace,
            service_tier: serviceTier,
            updated_at: now,
            touch_updated_at: touchUpdatedAt ? 1 : 0
        })

        return result.changes === 1
    } catch {
        return false
    }
}

export function setSessionEffort(
    db: Database,
    id: string,
    effort: string | null,
    namespace: string,
    options?: { touchUpdatedAt?: boolean }
): boolean {
    const now = Date.now()
    const touchUpdatedAt = options?.touchUpdatedAt === true

    try {
        const result = prepareCached(db, `
            UPDATE sessions
            SET effort = @effort,
                updated_at = CASE WHEN @touch_updated_at = 1 THEN @updated_at ELSE updated_at END,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              AND effort IS NOT @effort
        `).run({
            id,
            namespace,
            effort,
            updated_at: now,
            touch_updated_at: touchUpdatedAt ? 1 : 0
        })

        return result.changes === 1
    } catch {
        return false
    }
}

export function setSessionActive(
    db: Database,
    id: string,
    active: boolean,
    activeAt: number,
    namespace: string
): boolean {
    try {
        const result = prepareCached(db, `
            UPDATE sessions
            SET active = @active,
                active_at = CASE
                    WHEN active_at IS NULL OR active_at < @active_at THEN @active_at
                    ELSE active_at
                END,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              AND (active IS NOT @active OR active_at IS NULL OR active_at < @active_at)
        `).run({
            id,
            namespace,
            active: active ? 1 : 0,
            active_at: activeAt
        })

        return result.changes === 1
    } catch {
        return false
    }
}

export type SessionPinMode = 'none' | 'project' | 'global'

export function setSessionPinMode(db: Database, id: string, mode: SessionPinMode, namespace: string): boolean {
    const pinned = mode === 'project' ? 1 : 0
    const globalPinned = mode === 'global' ? 1 : 0
    const result = prepareCached(db, `
        UPDATE sessions
        SET pinned = @pinned,
            global_pinned = @global_pinned
        WHERE id = @id
          AND namespace = @namespace
          AND (pinned != @pinned OR global_pinned != @global_pinned)
    `).run({ id, namespace, pinned, global_pinned: globalPinned })
    return result.changes === 1
}

/** @deprecated Prefer setSessionPinMode — kept for project-pin merge helpers. */
export function setSessionPinned(db: Database, id: string, pinned: boolean, namespace: string): boolean {
    return setSessionPinMode(db, id, pinned ? 'project' : 'none', namespace)
}

export function touchSessionUpdatedAt(
    db: Database,
    id: string,
    updatedAt: number,
    namespace: string
): boolean {
    try {
        const result = prepareCached(db, `
            UPDATE sessions
            SET updated_at = @updated_at,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
              AND updated_at < @updated_at
        `).run({
            id,
            namespace,
            updated_at: updatedAt
        })

        return result.changes === 1
    } catch {
        return false
    }
}

// 中文注释：transcript 导入新建会话时，会话出生时间是 Date.now()（今天），而真实最后活动在历史里。
// touchSessionUpdatedAt 是“只前进不后退”的活跃刷新，保护在线会话不被陈旧事件拉回过去，因此无法把
// 导入会话的 updated_at 调回历史。这里提供一个仅供导入路径使用的无条件 setter，把刚建好的导入会话
// 的 updated_at 设成真实最后活动时间，避免历史会话在列表里被排成“今天刚活跃”。
export function setImportedSessionActivity(
    db: Database,
    id: string,
    updatedAt: number,
    namespace: string
): boolean {
    if (!Number.isFinite(updatedAt)) {
        return false
    }
    try {
        const result = db.prepare(`
            UPDATE sessions
            SET updated_at = @updated_at,
                seq = seq + 1
            WHERE id = @id
              AND namespace = @namespace
        `).run({
            id,
            namespace,
            updated_at: updatedAt
        })

        return result.changes === 1
    } catch {
        return false
    }
}

export function getSession(db: Database, id: string): StoredSession | null {
    const row = prepareCached(db, 'SELECT * FROM sessions WHERE id = ?').get(id) as DbSessionRow | undefined
    return row ? toStoredSession(row) : null
}

export function getSessionByNamespace(db: Database, id: string, namespace: string): StoredSession | null {
    const row = prepareCached(db, 
        'SELECT * FROM sessions WHERE id = ? AND namespace = ?'
    ).get(id, namespace) as DbSessionRow | undefined
    return row ? toStoredSession(row) : null
}

export function getSessions(db: Database): StoredSession[] {
    const rows = prepareCached(db, 'SELECT * FROM sessions ORDER BY updated_at DESC').all() as DbSessionRow[]
    return rows.map(toStoredSession)
}

export function getSessionsByNamespace(db: Database, namespace: string): StoredSession[] {
    const rows = prepareCached(db, 
        'SELECT * FROM sessions WHERE namespace = ? ORDER BY updated_at DESC'
    ).all(namespace) as DbSessionRow[]
    return rows.map(toStoredSession)
}

export function deleteSession(db: Database, id: string, namespace: string): boolean {
    // Refuse while a running attached job exists — CASCADE would erase the live
    // meter for idle (active=false) outliving work. Callers must transfer/clear first.
    // Also drop FTS rows before the session DELETE (#1598).
    return runInTransaction(db, () => {
        const row = getSessionByNamespace(db, id, namespace)
        if (!row) {
            return false
        }

        // Upstream guard: never delete a session that still has a running
        // attached job. Checked BEFORE the tombstone below, so a refused
        // delete does not leave an overseer tombstone for a live session.
        const blocked = prepareCached(db, `
            SELECT 1 FROM session_jobs
            WHERE session_id = ? AND status = 'running'
            LIMIT 1
        `).get(id)
        if (blocked) return false

        const metadata = row.metadata as Metadata | null
        tombstoneDeletedSession(
            db,
            buildOverseerSessionIdentity({
                id: row.id,
                flavor: metadata?.flavor ?? 'claude',
                tag: row.tag,
                metadata
            }),
            Date.now()
        )
        detachSessionEvents(db, id)
        detachSessionInboxItems(db, id)
        removeMessageContentSearchForSession(db, id)
        const result = prepareCached(db,
            'DELETE FROM sessions WHERE id = ? AND namespace = ?'
        ).run(id, namespace)
        if (result.changes > 0) {
            invalidateClaudeToolUseScans(db, id)
            // Per-socket access memos stamp the epoch they were filled under;
            // bumping makes their next event re-resolve instead of serving a
            // grant for a row that no longer exists.
            bumpSessionDeletionEpoch()
        }
        return result.changes > 0
    })
}

/** Delete a group only after validating every member in one transaction. */
export function deleteArchivedSessions(
    db: Database,
    ids: string[],
    namespace: string
): StoredSession[] | null {
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return []

    return db.transaction(() => {
        const placeholders = uniqueIds.map(() => '?').join(', ')
        const rows = db.prepare(
            `SELECT * FROM sessions WHERE namespace = ? AND id IN (${placeholders})`
        ).all(namespace, ...uniqueIds) as DbSessionRow[]
        const allArchived = rows.length === uniqueIds.length && rows.every((row) => {
            const metadata = safeJsonParse(row.metadata)
            return row.active === 0
                && isPlainObject(metadata)
                && metadata.lifecycleState === 'archived'
        })
        if (!allArchived) return null

        // Match deleteSession(): audit tables retain rows but FK refs must
        // clear first — otherwise one linked Overseer/inbox item aborts the
        // whole group with FOREIGN KEY constraint failed (#360 P2).
        for (const row of rows) {
            const metadata = safeJsonParse(row.metadata) as Metadata | null
            tombstoneDeletedSession(
                db,
                buildOverseerSessionIdentity({
                    id: row.id,
                    flavor: metadata?.flavor ?? 'claude',
                    tag: row.tag,
                    metadata
                }),
                Date.now()
            )
            detachSessionEvents(db, row.id)
            detachSessionInboxItems(db, row.id)
            removeMessageContentSearchForSession(db, row.id)
        }

        const deletedRows = db.prepare(
            `DELETE FROM sessions WHERE namespace = ? AND id IN (${placeholders}) RETURNING id`
        ).all(namespace, ...uniqueIds) as Array<{ id: string }>
        if (deletedRows.length !== uniqueIds.length) {
            throw new Error('Failed to delete archived sessions')
        }
        bumpSessionDeletionEpoch()
        return rows.map(toStoredSession)
    })()
}

// ---------------------------------------------------------------------------
// Fork-only definitions carried across the upstream absorb.
// Appended rather than interleaved so the diff against upstream stays
// readable and the next absorb can see exactly what is fork-local.
// ---------------------------------------------------------------------------

/**
 * Replace the notify signal and its clear boundary in ONE write.
 *
 * Rewind needs this: clearing (which stamps the boundary at now) and then
 * restoring the retained footer separately makes the restore fail its own
 * boundary check, so a session whose retained history still ends blocked
 * dropped out of the Blocked section. Bypasses the monotonic guards on
 * purpose — the transcript, not arrival order, is the truth after a truncation.
 */
export function replaceSessionNotifyAfterTruncate(
    db: Database,
    id: string,
    namespace: string,
    signal: { status: string; at: number; note: string | null; receivedAt?: number | null; messageId?: string | null } | null,
    clearedAt: number,
    clearedAuthorAt: number | null = null
): boolean {
    try {
        // Every boundary is assigned ABSOLUTELY here, never via MAX, and
        // scoped to the surviving transcript (#1717). The rewind deleted the
        // history the old values described, so carrying them forward rejected
        // genuine new footers with no way to ever lower them again.
        const result = db.prepare(`
            UPDATE sessions
            SET last_notify_status = @status,
                last_notify_at = @at,
                last_notify_note = @note,
                last_notify_message_id = @messageId,
                last_notify_received_at = @receivedAt,
                last_notify_cleared_at = @clearedAt,
                -- Re-derived from the RETAINED history, not dropped. Nulling
                -- it threw away the one thing that rejects a late footer from
                -- a turn the retained reply already answered: after the
                -- rewind such a footer arrives fresh, so arrival cannot catch
                -- it and only its author time can. Carrying the OLD value
                -- would be wrong too — it describes deleted history — which is
                -- why this is the value the reconciliation just computed.
                last_notify_cleared_author_at = @clearedAuthorAt,
                last_notify_updated_at = MAX(COALESCE(last_notify_updated_at, 0) + 1, @rev),
                seq = seq + 1
            WHERE id = @id AND namespace = @namespace
        `).run({
            id,
            namespace,
            status: signal?.status ?? null,
            at: signal?.at ?? null,
            note: signal?.note ?? null,
            messageId: signal?.messageId ?? null,
            receivedAt: signal?.receivedAt ?? null,
            clearedAuthorAt,
            // The derived delivery boundary, already a hub stamp. No clamping
            // against the retained footer is needed any more: the boundary is
            // compared against a footer's hub ARRIVAL, and the retained footer
            // is written here rather than re-validated through that guard.
            clearedAt,
            rev: Date.now()
        })
        return result.changes === 1
    } catch {
        return false
    }
}

/** Dismissed-blocker identities are stored as a JSON array in one column. */
export function parseAckKeys(raw: string | null | undefined): string[] | null {
    // `undefined` reaches here when the column is absent on a database that
    // claims a version it never migrated to. Treat it like "no dismissals"
    // rather than letting `raw.length` throw on every session load.
    if (raw === null || raw === undefined) return null
    try {
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed)) return null
        return parsed.filter((item): item is string => typeof item === 'string')
    } catch {
        // Pre-set rows stored a single bare key; keep honouring them.
        return raw.length > 0 ? [raw] : null
    }
}

/**
 * Exported so tests can exercise the retention boundary without a magic
 * number. Pinned to `SUPPORTED_LIVE_DISMISSAL_CAP` (#1717 cold-review rounds
 * 22-24) — `SessionBlockedAckSchema.keys` is bounded by the SAME constant,
 * so retention and the wire schema can never disagree about how many keys
 * are allowed through, which is the actual invariant; the constant itself is
 * a generous practical ceiling, not derived from any true limit (there is
 * none — `AgentState.requests` has no enforced cap).
 */
export const ACK_KEYS_RETENTION_LIMIT = SUPPORTED_LIVE_DISMISSAL_CAP

function serialiseAckKeys(keys: string[] | null | undefined, livePendingKeys?: ReadonlySet<string>): string | null {
    if (!keys || keys.length === 0) return null
    if (keys.length <= ACK_KEYS_RETENTION_LIMIT) return JSON.stringify(keys)
    // Bounded so a long-lived session cannot grow this without limit. Plain
    // "keep the newest N" evicted an OLD dismissal whose request was still
    // pending once the limit's worth of later ones piled up, and the web
    // re-flagged it as blocked (cold-review round 21) — the key was gone, not
    // the request. A still-live key (the caller's current footer or an open
    // request) is preserved regardless of position; only resolved/superseded
    // keys are evicted, oldest first, to make room.
    if (!livePendingKeys || livePendingKeys.size === 0) {
        return JSON.stringify(keys.slice(-ACK_KEYS_RETENTION_LIMIT))
    }
    const live: string[] = []
    const resolved: string[] = []
    for (const key of keys) {
        (livePendingKeys.has(key) ? live : resolved).push(key)
    }
    const resolvedBudget = ACK_KEYS_RETENTION_LIMIT - live.length
    const keptResolved = resolvedBudget > 0 ? resolved.slice(-resolvedBudget) : []
    // Resolved keys alone cannot always make room: `AgentState.requests` has
    // no enforced count, so `live` itself can exceed the bound (#1717
    // cold-review round 25) — picking ever-larger numbers for
    // `ACK_KEYS_RETENTION_LIMIT` (64 → 201 → 2000) just moved the N+1 failure
    // rather than removing it, because no number derived from an unbounded
    // source was ever going to hold. Oldest-first eviction among LIVE keys
    // only starts once every resolved key is ALREADY gone — a dismissal
    // whose request is still open can still be evicted here, but only when
    // there is truly nothing else left to make room with. That is a
    // documented, bounded trade (this hub tracks at most
    // `ACK_KEYS_RETENTION_LIMIT` live dismissals at once) rather than an
    // unbounded wire payload the schema keeps rejecting at whatever the
    // current guess happens to be.
    const keptLive = resolvedBudget >= 0 ? live : live.slice(-ACK_KEYS_RETENTION_LIMIT)
    const kept = new Set([...keptResolved, ...keptLive])
    // Original relative order, not live-then-resolved — nothing downstream
    // should have to know this function reordered anything.
    return JSON.stringify(keys.filter((key) => kept.has(key)))
}
