import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { isVersionHandoffDisabledByEnv } from './versionHandoff'

describe('versionHandoff', () => {
    const originalEnv = process.env.HAPI_DISABLE_VERSION_HANDOFF

    beforeEach(() => {
        delete process.env.HAPI_DISABLE_VERSION_HANDOFF
    })

    afterEach(() => {
        if (originalEnv === undefined) {
            delete process.env.HAPI_DISABLE_VERSION_HANDOFF
        } else {
            process.env.HAPI_DISABLE_VERSION_HANDOFF = originalEnv
        }
    })

    it('detects env opt-out', () => {
        expect(isVersionHandoffDisabledByEnv()).toBe(false)
        process.env.HAPI_DISABLE_VERSION_HANDOFF = '1'
        expect(isVersionHandoffDisabledByEnv()).toBe(true)
    })
})
