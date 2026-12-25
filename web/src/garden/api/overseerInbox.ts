/**
 * Thin, isolated client for the hub's real Overseer Inbox (`/api/inbox-items`).
 *
 * Deliberately a plain fetch wrapper with locally-defined types, not a reuse of
 * `@hapi/protocol`'s `InboxOperatorAction` or `ApiClient`'s internals — Garden is
 * a fork-only POC headed for its own repo later, and this keeps the lift a data
 * swap instead of a rewrite (see docs/plans/2026-12-25 design memo addendum).
 */

export const GARDEN_INBOX_ACTIONS = ['open', 'snooze', 'done', 'dismiss', 'route', 'retry'] as const
export type GardenInboxAction = typeof GARDEN_INBOX_ACTIONS[number]

export type GardenInboxItem = {
    id: number
    status: string
    priority: number
    basePriority: number
    title: string
    category: string
    summary: string
    suggestedAction: string | null
    reasonForPriority: string | null
    sourceEventIds: number[]
    relatedSessionId: string | null
    createdAt: number
    updatedAt: number
}

type GardenInboxItemsResponse = {
    total: number
    items: GardenInboxItem[]
}

type GardenInboxActionResponse = {
    item: GardenInboxItem
}

export type GardenInboxAuth = {
    baseUrl: string
    token: string
}

function buildGardenInboxUrl(baseUrl: string, path: string): string {
    if (!baseUrl) {
        return path
    }
    try {
        return new URL(path, baseUrl).toString()
    } catch {
        return path
    }
}

async function gardenInboxFetch<T>(auth: GardenInboxAuth, path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers)
    if (auth.token) {
        headers.set('authorization', `Bearer ${auth.token}`)
    }
    if (init?.body !== undefined && !headers.has('content-type')) {
        headers.set('content-type', 'application/json')
    }

    const res = await fetch(buildGardenInboxUrl(auth.baseUrl, path), { ...init, headers })
    if (!res.ok) {
        const body = await res.text().catch(() => '')
        throw new Error(`Garden inbox request failed: HTTP ${res.status} ${res.statusText}${body ? `: ${body}` : ''}`)
    }
    return await res.json() as T
}

export async function fetchGardenInboxItems(
    auth: GardenInboxAuth,
    params: { limit?: number; activeOnly?: boolean } = {},
): Promise<GardenInboxItemsResponse> {
    const query = new URLSearchParams()
    if (params.limit) {
        query.set('limit', String(params.limit))
    }
    if (params.activeOnly) {
        query.set('activeOnly', '1')
    }
    const suffix = query.toString()
    return await gardenInboxFetch<GardenInboxItemsResponse>(
        auth,
        `/api/inbox-items${suffix ? `?${suffix}` : ''}`,
    )
}

export async function recordGardenInboxAction(
    auth: GardenInboxAuth,
    itemId: number,
    action: GardenInboxAction,
): Promise<GardenInboxActionResponse> {
    return await gardenInboxFetch<GardenInboxActionResponse>(
        auth,
        `/api/inbox-items/${itemId}/actions`,
        { method: 'POST', body: JSON.stringify({ action }) },
    )
}
