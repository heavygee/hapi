import axios from 'axios'
import { randomUUID } from 'node:crypto'
import { DEFAULT_RPC_TIMEOUT_MS, type SessionStopPreparationLease } from '@hapi/protocol/rpcMethods'
import type { AgentState, ClearOpencodeSessionCallbackRequest, ClearOpencodeSessionResponse, CreateMachineResponse, CreateSessionResponse, RunnerState, Machine, MachineMetadata, Metadata, Session } from '@/api/types'
import { applyHubAgentTitlePolicy } from '@/modules/common/agentTitlePolicy'
import { applyHubSessionSummaryContract } from '@/modules/common/sessionSummaryInstruction'
import { applyVoiceModePreference } from '@/modules/common/voiceModeInstruction'
import { setAutoBridgeTransientModelErrors } from '@/cursor/cursorModelErrorBridgePrefs'
import type { LocalResumeTarget, LocalResumeTargetByAgentResponse, ResumableSession } from '@hapi/protocol'
import {
    AgentStateSchema,
    ClearOpencodeSessionResponseSchema,
    CreateMachineResponseSchema,
    CreateSessionResponseSchema,
    GetSessionResponseSchema,
    LocalHandoffResponseSchema,
    LocalResumeTargetResponseSchema,
    LocalResumeTargetByAgentResponseSchema,
    LocalResumePrepareResponseSchema,
    RunnerStateSchema,
    MachineMetadataSchema,
    MetadataSchema,
    ResumableSessionsResponseSchema,
    CliMessagesResponseSchema
} from '@/api/types'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import {
    LEGACY_MACHINE_REENROLL_MESSAGE,
    rotateMachineIdForLegacyReenroll,
} from '@/ui/auth'
import { apiValidationError, isRunnerProofRequiredError } from '@/utils/errorUtils'
import { ApiMachineClient } from './apiMachine'
import { ApiSessionClient, type ApiSessionClientOptions } from './apiSession'
import { buildHubRequestHeaders } from './hubExtraHeaders'
import { monotonicTimeMs } from '@/utils/time'

function isLegacyMachineReenrollError(error: unknown): boolean {
    if (!axios.isAxiosError(error) || error.response?.status !== 409) {
        return false
    }
    const body = error.response.data
    if (!body || typeof body !== 'object') {
        return false
    }
    const message = (body as { error?: unknown }).error
    if (typeof message !== 'string') {
        return false
    }
    // Legacy tag bind, null runner-proof hash, or proof mismatch all force a
    // new machine id (#1473).
    return message.includes('re-enroll with a new machine id')
        || message === LEGACY_MACHINE_REENROLL_MESSAGE
}

export class ApiClient {
    static async create(): Promise<ApiClient> {
        return new ApiClient(getAuthToken())
    }

    private constructor(private readonly token: string) { }

    private authHeaders(): Record<string, string> {
        return buildHubRequestHeaders({
            Authorization: `Bearer ${this.token}`,
            'Content-Type': 'application/json'
        })
    }

    async prepareOpenCodeSessionStop(sessionId: string, machineId: string, pid: number, processStartMarker: string): Promise<number | undefined> {
        const preparationLease = { id: randomUUID(), expiresAt: monotonicTimeMs() + DEFAULT_RPC_TIMEOUT_MS }
        try {
            const response = await axios.post<{ status: string; preparationLease?: SessionStopPreparationLease }>(
                `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}/prepare-stop`,
                { machineId, pid, processStartMarker, preparationLease }, { headers: this.authHeaders(), timeout: 60_000 }
            )
            if (response.data.status !== 'ready' && response.data.status !== 'not_required') {
                throw new Error('Session shutdown preparation was not confirmed')
            }
            if (response.data.status === 'not_required') return
            if (response.data.preparationLease?.id !== preparationLease.id
                || response.data.preparationLease.expiresAt !== preparationLease.expiresAt
                || monotonicTimeMs() >= preparationLease.expiresAt) {
                throw new Error('Session shutdown preparation lease was not confirmed')
            }
            return preparationLease.expiresAt
        } catch (error) {
            // A removed Hub row has no transcript left to drain. Preserve the
            // runner's existing orphan-process cleanup for that case.
            if (axios.isAxiosError(error) && error.response?.status === 404) return
            throw error
        }
    }

    async getOrCreateSession(opts: {
        id?: string
        /** Bind a hub-preallocated stub (requires id). */
        adopt?: boolean
        tag: string
        metadata: Metadata
        state: AgentState | null
        model?: string
        modelReasoningEffort?: string
        effort?: string
        machine?: {
            id: string
            tag?: string
            metadata: MachineMetadata
            runnerState?: RunnerState
        }
        /** Fired when hub forces legacy machine re-enroll before the create succeeds. */
        onMachineReenrolled?: (machineId: string, machineTag: string) => void
        timeoutMs?: number
        signal?: AbortSignal
    }): Promise<Session & { sessionCapability?: string }> {
        try {
            return await this.postSession(opts)
        } catch (error) {
            // Proof-bound rows reject a tag-only embed. Rotating here would
            // split the terminal session off the live runner (#288 P1).
            if (isRunnerProofRequiredError(error)) {
                throw error
            }
            if (!opts.machine || !isLegacyMachineReenrollError(error)) {
                throw error
            }
            const rotated = await rotateMachineIdForLegacyReenroll(opts.machine.id)
            opts.onMachineReenrolled?.(rotated.machineId, rotated.machineTag)
            const metadata = opts.metadata && typeof opts.metadata === 'object'
                ? { ...opts.metadata, machineId: rotated.machineId }
                : opts.metadata
            return await this.postSession({
                ...opts,
                metadata,
                machine: {
                    ...opts.machine,
                    id: rotated.machineId,
                    tag: rotated.machineTag,
                },
            })
        }
    }

    private async postSession(opts: {
        id?: string
        /** Bind a hub-preallocated stub (requires id). */
        adopt?: boolean
        tag: string
        metadata: Metadata
        state: AgentState | null
        model?: string
        modelReasoningEffort?: string
        effort?: string
        machine?: {
            id: string
            tag?: string
            metadata: MachineMetadata
            runnerState?: RunnerState
        }
        timeoutMs?: number
        signal?: AbortSignal
    }): Promise<Session & { sessionCapability?: string }> {
        const response = await axios.post<CreateSessionResponse>(
            `${configuration.apiUrl}/cli/sessions`,
            {
                id: opts.id,
                ...(opts.adopt === true ? { adopt: true } : {}),
                tag: opts.tag,
                metadata: opts.metadata,
                agentState: opts.state,
                model: opts.model,
                modelReasoningEffort: opts.modelReasoningEffort,
                effort: opts.effort,
                machine: opts.machine
                    ? {
                        id: opts.machine.id,
                        tag: opts.machine.tag,
                        metadata: opts.machine.metadata,
                        runnerState: opts.machine.runnerState ?? null
                    }
                    : undefined
            },
            {
                headers: buildHubRequestHeaders({
                    Authorization: `Bearer ${this.token}`,
                    'Content-Type': 'application/json'
                }),
                timeout: opts.timeoutMs ?? 60_000,
                signal: opts.signal
            }
        )

        const parsed = CreateSessionResponseSchema.safeParse(response.data)
        if (!parsed.success) {
            throw apiValidationError('Invalid /cli/sessions response', response)
        }

        if (typeof parsed.data.sessionSummaryContract === 'boolean') {
            applyHubSessionSummaryContract(parsed.data.sessionSummaryContract)
        }
        if (typeof parsed.data.autoBridgeTransientModelErrors === 'boolean') {
            setAutoBridgeTransientModelErrors(parsed.data.autoBridgeTransientModelErrors)
        }
        if (parsed.data.agentTitlePolicy === 'name_once' || parsed.data.agentTitlePolicy === 'allow_rename') {
            applyHubAgentTitlePolicy(parsed.data.agentTitlePolicy)
        }

        const raw = parsed.data.session

        const metadata = (() => {
            if (raw.metadata == null) return null
            const parsedMetadata = MetadataSchema.safeParse(raw.metadata)
            return parsedMetadata.success ? parsedMetadata.data : null
        })()
        applyVoiceModePreference(metadata?.voiceMode === true)

        const agentState = (() => {
            if (raw.agentState == null) return null
            const parsedAgentState = AgentStateSchema.safeParse(raw.agentState)
            return parsedAgentState.success ? parsedAgentState.data : null
        })()

        return {
            id: raw.id,
            namespace: raw.namespace,
            seq: raw.seq,
            createdAt: raw.createdAt,
            updatedAt: raw.updatedAt,
            active: raw.active,
            activeAt: raw.activeAt,
            metadata,
            metadataVersion: raw.metadataVersion,
            agentState,
            agentStateVersion: raw.agentStateVersion,
            thinking: raw.thinking,
            thinkingAt: raw.thinkingAt,
            todos: raw.todos,
            model: raw.model,
            modelReasoningEffort: raw.modelReasoningEffort,
            effort: raw.effort,
            serviceTier: raw.serviceTier,
            permissionMode: raw.permissionMode,
            collaborationMode: raw.collaborationMode,
            // Hub-minted HMAC capability for attributed peer delivery (#1203).
            ...(typeof parsed.data.sessionCapability === 'string' && parsed.data.sessionCapability
                ? { sessionCapability: parsed.data.sessionCapability }
                : {})
        }
    }

    async getSession(sessionId: string): Promise<Session> {
        const response = await axios.get(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}`,
            {
                headers: this.authHeaders(),
                timeout: 60_000
            }
        )

        const parsed = GetSessionResponseSchema.safeParse(response.data)
        if (!parsed.success) {
            throw apiValidationError('Invalid /cli/sessions/:id response', response)
        }

        if (typeof parsed.data.sessionSummaryContract === 'boolean') {
            applyHubSessionSummaryContract(parsed.data.sessionSummaryContract)
        }
        if (typeof parsed.data.autoBridgeTransientModelErrors === 'boolean') {
            setAutoBridgeTransientModelErrors(parsed.data.autoBridgeTransientModelErrors)
        }
        if (parsed.data.agentTitlePolicy === 'name_once' || parsed.data.agentTitlePolicy === 'allow_rename') {
            applyHubAgentTitlePolicy(parsed.data.agentTitlePolicy)
        }

        const raw = parsed.data.session
        const metadata = (() => {
            if (raw.metadata == null) return null
            const parsedMetadata = MetadataSchema.safeParse(raw.metadata)
            return parsedMetadata.success ? parsedMetadata.data : null
        })()
        applyVoiceModePreference(metadata?.voiceMode === true)
        const agentState = (() => {
            if (raw.agentState == null) return null
            const parsedAgentState = AgentStateSchema.safeParse(raw.agentState)
            return parsedAgentState.success ? parsedAgentState.data : null
        })()

        return {
            id: raw.id,
            namespace: raw.namespace,
            seq: raw.seq,
            createdAt: raw.createdAt,
            updatedAt: raw.updatedAt,
            active: raw.active,
            activeAt: raw.activeAt,
            metadata,
            metadataVersion: raw.metadataVersion,
            agentState,
            agentStateVersion: raw.agentStateVersion,
            thinking: raw.thinking,
            thinkingAt: raw.thinkingAt,
            todos: raw.todos,
            model: raw.model,
            modelReasoningEffort: raw.modelReasoningEffort,
            effort: raw.effort,
            serviceTier: raw.serviceTier,
            permissionMode: raw.permissionMode,
            collaborationMode: raw.collaborationMode
        }
    }

    async getOrCreateMachine(opts: {
        machineId: string
        metadata: MachineMetadata
        runnerState?: RunnerState
        machineTag?: string
        runnerProof?: string
        /**
         * When false, proof/tag 409s surface instead of rotating machine
         * identity. Handoff keeps this false so a bad proof cannot escape
         * into a fresh machine binding (#1473). Cold start leaves it true:
         * rotate is re-enroll, not unbound mint on the old hash.
         */
        allowLegacyReenroll?: boolean
    }): Promise<Machine> {
        try {
            return await this.postMachine(opts)
        } catch (error) {
            // Omitting runnerProof against a bound hash is not a legacy re-enroll.
            // Only the runner process holds the memory-only proof (#288 P1).
            if (isRunnerProofRequiredError(error) && !opts.runnerProof?.trim()) {
                throw error
            }
            if (!isLegacyMachineReenrollError(error) || opts.allowLegacyReenroll === false) {
                throw error
            }
            const fromMachineId = opts.machineId
            const rotated = await rotateMachineIdForLegacyReenroll(opts.machineId)
            const machine = await this.postMachine({
                ...opts,
                machineId: rotated.machineId,
                machineTag: rotated.machineTag,
            })
            // Tagged cold path should rebind in place (no rotate). If we still
            // rotated (untagged legacy / tag conflict), pull sessions onto the
            // new id without the dead machine's proof (#1473 merge gate).
            if (
                opts.runnerProof
                && rotated.machineTag
                && machine.id !== fromMachineId
            ) {
                try {
                    await this.migrateSessionsAfterReenroll({
                        fromMachineId,
                        toMachineId: machine.id,
                        machineTag: rotated.machineTag,
                        runnerProof: opts.runnerProof,
                    })
                } catch (migrateError) {
                    // Coming online on the new id while sessions stay on the
                    // retired id breaks strictMachineId resume. Fail the
                    // register so startup does not report success (#288).
                    const message = migrateError instanceof Error
                        ? migrateError.message
                        : String(migrateError)
                    throw new Error(
                        `Re-enrolled as ${machine.id} but session migrate failed: ${message}`
                    )
                }
            }
            return machine
        }
    }

    /** Lookup only. 404 is null so session bootstrap can skip proof-bound re-registration. */
    async getMachine(machineId: string): Promise<Machine | null> {
        const response = await axios.get(
            `${configuration.apiUrl}/cli/machines/${encodeURIComponent(machineId)}`,
            {
                headers: this.authHeaders(),
                timeout: 15_000,
                validateStatus: (status) => status === 404 || (status >= 200 && status < 300),
            }
        )
        if (response.status === 404) {
            return null
        }
        const parsed = CreateMachineResponseSchema.safeParse(response.data)
        if (!parsed.success) {
            throw apiValidationError('Invalid /cli/machines/:id response', response)
        }
        return parsed.data.machine
    }

    /**
     * Confirm settings.machineTag against the stored row without creating or
     * rebinding it. GET does not expose the tag (#288).
     */
    async confirmMachineTag(machineId: string, machineTag: string): Promise<void> {
        const response = await axios.post(
            `${configuration.apiUrl}/cli/machines/${encodeURIComponent(machineId)}/check-tag`,
            { tag: machineTag },
            {
                headers: this.authHeaders(),
                timeout: 15_000,
                validateStatus: () => true,
            },
        )
        if (response.status >= 200 && response.status < 300) {
            return
        }
        const body = response.data
        const responseErrorText = body && typeof body === 'object' && typeof body.error === 'string'
            ? body.error
            : ''
        const error = new Error(responseErrorText || `Machine tag check failed (HTTP ${response.status})`)
        Object.assign(error, {
            response: { status: response.status, data: body },
        })
        throw error
    }

    private async postMachine(opts: {
        machineId: string
        metadata: MachineMetadata
        runnerState?: RunnerState
        machineTag?: string
        runnerProof?: string
    }): Promise<Machine> {
        const response = await axios.post<CreateMachineResponse>(
            `${configuration.apiUrl}/cli/machines`,
            {
                id: opts.machineId,
                tag: opts.machineTag,
                runnerProof: opts.runnerProof,
                metadata: opts.metadata,
                runnerState: opts.runnerState ?? null
            },
            {
                headers: buildHubRequestHeaders({
                    Authorization: `Bearer ${this.token}`,
                    'Content-Type': 'application/json'
                }),
                timeout: 60_000
            }
        )

        const parsed = CreateMachineResponseSchema.safeParse(response.data)
        if (!parsed.success) {
            throw apiValidationError('Invalid /cli/machines response', response)
        }

        const raw = parsed.data.machine

        const metadata = (() => {
            if (raw.metadata == null) return null
            const parsedMetadata = MachineMetadataSchema.safeParse(raw.metadata)
            return parsedMetadata.success ? parsedMetadata.data : null
        })()

        const runnerState = (() => {
            if (raw.runnerState == null) return null
            const parsedRunnerState = RunnerStateSchema.safeParse(raw.runnerState)
            return parsedRunnerState.success ? parsedRunnerState.data : null
        })()

        return {
            id: raw.id,
            namespace: raw.namespace,
            seq: raw.seq,
            createdAt: raw.createdAt,
            updatedAt: raw.updatedAt,
            active: raw.active,
            activeAt: raw.activeAt,
            metadata,
            metadataVersion: raw.metadataVersion,
            runnerState,
            runnerStateVersion: raw.runnerStateVersion
        }
    }

    async listResumableSessions(machineId?: string): Promise<ResumableSession[]> {
        const qs = machineId ? `?machineId=${encodeURIComponent(machineId)}` : ''
        const response = await axios.get(
            `${configuration.apiUrl}/cli/sessions/resumable${qs}`,
            {
                headers: this.authHeaders(),
                timeout: 60_000
            }
        )
        const parsed = ResumableSessionsResponseSchema.safeParse(response.data)
        if (!parsed.success) {
            throw apiValidationError('Invalid /cli/sessions/resumable response', response)
        }
        return parsed.data.sessions
    }

    async getLocalResumeTarget(sessionId: string): Promise<LocalResumeTarget> {
        const response = await axios.get(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}/resume-target`,
            {
                headers: this.authHeaders(),
                timeout: 60_000
            }
        )
        const parsed = LocalResumeTargetResponseSchema.safeParse(response.data)
        if (!parsed.success) {
            throw apiValidationError('Invalid /cli/sessions/:id/resume-target response', response)
        }
        return parsed.data.target
    }

    /**
     * HAPI session that owns a native Claude session id (current or rotated
     * away), or `target: null` when none does.
     */
    async getLocalResumeTargetByAgentSessionId(
        agentSessionId: string,
        machineId?: string
    ): Promise<LocalResumeTargetByAgentResponse> {
        const params = new URLSearchParams({ flavor: 'claude', agentSessionId })
        if (machineId) params.set('machineId', machineId)
        const response = await axios.get(
            `${configuration.apiUrl}/cli/sessions/resume-target-by-agent?${params.toString()}`,
            {
                headers: this.authHeaders(),
                timeout: 60_000
            }
        )
        const parsed = LocalResumeTargetByAgentResponseSchema.safeParse(response.data)
        if (!parsed.success) {
            throw apiValidationError('Invalid /cli/sessions/resume-target-by-agent response', response)
        }
        return parsed.data
    }

    /**
     * Page of deliverable hub messages for a CLI session (`seq > afterSeq`).
     * Used by Claude cold-resume reconstitution when the local transcript is gone.
     */
    async listCliSessionMessages(
        sessionId: string,
        opts: { afterSeq: number; limit?: number; signal?: AbortSignal }
    ): Promise<Array<{
        id: string
        seq: number
        createdAt: number
        content: unknown
        localId?: string | null
        invokedAt?: number | null
    }>> {
        const response = await axios.get(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}/messages`,
            {
                params: {
                    afterSeq: opts.afterSeq,
                    ...(opts.limit !== undefined ? { limit: opts.limit } : {})
                },
                headers: this.authHeaders(),
                timeout: 60_000,
                signal: opts.signal
            }
        )
        const parsed = CliMessagesResponseSchema.safeParse(response.data)
        if (!parsed.success) {
            throw apiValidationError('Invalid /cli/sessions/:id/messages response', response)
        }
        return parsed.data.messages
    }

    /**
     * Before reopening an inactive session from this terminal: the hub clears a
     * hub-authored archive (which `--existing-session-id` bootstrap refuses).
     */
    async prepareSessionForLocalResume(sessionId: string): Promise<void> {
        const response = await axios.post(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}/prepare-local-resume`,
            {},
            {
                headers: this.authHeaders(),
                timeout: 60_000
            }
        )
        const parsed = LocalResumePrepareResponseSchema.safeParse(response.data)
        if (!parsed.success || !parsed.data.ok) {
            throw apiValidationError('Invalid /cli/sessions/:id/prepare-local-resume response', response)
        }
    }

    async handoffSessionToLocal(sessionId: string): Promise<void> {
        const response = await axios.post(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}/handoff-local`,
            {},
            {
                headers: this.authHeaders(),
                timeout: 60_000
            }
        )
        const parsed = LocalHandoffResponseSchema.safeParse(response.data)
        if (!parsed.success || !parsed.data.ok) {
            throw apiValidationError('Invalid /cli/sessions/:id/handoff-local response', response)
        }
    }

    /** Mint a short-lived cold-restart migrate grant while runnerProof is live (#1473). */
    async issueMachineReenrollGrant(opts: {
        machineId: string
        machineTag: string
        runnerProof: string
    }): Promise<{ grant: string; expiresAt: number }> {
        const response = await axios.post(
            `${configuration.apiUrl}/cli/machines/${encodeURIComponent(opts.machineId)}/reenroll-grant`,
            {
                machineTag: opts.machineTag,
                runnerProof: opts.runnerProof,
            },
            {
                headers: this.authHeaders(),
                timeout: 30_000,
            }
        )
        const grant = typeof response.data?.grant === 'string' ? response.data.grant.trim() : ''
        const expiresAt = typeof response.data?.expiresAt === 'number' ? response.data.expiresAt : 0
        if (!grant || !expiresAt) {
            throw apiValidationError('Invalid /cli/machines/:id/reenroll-grant response', response)
        }
        return { grant, expiresAt }
    }

    /** Confirm grant file was written so hub can drop superseded hashes (#1473). */
    async ackMachineReenrollGrant(opts: {
        machineId: string
        machineTag: string
        runnerProof: string
        grant: string
    }): Promise<void> {
        const response = await axios.post(
            `${configuration.apiUrl}/cli/machines/${encodeURIComponent(opts.machineId)}/reenroll-grant/ack`,
            {
                machineTag: opts.machineTag,
                runnerProof: opts.runnerProof,
                grant: opts.grant,
            },
            {
                headers: this.authHeaders(),
                timeout: 30_000,
            }
        )
        if (!response.data?.ok) {
            throw apiValidationError('Invalid /cli/machines/:id/reenroll-grant/ack response', response)
        }
    }

    /** Runner-authenticated mint for terminal `hapi resume` (#1473). */
    async mintLocalResumeCapability(opts: {
        sessionId: string
        machineTag: string
        runnerProof: string
    }): Promise<string> {
        const response = await axios.post(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(opts.sessionId)}/local-resume-capability`,
            {
                machineTag: opts.machineTag,
                runnerProof: opts.runnerProof,
            },
            {
                headers: this.authHeaders(),
                timeout: 30_000,
            }
        )
        const capability = typeof response.data?.sessionCapability === 'string'
            ? response.data.sessionCapability.trim()
            : ''
        if (!capability) {
            throw apiValidationError('Invalid /cli/sessions/:id/local-resume-capability response', response)
        }
        return capability
    }

    async migrateSessionsAfterReenroll(opts: {
        fromMachineId: string
        toMachineId: string
        machineTag: string
        runnerProof: string
        /** Required when the source row is still tagged and proof-bound. */
        sourceMachineTag?: string
        sourceRunnerProof?: string
    }): Promise<number> {
        const response = await axios.post(
            `${configuration.apiUrl}/cli/machines/${encodeURIComponent(opts.toMachineId)}/migrate-sessions`,
            {
                fromMachineId: opts.fromMachineId,
                machineTag: opts.machineTag,
                runnerProof: opts.runnerProof,
                ...(opts.sourceMachineTag ? { sourceMachineTag: opts.sourceMachineTag } : {}),
                ...(opts.sourceRunnerProof ? { sourceRunnerProof: opts.sourceRunnerProof } : {}),
            },
            {
                headers: this.authHeaders(),
                timeout: 60_000,
            }
        )
        const migrated = typeof response.data?.migrated === 'number' ? response.data.migrated : 0
        return migrated
    }

    async clearOpenCodeSession(sessionId: string): Promise<string> {
        const response = await axios.post<ClearOpencodeSessionResponse>(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}/clear-opencode`,
            {},
            {
                headers: this.authHeaders(),
                timeout: 60_000
            }
        )
        const parsed = ClearOpencodeSessionResponseSchema.safeParse(response.data)
        if (!parsed.success) {
            throw apiValidationError('Invalid /cli/sessions/:id/clear-opencode response', response)
        }
        return parsed.data.sessionId
    }

    async reserveOpenCodeClearSession(sessionId: string): Promise<string> {
        const response = await axios.post<ClearOpencodeSessionResponse>(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}/clear-opencode/reserve`, {},
            { headers: this.authHeaders(), timeout: 60_000 }
        )
        const parsed = ClearOpencodeSessionResponseSchema.safeParse(response.data)
        if (!parsed.success) throw apiValidationError('Invalid clear reservation response', response)
        return parsed.data.sessionId
    }

    async abortOpenCodeClearSession(sessionId: string, replacementSessionId: string): Promise<string> {
        const response = await axios.post<ClearOpencodeSessionResponse>(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}/clear-opencode/abort`,
            { replacementSessionId } satisfies ClearOpencodeSessionCallbackRequest,
            { headers: this.authHeaders(), timeout: 60_000 }
        )
        const parsed = ClearOpencodeSessionResponseSchema.safeParse(response.data)
        if (!parsed.success) throw apiValidationError('Invalid clear abort response', response)
        return parsed.data.sessionId
    }

    async confirmOpenCodeClearCleanup(sessionId: string, replacementSessionId: string): Promise<string> {
        const response = await axios.post<ClearOpencodeSessionResponse>(
            `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(sessionId)}/clear-opencode/confirm-cleanup`,
            { replacementSessionId } satisfies ClearOpencodeSessionCallbackRequest,
            { headers: this.authHeaders(), timeout: 60_000 }
        )
        const parsed = ClearOpencodeSessionResponseSchema.safeParse(response.data)
        if (!parsed.success) throw apiValidationError('Invalid clear cleanup confirmation response', response)
        return parsed.data.sessionId
    }

    sessionSyncClient(
        session: Session,
        options?: ApiSessionClientOptions
    ): ApiSessionClient {
        return new ApiSessionClient(this.token, session, options)
    }

    machineSyncClient(
        machine: Machine,
        options?: { workspaceRoots?: string[]; machineTag?: string; runnerProof?: string }
    ): ApiMachineClient {
        return new ApiMachineClient(
            this.token,
            machine,
            options?.workspaceRoots,
            options?.machineTag,
            options?.runnerProof
        )
    }
}
