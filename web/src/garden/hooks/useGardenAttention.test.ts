import { describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import type { SessionSummary } from '@/types/api'
import type { GardenInboxItem } from '@/garden/api/overseerInbox'
import { useGardenAttention } from '@/garden/hooks/useGardenAttention'

function makeSession(
    id: string,
    overrides: Partial<SessionSummary> = {},
): SessionSummary {
    return {
        id,
        active: true,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        ...overrides,
    }
}

function makeItem(overrides: Partial<GardenInboxItem> & { id: number }): GardenInboxItem {
    return {
        status: 'surfaced',
        priority: 10,
        basePriority: 10,
        title: 'Example item',
        category: 'APPROVAL',
        summary: 'needs a decision',
        suggestedAction: null,
        reasonForPriority: 'APPROVAL tier · queued 1m ago',
        sourceEventIds: [1],
        relatedSessionId: null,
        createdAt: 0,
        updatedAt: 0,
        ...overrides,
    }
}

type Props = { sessions: SessionSummary[]; items: GardenInboxItem[]; focus: string | null }

function renderAttention(initialProps: Props) {
    return renderHook(
        ({ sessions, items, focus }: Props) => useGardenAttention(sessions, items, focus),
        { initialProps },
    )
}

describe('useGardenAttention', () => {
    it('reports no attention when there are no inbox items', () => {
        const { result } = renderAttention({ sessions: [makeSession('a')], items: [], focus: null })

        expect(result.current.attentionIds.size).toBe(0)
    })

    it('marks a session with an active inbox item as needing attention', () => {
        const { result } = renderAttention({
            sessions: [makeSession('a')],
            items: [makeItem({ id: 1, relatedSessionId: 'a' })],
            focus: null,
        })

        expect(result.current.attentionIds.has('a')).toBe(true)
        expect(result.current.primaryItemBySessionId.get('a')?.id).toBe(1)
    })

    it('ignores inbox items for sessions not currently visible in Garden', () => {
        const { result } = renderAttention({
            sessions: [makeSession('a')],
            items: [makeItem({ id: 1, relatedSessionId: 'elsewhere' })],
            focus: null,
        })

        expect(result.current.attentionIds.size).toBe(0)
    })

    it('picks the lowest-priority (most urgent) item per session', () => {
        const { result } = renderAttention({
            sessions: [makeSession('a')],
            items: [
                makeItem({ id: 1, relatedSessionId: 'a', priority: 40, category: 'REVIEW' }),
                makeItem({ id: 2, relatedSessionId: 'a', priority: 10, category: 'APPROVAL' }),
            ],
            focus: null,
        })

        expect(result.current.primaryItemBySessionId.get('a')?.id).toBe(2)
    })

    it('does not burst-ping the backlog already open when Garden first loads', () => {
        const { result } = renderAttention({
            sessions: [makeSession('a'), makeSession('b')],
            items: [
                makeItem({ id: 1, relatedSessionId: 'a' }),
                makeItem({ id: 2, relatedSessionId: 'b' }),
            ],
            focus: null,
        })

        // Attention rings reflect real backlog immediately...
        expect(result.current.attentionIds.has('a')).toBe(true)
        expect(result.current.attentionIds.has('b')).toBe(true)
        // ...but nothing "arrived" on this render, so no cue sound fires.
        expect(result.current.attentionCueTokens.a ?? 0).toBe(0)
        expect(result.current.attentionCueTokens.b ?? 0).toBe(0)
    })

    it('bumps the cue token once per genuinely new item after the baseline', () => {
        const { result, rerender } = renderAttention({
            sessions: [makeSession('a')],
            items: [makeItem({ id: 1, relatedSessionId: 'a' })],
            focus: null,
        })
        expect(result.current.attentionCueTokens.a ?? 0).toBe(0)

        rerender({ sessions: [makeSession('a')], items: [makeItem({ id: 1, relatedSessionId: 'a' })], focus: null })
        expect(result.current.attentionCueTokens.a ?? 0).toBe(0)

        rerender({
            sessions: [makeSession('a')],
            items: [
                makeItem({ id: 1, relatedSessionId: 'a' }),
                makeItem({ id: 2, relatedSessionId: 'a' }),
            ],
            focus: null,
        })
        expect(result.current.attentionCueTokens.a).toBe(1)
    })

    it('does not cue-ping the session the operator is currently voice-focused on', () => {
        const { result, rerender } = renderAttention({
            sessions: [makeSession('a')],
            items: [],
            focus: 'a',
        })

        rerender({ sessions: [makeSession('a')], items: [makeItem({ id: 1, relatedSessionId: 'a' })], focus: 'a' })

        // Ring still reflects the real inbox state — just no audio interruption.
        expect(result.current.attentionIds.has('a')).toBe(true)
        expect(result.current.attentionCueTokens.a ?? 0).toBe(0)
    })

    it('clears attention once the inbox item is resolved (no longer in the active list)', () => {
        const { result, rerender } = renderAttention({
            sessions: [makeSession('a')],
            items: [makeItem({ id: 1, relatedSessionId: 'a' })],
            focus: null,
        })
        expect(result.current.attentionIds.has('a')).toBe(true)

        rerender({ sessions: [makeSession('a')], items: [], focus: null })
        expect(result.current.attentionIds.has('a')).toBe(false)
        expect(result.current.primaryItemBySessionId.has('a')).toBe(false)
    })
})
