import { withNativeSessionId } from '@hapi/protocol'
import { ApiClient, ApiSessionClient } from '@/lib'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { AgentSessionBase } from '@/agent/sessionBase'
import type { Metadata, SessionPermissionMode } from '@/api/types'
import type { GrokbotMode } from './types'

/** Remote-only HAPI session wrapper for the Grok Bot (grokbot-t3-bridge) ACP server. */
export class GrokbotSession extends AgentSessionBase<GrokbotMode> {
    readonly startedBy: 'runner' | 'terminal'

    constructor(opts: {
        api: ApiClient
        client: ApiSessionClient
        path: string
        logPath: string
        permissionMode?: SessionPermissionMode
        sessionId?: string | null
        messageQueue: MessageQueue2<GrokbotMode>
        onModeChange: (mode: 'local' | 'remote') => void
        startedBy: 'runner' | 'terminal'
    }) {
        super({
            api: opts.api,
            client: opts.client,
            path: opts.path,
            logPath: opts.logPath,
            sessionId: opts.sessionId ?? null,
            permissionMode: opts.permissionMode,
            messageQueue: opts.messageQueue,
            onModeChange: opts.onModeChange,
            mode: 'remote',
            sessionLabel: 'GrokbotSession',
            sessionIdLabel: 'Grok Bot ACP',
            // The bridge's ACP sessionId is ephemeral per process but durably
            // rebound to a persistent Grok Bot agent id in its own local
            // state (acp-session-bindings.json) — resumed with
            // `session/resume`, never `session/load` (unsupported).
            applySessionIdToMetadata: (metadata, sessionId) =>
                withNativeSessionId(metadata, 'grokbot', sessionId)
        })
        this.startedBy = opts.startedBy
    }

    sendAgentMessage = (message: unknown): void => {
        this.client.sendAgentMessage(message)
    }

    sendSessionEvent = (event: Parameters<ApiSessionClient['sendSessionEvent']>[0]): void => {
        this.client.sendSessionEvent(event)
    }
}
