import { describe, expect, it, vi } from 'vitest'
import { AckBlockedError, acknowledgeSessionBlocked } from './ackBlocked'

const sessionId = '7d55ed21-8a9f-4309-b4f8-30069df36b4b'
const base = { accessToken: 'tok', apiUrl: 'http://hub.test' }

function createHttpMock(options: {
    lastNotify?: { status: string; at: number; note: string | null } | null
    putResponse?: { status: number; data: unknown }
}) {
    const session = {
        id: sessionId,
        lastNotify: options.lastNotify ?? null
    }
    return {
        post: async (url: string) => {
            if (url.endsWith('/api/auth')) {
                return { status: 200, data: { token: 'jwt' } }
            }
            throw new Error(`unexpected POST ${url}`)
        },
        get: async (url: string) => {
            if (url.endsWith(`/api/sessions/${sessionId}`)) {
                return { status: 200, data: { session } }
            }
            throw new Error(`unexpected GET ${url}`)
        },
        put: async (url: string, body: unknown) => {
            if (url.endsWith(`/api/sessions/${sessionId}/blocked-ack`)) {
                return options.putResponse ?? {
                    status: 200,
                    data: { ok: true, blockedAck: { at: (body as { observedAt: number }).observedAt, reason: (body as { reason: string }).reason } }
                }
            }
            throw new Error(`unexpected PUT ${url}`)
        }
    }
}

describe('acknowledgeSessionBlocked', () => {
    it('rejects an empty reason without calling the hub', async () => {
        const http = createHttpMock({})
        await expect(acknowledgeSessionBlocked({ ...base, sessionId, reason: '   ', http: http as never }))
            .rejects.toMatchObject({ code: 'bad_args' })
    })

    it('refuses when the session has no active self-reported block', async () => {
        const http = createHttpMock({ lastNotify: null })
        const error = await acknowledgeSessionBlocked({ ...base, sessionId, reason: 'done', http: http as never })
            .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(AckBlockedError)
        expect((error as AckBlockedError).code).toBe('not_blocked')
    })

    it('refuses when the current lastNotify is a non-blocking status', async () => {
        const http = createHttpMock({ lastNotify: { status: 'completed', at: 1000, note: null } })
        await expect(acknowledgeSessionBlocked({ ...base, sessionId, reason: 'done', http: http as never }))
            .rejects.toMatchObject({ code: 'not_blocked' })
    })

    it('acknowledges exactly the observed notify blocker (key + at), never a bare watermark', async () => {
        const http = createHttpMock({ lastNotify: { status: 'needs_decision', at: 5_000, note: 'pick a path' } })
        const put = vi.fn(http.put)

        const result = await acknowledgeSessionBlocked({
            ...base,
            sessionId,
            reason: 'operator answered in chat',
            http: { ...http, put } as never
        })

        expect(put).toHaveBeenCalledWith(
            `http://hub.test/api/sessions/${sessionId}/blocked-ack`,
            {
                reason: 'operator answered in chat',
                observedAt: 5_000,
                observedKey: 'notify:5000',
                source: 'agent'
            },
            expect.anything()
        )
        expect(result).toEqual({
            sessionId,
            at: 5_000,
            reason: 'operator answered in chat',
            clearedStatus: 'needs_decision',
            observedKey: 'notify:5000'
        })
    })

    it.each(['blocked', 'stalled', 'awaiting_review', 'failed', 'pending', 'waiting', 'needs_input', 'blocked_on_operator'])(
        'recognises %s as a blocking status worth a key',
        async (status) => {
            const http = createHttpMock({ lastNotify: { status, at: 10, note: null } })
            const result = await acknowledgeSessionBlocked({ ...base, sessionId, reason: 'resolved', http: http as never })
            expect(result.observedKey).toBe('notify:10')
        }
    )

    it('surfaces the hub error on a failed PUT', async () => {
        const http = createHttpMock({
            lastNotify: { status: 'blocked', at: 10, note: null },
            putResponse: { status: 400, data: { error: 'Blocked-ack request is missing a key' } }
        })
        await expect(acknowledgeSessionBlocked({ ...base, sessionId, reason: 'resolved', http: http as never }))
            .rejects.toMatchObject({ code: 'request_failed', message: 'blocked-ack failed: Blocked-ack request is missing a key' })
    })

    it('requires CLI_API_TOKEN when none is resolvable', async () => {
        const http = createHttpMock({})
        await expect(acknowledgeSessionBlocked({ apiUrl: 'http://hub.test', sessionId, reason: 'done', accessToken: '', http: http as never }))
            .rejects.toMatchObject({ code: 'bad_args' })
    })
})
