import chalk from 'chalk'
import { agyCommand } from './agy'
import { authCommand } from './auth'
import { claudeCommand } from './claude'
import { codexCommand } from './codex'
import { dshCommand } from './dsh'
import { cursorCommand } from './cursor'
import { connectCommand } from './connect'
import { runnerCommand } from './runner'
import { resumeCommand } from './resume'
import { doctorCommand } from './doctor'
import { kimiCommand } from './kimi'
import { copilotCommand } from './copilot'
import { grokCommand } from './grok'
import { opencodeCommand } from './opencode'
import { piCommand } from './pi'
import { hookForwarderCommand } from './hookForwarder'
import { mcpCommand } from './mcp'
import { mcpProxyCommand } from './mcpProxy'
import { notifyCommand } from './notify'
import { linkPrCommand } from './linkPr'
import { hubCommand } from './hub'
import { pingPeerCommand } from './pingPeer'
import { inspectPeerCommand } from './inspectPeer'
import { archivePeerCommand } from './archivePeer'
import { helpCommand } from './help'
import { jobCommand } from './job'
import { spawnPeerCommand } from './spawnPeer'
import { displayLinksCommand } from './displayLinks'
import { versionCommand } from './version'
import { searchPeersCommand } from './searchPeers'
import { searchContentCommand } from './searchContent'
import { linkIssueCommand } from './linkIssue'
import { setModeCommand } from './setMode'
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
    ['agy', async () => (await import('./agy')).agyCommand],
    ['auth', async () => (await import('./auth')).authCommand],
    ['attach', async () => (await import('./attach')).attachCommand],
    ['detach', async () => (await import('./attach')).detachCommand],
    ['claude', async () => (await import('./claude')).claudeCommand],
    ['connect', async () => (await import('./connect')).connectCommand],
    ['codex', async () => (await import('./codex')).codexCommand],
    ['dsh', async () => (await import('./dsh')).dshCommand],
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
    ['hook-forwarder', async () => (await import('./hookForwarder')).hookForwarderCommand],
    ['doctor', async () => (await import('./doctor')).doctorCommand],
    ['resume', async () => (await import('./resume')).resumeCommand],
    ['runner', async () => (await import('./runner')).runnerCommand],
    ['notify', async () => (await import('./notify')).notifyCommand],
    ['link-pr', async () => (await import('./linkPr')).linkPrCommand],
    ['ping-peer', async () => (await import('./pingPeer')).pingPeerCommand],
    ['inspect-peer', async () => (await import('./inspectPeer')).inspectPeerCommand],
    ['spawn-peer', async () => (await import('./spawnPeer')).spawnPeerCommand],
    // Fork-only: upstream's lazy-map rewrite has no search-content entry.
    // Dropping it costs a served CLI command while still typechecking.
    ['search-content', async () => (await import('./searchContent')).searchContentCommand],
    ['set-mode', async () => (await import('./setMode')).setModeCommand],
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
