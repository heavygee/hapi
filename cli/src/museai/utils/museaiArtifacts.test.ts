import { describe, expect, it } from 'vitest'
import { extractMuseaiArtifactRefs, museaiArtifactFileName } from './museaiArtifacts'

describe('extractMuseaiArtifactRefs', () => {
    it('collects sandbox and media artifact references from a Muse reply', () => {
        const text = [
            'Saved sandbox://workspace/out/report.png and /media/raw/workspace/shot.jpg.',
            'Also https://vm.example/media/raw/workspace/clip.mp4.',
            'Ignore https://example.com/not-an-artifact.'
        ].join(' ')
        expect(extractMuseaiArtifactRefs(text)).toEqual([
            'sandbox://workspace/out/report.png',
            '/media/raw/workspace/shot.jpg',
            'https://vm.example/media/raw/workspace/clip.mp4'
        ])
    })

    it('returns no refs when the reply has none', () => {
        expect(extractMuseaiArtifactRefs('No files this turn.')).toEqual([])
    })
})

describe('museaiArtifactFileName', () => {
    it('uses the last path segment and rejects traversal', () => {
        expect(museaiArtifactFileName('sandbox://workspace/out/report.png')).toBe('report.png')
        expect(museaiArtifactFileName('sandbox://workspace/../secret')).toBe('artifact')
    })
})
