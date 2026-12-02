import { describe, expect, it, vi } from 'vitest'
import { PEER_CONTACT_SUMMARY } from '@hapi/protocol/sessionCitation'

/**
 * Peer-tools citation steer across all three flavors.
 *
 * The gate is resolved either at import time (citation block baked into
 * module-level prompt consts, feature shape) or at call time
 * (getSystemPrompt(env) resolving per call, stack shape). Setting the env
 * before import AND keeping it set through the assertions covers both
 * shapes; each mode re-imports the modules fresh via vi.resetModules().
 */
async function importFlavorPrompts(disabled: boolean) {
    vi.resetModules()
    const prev = process.env.HAPI_DISABLE_PEER_TOOLS
    if (disabled) process.env.HAPI_DISABLE_PEER_TOOLS = '1'
    else delete process.env.HAPI_DISABLE_PEER_TOOLS
    const [claude, codex, opencode] = await Promise.all([
        import('./systemPrompt'),
        import('../../codex/utils/systemPrompt'),
        import('../../opencode/utils/systemPrompt'),
    ])
    const restore = () => {
        if (prev === undefined) delete process.env.HAPI_DISABLE_PEER_TOOLS
        else process.env.HAPI_DISABLE_PEER_TOOLS = prev
    }
    return { claude, codex, opencode, restore }
}

describe('peer-tools citation steer across flavors', () => {
    it('replaces the citation tool steer with the disabled notice when HAPI_DISABLE_PEER_TOOLS is set', async () => {
        const { claude, codex, opencode, restore } = await importFlavorPrompts(true)
        try {
            const claudePrompt = claude.getSystemPrompt()
            expect(claudePrompt).toContain('are disabled on this machine')
            expect(claudePrompt).not.toContain('read it with mcp__hapi__inspect_peer')

            expect(codex.TITLE_INSTRUCTION).toContain('are disabled on this machine')
            expect(codex.TITLE_INSTRUCTION).not.toContain('read it with functions.hapi__inspect_peer')

            expect(opencode.TITLE_INSTRUCTION).toContain('are disabled on this machine')
            expect(opencode.TITLE_INSTRUCTION).not.toContain('read it with hapi_inspect_peer')

            expect(opencode.OPENCODE_NATIVE_TOOL_INSTRUCTION).toContain('are disabled on this machine')
            expect(opencode.OPENCODE_NATIVE_TOOL_INSTRUCTION).not.toContain('Call "hapi_inspect_peer"')
        } finally {
            restore()
        }
    })

    // RESTATED (absorb 9a4822484) — was 'leaves media delivery to tool contracts
    // across flavors', asserting the prompts do NOT mention the display tools.
    //
    // Upstream deleted modules/common/displayImagePrompt.ts and moved the
    // contract into displayToolDescriptions.ts ("Media delivery contracts belong
    // to the tools, rather than every agent's prompt"). This tree keeps the
    // injection, which the MERGE-BASE also had — the fork extended it by four
    // lines rather than authoring it, so there is no fork edit to overrule here;
    // this is a straight choice between two architectures.
    //
    // Kept because upstream's one-line DELIVERY_SCOPE cannot carry what this
    // prose does: that HAPI Web/PWA renders local Markdown images while the
    // native iOS/Android clients show placeholders, so Markdown is the wrong
    // delivery method when the client is unknown. A tool description is only read
    // once an agent has already decided to call that tool; this is the text that
    // tells it to. Without it agents post Markdown image links that silently
    // never render for the operator.
    //
    // REVERSIBLE: absorb-decision-ledger.md A14. To adopt upstream's shape,
    // delete displayImagePrompt.ts with its four import sites and restore the
    // `not.toContain` assertions.
    it('injects media delivery guidance per flavor (fork contract)', async () => {
        const { claude, codex, opencode, restore } = await importFlavorPrompts(false)
        try {
            // Claude and OpenCode carry the guidance in the prompt injection.
            for (const prompt of [claude.getSystemPrompt(), opencode.getTitleInstruction({}), opencode.getOpencodeNativeToolInstruction({})]) {
                expect(prompt).toContain('display_image')
                expect(prompt).toContain('display_video')
                expect(prompt).toContain('display_media')
                // The client-rendering rule upstream's tool descriptions omit.
                expect(prompt).toContain('Web/PWA')
            }
            // Codex is the exception and always was: its delivery contract rides
            // the MCP bridge prompt (modules/common/hapiMcpBridgePrompt.ts via
            // codex/happyMcpStdioBridge.ts), not this system prompt. Asserted so
            // the asymmetry is deliberate rather than looking like a gap.
            expect(codex.getCodexSystemPrompt({})).not.toContain('display_image')
            // Steers every flavor does share.
            for (const prompt of [claude.getSystemPrompt(), codex.getCodexSystemPrompt({}), opencode.getTitleInstruction({}), opencode.getOpencodeNativeToolInstruction({})]) {
                expect(prompt).toContain('change_title')
                expect(prompt).toContain('hapi job run')
            }
        } finally {
            restore()
        }
    })

    it('keeps the citation tool steer by default', async () => {
        const { claude, codex, opencode, restore } = await importFlavorPrompts(false)
        try {
            expect(claude.getSystemPrompt()).toContain('Call "mcp__hapi__inspect_peer"')
            expect(codex.TITLE_INSTRUCTION).toContain('Call "functions.hapi__inspect_peer"')
            expect(opencode.TITLE_INSTRUCTION).toContain('Call "hapi_inspect_peer"')
            expect(opencode.OPENCODE_NATIVE_TOOL_INSTRUCTION).toContain('Call "hapi_inspect_peer"')
        } finally {
            restore()
        }
    })
})
