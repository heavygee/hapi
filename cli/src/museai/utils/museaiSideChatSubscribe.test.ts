import { describe, expect, it } from 'vitest'
import {
    parseMuseaiSubscribeRecord,
    shouldRunMuseaiSubscribedPeerTools
} from './museaiSideChatSubscribe'

describe('parseMuseaiSubscribeRecord', () => {
    it('reads a finished assistant message from a chat.subscribe event', () => {
        expect(parseMuseaiSubscribeRecord({
            event: 'message.assistant',
            seq: 15309,
            payload: {
                role: 'assistant',
                status: 'completed',
                display_text: '<muse_tool name="mcp__hapi__list_peers">{"limit":30}</muse_tool>',
                session_id: '26c59d5a-8dec-458d-8525-93d257463b2e'
            }
        })).toEqual({
            seq: 15309,
            role: 'assistant',
            text: '<muse_tool name="mcp__hapi__list_peers">{"limit":30}</muse_tool>',
            final: true,
            sessionId: '26c59d5a-8dec-458d-8525-93d257463b2e'
        })
    })

    it('treats an assistant draft without status as unfinished', () => {
        expect(parseMuseaiSubscribeRecord({
            event_name: 'message.assistant',
            seq: 15307,
            payload: {
                role: 'assistant',
                display_text: 'Hold on while I check the peer list.',
                session_id: '26c59d5a-8dec-458d-8525-93d257463b2e'
            }
        })?.final).toBe(false)
    })

    it('ignores status events that are not chat messages', () => {
        expect(parseMuseaiSubscribeRecord({
            event: 'agent.status',
            seq: 15520,
            payload: { status: 'idle' }
        })).toBeNull()
    })
})

describe('shouldRunMuseaiSubscribedPeerTools', () => {
    const message = {
        seq: 15309,
        role: 'assistant' as const,
        text: '<muse_tool name="mcp__hapi__list_peers">{"limit":30}</muse_tool>',
        final: true,
        sessionId: '26c59d5a-8dec-458d-8525-93d257463b2e'
    }

    it('runs a finished Muse-side tool tag that the prompt loop has not handled', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15300,
            handledSeqs: new Set(),
            handledTexts: new Set(),
            promptInFlight: false,
            boundSideChatId: '26c59d5a-8dec-458d-8525-93d257463b2e'
        })).toBe(true)
    })

    it('does not replay messages that existed before the subscription started', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15309,
            handledSeqs: new Set(),
            handledTexts: new Set(),
            promptInFlight: false,
            boundSideChatId: '26c59d5a-8dec-458d-8525-93d257463b2e'
        })).toBe(false)
    })

    it('does not run a tag the HAPI prompt loop already handled', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15300,
            handledSeqs: new Set(),
            handledTexts: new Set([message.text]),
            promptInFlight: false,
            boundSideChatId: '26c59d5a-8dec-458d-8525-93d257463b2e'
        })).toBe(false)
    })

    it('waits while a HAPI-driven prompt is in flight', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15300,
            handledSeqs: new Set(),
            handledTexts: new Set(),
            promptInFlight: true,
            boundSideChatId: '26c59d5a-8dec-458d-8525-93d257463b2e'
        })).toBe(false)
    })

    it('ignores a message from a different side chat', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15300,
            handledSeqs: new Set(),
            handledTexts: new Set(),
            promptInFlight: false,
            boundSideChatId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
        })).toBe(false)
    })
})
