import type { GardenInboxItem } from '@/garden/api/overseerInbox'

export function groupInboxItemsBySession(
    items: readonly GardenInboxItem[],
): Map<string, GardenInboxItem[]> {
    const bySession = new Map<string, GardenInboxItem[]>()
    for (const item of items) {
        if (!item.relatedSessionId) {
            continue
        }
        const existing = bySession.get(item.relatedSessionId)
        if (existing) {
            existing.push(item)
        } else {
            bySession.set(item.relatedSessionId, [item])
        }
    }
    return bySession
}

/** Lowest `priority` wins — the inbox's own fleet-wide coarse rank (lower = more urgent). */
export function pickPrimaryInboxItem(items: readonly GardenInboxItem[]): GardenInboxItem | null {
    if (items.length === 0) {
        return null
    }
    return items.reduce((best, item) => (item.priority < best.priority ? item : best))
}

/** Item ids present now but absent from `prevIds` — used to bump the spatial cue once per new item, not once per poll tick. */
export function detectNewInboxItemIds(
    prevIds: ReadonlySet<number>,
    items: readonly GardenInboxItem[],
): number[] {
    return items.map((item) => item.id).filter((id) => !prevIds.has(id))
}
