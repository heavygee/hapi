import { describe, expect, it } from 'vitest'
import { museaiLoginStatusMessage } from './museaiLogin'

describe('museaiLoginStatusMessage', () => {
    it('reports a missing Muse login without reading cookie contents', () => {
        expect(museaiLoginStatusMessage(false)).toMatch(/museai-acp login/)
        expect(museaiLoginStatusMessage(true)).toBeNull()
    })
})
