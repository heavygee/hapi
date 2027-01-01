import { describe, expect, it } from 'vitest'
import {
    ClearOpencodeSessionCallbackRequestSchema,
    ClearOpencodeSessionResponseSchema,
    HubSettingsResponseSchema,
    ListCodexSessionsRpcResponseSchema,
    ListPiSessionsRpcResponseSchema,
    MessagesQuerySchema,
    SAFE_WORKTREE_NAME,
    SendMessageRequestSchema,
    UpdateHubSettingsRequestSchema,
    isSessionId
} from './apiTypes'

describe('ListCodexSessionsRpcResponseSchema', () => {
    it('preserves Codex session messages when parsing runner RPC responses', () => {
        const parsed = ListCodexSessionsRpcResponseSchema.parse({
            success: true,
            sessions: [{
                id: 'codex-session-id',
                title: 'Codex Session',
                file: '/home/user/.codex/sessions/session.jsonl',
                modifiedAt: 1_000,
                messages: [{
                    role: 'user',
                    content: {
                        type: 'text',
                        text: 'hello'
                    },
                    meta: {
                        sentFrom: 'cli'
                    }
                }]
            }]
        })

        expect(parsed.success).toBe(true)
        if (parsed.success) {
            // `sessions` is a union of the with-messages and summary shapes,
            // so `messages` needs the narrowing the summary member cannot pass.
            const first = parsed.sessions[0]
            expect(first && 'messages' in first).toBe(true)
            if (first && 'messages' in first) {
                expect(first.messages).toHaveLength(1)
            }
        }
    })
})

describe('CliImportedMessageMetaSchema (#2853)', () => {
    it('preserves optional uuid/parentUuid on user projection meta', async () => {
        const { CliImportedMessageMetaSchema, CodexImportedMessageSchema } = await import('./apiTypes')
        expect(CliImportedMessageMetaSchema.parse({
            sentFrom: 'cli',
            uuid: '11111111-1111-1111-1111-111111111111',
            parentUuid: null
        })).toEqual({
            sentFrom: 'cli',
            uuid: '11111111-1111-1111-1111-111111111111',
            parentUuid: null
        })
        expect(CodexImportedMessageSchema.parse({
            role: 'user',
            content: { type: 'text', text: 'hi' },
            meta: {
                sentFrom: 'cli',
                uuid: '11111111-1111-1111-1111-111111111111',
                parentUuid: '00000000-0000-0000-0000-000000000000'
            }
        }).meta).toEqual({
            sentFrom: 'cli',
            uuid: '11111111-1111-1111-1111-111111111111',
            parentUuid: '00000000-0000-0000-0000-000000000000'
        })
    })
})

describe('ListPiSessionsRpcResponseSchema', () => {
    it('preserves stable Pi entry and local ids', () => {
        const parsed = ListPiSessionsRpcResponseSchema.parse({
            success: true,
            sessions: [{
                id: 'pi-session-id',
                title: 'Pi Session',
                file: '/home/user/.pi/agent/sessions/session.jsonl',
                modifiedAt: 1_000,
                messageCount: 1,
                activeEntryIds: ['entry-1'],
                messages: [{
                    localId: 'pi:pi-session-id:entry-1:user',
                    entryId: 'entry-1',
                    parentEntryId: null,
                    createdAt: 900,
                    content: {
                        role: 'user',
                        content: { type: 'text', text: 'hello' },
                        meta: { sentFrom: 'cli' }
                    }
                }]
            }]
        })

        expect(parsed.success).toBe(true)
        if (parsed.success) {
            const first = parsed.sessions[0]
            expect(first && 'messages' in first).toBe(true)
            if (first && 'messages' in first) {
                expect(first.messages?.[0]?.entryId).toBe('entry-1')
            }
        }
    })
})

describe('ClearOpencodeSessionResponseSchema', () => {
    it('requires the new HAPI session identity', () => {
        expect(ClearOpencodeSessionResponseSchema.parse({ ok: true, sessionId: 'fresh-session' })).toEqual({
            ok: true,
            sessionId: 'fresh-session'
        })
    })
})

describe('ClearOpencodeSessionCallbackRequestSchema', () => {
    it('requires the reservation identity', () => {
        expect(ClearOpencodeSessionCallbackRequestSchema.parse({ replacementSessionId: 'fresh-session' })).toEqual({
            replacementSessionId: 'fresh-session'
        })
        expect(ClearOpencodeSessionCallbackRequestSchema.safeParse({}).success).toBe(false)
    })
})

describe('MessagesQuerySchema', () => {
    it('parses a forward cursor with a bounded snapshot and epoch', () => {
        expect(MessagesQuerySchema.parse({
            afterAt: '1000',
            afterSeq: '10',
            untilAt: '2000',
            untilSeq: '20',
            epoch: '3',
            limit: '200'
        })).toEqual({
            afterAt: 1000,
            afterSeq: 10,
            untilAt: 2000,
            untilSeq: 20,
            epoch: 3,
            limit: 200
        })
    })

    it('rejects mixed before and after directions', () => {
        expect(MessagesQuerySchema.safeParse({
            beforeAt: 1000,
            beforeSeq: 10,
            afterAt: 2000,
            afterSeq: 20
        }).success).toBe(false)
    })

    it('rejects an unpaired or unscoped until cursor', () => {
        expect(MessagesQuerySchema.safeParse({ untilAt: 2000, untilSeq: 20 }).success).toBe(false)
        expect(MessagesQuerySchema.safeParse({ afterAt: 1000, afterSeq: 10, untilAt: 2000 }).success).toBe(false)
    })

    it('rejects epoch without a forward cursor', () => {
        expect(MessagesQuerySchema.safeParse({ epoch: 1 }).success).toBe(false)
    })

    // aroundId is fork-only (absent from both the merge-base and upstream), and
    // the absorb took upstream's schema wholesale. Zod strips unknown keys, so
    // the hub route's `if (parsed.data.aroundId)` branch became unreachable and
    // every jump-to-message fell through to normal paging — the tail instead of
    // the target. Nothing failed: neither parent covered it.
    it('keeps aroundId for jump-to-message seeks', () => {
        expect(MessagesQuerySchema.parse({ aroundId: 'msg-123', limit: '50' }))
            .toEqual({ aroundId: 'msg-123', limit: 50 })
    })

    it('rejects aroundId combined with a before cursor', () => {
        expect(MessagesQuerySchema.safeParse({
            aroundId: 'msg-123',
            beforeAt: 1000,
            beforeSeq: 10
        }).success).toBe(false)
    })
})

describe('SendMessageRequestSchema deliveryMode', () => {
    it('accepts queue and steer delivery modes while leaving the field optional', () => {
        expect(SendMessageRequestSchema.parse({ text: 'queue' }).deliveryMode).toBeUndefined()
        expect(SendMessageRequestSchema.parse({ text: 'steer', deliveryMode: 'steer' }).deliveryMode).toBe('steer')
        expect(SendMessageRequestSchema.parse({ text: 'queue', deliveryMode: 'queue' }).deliveryMode).toBe('queue')
    })

    it('rejects scheduled steer delivery', () => {
        const parsed = SendMessageRequestSchema.safeParse({
            text: 'later',
            localId: 'scheduled-steer',
            scheduledAt: Date.now() + 60_000,
            deliveryMode: 'steer'
        })

        expect(parsed.success).toBe(false)
        if (!parsed.success) {
            expect(parsed.error.issues.some((issue) => issue.path[0] === 'deliveryMode')).toBe(true)
            expect(parsed.error.issues.some((issue) => issue.message.includes('cannot use steer'))).toBe(true)
        }
    })
})

describe('isSessionId', () => {
    it('accepts UUIDs and rejects free-form strings', () => {
        expect(isSessionId('6212dae5-8a60-4284-b7a5-c09aa3571ce4')).toBe(true)
        expect(isSessionId('not-a-uuid')).toBe(false)
        expect(isSessionId('')).toBe(false)
    })
})

describe('SAFE_WORKTREE_NAME', () => {
    it('accepts plain names and rejects a leading separator, trailing dot and path parts', () => {
        for (const ok of ['a', 'release-1', 'v1.2_x', 'a'.repeat(100)]) expect(SAFE_WORKTREE_NAME.test(ok)).toBe(true)
        for (const bad of ['', '_x', '-x', 'feature.', '../x', 'a b', 'a/b', 'a'.repeat(101)]) expect(SAFE_WORKTREE_NAME.test(bad)).toBe(false)
    })
})

/**
 * Silent-merge guard for HubSettings update refine (tiann/hapi#271).
 * Fork absorb can auto-merge `apiTypes.ts` while dropping one adjacent
 * `|| data.<field> !== undefined` clause - clean build, one setting stops
 * round-tripping. Every shape key must alone satisfy the refine; when both
 * agentTitlePolicy and autoBridgeTransientModelErrors exist, both must.
 */
describe('UpdateHubSettingsRequestSchema refine survival', () => {
    const sampleByField: Record<string, unknown> = {
        sessionSummaryContract: true,
        sessionSummaryInChat: true,
        autoBridgeTransientModelErrors: true,
        // Added by this absorb's union of the settings schema: the layer brought
        // agentTitlePolicy, our tip brought translateInputByDefault, and this
        // guard requires a sample for EVERY declared field — which is exactly
        // how it caught the missing one.
        translateInputByDefault: true,
        agentTitlePolicy: 'name_once',
        peerSpawnDefaults: { agent: 'claude' },
        sessionStartTimeoutMs: 60_000,
        // Arrived with upstream's follow-up delivery setting. Named here because
        // this guard demands a sample for every declared field — see above.
        followUpDefault: 'steer'
    }

    it('rejects an empty patch', () => {
        expect(UpdateHubSettingsRequestSchema.safeParse({}).success).toBe(false)
    })

    it('accepts every declared update field alone', () => {
        const fields = Object.keys(UpdateHubSettingsRequestSchema.shape)
        expect(fields.length).toBeGreaterThan(0)
        for (const field of fields) {
            const sample = sampleByField[field]
            expect(sample, `missing sample for UpdateHubSettings field ${field}`).toBeDefined()
            const parsed = UpdateHubSettingsRequestSchema.safeParse({ [field]: sample })
            expect(parsed.success, `refine dropped lone field ${field}`).toBe(true)
            if (parsed.success) {
                expect(parsed.data).toEqual({ [field]: sample })
            }
        }
    })

    it('keeps agentTitlePolicy and autoBridgeTransientModelErrors when both exist', () => {
        const updateFields = new Set(Object.keys(UpdateHubSettingsRequestSchema.shape))
        const responseFields = new Set(Object.keys(HubSettingsResponseSchema.shape))
        const hasTitle = updateFields.has('agentTitlePolicy')
        const hasBridge = updateFields.has('autoBridgeTransientModelErrors')

        expect(hasTitle).toBe(true)
        expect(responseFields.has('agentTitlePolicy')).toBe(true)

        expect(UpdateHubSettingsRequestSchema.safeParse({
            agentTitlePolicy: 'name_once'
        }).success).toBe(true)

        // Present after upstream absorb / on feat tip; absent on pre-absorb soup.
        if (!hasBridge) {
            expect(responseFields.has('autoBridgeTransientModelErrors')).toBe(false)
            return
        }

        expect(responseFields.has('autoBridgeTransientModelErrors')).toBe(true)
        expect(UpdateHubSettingsRequestSchema.safeParse({
            autoBridgeTransientModelErrors: true
        }).success).toBe(true)
        expect(UpdateHubSettingsRequestSchema.safeParse({
            agentTitlePolicy: 'name_once',
            autoBridgeTransientModelErrors: true
        }).success).toBe(true)
    })
})

describe('SendMessageRequestSchema peer provenance', () => {
    it('accepts empty peer object and optional source fields', () => {
        expect(SendMessageRequestSchema.parse({ text: 'nudge', peer: {} }).peer).toEqual({})
        expect(SendMessageRequestSchema.parse({
            text: 'nudge',
            peer: {
                sourceSessionId: '6212dae5-8a60-4284-b7a5-c09aa3571ce4',
                sourceName: 'meta - PR watcher'
            }
        }).peer).toEqual({
            sourceSessionId: '6212dae5-8a60-4284-b7a5-c09aa3571ce4',
            sourceName: 'meta - PR watcher'
        })
    })

    it('strips top-level forge fields and keeps peer delivery fail-open on wire', () => {
        // Invalid UUID-shaped ids are accepted on the wire; hub drops unknown ids.
        expect(SendMessageRequestSchema.safeParse({
            text: 'nudge',
            peer: { sourceSessionId: 'not-a-uuid-but-nonzero' }
        }).success).toBe(true)

        const forgedInput = {
            text: 'nudge',
            sourceSessionId: '6212dae5-8a60-4284-b7a5-c09aa3571ce4',
            sentFrom: 'peer'
        }
        const forged = SendMessageRequestSchema.parse(forgedInput)
        expect(forged).toEqual({ text: 'nudge' })
        expect('peer' in forged).toBe(false)
    })
})
