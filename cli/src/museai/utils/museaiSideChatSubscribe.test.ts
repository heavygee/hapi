import { describe, expect, it } from 'vitest'
import {
    createMuseaiSubscribeAssembler,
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

    it('assembles a finished assistant reply from live delta events', () => {
        const assembler = createMuseaiSubscribeAssembler()
        const sessionId = 'cf533206-fdd8-40aa-b9cc-94bbaf68a3d0'
        const messageId = 'assistant-msg-01a265b1-b713-78a0-be7f-ad00dd8d242c'
        expect(assembler.push({
            event: 'delta.message_start',
            seq: 24221,
            payload: { message_id: messageId, message_seq: 15943, session_id: sessionId }
        })).toBeNull()
        expect(assembler.push({
            event: 'delta.text_append',
            seq: 24222,
            payload: {
                message_id: messageId,
                message_seq: 15943,
                session_id: sessionId,
                text: '<muse_tool name="mcp__hapi__list_peers">'
            }
        })).toBeNull()
        expect(assembler.push({
            event: 'delta.text_append',
            seq: 24223,
            payload: {
                message_id: messageId,
                message_seq: 15943,
                session_id: sessionId,
                text: '{"limit":5}</muse_tool>'
            }
        })).toBeNull()
        expect(assembler.push({
            event: 'delta.message_done',
            seq: 24224,
            payload: {
                message_id: messageId,
                message_seq: 15943,
                session_id: sessionId,
                status: 'completed'
            }
        })).toEqual({
            seq: 15943,
            role: 'assistant',
            text: '<muse_tool name="mcp__hapi__list_peers">{"limit":5}</muse_tool>',
            final: true,
            sessionId
        })
    })

    it('keeps a finished tool tag intact when the same delta events arrive twice', () => {
        const assembler = createMuseaiSubscribeAssembler()
        const sessionId = '3e137545-37f2-4339-9c18-3d5fe85b2331'
        const messageId = 'assistant-msg-01a265d1-2282-7bda-a50d-7d963d18bede'
        const start = {
            event: 'delta.message_start',
            seq: 24230,
            payload: { message_id: messageId, message_seq: 15997, session_id: sessionId }
        }
        const first = {
            event: 'delta.text_append',
            seq: 24231,
            payload: {
                message_id: messageId,
                message_seq: 15997,
                session_id: sessionId,
                text: '<muse_tool name="mcp__hapi__list_peers">{"limit'
            }
        }
        const second = {
            event: 'delta.text_append',
            seq: 24232,
            payload: {
                message_id: messageId,
                message_seq: 15997,
                session_id: sessionId,
                text: '":5}</muse_tool>'
            }
        }
        const done = {
            event: 'delta.message_done',
            seq: 24233,
            payload: {
                message_id: messageId,
                message_seq: 15997,
                session_id: sessionId,
                status: 'completed'
            }
        }
        expect(assembler.push(start)).toBeNull()
        expect(assembler.push(start)).toBeNull()
        expect(assembler.push(first)).toBeNull()
        expect(assembler.push(first)).toBeNull()
        expect(assembler.push(second)).toBeNull()
        expect(assembler.push(second)).toBeNull()
        expect(assembler.push(done)).toEqual({
            seq: 15997,
            role: 'assistant',
            text: '<muse_tool name="mcp__hapi__list_peers">{"limit":5}</muse_tool>',
            final: true,
            sessionId
        })
        expect(assembler.push(done)).toBeNull()
    })

    it('still copies a live user message while assembling assistant deltas', () => {
        const assembler = createMuseaiSubscribeAssembler()
        expect(assembler.push({
            event: 'message.user',
            seq: 15942,
            payload: {
                display_text: 'Reply with the single word ready.',
                session_id: 'cf533206-fdd8-40aa-b9cc-94bbaf68a3d0'
            }
        })).toEqual({
            seq: 15942,
            role: 'user',
            text: 'Reply with the single word ready.',
            final: true,
            sessionId: 'cf533206-fdd8-40aa-b9cc-94bbaf68a3d0'
        })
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
            boundSideChatId: '26c59d5a-8dec-458d-8525-93d257463b2e',
            operatingMode: 'cloud_muse'
        })).toBe(true)
    })

    it('does not replay adapter MCP tags after the session is in local_coding', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15300,
            handledSeqs: new Set(),
            handledTexts: new Set(),
            promptInFlight: false,
            boundSideChatId: '26c59d5a-8dec-458d-8525-93d257463b2e',
            operatingMode: 'local_coding'
        })).toBe(false)
    })

    it('does not replay messages that existed before the subscription started', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15309,
            handledSeqs: new Set(),
            handledTexts: new Set(),
            promptInFlight: false,
            boundSideChatId: '26c59d5a-8dec-458d-8525-93d257463b2e',
            operatingMode: 'cloud_muse'
        })).toBe(false)
    })

    it('does not run a tag the HAPI prompt loop already handled', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15300,
            handledSeqs: new Set(),
            handledTexts: new Set([message.text]),
            promptInFlight: false,
            boundSideChatId: '26c59d5a-8dec-458d-8525-93d257463b2e',
            operatingMode: 'cloud_muse'
        })).toBe(false)
    })

    it('waits while a HAPI-driven prompt is in flight', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15300,
            handledSeqs: new Set(),
            handledTexts: new Set(),
            promptInFlight: true,
            boundSideChatId: '26c59d5a-8dec-458d-8525-93d257463b2e',
            operatingMode: 'cloud_muse'
        })).toBe(false)
    })

    it('ignores a message from a different side chat', () => {
        expect(shouldRunMuseaiSubscribedPeerTools({
            message,
            baselineSeq: 15300,
            handledSeqs: new Set(),
            handledTexts: new Set(),
            promptInFlight: false,
            boundSideChatId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            operatingMode: 'cloud_muse'
        })).toBe(false)
    })
})
