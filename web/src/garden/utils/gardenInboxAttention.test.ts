import { describe, expect, it } from 'vitest'
import type { GardenInboxItem } from '@/garden/api/overseerInbox'
import {
    detectNewInboxItemIds,
    groupInboxItemsBySession,
    pickPrimaryInboxItem,
} from '@/garden/utils/gardenInboxAttention'

function makeItem(overrides: Partial<GardenInboxItem> & { id: number }): GardenInboxItem {
    return {
        status: 'surfaced',
        priority: 10,
        basePriority: 10,
        title: 'Example item',
        category: 'APPROVAL',
        summary: 'needs a decision',
        suggestedAction: null,
        reasonForPriority: null,
        sourceEventIds: [],
        relatedSessionId: null,
        createdAt: 0,
        updatedAt: 0,
        ...overrides,
    }
}

describe('groupInboxItemsBySession', () => {
    it('groups by relatedSessionId and drops items with none', () => {
        const grouped = groupInboxItemsBySession([
            makeItem({ id: 1, relatedSessionId: 'a' }),
            makeItem({ id: 2, relatedSessionId: 'a' }),
            makeItem({ id: 3, relatedSessionId: 'b' }),
            makeItem({ id: 4, relatedSessionId: null }),
        ])

        expect(grouped.get('a')?.map((i) => i.id)).toEqual([1, 2])
        expect(grouped.get('b')?.map((i) => i.id)).toEqual([3])
        expect(grouped.has('null')).toBe(false)
        expect([...grouped.values()].flat().length).toBe(3)
    })
})

describe('pickPrimaryInboxItem', () => {
    it('returns null for an empty list', () => {
        expect(pickPrimaryInboxItem([])).toBeNull()
    })

    it('returns the item with the lowest priority number', () => {
        const items = [
            makeItem({ id: 1, priority: 40 }),
            makeItem({ id: 2, priority: 10 }),
            makeItem({ id: 3, priority: 20 }),
        ]
        expect(pickPrimaryInboxItem(items)?.id).toBe(2)
    })
})

describe('detectNewInboxItemIds', () => {
    it('returns ids absent from the previous set', () => {
        const prev = new Set([1, 2])
        const items = [makeItem({ id: 1 }), makeItem({ id: 2 }), makeItem({ id: 3 })]
        expect(detectNewInboxItemIds(prev, items)).toEqual([3])
    })

    it('returns empty when nothing is new', () => {
        const prev = new Set([1, 2])
        const items = [makeItem({ id: 1 }), makeItem({ id: 2 })]
        expect(detectNewInboxItemIds(prev, items)).toEqual([])
    })
})
