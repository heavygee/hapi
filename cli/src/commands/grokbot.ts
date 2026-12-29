import chalk from 'chalk'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { Flavors } from '@hapi/protocol/modes'
import { parseRemoteAgentCommandOptions } from './agentCommandOptions'
import type { CommandDefinition } from './types'

export function parseGrokbotCommandOptions(commandArgs: string[]) {
    const options = parseRemoteAgentCommandOptions(commandArgs, Flavors.grokbot, { startingModes: ['remote'] })
    if (options.model || options.effort || options.modelReasoningEffort) {
        throw new Error('Grok Bot has no model, effort, or reasoning-effort configuration')
    }
    return { ...options, startingMode: 'remote' as const }
}

export const grokbotCommand: CommandDefinition = {
    name: 'grokbot',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        try {
            const options = parseGrokbotCommandOptions(commandArgs)
            await initializeToken()
            await maybeAutoStartServer()
            await authAndSetupMachineIfNeeded()

            const { runGrokbot } = await import('@/grokbot/runGrokbot')
            await runGrokbot(options)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) console.error(error)
            process.exit(1)
        }
    }
}
