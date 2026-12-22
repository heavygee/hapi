/**
 * startHub offer assembly (#375 Codex P2): cross-platform hub-artifact offers
 * must carry the source generation even though the artifact stays unset.
 * Run: cd hub && bun test src/upgrade/startHub.offer.test.ts
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HubUpgradeOffer } from '@hapi/protocol/upgradeChannel'
import { stampHubArtifactSourceGeneration } from './cliArtifact'

describe('startHub cross-platform source generation', () => {
    it('stamps hub-artifact generation without attaching an artifact', () => {
        const offer: HubUpgradeOffer = {
            channel: 'hub-artifact',
            targetVersion: '0.24.0',
            targetCapabilities: ['runner-self-upgrade'],
        }
        const stamped = stampHubArtifactSourceGeneration(offer, 'gen-source')
        expect(stamped.targetGeneration).toBe('gen-source')
        expect(stamped.artifact).toBeUndefined()
    })

    it('fingerprints source offers before the cross-platform early return', () => {
        const src = readFileSync(join(import.meta.dir, '../startHub.ts'), 'utf8')
        const cross = src.indexOf('if (platform !== process.platform || arch !== process.arch)')
        const fingerprint = src.indexOf('stampHubArtifactSourceGeneration')
        expect(cross).toBeGreaterThan(0)
        expect(fingerprint).toBeGreaterThan(0)
        expect(fingerprint).toBeLessThan(cross)
    })
})
