import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import {
    fetchGardenInboxItems,
    recordGardenInboxAction,
    type GardenInboxAction,
    type GardenInboxItem,
} from '@/garden/api/overseerInbox'

const GARDEN_INBOX_POLL_MS = 5000
const GARDEN_INBOX_QUERY_KEY = ['garden', 'inbox-items'] as const

export function useGardenInboxItems(): {
    items: GardenInboxItem[]
    resolveInboxItem: (itemId: number, action: GardenInboxAction) => Promise<void>
} {
    const { baseUrl, token } = useAppContext()
    const queryClient = useQueryClient()

    const { data } = useQuery({
        queryKey: GARDEN_INBOX_QUERY_KEY,
        queryFn: () => fetchGardenInboxItems({ baseUrl, token }, { limit: 200, activeOnly: true }),
        refetchInterval: GARDEN_INBOX_POLL_MS,
        staleTime: GARDEN_INBOX_POLL_MS,
    })

    const resolveInboxItem = async (itemId: number, action: GardenInboxAction) => {
        await recordGardenInboxAction({ baseUrl, token }, itemId, action)
        await queryClient.invalidateQueries({ queryKey: GARDEN_INBOX_QUERY_KEY })
    }

    return { items: data?.items ?? [], resolveInboxItem }
}
