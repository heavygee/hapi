import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as ackBlockedModule from '@/modules/ackBlocked/ackBlocked'
import { HAPI_SESSION_ID_ENV } from '@/agent/hapiSessionEnv'
import * as tokenInit from '@/ui/tokenInit'
import { handleAckBlockedCommand } from './ackBlocked'

const ORIGINAL_SESSION_ID = process.env[HAPI_SESSION_ID_ENV]

describe('handleAckBlockedCommand', () => {
    beforeEach(() => {
        delete process.env[HAPI_SESSION_ID_ENV]
    })

    afterEach(() => {
        vi.restoreAllMocks()
        if (ORIGINAL_SESSION_ID === undefined) {
            delete process.env[HAPI_SESSION_ID_ENV]
        } else {
            process.env[HAPI_SESSION_ID_ENV] = ORIGINAL_SESSION_ID
        }
    })

    it('--help prints usage and does not require a session id', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        await handleAckBlockedCommand(['--help'])
        const help = log.mock.calls.flat().join(' ')
        expect(help).toContain('hapi ack-blocked')
        expect(help).toContain(HAPI_SESSION_ID_ENV)
        expect(help).toMatch(/Mark unblocked/)
    })

    it('rejects a missing reason without calling the hub', async () => {
        const ack = vi.spyOn(ackBlockedModule, 'acknowledgeSessionBlocked')
        process.env[HAPI_SESSION_ID_ENV] = 'sess-1'

        await expect(handleAckBlockedCommand([])).rejects.toMatchObject({
            code: 'bad_args'
        })
        expect(ack).not.toHaveBeenCalled()
    })

    it('rejects extra positional args without calling the hub', async () => {
        const ack = vi.spyOn(ackBlockedModule, 'acknowledgeSessionBlocked')
        process.env[HAPI_SESSION_ID_ENV] = 'sess-1'

        await expect(handleAckBlockedCommand(['reason one', 'reason two'])).rejects.toMatchObject({
            code: 'bad_args'
        })
        expect(ack).not.toHaveBeenCalled()
    })

    it('requires HAPI_SESSION_ID to be set', async () => {
        await expect(handleAckBlockedCommand(['resolved in chat']))
            .rejects.toMatchObject({ code: 'bad_args' })
    })

    it('clears the own session block and prints the cleared status/key', async () => {
        process.env[HAPI_SESSION_ID_ENV] = 'sess-1'
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        const ack = vi.spyOn(ackBlockedModule, 'acknowledgeSessionBlocked').mockResolvedValue({
            sessionId: 'sess-1',
            at: 1_700_000_000_000,
            reason: 'resolved in chat',
            clearedStatus: 'needs_decision',
            observedKey: 'notify:1699999999000'
        })
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})

        await handleAckBlockedCommand(['resolved in chat'])

        expect(ack).toHaveBeenCalledWith({ sessionId: 'sess-1', reason: 'resolved in chat' })
        const printed = log.mock.calls.flat().join(' ')
        expect(printed).toContain('needs_decision')
        expect(printed).toContain('sess-1')
        expect(printed).toContain('notify:1699999999000')
    })
})
