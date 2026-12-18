import { describe, expect, it } from 'vitest'
import {
    defaultDeliveryPath,
    defaultInboundPath,
    writableInboundFallback,
    ferryNeedsConfirmation,
    ferryWritePlan,
    FERRY_WRITE_CHUNK_BYTES,
    shouldExportFerryEntry,
    shouldSkipFerryEntry,
    spaceSourcePath
} from './artifactFerry'

describe('artifact ferry selection', () => {
    it('skips dependency and build directories', () => {
        expect(shouldSkipFerryEntry('node_modules', 'directory')).toBe(true)
        expect(shouldSkipFerryEntry('.space-build', 'directory')).toBe(true)
        expect(shouldSkipFerryEntry('.space-build-cvm', 'directory')).toBe(true)
        expect(shouldSkipFerryEntry('client', 'directory')).toBe(false)
        expect(shouldSkipFerryEntry('DATA-PLAN.md', 'file')).toBe(false)
    })

    it('omits audit screenshots unless asked', () => {
        expect(shouldSkipFerryEntry('audits', 'directory')).toBe(true)
        expect(shouldSkipFerryEntry('audits', 'directory', { includeScreenshots: true })).toBe(false)
    })

    it('maps a Space slug to its source directory', () => {
        expect(spaceSourcePath('group-control-interface-prototype')).toBe(
            'workspace/ts-spaces/group-control-interface-prototype'
        )
    })

    it('builds the default inbound staging path', () => {
        expect(defaultInboundPath({
            goalSlug: 'consensual-group-control-for-intimate-toys',
            sender: 'toyplane',
            topic: 'interface',
            at: new Date('2026-12-10T18:00:00Z')
        })).toBe(
            'workspace/goals/consensual-group-control-for-intimate-toys/hidden_files/inbound/2026-12-10-1800-toyplane-interface'
        )
        expect(defaultInboundPath({
            projectSlug: 'group-control',
            sender: 'toyplane',
            topic: 'interface',
            at: new Date('2026-12-10T18:00:00Z')
        })).toBe(
            'workspace/handoffs/inbound/group-control/2026-12-10-1800-toyplane-interface'
        )
    })

    it('skips sockets and other non-file entries', () => {
        expect(shouldExportFerryEntry('sock', 'other')).toBe(false)
        expect(shouldExportFerryEntry('client', 'directory')).toBe(true)
        expect(shouldExportFerryEntry('AGENTS.md', 'file')).toBe(true)
    })

    it('asks before a transfer unless the session auto-approves', () => {
        expect(ferryNeedsConfirmation('default')).toBe(true)
        expect(ferryNeedsConfirmation(undefined)).toBe(true)
        expect(ferryNeedsConfirmation('yolo')).toBe(false)
        expect(ferryNeedsConfirmation('safe-yolo')).toBe(false)
    })

    it('falls back when hidden_files cannot be written', () => {
        expect(writableInboundFallback(
            'workspace/goals/consensual-group-control-for-intimate-toys/hidden_files/inbound/2026-12-10-1800-toyplane-interface'
        )).toBe(
            'workspace/goals/consensual-group-control-for-intimate-toys/hapi-ferry-inbound/2026-12-10-1800-toyplane-interface'
        )
        expect(writableInboundFallback(
            'workspace/handoffs/inbound/group-control/2026-12-10-1800-toyplane-interface'
        )).toBeNull()
    })

    it('lands a delivered bundle under the receiving session cwd', () => {
        expect(defaultDeliveryPath('/home/heavygee/coding/toyplane', 'interface', new Date('2026-12-10T18:00:00Z')))
            .toBe('/home/heavygee/coding/toyplane/.hapi-ferry/2026-12-10-1800-interface')
    })

    it('splits a write that would exceed one Muse message into append chunks', () => {
        const size = 2_037_438
        const plan = ferryWritePlan(size)
        expect(plan.length).toBeGreaterThan(1)
        expect(plan[0]).toEqual({
            offset: 0,
            length: FERRY_WRITE_CHUNK_BYTES,
            overwrite: true,
            append: false
        })
        expect(plan[1]?.append).toBe(true)
        expect(plan[1]?.overwrite).toBe(false)
        expect(plan.reduce((sum, piece) => sum + piece.length, 0)).toBe(size)
        expect(plan.every((piece) => piece.length <= FERRY_WRITE_CHUNK_BYTES)).toBe(true)
        const encoded = Math.ceil(FERRY_WRITE_CHUNK_BYTES / 3) * 4
        expect(encoded).toBeLessThan(65535)
    })

    it('keeps a small file as one overwrite write', () => {
        expect(ferryWritePlan(141)).toEqual([
            { offset: 0, length: 141, overwrite: true, append: false }
        ])
        expect(ferryWritePlan(0)).toEqual([
            { offset: 0, length: 0, overwrite: true, append: false }
        ])
    })
})
