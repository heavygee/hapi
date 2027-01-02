import { getBuiltinSlashCommands } from '@hapi/protocol/slashCommands'
import type { SlashCommand } from '@hapi/protocol/apiTypes'

export const MUSEAI_SLASH_COMMANDS = getBuiltinSlashCommands('museai')

export function normalizeMuseaiSlashCommandName(name: string): string {
    return name.trim().replace(/^\/+/, '')
}

export function museaiSlashCommandsFromAdvertised(
    commands: Array<{ name: string; description?: string }>
): Array<{ name: string; description?: string }> {
    return commands
        .map((command) => ({
            name: normalizeMuseaiSlashCommandName(command.name),
            description: command.description
        }))
        .filter((command) => command.name.length > 0)
}

export function museaiSlashCommandCatalog(
    advertised: Array<{ name: string; description?: string }>
): SlashCommand[] {
    const live = museaiSlashCommandsFromAdvertised(advertised)
    if (live.length === 0) return MUSEAI_SLASH_COMMANDS.map((command) => ({ ...command }))
    return live.map((command) => ({
        name: command.name,
        ...(command.description ? { description: command.description } : {}),
        source: 'builtin' as const
    }))
}
