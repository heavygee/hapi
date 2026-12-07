import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { ExternalRef } from '@hapi/protocol'
import { Store } from '../store'
import { SessionCache } from '../sync/sessionCache'
import type { EventPublisher } from '../sync/eventPublisher'

const classifyMock = mock(async () => ({
    status: 'green' as const,
    statusDetail: 'ready',
}))

// bun mock.module is process-global — replace one export, keep the real surface
// so sibling hub suites still import createConfiguration / resolvePrEmojiBatchBin.
const actualBatch = await import('@hapi/protocol/runPrEmojiBatch')
mock.module('@hapi/protocol/runPrEmojiBatch', () => ({
    ...actualBatch,
    classifyGithubPrChipStatus: classifyMock,
}))

const actualConfig = await import('@/configuration')
mock.module('@/configuration', () => ({
    ...actualConfig,
    getConfiguration: () => ({ githubPrAwareness: true }),
}))

// Import after mocks so enrich sees the stubbed classifier / config.
const { enrichSessionExternalRefsStatus } = await import('./enrichExternalRefsStatus')

function createPublisher(): EventPublisher {
    return { emit: () => undefined } as unknown as EventPublisher
}

describe('enrichSessionExternalRefsStatus', () => {
    beforeEach(() => {
        classifyMock.mockClear()
    })

    it('merges chip status into the latest refs after classify awaits (#360 P2)', async () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher())
        const session = cache.getOrCreateSession(
            'enrich-stale-snapshot',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )

        const prA: ExternalRef = {
            kind: 'github_pr',
            repo: 'heavygee/hapi',
            number: 360,
            url: 'https://github.com/heavygee/hapi/pull/360',
            role: 'primary',
            source: 'user',
            linkedAt: 1,
        }
        const prB: ExternalRef = {
            kind: 'github_pr',
            repo: 'heavygee/hapi',
            number: 999,
            url: 'https://github.com/heavygee/hapi/pull/999',
            role: 'primary',
            source: 'user',
            linkedAt: 2,
        }

        await cache.setSessionExternalRefs(session.id, [prA], { skipStatusEnrichment: true })

        let resolveClassify: ((value: {
            status: 'green'
            statusDetail: string
        }) => void) | undefined
        classifyMock.mockImplementationOnce(() => new Promise((resolve) => {
            resolveClassify = resolve
        }))

        const enrichPromise = enrichSessionExternalRefsStatus(cache, session.id)

        // While classifier is in flight, operator swaps PR A for PR B.
        await cache.setSessionExternalRefs(session.id, [prB], { skipStatusEnrichment: true })
        resolveClassify?.({ status: 'green', statusDetail: 'ready' })
        await enrichPromise

        const refs = (cache.getSession(session.id)?.metadata?.externalRefs ?? []) as ExternalRef[]
        expect(refs).toHaveLength(1)
        expect(refs[0]?.kind).toBe('github_pr')
        expect(refs[0]?.number).toBe(999)
        // Stale enrich for PR A must not stamp status onto the replacement PR B.
        if (refs[0]?.kind === 'github_pr') {
            expect(refs[0].status).toBeUndefined()
        }
    })
})
