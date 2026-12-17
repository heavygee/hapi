/**
 * Clear THIS session's own self-reported block via the hub's existing
 * manual-unblock route (tiann/hapi#2888). Before this, `PUT
 * /sessions/:id/blocked-ack` was reachable only from the web "Mark
 * unblocked" dialog — an agent that set its own `AGENT_NOTIFY_SUMMARY`
 * status to something blocking (needs_decision / needs_review / blocked /
 * stalled / failed / ...) had no way to clear it itself once resolved.
 *
 * Same hub JWT flow as ping-peer / session-job (`POST /api/auth` with
 * CLI_API_TOKEN, then the authenticated call). No `sessionIdPrefix` option
 * here, because an agent dismissing a DIFFERENT session's blocker is a
 * different, unreviewed capability this issue never asked for — it only
 * asked for self-clear parity with the web client.
 *
 * "Own-session only" holds structurally for the MCP tool (no `sessionId` in
 * its schema at all) but NOT for the CLI command, which reads its target
 * from `process.env.HAPI_SESSION_ID` (cold review, heavygee/hapi#386) — an
 * agent that shells out with `HAPI_SESSION_ID=<other-id> hapi ack-blocked
 * "…"` targets that other session instead. This is not a new privilege: the
 * same `CLI_API_TOKEN` this process already holds reaches the REST route
 * directly with any session id. But do not read this module's doc as a
 * guarantee the CLI enforces self-targeting — only the MCP surface does.
 *
 * Safety: never weakens the hub's key-matching contract
 * (`BlockedAckMissingKeyError` in `hub/src/sync/sessionCache.ts`). This
 * module always fetches the session's CURRENT `lastNotify` and, when it is
 * a blocking status, acknowledges exactly that blocker's key
 * (`notify:<at>`) — the same identity the web dialog derives before
 * calling this route. It never sends a bare reason-only (watermark) ack.
 */

import axios, { type AxiosInstance } from 'axios'
import { getNotifyBlockReason, notifyBlockerKey, type SessionNotifySignal } from '@hapi/protocol'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'

export type AckBlockedErrorCode =
    | 'bad_args'
    | 'auth_failed'
    | 'not_found'
    | 'not_blocked'
    | 'request_failed'

export class AckBlockedError extends Error {
    readonly code: AckBlockedErrorCode

    constructor(code: AckBlockedErrorCode, message: string) {
        super(message)
        this.name = 'AckBlockedError'
        this.code = code
    }
}

const AUTH_RECOVERY_HINT =
    'On a remote runner, set HAPI_API_URL to the runner hub, and set CLI_API_TOKEN ' +
    'or run `hapi auth login` to save the token.'

function resolveApiUrl(apiUrl?: string): string {
    const raw = (apiUrl ?? configuration.apiUrl).trim().replace(/\/+$/, '')
    if (!raw) {
        throw new AckBlockedError('bad_args', `HAPI API URL is empty. ${AUTH_RECOVERY_HINT}`)
    }
    return raw
}

function resolveAccessToken(accessToken?: string): string {
    let token = ''
    try {
        token = (accessToken ?? getAuthToken()).trim()
    } catch {
        token = (accessToken ?? '').trim()
    }
    if (!token) {
        throw new AckBlockedError(
            'bad_args',
            `CLI_API_TOKEN is required (run \`hapi auth login\`). ${AUTH_RECOVERY_HINT}`
        )
    }
    return token
}

async function exchangeJwt(
    apiUrl: string,
    accessToken: string,
    http: AxiosInstance
): Promise<string> {
    try {
        const response = await http.post(
            `${apiUrl}/api/auth`,
            { accessToken },
            {
                headers: buildHubRequestHeaders({ 'Content-Type': 'application/json' }),
                timeout: 10_000,
                validateStatus: () => true
            }
        )
        const token = typeof response.data?.token === 'string' ? response.data.token : ''
        if (response.status < 200 || response.status >= 300 || !token) {
            const detail = typeof response.data?.error === 'string'
                ? response.data.error
                : `HTTP ${response.status}`
            throw new AckBlockedError(
                'auth_failed',
                `failed to exchange access token for JWT (${detail}). Hub URL: ${apiUrl}. ${AUTH_RECOVERY_HINT}`
            )
        }
        return token
    } catch (error) {
        if (error instanceof AckBlockedError) throw error
        throw new AckBlockedError(
            'auth_failed',
            `failed to exchange access token for JWT (${error instanceof Error ? error.message : String(error)}). Hub URL: ${apiUrl}. ${AUTH_RECOVERY_HINT}`
        )
    }
}

function authHeaders(jwt: string): Record<string, string> {
    return buildHubRequestHeaders({
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json'
    })
}

type SessionSnapshot = {
    id: string
    lastNotify?: SessionNotifySignal | null
    blockedAck?: { at: number; reason: string; keys?: string[] | null } | null
}

async function getSession(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    http: AxiosInstance
): Promise<SessionSnapshot> {
    const response = await http.get(
        `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}`,
        {
            headers: authHeaders(jwt),
            timeout: 10_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300 || !response.data?.session) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        throw new AckBlockedError('not_found', `failed to load session ${sessionId} (${detail})`)
    }
    return response.data.session as SessionSnapshot
}

export type AcknowledgeSessionBlockedOptions = {
    /** The session clearing its OWN block. */
    sessionId: string
    reason: string
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
}

export type AcknowledgeSessionBlockedResult = {
    sessionId: string
    at: number
    reason: string
    /** The self-reported footer status that was cleared, e.g. 'needs_decision'. */
    clearedStatus: string
    /** The blocker identity acknowledged (`notify:<at>`); see module doc. */
    observedKey: string
}

/**
 * Clear the one self-reported block this session is currently carrying
 * (its `lastNotify` footer). Refuses client-side with code `not_blocked`
 * when `lastNotify` is absent or not a blocking status — there is nothing
 * honest to name as `observedKey` in that case, and the web UI never offers
 * its "Mark unblocked" dialog on an unblocked row either, so this mirrors
 * that rather than inventing looser semantics for the agent surface.
 */
export async function acknowledgeSessionBlocked(
    options: AcknowledgeSessionBlockedOptions
): Promise<AcknowledgeSessionBlockedResult> {
    const sessionId = options.sessionId.trim()
    if (!sessionId) {
        throw new AckBlockedError('bad_args', 'session id is required')
    }
    const reason = options.reason.trim()
    if (!reason) {
        throw new AckBlockedError('bad_args', 'reason is required')
    }

    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios

    const jwt = await exchangeJwt(apiUrl, accessToken, http)
    const session = await getSession(apiUrl, jwt, sessionId, http)

    const notify = session.lastNotify ?? null
    const blockReason = notify ? getNotifyBlockReason(notify.status) : null
    if (!notify || blockReason === null) {
        throw new AckBlockedError(
            'not_blocked',
            `session ${sessionId} is not currently self-reporting a block `
            + '(no active AGENT_NOTIFY_SUMMARY blocking status); nothing to acknowledge'
        )
    }

    // Exactly the blocker just observed — never a bare watermark. See module doc.
    const observedKey = notifyBlockerKey(notify.at)

    // Idempotency guard (cold review Minor 10, heavygee/hapi#386): the hub
    // does not clear `lastNotify` on ack, so a second call with an
    // unchanged footer would otherwise pass the `not_blocked` check above
    // and PUT again, emitting a second `operator_unblock` work-graph event
    // for the same blocker. A human clicking a dialog once does not hit
    // this; an agent that retries blindly does.
    if (session.blockedAck?.keys?.includes(observedKey)) {
        return {
            sessionId,
            at: session.blockedAck.at,
            reason: session.blockedAck.reason,
            clearedStatus: notify.status,
            observedKey
        }
    }

    const response = await http.put(
        `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}/blocked-ack`,
        { reason, observedAt: notify.at, observedKey, source: 'agent' },
        {
            headers: authHeaders(jwt),
            timeout: 15_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300 || response.data?.ok !== true) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        throw new AckBlockedError('request_failed', `blocked-ack failed: ${detail}`)
    }

    const ack = response.data.blockedAck
    return {
        sessionId,
        at: typeof ack?.at === 'number' ? ack.at : notify.at,
        reason: typeof ack?.reason === 'string' ? ack.reason : reason,
        clearedStatus: notify.status,
        observedKey
    }
}
