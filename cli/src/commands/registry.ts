import chalk from 'chalk'
import { hubCommand } from './hub'
import { helpCommand } from './help'
import type { CommandContext, CommandDefinition } from './types'

// Gemini CLI was sunset (Google stopped serving the consumer Gemini CLI on
// 2026-06-18) so the agent is no longer launchable. Keep an explicit tombstone
// command so `hapi gemini` explains why the agent is no longer available.
const removedGeminiCommand: CommandDefinition = {
    name: 'gemini',
    requiresRuntimeAssets: false,
    run: async () => {
        console.error(
            chalk.red('Error:'),
            'Gemini CLI is no longer supported and cannot be launched (Google sunset the consumer Gemini CLI on 2026-06-18). Existing Gemini sessions remain viewable in the web UI.'
        )
        process.exit(1)
    }
}

const commandMap = new Map<string, () => Promise<CommandDefinition>>([
    ['ack-blocked', async () => (await import('./ackBlocked')).ackBlockedCommand],
    ['agy', async () => (await import('./agy')).agyCommand],
    ['auth', async () => (await import('./auth')).authCommand],
    ['attach', async () => (await import('./attach')).attachCommand],
    ['detach', async () => (await import('./attach')).detachCommand],
    ['codex-desktop', async () => (await import('./codexDesktop')).codexDesktopCommand],
    ['claude', async () => (await import('./claude')).claudeCommand],
    ['connect', async () => (await import('./connect')).connectCommand],
    ['codex', async () => (await import('./codex')).codexCommand],
    ['dsh', async () => (await import('./dsh')).dshCommand],
    ['museai', async () => (await import('./museai')).museaiCommand],
    ['cursor', async () => (await import('./cursor')).cursorCommand],
    ['gemini', async () => removedGeminiCommand],
    ['grok', async () => (await import('./grok')).grokCommand],
    ['kimi', async () => (await import('./kimi')).kimiCommand],
    ['copilot', async () => (await import('./copilot')).copilotCommand],
    ['opencode', async () => (await import('./opencode')).opencodeCommand],
    ['pi', async () => (await import('./pi')).piCommand],
    ['mcp', async () => (await import('./mcp')).mcpCommand],
    ['mcp-proxy', async () => (await import('./mcpProxy')).mcpProxyCommand],
    ['hub', async () => (await import('./hub')).hubCommand],
    ['server', async () => ({ ...(await import('./hub')).hubCommand, name: 'server' })],
    // Fork-only Layer B finalize (#359): compiled-binary entry for systemd-run
    // oneshot outside the hub cgroup (Codex P1 on heavygee/hapi#360).
    ['layer-b-finalize', async () => (await import('./layerBFinalize')).layerBFinalizeCommand],
    ['hook-forwarder', async () => (await import('./hookForwarder')).hookForwarderCommand],
    ['doctor', async () => (await import('./doctor')).doctorCommand],
    ['resume', async () => (await import('./resume')).resumeCommand],
    ['runner', async () => (await import('./runner')).runnerCommand],
    ['notify', async () => (await import('./notify')).notifyCommand],
    ['link-pr', async () => (await import('./linkPr')).linkPrCommand],
    ['ping-peer', async () => (await import('./pingPeer')).pingPeerCommand],
    ['inspect-peer', async () => (await import('./inspectPeer')).inspectPeerCommand],
    ['link-issue', async () => (await import('./linkIssue')).linkIssueCommand],
    ['spawn-peer', async () => (await import('./spawnPeer')).spawnPeerCommand],
    // Fork-only: upstream's lazy-map rewrite has no search-content entry.
    // Dropping it costs a served CLI command while still typechecking.
    ['search-content', async () => (await import('./searchContent')).searchContentCommand],
    ['set-mode', async () => (await import('./setMode')).setModeCommand],
    ['ferry', async () => (await import('./ferry')).ferryCommand],
    ['job', async () => (await import('./job')).jobCommand],
    ['usage', async () => (await import('./usage')).usageCommand],
    // Fork-only commands. Upstream's lazy-map rewrite has no entries for these,
    // and resolveCommand only consults commandMap, so omitting them silently
    // unregisters served CLI commands while still typechecking. `version` is
    // needed as a bare word: runCli handles -v/--version before resolveCommand
    // but not `hapi version`, which the fork's own help documents (semver,
    // artifact generation, hub target, skew). `help` is already covered there.
    ['archive-peer', async () => (await import('./archivePeer')).archivePeerCommand],
    ['display-links', async () => (await import('./displayLinks')).displayLinksCommand],
    ['link-issue', async () => (await import('./linkIssue')).linkIssueCommand],
    ['search-peers', async () => (await import('./searchPeers')).searchPeersCommand],
    ['help', async () => helpCommand],
    ['version', async () => (await import('./version')).versionCommand],
])

export async function resolveCommand(args: string[]): Promise<{ command: CommandDefinition; context: CommandContext } | null> {
    const subcommand = args[0]
    const loadCommand = subcommand ? commandMap.get(subcommand) : undefined
    if (!loadCommand) return null
    const command = await loadCommand()

    return {
        command,
        context: {
            args,
            subcommand,
            commandArgs: args.slice(1),
        },
    }
}
