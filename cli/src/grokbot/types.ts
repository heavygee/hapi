/**
 * Mode attached to a queued Grok Bot turn. Deliberately empty: the bridge
 * (grokbot-t3-bridge) has no model/effort axis to switch (its
 * `session/set_config_option` 'model' category rebinds the ACP session to a
 * DIFFERENT Grok Bot agent/persona, not an LLM choice on one agent — out of
 * scope for v1, see tiann/hapi#2067) and advertises
 * `promptCapabilities.image: false`, so attachments never upgrade to inline
 * image content blocks the way DSH's do.
 */
export type GrokbotMode = Record<string, never>

export function grokbotMode(): GrokbotMode {
    return {}
}
