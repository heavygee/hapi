import React from 'react'
import { logger } from '@/ui/logger'
import { convertAgentMessage } from '@/agent/messageConverter'
import type { AgentMessage, PromptContent } from '@/agent/types'
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason
} from '@/modules/common/remote/RemoteLauncherBase'
import { RemoteModeDisplay } from '@/ui/ink/RemoteModeDisplay'
import { AcpPermissionHandler } from '@/modules/common/permission/AcpPermissionHandler'
import { isAcpIndeterminateError } from '@/agent/backends/acp/AcpStdioTransport'
import { createGrokbotBackend } from './utils/grokbotBackend'
import type { GrokbotSession } from './session'

/**
 * Drives one Grok Bot ACP session over `grokbot-t3-bridge`.
 *
 * Deliberately much smaller than DshRemoteLauncher: the bridge has no
 * model/effort config options to track or roll back (tiann/hapi#2067 scopes
 * multi-bot/persona routing as a follow-up), and it never reads an
 * `mcpServers` list passed to `session/new`/`session/resume` (verified
 * against grokbot-acp.mjs 0.2.1 — the field is accepted and silently
 * dropped), so no HAPI MCP bridge is mounted for it.
 *
 * Also does not carry DSH's "implicit session end" detection: that exists
 * because a *custom* dsh wrapper may close its session on `session/cancel`
 * without exiting. The upstream grokbot-acp `session/cancel` handler only
 * flips an in-memory `cancelled` flag — the session is never torn down — so
 * there is nothing to detect.
 */
export class GrokbotRemoteLauncher extends RemoteLauncherBase {
    private backend: ReturnType<typeof createGrokbotBackend> | null = null
    private permissionHandler: AcpPermissionHandler | null = null
    private abortController = new AbortController()
    /** Bumped at the top of every handleAbort; lets the respawn branch detect
     * an abort that landed while the replacement session was being created. */
    private abortGeneration = 0
    /** Bumped alongside abortGeneration for terminal aborts only (exit,
     * switch-to-local, kill): those reset the pending queue, so the loop's
     * mid-prep batch checks must drop instead of requeueing. */
    private terminalAbortCount = 0
    /** ACP session id on the CURRENT backend — swapped by every respawn so
     * the main loop and abort path never act on a stale one. */
    private acpSessionId: string | null = null
    /** Guards against concurrent backend rebuilds (prompt retry vs abort). */
    private respawnInProgress = false

    constructor(private readonly session: GrokbotSession) {
        super(process.env.DEBUG ? session.logPath : undefined)
    }

    async launch(): Promise<RemoteLauncherExitReason> {
        return this.start({ onExit: () => this.handleExitFromUi() })
    }

    async kill(): Promise<void> {
        if (!this.backend) return
        await this.runAbortUnderBarrier(() => this.handleAbort(true))
    }

    protected createDisplay(context: RemoteLauncherDisplayContext): React.ReactElement {
        return React.createElement(RemoteModeDisplay, {
            ...context,
            agentLabel: 'Grok Bot'
        })
    }

    protected async runMainLoop(): Promise<void> {
        await this.establishBackend()

        this.setupAbortHandlers(this.session.client.rpcHandlerManager, {
            onAbort: () => this.handleAbort(),
            onSwitch: () => this.handleExitFromUi()
        }, () => this.abortController.abort(),
        () => { if (this.abortController.signal.aborted) this.abortController = new AbortController() })

        while (!this.shouldExit) {
            await this.waitForAbortBarrier();
            if (this.shouldExit) break
            const signal = this.abortController.signal
            const batch = await this.session.queue.waitForDeferredBatch(signal)
            if (!batch) {
                if (signal.aborted && !this.shouldExit) continue
                break
            }
            let batchSettled = false
            const requeue = () => {
                if (!this.session.queue.isClosed()) {
                    this.session.queue.unshiftBatch(batch)
                    batchSettled = true
                }
            }
            try {
            if (this.shouldExit) break

            const generationAtDequeue = this.abortGeneration
            const terminalAbortsAtDequeue = this.terminalAbortCount

            if (!this.backend || !this.acpSessionId) {
                let reconnected = false
                try {
                    await this.respawnBackend()
                    reconnected = true
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    logger.warn('[grokbot-acp] reconnect failed', { message })
                    this.session.sendSessionEvent({ type: 'message', message: `Grok Bot reconnect failed: ${message}` })
                    this.messageBuffer.addMessage(`Grok Bot reconnect failed: ${message}`, 'status')
                }
                if (!reconnected) {
                    if (generationAtDequeue !== this.abortGeneration
                        && !this.shouldExit
                        && terminalAbortsAtDequeue === this.terminalAbortCount) {
                        requeue()
                        this.messageBuffer.addMessage('Aborted while reconnecting the Grok Bot session; the queued message will run after the stop settles', 'status')
                    }
                    if (this.session.queue.size() === 0 && !this.shouldExit) {
                        this.session.sendSessionEvent({ type: 'ready' })
                    }
                    continue
                }
                if (generationAtDequeue !== this.abortGeneration) {
                    if (!this.shouldExit && terminalAbortsAtDequeue === this.terminalAbortCount) {
                        requeue()
                        this.messageBuffer.addMessage('Aborted while reconnecting the Grok Bot session; the queued message will run after the stop settles', 'status')
                    } else {
                        this.messageBuffer.addMessage('Aborted while reconnecting the Grok Bot session; dropping the queued message', 'status')
                    }
                    if (this.session.queue.size() === 0 && !this.shouldExit) {
                        this.session.sendSessionEvent({ type: 'ready' })
                    }
                    continue
                }
            }

            const backend = this.backend!
            const acpSessionId = this.acpSessionId!

            // Attachments are already folded into batch.message as `@path`
            // references (session.onUserMessage, via formatGrokbotUserMessage)
            // — the bridge advertises no inline image capability.
            const prompt: PromptContent[] = [{ type: 'text', text: batch.message }]

            this.session.onThinkingChange(true)
            batchSettled = true
            this.session.queue.commitBatch(batch)
            this.messageBuffer.addMessage(batch.message, 'user')

            let failureMessage: string | null = null
            try {
                await backend.prompt(acpSessionId, prompt, (message) => this.handleAgentMessage(message))
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                logger.warn('[grokbot-acp] prompt failed', { message })
                if (isAcpIndeterminateError(error)) {
                    // The transport closed before a stopReason arrived: the
                    // bridge's own cloud send may or may not have reached
                    // Grok Bot. Per tiann/hapi#2067 constraint #2, an
                    // uncertain delivery outcome is never silently retried —
                    // surface it and let the NEXT message use the
                    // respawned backend; this batch is not resent.
                    failureMessage = `Grok Bot connection was lost mid-turn; delivery is unknown, so this message was NOT automatically resent: ${message}`
                    try {
                        await this.respawnBackend()
                    } catch (respawnError) {
                        const reconnectMessage = respawnError instanceof Error ? respawnError.message : String(respawnError)
                        logger.warn('[grokbot-acp] reconnect after indeterminate prompt failed', { message: reconnectMessage })
                    }
                } else {
                    failureMessage = `Grok Bot prompt failed: ${message}`
                }
            }
            if (failureMessage !== null) {
                this.session.sendSessionEvent({ type: 'message', message: failureMessage })
                this.messageBuffer.addMessage(failureMessage, 'status')
            }
            this.session.onThinkingChange(false)
            await this.permissionHandler?.cancelAll('Prompt finished')
            if (this.session.queue.size() === 0 && !this.shouldExit) {
                this.session.sendSessionEvent({ type: 'ready' })
            }
            } finally {
                if (!batchSettled) {
                    this.session.queue.releaseBatch(batch)
                }
            }
        }
    }

    /**
     * Create a grokbot backend and drive it to a live ACP session:
     * initialize → resume-or-new → pin + flush grokbotSessionId → permission
     * handler. Shared by the initial launch and post-death respawns.
     */
    private async establishBackend(): Promise<void> {
        const backend = createGrokbotBackend(process.env)
        this.backend = backend
        this.acpSessionId = null
        backend.onStderrError((error) => {
            logger.debug('[grokbot-acp] stderr error', error)
            this.session.sendSessionEvent({ type: 'message', message: error.message })
            this.messageBuffer.addMessage(error.message, 'status')
        })

        await backend.initialize()
        const resumeSessionId = this.session.sessionId
        let acpSessionId: string
        if (resumeSessionId && backend.supportsSessionResume()) {
            try {
                acpSessionId = await backend.resumeSession({
                    sessionId: resumeSessionId,
                    cwd: this.session.path,
                    // The bridge never reads this (verified: no `mcpServers`
                    // reference anywhere in grokbot-acp.mjs) — passed empty
                    // to satisfy the shared AgentSessionConfig shape.
                    mcpServers: []
                })
                this.messageBuffer.addMessage('Grok Bot session resumed', 'status')
            } catch (error) {
                // The bridge's on-disk session→agent binding may be gone
                // (cleared state, different account): start fresh instead of
                // stranding the HAPI session. Per tiann/hapi#2067 constraint
                // #5, the bridge exposes no transcript-gap markers across
                // this boundary — a fresh session is a known, honest
                // limitation (documented in docs/guide/agents.md), not a
                // silent claim of full history continuity.
                const message = error instanceof Error ? error.message : String(error)
                logger.warn('[grokbot-acp] session/resume failed; starting a fresh session', { message })
                acpSessionId = await backend.newSession({ cwd: this.session.path, mcpServers: [] })
                this.messageBuffer.addMessage('Grok Bot resume failed; started a fresh session (prior transcript is not replayed — bridge has no gap-aware resume)', 'status')
            }
        } else {
            acpSessionId = await backend.newSession({ cwd: this.session.path, mcpServers: [] })
        }
        this.acpSessionId = acpSessionId
        this.session.onSessionFound(acpSessionId)
        const flushed = await this.session.client.flushMetadata()
        if (!flushed) {
            logger.warn(`[grokbot-acp] grokbotSessionId metadata write did not ACK within the flush window (acpSessionId=${acpSessionId})`)
        }

        this.permissionHandler = new AcpPermissionHandler(
            this.session.client,
            backend,
            () => this.session.getPermissionMode(),
            {}
        )
    }

    private async respawnBackend(): Promise<void> {
        if (this.respawnInProgress) {
            throw new Error('Grok Bot reconnect already in progress')
        }
        this.respawnInProgress = true
        try {
            this.session.sendSessionEvent({ type: 'message', message: 'Grok Bot connection lost; reconnecting…' })
            this.messageBuffer.addMessage('Grok Bot connection lost; reconnecting…', 'status')
            const deadBackend = this.backend
            const deadPermissionHandler = this.permissionHandler
            this.backend = null
            this.acpSessionId = null
            this.permissionHandler = null
            try {
                await deadPermissionHandler?.cancelAll('Grok Bot connection lost')
            } catch (error) {
                logger.debug('[grokbot-acp] permission cancelAll during reconnect failed', error)
            }
            try {
                await deadBackend?.disconnect()
            } catch (error) {
                logger.debug('[grokbot-acp] disconnect of dead backend failed', error)
            }
            await this.establishBackend()
        } catch (error) {
            const partial = this.backend
            this.backend = null
            this.acpSessionId = null
            try {
                await partial?.disconnect()
            } catch (disconnectError) {
                logger.debug('[grokbot-acp] disconnect of partial backend failed', disconnectError)
            }
            throw error
        } finally {
            this.respawnInProgress = false
        }
    }

    protected async cleanup(): Promise<void> {
        this.clearAbortHandlers(this.session.client.rpcHandlerManager)
        await this.permissionHandler?.cancelAll('Session ended')
        this.permissionHandler = null
        await this.backend?.disconnect()
        this.backend = null
    }

    private handleAgentMessage(message: AgentMessage): void {
        const converted = convertAgentMessage(message)
        if (converted) this.session.sendAgentMessage(converted)

        switch (message.type) {
            case 'text':
                if (message.live) break
                this.messageBuffer.addMessage(message.text, 'assistant')
                break
            case 'generated_image':
                this.messageBuffer.addMessage(`Generated image: ${message.fileName}`, 'assistant')
                break
            case 'error':
                this.messageBuffer.addMessage(message.message, 'status')
                break
            case 'turn_complete':
                // Verified against grokbot-acp.mjs 0.2.1 `handlePrompt`: the
                // bridge polls its own cloud transcript (3s interval, 15s
                // quiet grace, 10min cap) rather than faking completion from
                // an HTTP accept or first chunk (tiann/hapi#2067 constraint
                // #1) — but a reply that goes quiet for >15s mid-answer can
                // still be cut early, and `max_turn_requests` means the poll
                // gave up with no confirmed completion at all. Both are
                // surfaced honestly rather than shown as a plain "Turn
                // complete".
                if (message.stopReason === 'max_turn_requests') {
                    this.session.sendSessionEvent({
                        type: 'message',
                        message: 'Grok Bot turn timed out waiting for a confirmed completion (no reply after 10 minutes of polling).'
                    })
                    this.messageBuffer.addMessage('Turn timed out: no confirmed completion', 'status')
                } else if (message.stopReason === 'refusal') {
                    this.messageBuffer.addMessage('Grok Bot declined this turn', 'status')
                } else {
                    this.messageBuffer.addMessage('Turn complete', 'status')
                }
                break
            case 'usage':
            case 'reasoning':
            case 'tool_call':
            case 'tool_result':
            case 'plan':
            case 'round_summary':
                break
            default: {
                const _exhaustive: never = message
                return _exhaustive
            }
        }
    }

    private async handleAbort(leavingRemote = false): Promise<void> {
        this.abortGeneration += 1
        if (leavingRemote) this.terminalAbortCount += 1
        this.abortController.abort()
        this.abortController = new AbortController()
        try {
            if (this.backend && this.session.sessionId) {
                await this.backend.cancelPrompt(this.session.sessionId)
            }
            await this.permissionHandler?.cancelAll('User aborted')
        } finally {
            if (leavingRemote) {
                this.session.queue.reset()
            }
        }
        this.session.sendSessionEvent({ type: 'message', message: 'Session aborted' })
        this.session.onThinkingChange(false)
        this.messageBuffer.addMessage('Turn aborted', 'status')
    }

    private async handleExitFromUi(): Promise<void> {
        await this.requestExit('exit', () => this.handleAbort(true))
    }
}
