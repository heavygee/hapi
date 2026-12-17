import chalk from 'chalk'
import { HAPI_SESSION_ID_ENV } from '@/agent/hapiSessionEnv'
import { initializeToken } from '@/ui/tokenInit'
import { AckBlockedError, acknowledgeSessionBlocked } from '@/modules/ackBlocked/ackBlocked'
import type { CommandDefinition } from './types'

function showHelp(): void {
    console.log(`
${chalk.bold('hapi ack-blocked')} - Clear THIS session's own self-reported block

${chalk.bold('Usage:')}
  hapi ack-blocked "<reason>"

${chalk.bold('Notes:')}
  Same route the web "Mark unblocked" dialog uses (PUT /sessions/:id/blocked-ack).
  Reason is required — a dismissal with no rationale is exactly what that
  endpoint exists to prevent.
  Own session only (targets ${HAPI_SESSION_ID_ENV}); refuses if this session
  is not currently self-reporting a block via its AGENT_NOTIFY_SUMMARY footer
  (blocked / stalled / needs_decision / needs_review / failed / ...).

${chalk.bold('Env:')}
  ${HAPI_SESSION_ID_ENV} (exported into agent shells)
  HAPI_API_URL / CLI_API_TOKEN (or ~/.hapi/settings.json via \`hapi auth login\`)
`)
}

export async function handleAckBlockedCommand(args: string[]): Promise<void> {
    if (args.includes('--help') || args.includes('-h')) {
        showHelp()
        return
    }

    const reason = args[0]?.trim()
    if (!reason || args.length > 1) {
        showHelp()
        throw new AckBlockedError('bad_args', 'usage: hapi ack-blocked "<reason>"')
    }

    const sessionId = process.env[HAPI_SESSION_ID_ENV]?.trim()
    if (!sessionId) {
        throw new AckBlockedError(
            'bad_args',
            `${HAPI_SESSION_ID_ENV} is not set (run inside a HAPI session).`
        )
    }

    await initializeToken()

    const result = await acknowledgeSessionBlocked({ sessionId, reason })
    console.log(chalk.green(
        `hapi ack-blocked: OK - cleared ${result.clearedStatus} on ${result.sessionId} (key=${result.observedKey})`
    ))
}

export const ackBlockedCommand: CommandDefinition = {
    name: 'ack-blocked',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            await handleAckBlockedCommand(commandArgs)
        } catch (error) {
            if (error instanceof AckBlockedError) {
                console.error(chalk.red('hapi ack-blocked:'), error.message)
                process.exit(error.code === 'bad_args' ? 2 : 1)
            }
            console.error(
                chalk.red('hapi ack-blocked:'),
                error instanceof Error ? error.message : 'Unknown error'
            )
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
