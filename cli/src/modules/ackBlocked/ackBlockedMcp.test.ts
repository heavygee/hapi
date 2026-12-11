import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    ACK_BLOCKED_TOOL_DESCRIPTION,
    handleAckBlockedTool
} from './ackBlockedMcp'
import { AckBlockedError } from './ackBlocked'

const ORIGINAL_SESSION_ID = process.env.HAPI_SESSION_ID

vi.mock('./ackBlocked', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./ackBlocked')>()
    return {
        ...actual,
        acknowledgeSessionBlocked: vi.fn(async () => ({
            sessionId: 'sid-1',
            at: 1_700_000_000_000,
            reason: 'resolved without a reply',
            clearedStatus: 'needs_decision',
            observedKey: 'notify:1699999999000'
        }))
    }
})

describe('ackBlockedMcp', () => {
    // These two tests exercise the "no own session id" path, which falls
    // back to process.env.HAPI_SESSION_ID (same convention as session_job) —
    // clear it so a test runner that is itself a HAPI session cannot leak a
    // real id in and defeat the assertion.
    beforeEach(() => {
        delete process.env.HAPI_SESSION_ID
        vi.clearAllMocks()
    })
    afterEach(() => {
        if (ORIGINAL_SESSION_ID === undefined) {
            delete process.env.HAPI_SESSION_ID
        } else {
            process.env.HAPI_SESSION_ID = ORIGINAL_SESSION_ID
        }
    })

    it('description names the footer statuses and the own-session / reason-required contract', () => {
        expect(ACK_BLOCKED_TOOL_DESCRIPTION).toMatch(/AGENT_NOTIFY_SUMMARY/i)
        expect(ACK_BLOCKED_TOOL_DESCRIPTION).toMatch(/Own-session only/i)
        expect(ACK_BLOCKED_TOOL_DESCRIPTION).toMatch(/Requires a reason/i)
        expect(ACK_BLOCKED_TOOL_DESCRIPTION).toMatch(/Refuses if this session is not currently self-reporting a block/i)
    })

    it('refuses with no own session id and never calls the hub', async () => {
        const { acknowledgeSessionBlocked } = await import('./ackBlocked')
        const result = await handleAckBlockedTool({ reason: 'resolved' }, '')
        expect(result.isError).toBe(true)
        expect(result.text).toMatch(/own session id required/)
        expect(acknowledgeSessionBlocked).not.toHaveBeenCalled()
    })

    it('refuses an empty/whitespace reason and never calls the hub', async () => {
        const { acknowledgeSessionBlocked } = await import('./ackBlocked')
        const result = await handleAckBlockedTool({ reason: '   ' }, 'sid-1')
        expect(result.isError).toBe(true)
        expect(result.text).toBe('reason is required')
        expect(acknowledgeSessionBlocked).not.toHaveBeenCalled()
    })

    it('clears the own session block and reports the cleared status/key', async () => {
        const { acknowledgeSessionBlocked } = await import('./ackBlocked')
        const result = await handleAckBlockedTool({ reason: 'resolved without a reply' }, 'sid-1')
        expect(result.isError).toBe(false)
        expect(result.text).toContain('needs_decision')
        expect(result.text).toContain('sid-1')
        expect(result.text).toContain('notify:1699999999000')
        expect(acknowledgeSessionBlocked).toHaveBeenCalledWith({
            sessionId: 'sid-1',
            reason: 'resolved without a reply'
        })
    })

    it('surfaces AckBlockedError messages (e.g. not_blocked) instead of a generic failure', async () => {
        const { acknowledgeSessionBlocked } = await import('./ackBlocked')
        vi.mocked(acknowledgeSessionBlocked).mockRejectedValueOnce(
            new AckBlockedError('not_blocked', 'session sid-1 is not currently self-reporting a block')
        )
        const result = await handleAckBlockedTool({ reason: 'resolved' }, 'sid-1')
        expect(result.isError).toBe(true)
        expect(result.text).toBe('ack_blocked failed: session sid-1 is not currently self-reporting a block')
    })
})
