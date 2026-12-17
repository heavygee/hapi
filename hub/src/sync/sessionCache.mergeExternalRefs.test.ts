import { describe, expect, it } from 'bun:test'
import { mergeChildToolWorkMetadata, mergeSessionMetadataForSessionMerge } from './sessionCache'

const prRef = {
    kind: 'github_pr' as const,
    repo: 'tiann/hapi',
    number: 1160,
    url: 'https://github.com/tiann/hapi/pull/1160',
    role: 'primary' as const
}

describe('mergeSessionMetadataForSessionMerge externalRefs', () => {
    it('preserves externalRefs from the old row when the new row omits them', () => {
        const oldMetadata = {
            path: '/old',
            host: 'old-host',
            name: 'PR session',
            externalRefs: [prRef]
        }
        const newMetadata = {
            path: '/new',
            host: 'new-host',
            flavor: 'cursor'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.externalRefs).toEqual([prRef])
        expect(merged.path).toBe('/new')
        expect(merged.flavor).toBe('cursor')
        expect(merged.name).toBe('PR session')
    })

    it('lets the new row win when it explicitly sets externalRefs', () => {
        const oldMetadata = {
            path: '/old',
            host: 'old-host',
            externalRefs: [prRef]
        }
        const replacement = [{
            kind: 'github_pr' as const,
            repo: 'owner/other',
            number: 42,
            url: 'https://github.com/owner/other/pull/42',
            role: 'primary' as const
        }]
        const newMetadata = {
            path: '/new',
            host: 'new-host',
            externalRefs: replacement
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.externalRefs).toEqual(replacement)
    })

    it('lets an explicit empty externalRefs array clear the old refs', () => {
        const oldMetadata = {
            path: '/old',
            host: 'old-host',
            externalRefs: [prRef]
        }
        const newMetadata = {
            path: '/new',
            host: 'new-host',
            externalRefs: []
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.externalRefs).toEqual([])
    })

    it('carries childToolWork from the old row when the new row omits it (#2668)', () => {
        const oldMetadata = {
            path: '/old',
            childToolWork: {
                running: [],
                settled: ['ses_done'],
                settledCallIds: ['call-1'],
            },
        }
        const newMetadata = {
            path: '/new',
            flavor: 'opencode',
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>
        expect(merged.childToolWork).toEqual({
            running: [],
            settled: ['ses_done'],
            settledCallIds: ['call-1'],
        })
    })

    it('unions childToolWork when both rows have a ledger (#2668)', () => {
        const merged = mergeChildToolWorkMetadata(
            { running: ['ses_a'], settled: [], settledCallIds: ['c1'] },
            { running: ['ses_a', 'ses_b'], settled: ['ses_a'], settledCallIds: ['c2'] },
        )
        expect(merged).toEqual({
            running: ['ses_b'],
            settled: ['ses_a'],
            settledCallIds: ['c1', 'c2'],
        })
    })
})
