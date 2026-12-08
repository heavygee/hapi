import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Absorb scar (tiann/hapi#2350 / #360 P2): cursor-only sync after an SSE gap
 * cannot refresh tool-call rows whose content was merged in place without
 * advancing position. The production caller is handleSessionSseConnect — keep
 * recoverWindowAfterGapResume wired there so the store helper is not dead code.
 */
describe('SSE gap recovery wiring', () => {
    const source = readFileSync(resolve(__dirname, 'App.tsx'), 'utf8')

    it('recovers the message window on non-resumed session SSE connect', () => {
        const start = source.indexOf('const handleSessionSseConnect = useCallback')
        expect(start).toBeGreaterThanOrEqual(0)
        const end = source.indexOf('Failed to reconcile queued state after SSE connect', start)
        expect(end).toBeGreaterThan(start)
        const handler = source.slice(start, end)

        expect(handler).toContain('if (info.resumed)')
        expect(handler).toContain('recoverWindowAfterGapResume(api, selectedSessionId)')
        expect(handler).not.toContain('syncTailMessages(api, selectedSessionId)')
    })
})
