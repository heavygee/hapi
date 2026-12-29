import { AcpSdkBackend } from '@/agent/backends/acp'

type GrokbotAcpEnvironment = Record<string, string | undefined>

function filterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    return Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    )
}

function parseArgsJson(raw: string): string[] {
    let value: unknown
    try {
        value = JSON.parse(raw)
    } catch {
        throw new Error('HAPI_GROKBOT_ACP_ARGS_JSON must be a JSON array of strings')
    }
    if (!Array.isArray(value) || value.some((arg) => typeof arg !== 'string')) {
        throw new Error('HAPI_GROKBOT_ACP_ARGS_JSON must be a JSON array of strings')
    }
    return value
}

/**
 * Default ACP entrypoint: `CallMeHFK/grokbot-t3-bridge` (v0.2.1, MIT) is not
 * npm-published — the operator clones it (e.g. to `~/.grokbot-bridge`) and
 * must put its `grokbot-acp` wrapper script on PATH, or set
 * HAPI_GROKBOT_ACP_COMMAND to the absolute path. The wrapper takes no CLI
 * flags; all configuration (which Grok Bot agent to bind, voice/widget
 * opt-ins) is environment-driven.
 */
export const GROKBOT_DEFAULT_ACP_COMMAND = 'grokbot-acp'
export const GROKBOT_DEFAULT_ACP_ARGS: string[] = []

export function resolveGrokbotAcpCommand(env: GrokbotAcpEnvironment = process.env): {
    command: string
    args: string[]
} {
    const command = env.HAPI_GROKBOT_ACP_COMMAND?.trim() || GROKBOT_DEFAULT_ACP_COMMAND
    if (env.HAPI_GROKBOT_ACP_ARGS_JSON?.trim()) {
        return { command, args: parseArgsJson(env.HAPI_GROKBOT_ACP_ARGS_JSON.trim()) }
    }
    return { command, args: GROKBOT_DEFAULT_ACP_ARGS }
}

/**
 * The bridge's keyring decrypt step (`decryptViaKeyring`, grokbot-acp.mjs)
 * falls back to a hardcoded `unix:path=/run/user/1000/bus` only when
 * `DBUS_SESSION_BUS_ADDRESS` is unset — a footgun on any host where the
 * operator's user is not uid 1000 (verified against the bridge source; not
 * configurable there). Compute the real per-user default here instead of
 * forking the bridge for it; an already-set value (shell profile, systemd
 * unit) always wins.
 */
export function grokbotDbusSessionBusOverlay(
    env: GrokbotAcpEnvironment = process.env
): Record<string, string> {
    if (env.DBUS_SESSION_BUS_ADDRESS?.trim()) return {}
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    if (uid === null) return {}
    return { DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus` }
}

export function createGrokbotBackend(env: NodeJS.ProcessEnv = process.env): AcpSdkBackend {
    const { command, args } = resolveGrokbotAcpCommand(env)
    return new AcpSdkBackend({
        command,
        args,
        env: filterEnv({ ...env, ...grokbotDbusSessionBusOverlay(env) }),
        flavor: 'grokbot',
        // Without this, the bridge's local-tool-permission / auto-review /
        // form interactive events all silently fall back to a plain-text
        // "handle this in the desktop app" notice (verified against the
        // bridge's `resolveInteractive`: the elicitation-capability check
        // gates ALL THREE interactive types, not just forms) — unusable for
        // HAPI's own permission UI without this.
        elicitationForm: true
    })
}
