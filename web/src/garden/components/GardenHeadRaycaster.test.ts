import { describe, expect, it } from 'vitest'
import { hasActivePointerInput } from '@/garden/components/GardenHeadRaycaster'

describe('hasActivePointerInput', () => {
    it('is false with no input sources (pure 3DOF gaze)', () => {
        expect(hasActivePointerInput([])).toBe(false)
    })

    it('is false for gaze/screenInput/transientPointer sources', () => {
        expect(hasActivePointerInput([{ type: 'gaze' }])).toBe(false)
        expect(hasActivePointerInput([{ type: 'screenInput' }])).toBe(false)
        expect(hasActivePointerInput([{ type: 'transientPointer' }])).toBe(false)
    })

    it('is true once a controller is tracked', () => {
        expect(hasActivePointerInput([{ type: 'controller' }])).toBe(true)
    })

    it('is true once a hand is tracked', () => {
        expect(hasActivePointerInput([{ type: 'hand' }])).toBe(true)
    })

    it('is true when a pointer source is mixed in with others', () => {
        expect(hasActivePointerInput([{ type: 'gaze' }, { type: 'hand' }])).toBe(true)
    })
})
