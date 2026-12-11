/**
 * MCP surface for clearing THIS session's own self-reported block
 * (tiann/hapi#2888). Same discovery class as session_job / session_waiting:
 * own-session only, reuses the hub's existing `PUT /sessions/:id/blocked-ack`
 * route rather than inventing a new one.
 */

import { z } from 'zod'
import { AckBlockedError, acknowledgeSessionBlocked } from './ackBlocked'

export const ACK_BLOCKED_TOOL_NAME = 'ack_blocked'

/**
 * Self-contained tool description — agents select by matching intent to
 * this text.
 */
export const ACK_BLOCKED_TOOL_DESCRIPTION = [
    "Clear THIS HAPI session's own self-reported block",
    '(the AGENT_NOTIFY_SUMMARY status you last sent — blocked, stalled,',
    'needs_decision, needs_review, awaiting_review, failed, error, pending,',
    'waiting, needs_input, or blocked_on_operator).',
    'Own-session only. Requires a reason: dismissing silently is exactly',
    'what this tool must not do.',
    'Refuses if this session is not currently self-reporting a block.',
    'Call this once you have actually resolved whatever made you report that',
    'status (answered yourself, operator replied in chat, no longer applies) —',
    'it only clears the "needs a human" chrome the session list shows, it',
    'does not undo or re-run anything.'
].join(' ')

export const ackBlockedInputSchema: z.ZodTypeAny = z.object({
    reason: z.string().trim().min(1).max(500).describe(
        'Why the block is cleared, e.g. "operator answered in chat" or "resolved without a reply".'
    )
})

export type AckBlockedToolArgs = {
    reason: string
}

export async function handleAckBlockedTool(
    args: AckBlockedToolArgs,
    defaultSessionId: string
): Promise<{ text: string; isError: boolean }> {
    // Own-session only — sessionId is not in the schema so auto-approve
    // cannot become a silent cross-session unblock (same guard as session_job).
    const sessionId = (defaultSessionId || process.env.HAPI_SESSION_ID || '').trim()
    if (!sessionId) {
        return {
            text: 'own session id required (set HAPI_SESSION_ID / call from a HAPI-wrapped session)',
            isError: true
        }
    }

    const reason = (args.reason ?? '').trim()
    if (!reason) {
        return { text: 'reason is required', isError: true }
    }

    try {
        const result = await acknowledgeSessionBlocked({ sessionId, reason })
        return {
            text: `Cleared ${result.clearedStatus} block on ${result.sessionId} `
                + `(key=${result.observedKey}): ${result.reason}`,
            isError: false
        }
    } catch (error) {
        const message = error instanceof AckBlockedError
            ? error.message
            : error instanceof Error
                ? error.message
                : String(error)
        return { text: `ack_blocked failed: ${message}`, isError: true }
    }
}
