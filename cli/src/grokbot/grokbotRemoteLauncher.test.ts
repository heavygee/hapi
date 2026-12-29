import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { GrokbotMode } from './types'

const harness = vi.hoisted(() => ({
    backends: [] as Array<Record<string, ReturnType<typeof vi.fn>>>,
    newSessionCalls: [] as unknown[],
    promptCalls: [] as unknown[],
    // Per-attempt prompt failures (shifted off the front); null succeeds.
    promptErrorQueue: [] as Array<Error | null>,
    promptStopReason: null as string | null,
    supportsResume: false,
    resumeCalls: [] as unknown[],
    resumeError: null as Error | null,
    cancelAll: vi.fn(async (_reason?: string) => {}),
    permissionGetMode: null as (() => string | undefined) | null
}))

vi.mock('./utils/grokbotBackend', () => ({
    createGrokbotBackend: vi.fn(() => {
        const backend = {
            initialize: vi.fn(async () => {}),
            newSession: vi.fn(async (config: unknown) => {
                harness.newSessionCalls.push(config)
                return `gb-session-${harness.newSessionCalls.length}`
            }),
            prompt: vi.fn(async (sessionId: string, content: unknown[], onUpdate: (message: unknown) => void) => {
                harness.promptCalls.push({ sessionId, content })
                if (harness.promptErrorQueue.length > 0) {
                    const error = harness.promptErrorQueue.shift()
                    if (error) throw error
                }
                onUpdate({ type: 'text', text: 'answer' })
                if (harness.promptStopReason !== null) {
                    onUpdate({ type: 'turn_complete', stopReason: harness.promptStopReason })
                }
            }),
            cancelPrompt: vi.fn(async () => {}),
            supportsSessionResume: vi.fn(() => harness.supportsResume),
            resumeSession: vi.fn(async (config: unknown) => {
                harness.resumeCalls.push(config)
                if (harness.resumeError) throw harness.resumeError
                return (config as { sessionId: string }).sessionId
            }),
            onStderrError: vi.fn(),
            disconnect: vi.fn(async () => {})
        }
        harness.backends.push(backend)
        return backend
    })
}))

vi.mock('@/modules/common/permission/AcpPermissionHandler', () => ({
    AcpPermissionHandler: class {
        constructor(_session: unknown, _backend: unknown, getPermissionMode: () => string | undefined) {
            harness.permissionGetMode = getPermissionMode
        }
        async cancelAll(reason?: string): Promise<void> { await harness.cancelAll(reason) }
    }
}))

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

import { ACP_INDETERMINATE_SYMBOL } from '@/agent/backends/acp/AcpStdioTransport'
import { GrokbotRemoteLauncher } from './grokbotRemoteLauncher'

function deadTransportError(message = 'ACP process exited (code=1, signal=null)'): Error {
    const error = new Error(message)
    Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true })
    return error
}

function createQueue() {
    return new MessageQueue2<GrokbotMode>((mode) => JSON.stringify(mode))
}

function createSession(sessionId: string | null, batches: Array<[string, GrokbotMode]>) {
    const queue = createQueue()
    for (const [message, mode] of batches) queue.push(message, mode)
    queue.close()
    const session = {
        path: '/tmp/grokbot-test',
        logPath: '/tmp/grokbot-test/hapi.log',
        sessionId,
        client: {
            rpcHandlerManager: { registerHandler: vi.fn() },
            flushMetadata: vi.fn(async () => true)
        },
        queue,
        onSessionFound: vi.fn((id: string) => { session.sessionId = id }),
        getPermissionMode: (): string | undefined => 'default',
        onThinkingChange: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn()
    }
    return session
}

describe('GrokbotRemoteLauncher', () => {
    afterEach(() => {
        harness.backends = []
        harness.newSessionCalls = []
        harness.promptCalls = []
        harness.promptErrorQueue = []
        harness.promptStopReason = null
        harness.supportsResume = false
        harness.resumeCalls = []
        harness.resumeError = null
        harness.cancelAll.mockReset().mockResolvedValue(undefined)
        harness.permissionGetMode = null
    })

    it('resumes the prior ACP session when the bridge advertises resume support', async () => {
        harness.supportsResume = true
        const session = createSession('gb-prior-id', [['hi', {}]])
        const launcher = new GrokbotRemoteLauncher(session as never)
        await launcher.launch()

        expect(harness.resumeCalls).toEqual([{ sessionId: 'gb-prior-id', cwd: '/tmp/grokbot-test', mcpServers: [] }])
        expect(harness.newSessionCalls).toHaveLength(0)
    })

    it('starts a fresh session when resume fails, without stranding the HAPI session', async () => {
        harness.supportsResume = true
        harness.resumeError = new Error('no such session binding')
        const session = createSession('gb-stale-id', [['hi', {}]])
        const launcher = new GrokbotRemoteLauncher(session as never)
        await launcher.launch()

        expect(harness.newSessionCalls).toHaveLength(1)
        expect(session.onSessionFound).toHaveBeenCalledWith('gb-session-1')
    })

    it('does not retry a prompt after an indeterminate (dead-transport) failure — tiann/hapi#2067 constraint #2', async () => {
        harness.promptErrorQueue = [deadTransportError()]
        const session = createSession(null, [['hi', {}]])
        const launcher = new GrokbotRemoteLauncher(session as never)
        await launcher.launch()

        // Exactly one prompt attempt: an uncertain delivery outcome must
        // never be silently resent on the caller's behalf.
        expect(harness.promptCalls).toHaveLength(1)
        const messages = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
            .map((args) => (args[0] as { type: string; message?: string }).message)
            .filter((message): message is string => typeof message === 'string')
        expect(messages.some((message) => message.includes('NOT automatically resent'))).toBe(true)
    })

    it('surfaces a timed-out turn distinctly from a plain completion', async () => {
        harness.promptStopReason = 'max_turn_requests'
        const session = createSession(null, [['hi', {}]])
        const launcher = new GrokbotRemoteLauncher(session as never)
        await launcher.launch()

        const messages = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
            .map((args) => (args[0] as { type: string; message?: string }).message)
        expect(messages.some((message) => message?.includes('no confirmed completion') || message?.includes('timed out'))).toBe(true)
    })
})
