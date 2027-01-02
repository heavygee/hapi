import { describe, expect, it } from 'vitest'
import {
    museaiSideChatListed,
    museaiSideChatTitle,
    parseMuseaiSideChatBinding,
    pickMuseaiSideChatAfterTurn
} from './museaiSideChat'

describe('parseMuseaiSideChatBinding', () => {
    it('reads the Muse side chat id from the adapter session/new log', () => {
        expect(parseMuseaiSideChatBinding(
            '15:54:45 INFO    museai_acp.server: session/new id=sess-105ac231c61d4374 mode=local_coding approval=ask cwd=/work/coding/hapi-worktrees/1210-8270/.museai-jessica-scratch thread=594be0ed-78b9-4a48-a2a3-c3663f4da9bc warm=False'
        )).toEqual({
            acpSessionId: 'sess-105ac231c61d4374',
            sideChatId: '594be0ed-78b9-4a48-a2a3-c3663f4da9bc'
        })
    })

    it('ignores warm-pool lines that are not a session binding', () => {
        expect(parseMuseaiSideChatBinding(
            '15:54:51 INFO    museai_acp.pool: warm pool: 299e393f-dd4a-4f5e-9fa1-34fadf0beec8 ready in 7.8s (ready=1/1)'
        )).toBeNull()
    })
})

describe('museaiSideChatTitle', () => {
    it('names the Muse side chat with the HAPI session name', () => {
        expect(museaiSideChatTitle('museai-acp 2026-12-10 15:54:43', 'Jessica @ muse.ai'))
            .toBe('Jessica @ muse.ai')
    })

    it('renames the side chat when the HAPI session name changes', () => {
        expect(museaiSideChatTitle('Jessica @ muse.ai', 'Jessica ferry'))
            .toBe('Jessica ferry')
    })

    it('keeps the adapter title when the HAPI session has no name', () => {
        expect(museaiSideChatTitle('museai-acp 2026-12-10 15:54:43', null))
            .toBe('museai-acp 2026-12-10 15:54:43')
    })
})

describe('museaiSideChatListed', () => {
    it('keeps adapter-titled chats and already aligned HAPI names', () => {
        expect(museaiSideChatListed('museai-acp 2026-12-10 15:54:43', 'chat-1')).toBe(true)
        expect(museaiSideChatListed('Jessica @ muse.ai', 'chat-1', [], ['Jessica @ muse.ai'])).toBe(true)
        expect(museaiSideChatListed('Jessica @ muse.ai', 'chat-1', ['chat-1'])).toBe(true)
        expect(museaiSideChatListed('unrelated chat', 'chat-2')).toBe(false)
    })
})

describe('pickMuseaiSideChatAfterTurn', () => {
    it('keeps the current side chat when that chat was updated during the turn', () => {
        expect(pickMuseaiSideChatAfterTurn([
            { id: '594be0ed-78b9-4a48-a2a3-c3663f4da9bc', title: 'museai-acp 2026-12-10 15:54:43', updatedAtMs: 200 },
            { id: '06f67056-e199-46c5-9bf5-58c99f8adc62', title: 'museai-acp scratch 21:45:34', updatedAtMs: 300 }
        ], '594be0ed-78b9-4a48-a2a3-c3663f4da9bc', 150)?.id).toBe('594be0ed-78b9-4a48-a2a3-c3663f4da9bc')
    })

    it('follows the side chat updated during the turn when the previous chat stayed quiet', () => {
        expect(pickMuseaiSideChatAfterTurn([
            { id: '594be0ed-78b9-4a48-a2a3-c3663f4da9bc', title: 'museai-acp 2026-12-10 15:54:43', updatedAtMs: 100 },
            { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', title: 'museai-acp 2026-12-10 22:00:00', updatedAtMs: 250 }
        ], '594be0ed-78b9-4a48-a2a3-c3663f4da9bc', 200)?.id).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    })
})
