import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOpencodeConfig } from './opencodeConfig'
import { getOpencodeNativeToolInstruction, getTitleInstruction, TITLE_INSTRUCTION } from './systemPrompt'

describe('OpenCode local HAPI instructions', () => {
    let configDirectory: string | null = null

    afterEach(async () => {
        if (configDirectory) {
            await rm(configDirectory, { recursive: true, force: true })
            configDirectory = null
        }
    })

    it('writes the skill lookup instruction into the configured system prompt', async () => {
        configDirectory = await mkdtemp(join(tmpdir(), 'hapi-opencode-prompt-'))
        const { instructionsPath } = ensureOpencodeConfig(
            configDirectory,
            { command: 'hapi', args: ['mcp'] },
            getTitleInstruction({})
        )

        const instructions = await readFile(instructionsPath, 'utf8')
        expect(instructions).toContain('$name')
        expect(instructions).toContain('skill_lookup')
        expect(instructions).toContain('hapi job run')
        // RESTATED (absorb redo, layer driver/agent-title-name-once). This
        // asserted byte-identity with TITLE_INSTRUCTION, which held only while
        // getTitleInstruction embedded the HAPI_MCP_BRIDGE_PROMPT constant
        // verbatim. The layer replaces that with getHapiMcpBridgePrompt(env) —
        // env-aware on purpose, since the name_once policy swaps in a different
        // title steer — and re-renders it through another trimIdent, so the
        // common-margin dedent differs and the identity check was really a
        // whitespace assertion. Asserting the substance that must reach the
        // configured prompt instead, which survives re-rendering.
        for (const fragment of [
            'Use the title tool sparingly',
            'hapi_change_title',
            'HAPI display tools (display_image, display_video, display_media)'
        ]) {
            expect(instructions).toContain(fragment)
        }
    })
})

describe('OpenCode ACP title and peer instructions', () => {
    afterEach(() => {
        vi.unstubAllEnvs()
        vi.resetModules()
    })

    it.each([false, true])('keeps change_title available when peer tools are disabled=%s', async (disabled) => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', disabled ? '1' : '')
        vi.resetModules()
        const { TITLE_INSTRUCTION, OPENCODE_NATIVE_TOOL_INSTRUCTION } = await import('./systemPrompt')

        for (const prompt of [TITLE_INSTRUCTION, OPENCODE_NATIVE_TOOL_INSTRUCTION]) {
            expect(prompt).toContain('hapi_change_title')
            expect(prompt).toContain('skill_lookup')
            for (const tool of ['hapi_list_peers', 'hapi_inspect_peer', 'hapi_ping_peer']) {
                if (disabled) {
                    expect(prompt).not.toContain(tool)
                } else {
                    expect(prompt).toContain(tool)
                }
            }
        }
    })
})

describe('OpenCode media tool discovery', () => {
    // RESTATED (absorb 9a4822484), same decision as
    // claude/utils/systemPrompt.peerTools.test.ts: this tree keeps the
    // media-delivery prompt injection that upstream moved into tool descriptions.
    // Reasoning and the revert recipe live on that test; ledger row A14.
    it('injects media delivery guidance into the local and ACP prompts (fork contract)', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hapi-opencode-display-'))
        try {
            const { instructionsPath } = ensureOpencodeConfig(dir, { command: 'hapi', args: ['mcp'] }, getTitleInstruction({}))
            for (const prompt of [await readFile(instructionsPath, 'utf8'), getOpencodeNativeToolInstruction({})]) {
                expect(prompt).toContain('display_image')
                expect(prompt).toContain('display_video')
                expect(prompt).toContain('display_media')
                expect(prompt).toContain('hapi_change_title')
                expect(prompt).toContain('skill_lookup')
            }
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    })
})
