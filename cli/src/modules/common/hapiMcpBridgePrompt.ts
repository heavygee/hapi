import { trimIdent } from '@/utils/trimIdent';
import { buildAgentTitleSteer, isNameOnceAgentTitlePolicy } from '@/modules/common/agentTitlePolicy';
import { buildTitleInstruction } from './titleInstruction';
// Fork-only producer: upstream has no displayImagePrompt.ts. This file is its
// ONLY injection point, so dropping the import silently un-teaches every agent
// the display_image / display_video / display_media tools.
import { DISPLAY_TOOLS_PROMPT_HAPI_MCP } from './displayImagePrompt';

/** Shell fallback for `hapi doctor inline-media` only — not injected into agent prompts. */
export const INLINE_MEDIA_SHELL_FALLBACK = trimIdent(`
    If display_image / display_video / display_media tools are not in your tool list, inline media via shell from the HAPI repo (needs bun + @modelcontextprotocol/sdk):
    cd <hapi-repo-root> && bun scripts/tooling/hapi-display-image.mjs <HAPI-session-id-prefix> <absolute-file-path> "title"
    Use the HAPI session uuid prefix from the web URL /sessions/<uuid> (first 8 chars), not cursorSessionId or other agent-native ids.
    Run hapi doctor inline-media to list active bridges and copy the exact command.
`);

/**
 * Default (allow_rename) title + display_image / display_video / display_media
 * instructions for OpenCode first-prompt / hapi-instructions.md. Cursor uses
 * native MCP overlay + tool descriptions instead (no user-turn prepend — that
 * path was prompt-taint).
 *
 * Upstream's title text (buildTitleInstruction) with the fork's display-tools
 * block appended: upstream owns the title wording, the fork owns inline media.
 */
export const HAPI_MCP_BRIDGE_PROMPT = trimIdent(`
    ${buildTitleInstruction('hapi_change_title')}
    ${DISPLAY_TOOLS_PROMPT_HAPI_MCP}
`);

/** Resolve title + display steer for the active hub/env agentTitlePolicy (tiann/hapi#271). */
export function getHapiMcpBridgePrompt(env: NodeJS.ProcessEnv = process.env): string {
    if (!isNameOnceAgentTitlePolicy(env)) return HAPI_MCP_BRIDGE_PROMPT
    // Both policy branches carry the display block; name_once changes only the
    // title steer, never whether the agent knows the display tools exist.
    return trimIdent(`
        ${trimIdent(buildAgentTitleSteer('hapi_change_title', env))}
        ${DISPLAY_TOOLS_PROMPT_HAPI_MCP}
    `)
}
