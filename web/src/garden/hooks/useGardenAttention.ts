import { useEffect, useRef, useState } from 'react'
import type { SessionSummary } from '@/types/api'
import type { GardenInboxItem } from '@/garden/api/overseerInbox'
import {
    detectNewInboxItemIds,
    groupInboxItemsBySession,
    pickPrimaryInboxItem,
} from '@/garden/utils/gardenInboxAttention'

/**
 * Attention sourced from the real, DB-backed Overseer Inbox (category + fleet
 * priority rank), not a Garden-local guess from raw session fields — see
 * docs/plans/2026-12-25 design memo. Resolving a session clears it by acting on
 * the inbox item (see `useGardenInboxItems`), not by a local "seen" heuristic.
 */
export function useGardenAttention(
    sessions: SessionSummary[],
    inboxItems: readonly GardenInboxItem[],
    focusedId: string | null,
): {
    attentionIds: ReadonlySet<string>
    attentionCueTokens: Readonly<Record<string, number>>
    primaryItemBySessionId: ReadonlyMap<string, GardenInboxItem>
} {
    const seenItemIdsRef = useRef<Set<number>>(new Set())
    const seededRef = useRef(false)
    const cueTokensRef = useRef<Record<string, number>>({})
    const [attentionIds, setAttentionIds] = useState<ReadonlySet<string>>(() => new Set())
    const [attentionCueTokens, setAttentionCueTokens] = useState<Readonly<Record<string, number>>>({})
    const [primaryItemBySessionId, setPrimaryItemBySessionId] = useState<ReadonlyMap<string, GardenInboxItem>>(
        () => new Map(),
    )

    useEffect(() => {
        const sessionIds = new Set(sessions.map((session) => session.id))
        const bySession = groupInboxItemsBySession(inboxItems)

        const nextPrimary = new Map<string, GardenInboxItem>()
        for (const [sessionId, items] of bySession) {
            if (!sessionIds.has(sessionId)) {
                continue
            }
            const primary = pickPrimaryInboxItem(items)
            if (primary) {
                nextPrimary.set(sessionId, primary)
            }
        }

        // First run just establishes the baseline — items already open when
        // Garden loads are not "new arrivals" and must not burst-ping every
        // backlogged session at once. Also never ping the session the operator
        // is currently voice-focused on; they are already looking right at it.
        if (seededRef.current) {
            const newIds = new Set(detectNewInboxItemIds(seenItemIdsRef.current, inboxItems))
            if (newIds.size > 0) {
                for (const item of inboxItems) {
                    if (
                        newIds.has(item.id)
                        && item.relatedSessionId
                        && sessionIds.has(item.relatedSessionId)
                        && item.relatedSessionId !== focusedId
                    ) {
                        cueTokensRef.current[item.relatedSessionId] =
                            (cueTokensRef.current[item.relatedSessionId] ?? 0) + 1
                    }
                }
            }
        } else {
            seededRef.current = true
        }
        seenItemIdsRef.current = new Set(inboxItems.map((item) => item.id))

        setAttentionIds(new Set(nextPrimary.keys()))
        setPrimaryItemBySessionId(nextPrimary)
        setAttentionCueTokens({ ...cueTokensRef.current })
    }, [sessions, inboxItems, focusedId])

    return { attentionIds, attentionCueTokens, primaryItemBySessionId }
}
