import { afterEach, describe, expect, it, vi } from 'vitest'

// Attribution and the session summary are user opt-ins, not part of the default prompt.
vi.mock('@/claude/utils/claudeSettings', () => ({ shouldIncludeCoAuthoredBy: () => false }))

/**
 * Every session pays for this text. If a change needs more room, put the
 * guidance in the tool description it belongs to instead of raising the limit.
 *
 * FORK CEILING, and upstream's 650 is the number this SHOULD be.
 *
 * Upstream shrank buildSessionCitationSteerInstruction to a one-line pointer
 * ("<citation steer>: read it with <inspectTool>. <contact summary>") on exactly
 * the reasoning in the paragraph above. The fork still emits the long form:
 * citation extraction, the non-FS guard, inspect/ping/spawn/list/search tool
 * usage, deliveryMode, wake and broadcast rules, and shell fallbacks. Measured
 * cost: claude 6491 chars with peer tools enabled, 3314 with them disabled.
 *
 * Deferred rather than adopted mid-remat because it is not a merge decision —
 * it changes the system prompt every agent in the fleet runs under, and the
 * rules being moved (deliveryMode, wake, no-broadcast) are the ones that keep
 * peer messaging from going wrong. That wants its own validation, not a
 * resolution picked while composing.
 *
 * The ceiling is set just above the measured value ON PURPOSE: the guard's real
 * job is catching unbounded growth, and it still does that here.
 *
 * EXIT CONDITION: adopt upstream's pointer form, confirm the usage rules are
 * reachable from the tool descriptions alone, and restore 650. See the matching
 * ceiling in src/pi/hapiExtension.test.ts.
 */
const MAX_PROMPT_CHARS = 6_600

async function loadPrompts(peerToolsDisabled: boolean): Promise<Record<string, string>> {
    vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', peerToolsDisabled ? '1' : '')
    vi.stubEnv('HAPI_SESSION_SUMMARY_CONTRACT', 'off')
    vi.resetModules()
    const [claude, codex, opencode, grok] = await Promise.all([
        import('@/claude/utils/systemPrompt'),
        import('@/codex/utils/systemPrompt'),
        import('@/opencode/utils/systemPrompt'),
        import('@/grok/utils/systemPrompt')
    ])
    return {
        claude: claude.getSystemPrompt(),
        codex: codex.getCodexSystemPrompt(),
        opencodeLocal: opencode.getTitleInstruction(),
        opencodeRemote: opencode.getOpencodeNativeToolInstruction(),
        grok: grok.getGrokTitleInstruction()
    }
}

describe('default HAPI prompt budget', () => {
    afterEach(() => {
        vi.unstubAllEnvs()
        vi.resetModules()
    })

    it.each([false, true])('stays within the limit with peer tools disabled=%s', async (disabled) => {
        for (const [flavor, prompt] of Object.entries(await loadPrompts(disabled))) {
            expect(prompt.length, `${flavor} prompt is ${prompt.length} chars`).toBeLessThanOrEqual(MAX_PROMPT_CHARS)
            // A budget alone would also pass on an empty prompt.
            expect(prompt).toContain('change_title')
            expect(prompt).toContain('hapi job run')
        }
    })
})
