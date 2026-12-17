import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { getToolCallId } from '@hapi/protocol/messages'
import { Store } from './index'

function makeStore(): Store {
    return new Store(':memory:')
}

function makeSession(store: Store, tag: string) {
    return store.sessions.getOrCreateSession(tag, { path: `/tmp/${tag}` }, null, 'default')
}

type ToolCallFields = {
    name?: string
    input?: unknown
    status?: string
    nativeTitle?: string
    nativeKind?: string
    nativeName?: string
    nativeArgs?: unknown
    progress?: unknown
}

function toolCallContent(callId: string, fields: ToolCallFields = {}): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: {
                type: 'tool-call',
                callId,
                name: fields.name ?? 'Read',
                ...(fields.input !== undefined ? { input: fields.input } : {}),
                ...(fields.status !== undefined ? { status: fields.status } : {}),
                ...(fields.nativeTitle !== undefined ? { nativeTitle: fields.nativeTitle } : {}),
                ...(fields.nativeKind !== undefined ? { nativeKind: fields.nativeKind } : {}),
                ...(fields.nativeName !== undefined ? { nativeName: fields.nativeName } : {}),
                ...(fields.nativeArgs !== undefined ? { nativeArgs: fields.nativeArgs } : {}),
                ...(fields.progress !== undefined ? { progress: fields.progress } : {})
            }
        }
    }
}

function agentMessageContent(text: string): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'message', message: text }
        }
    }
}

function toolCallResultContent(callId: string, output: unknown): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'tool-call-result', callId, output }
        }
    }
}

function claudeAssistantContent(blocks: unknown[], extra: Record<string, unknown> = {}): unknown {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                message: { role: 'assistant', content: blocks },
                ...extra
            }
        }
    }
}

function claudeUserContent(blocks: unknown[], extra: Record<string, unknown> = {}): unknown {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'user',
                message: { role: 'user', content: blocks },
                ...extra
            }
        }
    }
}

describe('getLiveToolWork', () => {
    it('reports open ACP tool calls until their result lands', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-open')

        // Empty session: nothing to wait on.
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { status: 'in_progress' }), 'call-1')
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        // Agent chatter between the call and now does not settle it.
        store.messages.addMessage(session.id, agentMessageContent('still working'))
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        store.messages.addMessage(session.id, toolCallResultContent('call-1', 'done'))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('closes every call at a human turn for ACP sessions', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-user-turn')

        store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { status: 'in_progress' }), 'call-1')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'new prompt' } })

        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('treats a terminal-status ACP call as settled even without a result row', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-terminal')

        store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { status: 'completed' }), 'call-1')
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('reports open claude tool_use pairs until the matching tool_result lands', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-claude-open')

        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'text', text: 'let me check' }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'sleep 60' } }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        // A tool-result carrier continues the turn but settles the call.
        store.messages.addMessage(session.id, claudeUserContent([
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'ran' }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        // A second open call re-opens the work; an unrelated result walks past.
        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-2', name: 'Read', input: { path: '/a' } }
        ]))
        store.messages.addMessage(session.id, toolCallResultContent('other-flavor', 'unrelated'))
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        store.messages.addMessage(session.id, claudeUserContent([
            { type: 'tool_result', tool_use_id: 'tu-2', content: 'read' }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('closes claude tool_use at a human turn or a prompt-shaped user row', () => {
        const store = makeStore()
        const sessionHuman = makeSession(store, 'live-work-claude-human-row')
        store.messages.addMessage(sessionHuman.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }
        ]))
        store.messages.addMessage(sessionHuman.id, { role: 'user', content: { type: 'text', text: 'stop' } })
        expect(store.messages.getLiveToolWork(sessionHuman.id)).toBe(false)

        const sessionPrompt = makeSession(store, 'live-work-claude-prompt-row')
        store.messages.addMessage(sessionPrompt.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }
        ]))
        // A claude user passthrough row with no tool_result is a human prompt.
        store.messages.addMessage(sessionPrompt.id, claudeUserContent([
            { type: 'text', text: 'do something else' }
        ]))
        expect(store.messages.getLiveToolWork(sessionPrompt.id)).toBe(false)
        store.close()
    })

    it('stops at a claude turn-end result row, with newer open calls still detected', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-claude-result')

        const claudeResult = (isError = false): unknown => ({
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, result: 'done', uuid: 'r1' }
            }
        })

        // Finished turn: open-looking call below the turn's result row is closed.
        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-dead', name: 'Bash', input: {} }
        ]))
        // No tool_result ever landed (interrupted turn) — the result row still
        // proves the turn ended.
        store.messages.addMessage(session.id, claudeResult(true))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        // A newer round opens work again, regardless of the older result row.
        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-live', name: 'Bash', input: {} }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)
        store.close()
    })

    it('ignores hidden claude passthrough rows (sidechain/meta)', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-claude-hidden')

        store.messages.addMessage(session.id, claudeAssistantContent(
            [{ type: 'tool_use', id: 'tu-side', name: 'Task', input: {} }],
            { isSidechain: true }
        ))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('rebuilds open child work from durable rows after a hub restart (#2668)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-live-work-'))
        const dbPath = join(dir, 'hub.db')
        try {
            const store = new Store(dbPath)
            // Full transcript rebuild is OpenCode-only; missing flavor must not
            // inherit that path (#2668 cold-review).
            const session = store.sessions.getOrCreateSession(
                'live-work-child-restart',
                { path: '/tmp/live-work-child-restart', flavor: 'opencode' },
                null,
                'default',
            )
            const sessionId = session.id
            store.messages.upsertToolCallMessage(sessionId, {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'tool-call',
                        callId: 'child-restart',
                        name: 'Bash',
                        input: {},
                        status: 'in_progress',
                        childSessionId: 'ses_child',
                    },
                },
            }, 'child-restart')
            for (let i = 0; i < 210; i += 1) {
                store.messages.addMessage(sessionId, agentMessageContent(`filler-${i}`))
            }
            store.close()

            // New process / hub restart: cold WeakMap, same durable DB.
            const restarted = new Store(dbPath)
            expect(restarted.messages.getLiveToolWork(sessionId)).toBe(true)
            restarted.close()
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('does not full-replay child work for flavor-less sessions (#2668 cold-review)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-live-work-null-flavor-'))
        const dbPath = join(dir, 'hub.db')
        try {
            const store = new Store(dbPath)
            const session = makeSession(store, 'live-work-null-flavor-restart')
            const sessionId = session.id
            store.messages.upsertToolCallMessage(sessionId, {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'tool-call',
                        callId: 'child-null-flavor',
                        name: 'Bash',
                        input: {},
                        status: 'in_progress',
                        childSessionId: 'ses_child',
                    },
                },
            }, 'child-null-flavor')
            for (let i = 0; i < 210; i += 1) {
                store.messages.addMessage(sessionId, agentMessageContent(`filler-${i}`))
            }
            store.close()

            // Nullish flavor skips OpenCode full replay — lookback-evicted open
            // child is not resurrected from transcript alone.
            const restarted = new Store(dbPath)
            expect(restarted.messages.getLiveToolWork(sessionId)).toBe(false)
            restarted.close()
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('keeps Archive clear when rewind drops a terminal but durable settlement remembers it', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'live-work-rewind-settle',
            { path: '/tmp/live-work-rewind-settle', flavor: 'opencode' },
            null,
            'default',
        )

        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'running',
                    childSessionId: 'ses_child',
                    childStatus: 'running',
                },
            },
        })
        const boundary = store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'rewind here' },
        })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'completed',
                    childSessionId: 'ses_child',
                    childStatus: 'completed',
                },
            },
        })
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id)
        // Durable hub child-work ledger survives the rewindable transcript cut:
        // verified completion is not forgotten when only the running marker remains.
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('keeps Archive clear when rewind drops a tool result but durable settlement remembers the call', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'live-work-rewind-tool-settle',
            { path: '/tmp/live-work-rewind-tool-settle', flavor: 'opencode' },
            null,
            'default',
        )

        store.messages.upsertToolCallMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'tool-call',
                        callId: 'child-tool-1',
                        name: 'Bash',
                        input: {},
                        status: 'in_progress',
                        childSessionId: 'ses_child',
                    },
                },
            },
            'child-tool-1',
        )
        const boundary = store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'rewind here' },
        })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: { type: 'tool-call-result', callId: 'child-tool-1', output: 'done' },
            },
        })
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id)
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('does not clobber durable settled children when a new status arrives before rebuild', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'live-work-durable-seed',
            { path: '/tmp/durable-seed', flavor: 'opencode' },
            null,
            'default',
        )

        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'running',
                    childSessionId: 'ses_a',
                    childStatus: 'running',
                },
            },
        })
        const boundary = store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'rewind here' },
        })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'completed',
                    childSessionId: 'ses_a',
                    childStatus: 'completed',
                },
            },
        })
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id)

        // Before the next live-work read, a new child status arrives. Writing
        // must seed durable settled(ses_a) first or it would clobber A.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'running',
                    childSessionId: 'ses_b',
                    childStatus: 'running',
                },
            },
        })
        // ses_b is live; ses_a must stay settled (not resurrected).
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'completed',
                    childSessionId: 'ses_b',
                    childStatus: 'completed',
                },
            },
        })
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('still blocks Archive when rewind retains a running child that never completed', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'live-work-rewind-still-running',
            { path: '/tmp/live-work-rewind-still-running', flavor: 'opencode' },
            null,
            'default',
        )

        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'running',
                    childSessionId: 'ses_live',
                    childStatus: 'running',
                },
            },
        })
        const boundary = store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'rewind before more work' },
        })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: { type: 'message', message: 'later text' },
            },
        })
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id)
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)
        store.close()
    })

    it('skips durable childToolWork seeding for non-OpenCode cold rebuilds', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-live-work-claude-skip-'))
        const path = join(dir, 'hub.db')
        try {
            const store = new Store(path)
            const session = store.sessions.getOrCreateSession(
                'claude-skip-rebuild',
                { path: '/tmp/claude-skip', flavor: 'claude' },
                null,
                'default',
            )
            for (let i = 0; i < 50; i += 1) {
                store.messages.addMessage(session.id, claudeAssistantContent([
                    { type: 'text', text: `filler-${i}` },
                ]))
            }
            expect(store.messages.getLiveToolWork(session.id)).toBe(false)
            store.close()

            // Non-OpenCode cold path must not seed childToolWork (that seed is
            // the OpenCode full-replay side effect). Lookback still answers
            // Claude live-work without decoding the whole history.
            const restarted = new Store(path)
            expect(restarted.messages.getLiveToolWork(session.id)).toBe(false)
            const meta = restarted.sessions.getSession(session.id)?.metadata as
                | { childToolWork?: unknown }
                | undefined
            expect(meta?.childToolWork).toBeUndefined()
            restarted.close()
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('rebuilds destination child-work after mergeSessionMessages moves a running child (#2668)', () => {
        const store = makeStore()
        const source = store.sessions.getOrCreateSession(
            'live-work-merge-src',
            { path: '/tmp/live-work-merge-src', flavor: 'opencode' },
            null,
            'default',
        )
        const dest = store.sessions.getOrCreateSession(
            'live-work-merge-dst',
            { path: '/tmp/live-work-merge-dst', flavor: 'opencode' },
            null,
            'default',
        )

        // Rebuild dest while empty so its WeakMap cache is warm.
        expect(store.messages.getLiveToolWork(dest.id)).toBe(false)

        store.messages.addMessage(source.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'running',
                    childSessionId: 'ses_moved',
                    childStatus: 'running',
                },
            },
        })
        expect(store.messages.getLiveToolWork(source.id)).toBe(true)

        store.messages.mergeSessionMessages(source.id, dest.id)
        // Destination must see the moved running child — not keep the empty rebuild.
        expect(store.messages.getLiveToolWork(dest.id)).toBe(true)
        store.close()
    })

    it('transfers durable settled childToolWork with mergeSessionMessages (#2668)', () => {
        const store = makeStore()
        const source = store.sessions.getOrCreateSession(
            'live-work-merge-ledger-src',
            { path: '/tmp/live-work-merge-ledger-src', flavor: 'opencode' },
            null,
            'default',
        )
        const dest = store.sessions.getOrCreateSession(
            'live-work-merge-ledger-dst',
            { path: '/tmp/live-work-merge-ledger-dst', flavor: 'opencode' },
            null,
            'default',
        )

        store.messages.addMessage(source.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'running',
                    childSessionId: 'ses_ledger',
                    childStatus: 'running',
                },
            },
        })
        const boundary = store.messages.addMessage(source.id, {
            role: 'user',
            content: { type: 'text', text: 'rewind here' },
        })
        store.messages.addMessage(source.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'turn-complete',
                    stopReason: 'completed',
                    childSessionId: 'ses_ledger',
                    childStatus: 'completed',
                },
            },
        })
        // Drop the terminal marker; durable settlement remains on source.
        store.messages.truncateOpenCodeRewind(source.id, boundary.seq, boundary.id)
        expect(store.messages.getLiveToolWork(source.id)).toBe(false)

        store.messages.mergeSessionMessages(source.id, dest.id)
        const destMeta = store.sessions.getSession(dest.id)?.metadata as
            | { childToolWork?: { settled?: string[] } }
            | undefined
        expect(destMeta?.childToolWork?.settled).toEqual(expect.arrayContaining(['ses_ledger']))
        // Without the ledger transfer, dest would rebuild from the retained
        // running marker and stick Archive open.
        expect(store.messages.getLiveToolWork(dest.id)).toBe(false)
        store.close()
    })

    it('does not grow durable settledCallIds on foreground tool results (#2668 Blocker)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'live-work-ledger-cap',
            { path: '/tmp/live-work-ledger-cap', flavor: 'opencode' },
            null,
            'default',
        )
        for (let i = 0; i < 40; i += 1) {
            const callId = `fg-${i}`
            store.messages.addMessage(session.id, toolCallContent(callId, { status: 'in_progress' }))
            store.messages.addMessage(session.id, toolCallResultContent(callId, { ok: true }))
        }
        const meta = store.sessions.getSession(session.id)?.metadata as
            | { childToolWork?: { settledCallIds?: string[] } }
            | undefined
        expect(meta?.childToolWork?.settledCallIds ?? []).toEqual([])

        // Child-scoped results still latch into the durable ledger.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'tool-call',
                    callId: 'child-1',
                    name: 'Shell',
                    status: 'in_progress',
                    childSessionId: 'ses_child',
                },
            },
        })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'tool-call-result',
                    callId: 'child-1',
                    output: { ok: true },
                    childSessionId: 'ses_child',
                },
            },
        })
        const afterChild = store.sessions.getSession(session.id)?.metadata as
            | { childToolWork?: { settledCallIds?: string[] } }
            | undefined
        expect(afterChild?.childToolWork?.settledCallIds).toEqual(['child-1'])
        store.close()
    })

    it('closes live-work on a queued (uninvoked) human prompt (#2668 Major C)', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-queued-prompt')
        store.messages.addMessage(session.id, toolCallContent('queued-open', { status: 'in_progress' }))
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)
        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'follow up' } },
            'queued-local-1',
        )
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('persists worker-exit retirement for non-OpenCode flavors across restart (#2668 Major B)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-live-work-retire-cursor-'))
        const path = join(dir, 'hub.db')
        try {
            const store = new Store(path)
            const session = store.sessions.getOrCreateSession(
                'cursor-retire-durable',
                { path: '/tmp/cursor-retire', flavor: 'cursor' },
                null,
                'default',
            )
            store.messages.addMessage(session.id, toolCallContent('cursor-orphan', { status: 'in_progress' }))
            expect(store.messages.getLiveToolWork(session.id)).toBe(true)
            expect(store.messages.retireOpenChildToolWork(session.id)).toBe(true)
            expect(store.messages.getLiveToolWork(session.id)).toBe(false)
            const meta = store.sessions.getSession(session.id)?.metadata as
                | { childToolWork?: { settledCallIds?: string[] } }
                | undefined
            expect(meta?.childToolWork?.settledCallIds).toEqual(
                expect.arrayContaining(['cursor-orphan']),
            )
            store.close()

            const restarted = new Store(path)
            // Durable latch alone must clear live-work even if the worker-exit
            // turn-complete row were missing from lookback.
            expect(restarted.messages.getLiveToolWork(session.id)).toBe(false)
            restarted.close()
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
