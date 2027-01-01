import { hashObject } from '@/utils/deterministicJson'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler'
import { registerLocalHandoffHandler } from '@/agent/localHandoff'
import { createRunnerLifecycle, setControlledByUser } from '@/agent/runnerLifecycle'
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { logger } from '@/ui/logger'
import type { AgentState, SessionPermissionMode } from '@/api/types'
import { GrokbotRemoteLauncher } from './grokbotRemoteLauncher'
import { GrokbotSession } from './session'
import { grokbotMode, type GrokbotMode } from './types'
import { formatGrokbotUserMessage } from './utils/grokbotPromptContent'

/**
 * Grok Bot is a remote cloud agent VM session with no local workspace to
 * fork, rewind, or run local tools against (tiann/hapi#2067 constraints #3
 * and the `rewind*`/`fork*` fields nulled in shared/src/flavors.ts): the
 * metadata override below pins `capabilities.terminal: false` the same way
 * attached/desktop Codex sessions do (cli/src/codex/shared/attached.ts),
 * since there is no central per-flavor map for it
 * (web/src/utils/terminalSupport.ts defaults to `true`).
 */
const GROKBOT_METADATA_OVERRIDES = { capabilities: { terminal: false } } as const

export async function runGrokbot(opts: {
    startedBy?: 'runner' | 'terminal'
    startingMode?: 'remote'
    existingSessionId?: string
    resumeSessionId?: string
    /** Fresh machine-spawn stub (`--hapi-session-id`); adopt via bootstrapSession. */
    reservedSessionId?: string
    permissionMode?: string
    workingDirectory?: string
} = {}): Promise<void> {
    const workingDirectory = opts.workingDirectory ?? getInvokedCwd()
    const startedBy = opts.startedBy ?? 'terminal'
    const startingMode = 'remote' as const
    const initialState: AgentState = {
        controlledByUser: false,
        startingMode
    }

    const bootstrap = opts.existingSessionId
        ? await bootstrapExistingSession({
            sessionId: opts.existingSessionId,
            flavor: 'grokbot',
            startedBy,
            workingDirectory,
            metadataOverrides: GROKBOT_METADATA_OVERRIDES
        })
        : await bootstrapSession({
            flavor: 'grokbot',
            startedBy,
            workingDirectory,
            agentState: initialState,
            reservedSessionId: opts.reservedSessionId,
            metadataOverrides: GROKBOT_METADATA_OVERRIDES
        })
    const { api, session, sessionInfo } = bootstrap
    setControlledByUser(session, startingMode)

    const queue = new MessageQueue2<GrokbotMode>((mode) => hashObject(mode))
    const sessionRef: { current: GrokbotSession | null } = { current: null }
    const launcherRef: { current: GrokbotRemoteLauncher | null } = { current: null }

    session.onUserMessage((message, localId) => {
        queue.push(
            formatGrokbotUserMessage(message.content.text, message.content.attachments),
            grokbotMode(),
            localId
        )
    })
    session.onCancelQueuedMessage((localId) => queue.cancelByLocalId(localId))

    const lifecycle = createRunnerLifecycle({
        session,
        logTag: 'grokbot',
        stopKeepAlive: () => sessionRef.current?.stopKeepAlive(),
        onBeforeClose: () => launcherRef.current?.kill()
    })
    lifecycle.registerProcessHandlers()
    registerKillSessionHandler(session.rpcHandlerManager, lifecycle, session)
    registerLocalHandoffHandler(session.rpcHandlerManager, lifecycle)

    const grokbotSession = new GrokbotSession({
        api,
        client: session,
        path: workingDirectory,
        logPath: logger.getLogPath(),
        permissionMode: opts.permissionMode as SessionPermissionMode | undefined,
        sessionId: opts.resumeSessionId ?? sessionInfo.metadata?.grokbotSessionId,
        messageQueue: queue,
        onModeChange: () => {},
        startedBy
    })
    const launcher = new GrokbotRemoteLauncher(grokbotSession)
    sessionRef.current = grokbotSession
    launcherRef.current = launcher

    let crashed = false
    try {
        await launcher.launch()
    } catch (error) {
        crashed = true
        lifecycle.markCrash(error)
    } finally {
        if (!crashed) lifecycle.setSessionEndReason('completed')
        await lifecycle.cleanupAndExit()
    }
}
