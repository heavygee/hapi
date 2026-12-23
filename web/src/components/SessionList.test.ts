import { describe, expect, it } from 'vitest'
import { getNativeSessionIdField, toSessionSummary, toSessionSummaryMetadata, type Session } from '@hapi/protocol'
import type { SessionSummary } from '@/types/api'
import { sessionIsUnread } from '@/lib/sessionAttention'
import {
    computeOpenSessionTickRatio,
    chooseBlockedJumpTarget,
    collectOffscreenBlockers,
    computeEffectiveViewportTop,
    computeOpenSessionTickRatio,
    deduplicateSessionsByAgentId,
    isSessionRowFullyVisible,
    isSessionRowInsideCollapsedPanel,
    expandSelectedSessionCollapseOverrides,
    groupSessionsByDirectory,
    filterActiveSessionsOnly,
    restoreSelectedSessionExemption,
    filterScratchlistSessionsOnly,
    filterUnreadSessionsOnly,
    filterWorkingSessionsOnly,
    UNKNOWN_MACHINE_ID,
    bucketRunningSessions,
    filterSessionsForListStatus,
    getExpandedSessionPreviewLimit,
    getCollapsedSessionPreviewLimit,
    getNextSessionVisibleCount,
    getPullRefreshIndicatorRotation,
    getPreviousSessionVisibleCount,
    getPullToRefreshState,
    getSessionDedupKey,
    getWorktreeSessionLabel,
    getVisibleSessionPreview,
    isSidebarEmptySessionStub,
    normalizeSearch,
    prepareSidebarSessions,
    sessionMatchesQuery,
    sessionMatchesSearchMode,
    shouldShowOpenSessionTick,
    shouldShowPinnedDivider,
    shouldShowSessionInSidebar,
    filterSessionsByMachine,
    getSessionTimeRange,
    partitionGlobalPinnedSessions,
    resolveSelectedSessionPinnedSection,
    resolveSessionGroupDirectory,
    sessionListItemButtonClassName,
    sessionListItemWrapperClassName,
    sessionMatchesTimeRange,
    shouldLabelGroupMachine,
    sortGlobalPinnedSessions
} from './SessionList'

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        ...overrides
    }
}

/** Summary metadata as the hub builds it from a row holding `nativeId` in its flavor's field (Codex's when it has no flavor). */
function summaryMetadata(fields: { path: string; machineId?: string; flavor?: string; nativeId: string }): SessionSummary['metadata'] {
    const { nativeId, ...rest } = fields
    const field = getNativeSessionIdField(fields.flavor) ?? 'codexSessionId'
    return toSessionSummaryMetadata({ host: 'localhost', ...rest, [field]: nativeId })
}

describe('getWorktreeSessionLabel', () => {
    it('returns the worktree name for sessions grouped under a shared repository', () => {
        const session = makeSession({
            id: 'worktree-session',
            metadata: {
                path: '/work/hapi-worktrees/fix-resume',
                worktree: {
                    basePath: '/work/hapi',
                    branch: 'fix/resume',
                    name: 'fix-resume',
                    worktreePath: '/work/hapi-worktrees/fix-resume'
                }
            }
        })

        expect(getWorktreeSessionLabel(session)).toBe('fix-resume')
    })

    it('does not add a subtitle to ordinary sessions', () => {
        const session = makeSession({
            id: 'ordinary-session',
            metadata: { path: '/work/hapi' }
        })

        expect(getWorktreeSessionLabel(session)).toBeNull()
    })

    it('falls back to the worktree directory name when metadata name is blank', () => {
        const session = makeSession({
            id: 'windows-worktree-session',
            metadata: {
                path: 'C:\\work\\hapi-worktrees\\fix-resume',
                worktree: {
                    basePath: 'C:\\work\\hapi',
                    branch: 'fix/resume',
                    name: '   ',
                    worktreePath: 'C:\\work\\hapi-worktrees\\fix-resume\\'
                }
            }
        })

        expect(getWorktreeSessionLabel(session)).toBe('fix-resume')
    })
})

describe('shouldShowPinnedDivider', () => {
    it('shows one divider at the visible pinned-to-unpinned boundary', () => {
        const sessions = [
            makeSession({ id: 'pinned-a', pinned: true }),
            makeSession({ id: 'pinned-b', pinned: true }),
            makeSession({ id: 'regular-a' }),
            makeSession({ id: 'regular-b' })
        ]

        expect(sessions.map((_, index) => shouldShowPinnedDivider(sessions, index)))
            .toEqual([false, false, true, false])
    })

    it('does not show a divider when all visible sessions have the same pin state', () => {
        expect(shouldShowPinnedDivider([
            makeSession({ id: 'a' }),
            makeSession({ id: 'b' })
        ], 1)).toBe(false)
    })
})

describe('deduplicateSessionsByAgentId', () => {
    it('deduplicates sessions with the same agentSessionId', () => {
        const sessions = [
            makeSession({ id: 'a', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 100 }),
            makeSession({ id: 'b', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 200 })
        ]
        const result = deduplicateSessionsByAgentId(sessions)
        expect(result).toHaveLength(1)
        expect(result[0].id).toBe('b') // more recent wins
    })

    it('keeps machine-local agent ids recorded on different machines apart', () => {
        for (const flavor of ['codex']) {
            const sessions = [
                makeSession({ id: `${flavor}-a`, metadata: summaryMetadata({ path: '/p', nativeId: 'native-1', flavor, machineId: 'machine-a' }), updatedAt: 100 }),
                makeSession({ id: `${flavor}-b`, metadata: summaryMetadata({ path: '/p', nativeId: 'native-1', flavor, machineId: 'machine-b' }), updatedAt: 200 }),
                makeSession({ id: `${flavor}-b2`, metadata: summaryMetadata({ path: '/p', nativeId: 'native-1', flavor, machineId: 'machine-b' }), updatedAt: 300 })
            ]
            expect(deduplicateSessionsByAgentId(sessions).map((session) => session.id).sort())
                .toEqual([`${flavor}-a`, `${flavor}-b2`])
        }
    })

    it('keeps machine-scoped rows without a machine id separate', () => {
        const sessions = [
            makeSession({ id: 'a', metadata: summaryMetadata({ path: '/p', nativeId: 'native-1', flavor: 'codex' }), updatedAt: 100 }),
            makeSession({ id: 'b', metadata: summaryMetadata({ path: '/p', nativeId: 'native-1', flavor: 'codex' }), updatedAt: 200 })
        ]
        expect(deduplicateSessionsByAgentId(sessions).map((session) => session.id).sort()).toEqual(['a', 'b'])
    })

    it('keeps DSH summaries with the same resume id visible until the hub deduplicates them', () => {
        const metadata = summaryMetadata({ path: '/p', flavor: 'dsh', machineId: 'm1', nativeId: 'native-dsh' })
        const sessions = [
            makeSession({ id: 'dsh-a', metadata, updatedAt: 100 }),
            makeSession({ id: 'dsh-b', metadata, updatedAt: 200 })
        ]

        expect(deduplicateSessionsByAgentId(sessions).map((session) => session.id)).toEqual(['dsh-a', 'dsh-b'])
    })

    it('keeps Kimi summaries with the same resume id visible because the hub never merges them', () => {
        const metadata = summaryMetadata({ path: '/p', flavor: 'kimi', machineId: 'm1', nativeId: 'native-kimi' })
        const sessions = [
            makeSession({ id: 'kimi-a', metadata, updatedAt: 100 }),
            makeSession({ id: 'kimi-b', metadata, updatedAt: 200 })
        ]

        expect(deduplicateSessionsByAgentId(sessions).map((session) => session.id)).toEqual(['kimi-a', 'kimi-b'])
    })

    it('keeps flavorless rows with only the same Kimi or DSH id visible because the hub never merges them', () => {
        const summary = (id: string, metadata: Session['metadata'], updatedAt: number): SessionSummary => toSessionSummary({
            id,
            namespace: 'default',
            seq: 1,
            createdAt: 0,
            active: false,
            activeAt: 0,
            updatedAt,
            metadata,
            metadataVersion: 1,
            agentState: null,
            agentStateVersion: 0,
            thinking: false,
            thinkingAt: 0,
            model: null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null
        })
        for (const [label, nativeId] of [['kimi', { kimiSessionId: 'kimi-shared' }], ['dsh', { dshSessionId: 'dsh-shared' }]] as const) {
            const metadata = { path: '/p', host: 'localhost', machineId: 'm1', ...nativeId }
            const sessions = [summary(`${label}-a`, metadata, 100), summary(`${label}-b`, metadata, 200)]

            // The summary still shows and resumes the id; only dedup ignores it.
            expect(sessions[0].metadata?.agentSessionId).toBe(`${label}-shared`)
            expect(deduplicateSessionsByAgentId(sessions).map(session => session.id).sort())
                .toEqual([`${label}-a`, `${label}-b`])
            expect(prepareSidebarSessions(sessions).map(session => session.id).sort())
                .toEqual([`${label}-a`, `${label}-b`])
        }
    })

    it('shows both flavorless rows with the same claudeSessionId and no machine id', () => {
        const summary = (id: string, updatedAt: number): SessionSummary => toSessionSummary({
            id,
            namespace: 'default',
            seq: 1,
            createdAt: 0,
            active: false,
            activeAt: 0,
            updatedAt,
            metadata: { path: '/p', host: 'localhost', claudeSessionId: 'claude-shared' },
            metadataVersion: 1,
            agentState: null,
            agentStateVersion: 0,
            thinking: false,
            thinkingAt: 0,
            model: null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null
        })
        const sessions = [summary('flavorless-a', 100), summary('flavorless-b', 200)]

        expect(deduplicateSessionsByAgentId(sessions).map(session => session.id).sort())
            .toEqual(['flavorless-a', 'flavorless-b'])
        expect(prepareSidebarSessions(sessions).map(session => session.id).sort())
            .toEqual(['flavorless-a', 'flavorless-b'])
    })

    it('keeps active session over inactive duplicate', () => {
        const sessions = [
            makeSession({ id: 'a', active: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 100 }),
            makeSession({ id: 'b', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 200 })
        ]
        const result = deduplicateSessionsByAgentId(sessions)
        expect(result).toHaveLength(1)
        expect(result[0].id).toBe('a') // active wins despite older updatedAt
    })

    it('keeps a job-bearing duplicate when the winner has no attached job', () => {
        const sessions = [
            makeSession({
                id: 'winner-active',
                active: true,
                metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1', flavor: 'codex' }),
                updatedAt: 300,
            }),
            makeSession({
                id: 'job-loser',
                active: false,
                metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1', flavor: 'codex' }),
                updatedAt: 100,
                attachedJob: {
                    key: 'beets',
                    label: 'beets',
                    status: 'running',
                    heartbeatAt: 1,
                    startedAt: 1,
                    updatedAt: 1,
                },
            }),
        ]
        const result = deduplicateSessionsByAgentId(sessions)
        expect(result.map((s) => s.id).sort()).toEqual(['job-loser', 'winner-active'])
    })

    it('keeps every live Claude duplicate visible (hub does not merge two live rows)', () => {
        const sessions = [
            makeSession({ id: 'runner', active: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'claude-1', flavor: 'claude' }), updatedAt: 100 }),
            makeSession({ id: 'terminal', active: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'claude-1', flavor: 'claude' }), updatedAt: 200 }),
            makeSession({ id: 'old', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'claude-1', flavor: 'claude' }), updatedAt: 300 })
        ]
        const result = deduplicateSessionsByAgentId(sessions)
        expect(result.map((s) => s.id)).toEqual(['terminal', 'runner'])
    })

    it('keeps a live flavorless Claude row visible beside a live labeled duplicate', () => {
        const flavorless = toSessionSummaryMetadata({ host: 'localhost', path: '/p', machineId: 'm1', claudeSessionId: 'claude-1' })
        const sessions = [
            makeSession({ id: 'legacy', active: true, metadata: flavorless, updatedAt: 100 }),
            makeSession({ id: 'labeled', active: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'claude-1', flavor: 'claude' }), updatedAt: 200 })
        ]
        expect(getSessionDedupKey(sessions[0]!)).toBe(getSessionDedupKey(sessions[1]!))
        expect(deduplicateSessionsByAgentId(sessions).map((s) => s.id)).toEqual(['labeled', 'legacy'])
    })

    it('keeps a live flavorless Codex row visible beside a live labeled duplicate', () => {
        const flavorless = toSessionSummaryMetadata({ host: 'localhost', path: '/p', machineId: 'm1', codexSessionId: 'thread-1' })
        const sessions = [
            makeSession({ id: 'legacy', active: true, metadata: flavorless, updatedAt: 100 }),
            makeSession({ id: 'labeled', active: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1', flavor: 'codex' }), updatedAt: 200 })
        ]
        expect(getSessionDedupKey(sessions[0]!)).toBe(getSessionDedupKey(sessions[1]!))
        expect(deduplicateSessionsByAgentId(sessions).map((s) => s.id)).toEqual(['labeled', 'legacy'])
    })

    it('keeps every active flavorless Pi row visible in a legacy-only group', () => {
        const metadata = toSessionSummaryMetadata({
            host: 'localhost',
            path: '/p',
            machineId: 'm1',
            piSessionId: 'pi-1'
        })
        const sessions = [
            makeSession({ id: 'pi-a', active: true, metadata, updatedAt: 100 }),
            makeSession({ id: 'pi-b', active: true, metadata, updatedAt: 200 })
        ]

        expect(getSessionDedupKey(sessions[0]!)).toBe(getSessionDedupKey(sessions[1]!))
        expect(deduplicateSessionsByAgentId(sessions).map((session) => session.id)).toEqual(['pi-b', 'pi-a'])
        expect(prepareSidebarSessions(sessions).map((session) => session.id)).toEqual(['pi-b', 'pi-a'])
    })

    it('keeps every live Codex duplicate visible', () => {
        const sessions = [
            makeSession({ id: 'a', active: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1', flavor: 'codex' }), updatedAt: 100 }),
            makeSession({ id: 'b', active: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1', flavor: 'codex' }), updatedAt: 200 })
        ]
        expect(deduplicateSessionsByAgentId(sessions).map((s) => s.id)).toEqual(['b', 'a'])
    })

    it('prefers selected session among inactive duplicates', () => {
        const sessions = [
            makeSession({ id: 'a', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 100 }),
            makeSession({ id: 'b', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 200 })
        ]
        const result = deduplicateSessionsByAgentId(sessions, 'a')
        expect(result).toHaveLength(1)
        expect(result[0].id).toBe('a') // selected wins despite older updatedAt
    })

    it('preserves a pinned session when deduplicating by recency', () => {
        const sessions = [
            makeSession({ id: 'pinned', pinned: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 100 }),
            makeSession({ id: 'recent', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 200 })
        ]
        const result = deduplicateSessionsByAgentId(sessions)
        expect(result).toHaveLength(1)
        expect(result[0].id).toBe('pinned')
    })

    it('keeps the selected inactive session ahead of a pinned duplicate', () => {
        const sessions = [
            makeSession({ id: 'selected', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 100 }),
            makeSession({ id: 'pinned', pinned: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 200 })
        ]
        const result = deduplicateSessionsByAgentId(sessions, 'selected')
        expect(result).toHaveLength(1)
        expect(result[0].id).toBe('selected')
    })

    it('active always wins over selected inactive', () => {
        const sessions = [
            makeSession({ id: 'a', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 200 }),
            makeSession({ id: 'b', active: true, metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 100 })
        ]
        const result = deduplicateSessionsByAgentId(sessions, 'a')
        expect(result).toHaveLength(1)
        expect(result[0].id).toBe('b') // active wins over selected
    })

    it('passes through sessions without agentSessionId', () => {
        const sessions = [
            makeSession({ id: 'a', metadata: { path: '/p' } }),
            makeSession({ id: 'b', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }) }),
            makeSession({ id: 'c', metadata: null })
        ]
        const result = deduplicateSessionsByAgentId(sessions)
        expect(result).toHaveLength(3)
    })

    it('deduplicates cursor sessions by summary agentSessionId', () => {
        const sessions = [
            makeSession({
                id: 'a',
                active: true,
                metadata: summaryMetadata({ path: '/p', machineId: 'm1', flavor: 'cursor', nativeId: 'acp-thread-1' }),
                updatedAt: 100
            }),
            makeSession({
                id: 'b',
                metadata: summaryMetadata({ path: '/p', machineId: 'm1', flavor: 'cursor', nativeId: 'acp-thread-1' }),
                updatedAt: 200
            })
        ]
        const result = deduplicateSessionsByAgentId(sessions)
        expect(result).toHaveLength(1)
        expect(result[0].id).toBe('a')
    })

    it('deduplicates independently across different agentSessionIds', () => {
        const sessions = [
            makeSession({ id: 'a', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 100 }),
            makeSession({ id: 'b', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-1' }), updatedAt: 200 }),
            makeSession({ id: 'c', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-2' }), updatedAt: 100 }),
            makeSession({ id: 'd', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'thread-2' }), updatedAt: 200 })
        ]
        const result = deduplicateSessionsByAgentId(sessions)
        expect(result).toHaveLength(2)
        expect(result.map(s => s.id).sort()).toEqual(['b', 'd'])
    })

    it('does not dedupe across flavors sharing the same flattened agentSessionId', () => {
        const sessions = [
            makeSession({
                id: 'codex',
                metadata: summaryMetadata({ path: '/p', machineId: 'm1', flavor: 'codex', nativeId: 'stale-shared-id' }),
                updatedAt: 100
            }),
            makeSession({
                id: 'cursor',
                metadata: summaryMetadata({ path: '/p', machineId: 'm1', flavor: 'cursor', nativeId: 'stale-shared-id' }),
                updatedAt: 200
            })
        ]

        expect(deduplicateSessionsByAgentId(sessions).map(session => session.id).sort()).toEqual(['codex', 'cursor'])
        expect(prepareSidebarSessions(sessions).map(session => session.id).sort()).toEqual(['codex', 'cursor'])
    })

    it('keeps rows apart when a delimiter in the machine or native id would join their keys', () => {
        const sessions = [
            makeSession({ id: 'west', metadata: summaryMetadata({ path: '/p', flavor: 'cursor', machineId: 'runner:west', nativeId: 'thread' }), updatedAt: 100 }),
            makeSession({ id: 'runner', metadata: summaryMetadata({ path: '/p', flavor: 'cursor', machineId: 'runner', nativeId: 'west:thread' }), updatedAt: 200 })
        ]

        expect(deduplicateSessionsByAgentId(sessions).map((session) => session.id).sort()).toEqual(['runner', 'west'])
        expect(prepareSidebarSessions(sessions).map((session) => session.id).sort()).toEqual(['runner', 'west'])
    })

    it('keeps a Codex row bound to a runtime apart from the owned row of the same thread', () => {
        const metadata = (bindingId?: string) => toSessionSummaryMetadata({
            path: '/p',
            host: 'localhost',
            machineId: 'm1',
            flavor: 'codex',
            codexSessionId: 'thread-1',
            ...(bindingId ? { codexRuntime: { kind: 'attached', bindingId, state: 'attached' } } : {})
        })
        const bindingId = '00000000-0000-4000-8000-000000000001'
        const sessions = [
            makeSession({ id: 'owned', metadata: metadata(), updatedAt: 100 }),
            makeSession({ id: 'attached', metadata: metadata(bindingId), updatedAt: 200 }),
            makeSession({ id: 'attached-again', metadata: metadata(bindingId), updatedAt: 300 })
        ]

        expect(deduplicateSessionsByAgentId(sessions).map((session) => session.id).sort()).toEqual(['attached-again', 'owned'])
    })

    it('keys rows by the dedup field, not the display flavor, as the hub does', () => {
        const row = (id: string, metadata: Record<string, string>, updatedAt: number) => makeSession({
            id,
            metadata: toSessionSummaryMetadata({ path: '/p', host: 'localhost', machineId: 'm1', ...metadata }),
            updatedAt
        })

        // Same value in different fields is a different conversation.
        expect(deduplicateSessionsByAgentId([
            row('codex-field', { codexSessionId: 'shared' }, 100),
            row('claude-field', { claudeSessionId: 'shared' }, 200)
        ]).map((session) => session.id).sort()).toEqual(['claude-field', 'codex-field'])

        // A row without a flavor and a Codex row with the same Codex id are one.
        expect(deduplicateSessionsByAgentId([
            row('legacy', { codexSessionId: 'thread-1' }, 100),
            row('codex', { flavor: 'codex', codexSessionId: 'thread-1' }, 200)
        ]).map((session) => session.id)).toEqual(['codex'])
    })

    it('compares raw native ids without trimming them', () => {
        const metadata = (codexSessionId: string) => toSessionSummaryMetadata({
            path: '/p', host: 'localhost', machineId: 'm1', flavor: 'codex', codexSessionId
        })
        const sessions = [
            makeSession({ id: 'padded', metadata: metadata(' shared '), updatedAt: 100 }),
            makeSession({ id: 'plain', metadata: metadata('shared'), updatedAt: 200 })
        ]

        expect(deduplicateSessionsByAgentId(sessions).map((session) => session.id).sort()).toEqual(['padded', 'plain'])
    })

    it('does not collapse a machine-scoped row without a machine id into a scoped row', () => {
        const sessions = [
            makeSession({ id: 'scoped', metadata: summaryMetadata({ path: '/p', machineId: 'm1', nativeId: 'native-1', flavor: 'codex' }), updatedAt: 100 }),
            makeSession({ id: 'unscoped', metadata: summaryMetadata({ path: '/p', nativeId: 'native-1', flavor: 'codex' }), updatedAt: 200 })
        ]
        expect(deduplicateSessionsByAgentId(sessions).map((session) => session.id).sort()).toEqual(['scoped', 'unscoped'])
    })
})


describe('isSidebarEmptySessionStub', () => {
    it('treats inactive sessions without agent id or title as stubs', () => {
        expect(isSidebarEmptySessionStub(makeSession({
            id: 'stub',
            metadata: { path: '/work/hapi' }
        }))).toBe(true)
    })

    it('does not treat active sessions as stubs', () => {
        expect(isSidebarEmptySessionStub(makeSession({
            id: 'live',
            active: true,
            metadata: { path: '/work/hapi' }
        }))).toBe(false)
    })

    it('does not treat sessions with agentSessionId as stubs', () => {
        expect(isSidebarEmptySessionStub(makeSession({
            id: 'resume',
            metadata: { path: '/work/hapi', agentSessionId: 'thread-1' }
        }))).toBe(false)
    })

    it('does not treat sessions with summary text as stubs', () => {
        expect(isSidebarEmptySessionStub(makeSession({
            id: 'titled',
            metadata: { path: '/work/hapi', summary: { text: 'Fix sidebar' } }
        }))).toBe(false)
    })
})

describe('prepareSidebarSessions', () => {
    it('hides inactive empty stubs but keeps real sessions', () => {
        const sessions = [
            makeSession({ id: 'stub', metadata: { path: '/work/hapi' } }),
            makeSession({
                id: 'real',
                metadata: { path: '/work/hapi', agentSessionId: 'thread-1', summary: { text: 'Real chat' } }
            })
        ]

        const result = prepareSidebarSessions(sessions)
        expect(result.map(session => session.id)).toEqual(['real'])
    })

    it('keeps an archived Pi session with a native session id and no title', () => {
        const piSession: Session = {
            id: 'archived-pi',
            namespace: 'default',
            seq: 1,
            createdAt: 50,
            active: false,
            activeAt: 0,
            updatedAt: 100,
            metadata: {
                path: '/work/hapi',
                host: 'local',
                flavor: 'pi',
                piSessionId: 'pi-session-1',
                lifecycleState: 'archived'
            },
            metadataVersion: 1,
            agentState: null,
            agentStateVersion: 0,
            thinking: false,
            thinkingAt: 0,
            model: null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null
        }

        const summary = toSessionSummary(piSession)

        expect(summary.metadata?.agentSessionId).toBe('pi-session-1')
        expect(prepareSidebarSessions([summary]).map(session => session.id)).toEqual(['archived-pi'])
    })

    it('keeps the selected inactive stub visible', () => {
        const sessions = [
            makeSession({ id: 'stub', metadata: { path: '/work/hapi' } }),
            makeSession({
                id: 'real',
                metadata: { path: '/work/hapi', agentSessionId: 'thread-1' }
            })
        ]

        const result = prepareSidebarSessions(sessions, 'stub')
        expect(result.map(session => session.id).sort()).toEqual(['real', 'stub'])
    })

    it('keeps a pinned inactive stub visible', () => {
        const sessions = [
            makeSession({ id: 'pinned-stub', pinned: true, metadata: { path: '/work/hapi' } }),
            makeSession({ id: 'stub', metadata: { path: '/work/hapi' } })
        ]

        const result = prepareSidebarSessions(sessions)
        expect(result.map(session => session.id)).toEqual(['pinned-stub'])
    })

    it('deduplicates before filtering stubs', () => {
        const sessions = [
            makeSession({ id: 'stub', metadata: { path: '/work/hapi' } }),
            makeSession({
                id: 'older',
                metadata: summaryMetadata({ path: '/work/hapi', machineId: 'm1', nativeId: 'thread-1' }),
                updatedAt: 100
            }),
            makeSession({
                id: 'newer',
                metadata: summaryMetadata({ path: '/work/hapi', machineId: 'm1', nativeId: 'thread-1' }),
                updatedAt: 200
            })
        ]

        const result = prepareSidebarSessions(sessions)
        expect(result.map(session => session.id)).toEqual(['newer'])
    })

    it('keeps a visible Pi row when the newer duplicate is an empty stub', () => {
        const sessions = [
            makeSession({
                id: 'pi-history',
                hasConversationContent: true,
                metadata: toSessionSummaryMetadata({ host: 'localhost', path: '/work/hapi', machineId: 'm1', flavor: 'pi', piSessionId: 'pi-1' }),
                updatedAt: 100
            }),
            makeSession({
                id: 'flavorless-stub',
                metadata: toSessionSummaryMetadata({ host: 'localhost', path: '/work/hapi', machineId: 'm1', piSessionId: 'pi-1' }),
                updatedAt: 200
            })
        ]
        expect(getSessionDedupKey(sessions[0]!)).toBe(getSessionDedupKey(sessions[1]!))
        expect(isSidebarEmptySessionStub(sessions[1]!)).toBe(true)

        expect(prepareSidebarSessions(sessions).map(session => session.id)).toEqual(['pi-history'])
    })
})

describe('shouldShowSessionInSidebar', () => {
    it('always shows active, selected, and pinned sessions', () => {
        const stub = makeSession({ id: 'stub', metadata: { path: '/work/hapi' } })
        expect(shouldShowSessionInSidebar(stub)).toBe(false)
        expect(shouldShowSessionInSidebar(stub, 'stub')).toBe(true)
        expect(shouldShowSessionInSidebar({ ...stub, active: true })).toBe(true)
        expect(shouldShowSessionInSidebar({ ...stub, pinned: true })).toBe(true)
    })

    it('keeps idle empty stubs with a running attached job (pre-title register)', () => {
        const stub = makeSession({
            id: 'job-stub',
            active: false,
            metadata: { path: '/work/hapi' },
            attachedJob: {
                key: 'beets',
                label: 'beets import',
                status: 'running',
                heartbeatAt: 1_000,
                startedAt: 1_000,
                updatedAt: 1_000,
                remaining: 10,
            },
        })
        expect(isSidebarEmptySessionStub(stub)).toBe(true)
        expect(shouldShowSessionInSidebar(stub)).toBe(true)
        expect(prepareSidebarSessions([stub]).map((s) => s.id)).toEqual(['job-stub'])
    })
})

describe('session list search helpers', () => {
    it('normalizes whitespace and case before filtering', () => {
        const session = makeSession({
            id: 'session-1',
            metadata: {
                path: '/work/hapi',
                name: 'Fix Bot Review',
                flavor: 'codex',
                machineId: 'machine-1'
            }
        })

        expect(normalizeSearch('  BOT  ')).toBe('bot')
        expect(sessionMatchesQuery(session, normalizeSearch('bot review'), 'desktop')).toBe(true)
        expect(sessionMatchesQuery(session, normalizeSearch('desktop'), 'desktop')).toBe(true)
        expect(sessionMatchesQuery(session, normalizeSearch('missing'), 'desktop')).toBe(false)
    })

    it('matches the displayed worktree label and worktree path', () => {
        const session = makeSession({
            id: 'worktree-session',
            metadata: {
                path: '/work/hapi',
                worktree: {
                    basePath: '/work/hapi',
                    branch: 'fix/sidebar-search',
                    name: 'sidebar-search',
                    worktreePath: '/work/hapi-worktrees/fix-sidebar-search'
                }
            }
        })

        expect(sessionMatchesQuery(session, normalizeSearch('sidebar-search'), 'desktop')).toBe(true)
        expect(sessionMatchesQuery(session, normalizeSearch('hapi-worktrees'), 'desktop')).toBe(true)
    })

    it('keeps metadata search independent from message content', () => {
        const session = makeSession({
            id: 'metadata-session',
            metadata: { path: '/work/hapi', name: 'Session title' }
        })

        expect(sessionMatchesQuery(session, normalizeSearch('session title'), 'desktop')).toBe(true)
        expect(sessionMatchesQuery(session, normalizeSearch('message-only phrase'), 'desktop')).toBe(false)
    })

    it('supports complete wildcard patterns without changing plain text matching', () => {
        const session = makeSession({
            id: 'session-123',
            metadata: {
                path: '/work/hapi',
                name: 'Fix Bot Review',
                flavor: 'codex'
            }
        })

        expect(sessionMatchesQuery(session, normalizeSearch('*bot*'), 'desktop')).toBe(true)
        expect(sessionMatchesQuery(session, normalizeSearch('Fix*Review'), 'desktop')).toBe(true)
        expect(sessionMatchesQuery(session, normalizeSearch('session-???'), 'desktop')).toBe(true)
        expect(sessionMatchesQuery(session, normalizeSearch('bot*review'), 'desktop')).toBe(false)
        expect(sessionMatchesQuery(session, normalizeSearch('bot review'), 'desktop')).toBe(true)
    })

    it('negates the existing matcher in exclude mode and keeps empty queries neutral', () => {
        const matching = makeSession({
            id: 'matching-session',
            metadata: { path: '/work/archive', name: 'Archive task' }
        })
        const nonMatching = makeSession({
            id: 'non-matching-session',
            metadata: { path: '/work/hapi', name: 'Current task' }
        })

        expect(sessionMatchesSearchMode(matching, 'archive', 'desktop', 'default')).toBe(true)
        expect(sessionMatchesSearchMode(matching, 'archive', 'desktop', 'exclude')).toBe(false)
        expect(sessionMatchesSearchMode(nonMatching, 'archive', 'desktop', 'exclude')).toBe(true)
        expect(sessionMatchesSearchMode(matching, '', 'desktop', 'exclude')).toBe(true)
    })

    it('preserves wildcard matching when excluding sessions', () => {
        const matching = makeSession({
            id: 'session-123',
            metadata: { path: '/work/hapi', name: 'Fix Bot Review' }
        })

        expect(sessionMatchesSearchMode(matching, '*bot*', 'desktop', 'exclude')).toBe(false)
        expect(sessionMatchesSearchMode(matching, '*missing*', 'desktop', 'exclude')).toBe(true)
    })
})

describe('getVisibleSessionPreview', () => {
    it('keeps selected and pending sessions beyond the preview limit without promoting them', () => {
        const sessions = Array.from({ length: 6 }, (_, index) => makeSession({
            id: `s-${index + 1}`,
            active: index === 4,
            pendingRequestsCount: index === 4 ? 1 : 0,
            metadata: { path: '/work/hapi' },
            updatedAt: 100 - index
        }))

        const preview = getVisibleSessionPreview(sessions, {
            selectedSessionId: 's-6',
            limit: 3
        })

        expect(preview.map(session => session.id)).toEqual(['s-1', 's-2', 's-3', 's-5', 's-6'])
    })

    it('keeps unread sessions beyond the preview limit without promoting them', () => {
        const sessions = Array.from({ length: 6 }, (_, index) => makeSession({
            id: `s-${index + 1}`,
            metadata: { path: '/work/hapi' },
            updatedAt: 100 - index
        }))

        const preview = getVisibleSessionPreview(sessions, {
            limit: 3,
            isUnread: session => session.id === 's-5'
        })

        expect(preview.map(session => session.id)).toEqual(['s-1', 's-2', 's-3', 's-5'])
    })

    it.each([
        ['unread', 8],
        ['unread', 10],
        ['required', 8],
        ['required', 10],
        ['pending', 8],
        ['pending', 10]
    ] as const)('keeps the newest eight sessions when %s rows include %i older sessions', (kind, olderCount) => {
        const sessions = Array.from({ length: 8 + olderCount + 2 }, (_, index) => {
            const required = index === 1 || (index >= 9 && index < 9 + olderCount)
            return makeSession({
                id: `s-${index + 1}`,
                active: kind === 'pending' && required,
                pendingRequestsCount: kind === 'pending' && required ? 1 : 0,
                updatedAt: 100 - index
            })
        })
        const requiredIds = new Set([sessions[1]!.id, ...sessions.slice(9, -1).map(session => session.id)])
        const isRequired = (session: SessionSummary) => requiredIds.has(session.id)

        const preview = getVisibleSessionPreview(sessions, {
            isUnread: kind === 'unread' ? isRequired : undefined,
            isRequired: kind === 'required' ? isRequired : undefined
        })

        expect(preview.map(session => session.id)).toEqual([
            ...sessions.slice(0, 8),
            ...sessions.slice(9, -1)
        ].map(session => session.id))
    })

    it('does not let archived pending sessions displace active ones', () => {
        const sessions = Array.from({ length: 6 }, (_, index) => makeSession({
            id: `s-${index + 1}`,
            active: index < 3,
            pendingRequestsCount: index >= 4 ? 1 : 0,
            metadata: { path: '/work/hapi' },
            updatedAt: 100 - index
        }))

        const preview = getVisibleSessionPreview(sessions, { limit: 3 })

        expect(preview.map(session => session.id)).toEqual(['s-1', 's-2', 's-3'])
    })

    it('does not exceed the limit just because many sessions are active', () => {
        const sessions = Array.from({ length: 6 }, (_, index) => makeSession({
            id: `s-${index + 1}`,
            active: true,
            metadata: { path: '/work/hapi' },
            updatedAt: 100 - index
        }))

        const preview = getVisibleSessionPreview(sessions, { limit: 4 })

        expect(preview.map(session => session.id)).toEqual(['s-1', 's-2', 's-3', 's-4'])
    })

    it('does not move an already-visible selected session to the top', () => {
        const sessions = Array.from({ length: 6 }, (_, index) => makeSession({
            id: `s-${index + 1}`,
            metadata: { path: '/work/hapi' },
            updatedAt: 100 - index
        }))

        const preview = getVisibleSessionPreview(sessions, {
            selectedSessionId: 's-3',
            limit: 4
        })

        expect(preview.map(session => session.id)).toEqual(['s-1', 's-2', 's-3', 's-4'])
    })

    it('returns all sessions when expanded', () => {
        const sessions = Array.from({ length: 4 }, (_, index) => makeSession({
            id: `s-${index + 1}`,
            metadata: { path: '/work/hapi' }
        }))

        expect(getVisibleSessionPreview(sessions, { expanded: true, limit: 2 })).toHaveLength(4)
    })
})


describe('filterActiveSessionsOnly', () => {
    it('keeps only active sessions when no selection', () => {
        const sessions = [
            makeSession({ id: 'live', active: true, metadata: { path: '/p' } }),
            makeSession({ id: 'dead', metadata: { path: '/p' } })
        ]
        expect(filterActiveSessionsOnly(sessions).map(s => s.id)).toEqual(['live'])
    })

    it('keeps the selected inactive session visible', () => {
        const sessions = [
            makeSession({ id: 'live', active: true, metadata: { path: '/p' } }),
            makeSession({ id: 'dead', metadata: { path: '/p' } }),
            makeSession({ id: 'selected-dead', metadata: { path: '/p' } })
        ]
        expect(filterActiveSessionsOnly(sessions, 'selected-dead').map(s => s.id).sort())
            .toEqual(['live', 'selected-dead'])
    })

    it('preserves input order', () => {
        const sessions = [
            makeSession({ id: 'a', active: true, metadata: { path: '/p' } }),
            makeSession({ id: 'b', metadata: { path: '/p' } }),
            makeSession({ id: 'c', active: true, metadata: { path: '/p' } })
        ]
        expect(filterActiveSessionsOnly(sessions).map(s => s.id)).toEqual(['a', 'c'])
    })
})

describe('restoreSelectedSessionExemption (#1717)', () => {
    it('re-adds the selected session when a DIFFERENT jump target replaced its exemption', () => {
        // With Active-only enabled, the selected stopped session stays
        // visible through its own exemption. Jumping to a different
        // stopped blocker sets `filterExemptId` to the jump target instead
        // — the selected session's exemption is gone, and a lens filter
        // upstream (e.g. `filterActiveSessionsOnly`) already dropped its row.
        const unfiltered = [
            makeSession({ id: 'selected-stopped', metadata: { path: '/p' } }),
            makeSession({ id: 'jump-target-stopped', metadata: { path: '/p' } })
        ]
        const filtered = [unfiltered[1]!] // only the jump target survived the lens above
        const result = restoreSelectedSessionExemption(filtered, unfiltered, 'selected-stopped', 'jump-target-stopped')
        expect(result.map(s => s.id).sort()).toEqual(['jump-target-stopped', 'selected-stopped'])
    })

    it('does nothing when the selected session already survived the filter', () => {
        const unfiltered = [makeSession({ id: 'a', metadata: { path: '/p' } })]
        const filtered = [unfiltered[0]!]
        const result = restoreSelectedSessionExemption(filtered, unfiltered, 'a', 'a')
        expect(result).toBe(filtered)
    })

    it('does nothing when there is no selection', () => {
        const unfiltered = [makeSession({ id: 'a', metadata: { path: '/p' } })]
        const result = restoreSelectedSessionExemption([], unfiltered, null, null)
        expect(result).toEqual([])
    })

    it('does nothing when the selected session no longer exists at all', () => {
        const unfiltered = [makeSession({ id: 'a', metadata: { path: '/p' } })]
        const result = restoreSelectedSessionExemption([], unfiltered, 'gone', null)
        expect(result).toEqual([])
    })

    it('must be given a base the saved status filter has not already run against (#1717 cold-review round 29)', () => {
        // `SessionList`'s own call site feeds this `sidebarSessions` (never
        // touched by `listView.status`), not `visibleSessions` (already
        // run through `filterSessionsForListStatus` against the CURRENT
        // `filterExemptId`). Composing the two pure functions the way the
        // broken wiring did proves why: with Active-only on, a jump target
        // replacing the selected session's exemption drops the selected
        // session from `visibleSessions` BEFORE this function ever runs —
        // there is nothing left in that array to restore from.
        const selected = makeSession({ id: 'selected-stopped', active: false, metadata: { path: '/p' } })
        const jumpTarget = makeSession({ id: 'jump-target-stopped', active: false, metadata: { path: '/p' } })
        const sidebarSessions = [selected, jumpTarget] // never filtered by status
        const statusFilteredWithJumpTargetExempt = filterSessionsForListStatus(
            sidebarSessions, 'active', 'jump-target-stopped'
        )
        // Confirms the premise: the saved filter really did drop the
        // selected session once the jump target took its exemption slot.
        expect(statusFilteredWithJumpTargetExempt.map(s => s.id)).toEqual(['jump-target-stopped'])

        const brokenWiring = restoreSelectedSessionExemption(
            statusFilteredWithJumpTargetExempt,
            statusFilteredWithJumpTargetExempt, // `visibleSessions` stand-in — already status-filtered
            'selected-stopped',
            'jump-target-stopped'
        )
        expect(brokenWiring.map(s => s.id)).toEqual(['jump-target-stopped'])

        const correctWiring = restoreSelectedSessionExemption(
            statusFilteredWithJumpTargetExempt,
            sidebarSessions, // the real call site's base
            'selected-stopped',
            'jump-target-stopped'
        )
        expect(correctWiring.map(s => s.id).sort()).toEqual(['jump-target-stopped', 'selected-stopped'])
    })
})

describe('filterUnreadSessionsOnly', () => {
    const lastSeen = (id: string): number => {
        if (id === 'unread' || id === 'unread-a') return 1000
        return 10_000
    }
    const isUnread = (session: SessionSummary) => sessionIsUnread(session, {
        lastSeenAt: lastSeen(session.id),
        manualUnreadAt: session.id === 'manual-thinking' ? 0 : null
    })

    it('keeps only sessions newer than lastSeen; drops seen and selected-only quiet rows stay when selected', () => {
        const sessions = [
            makeSession({ id: 'unread', contentRevision: 5000, metadata: { path: '/p' } }),
            makeSession({ id: 'seen', contentRevision: 1000, metadata: { path: '/p' } }),
            makeSession({
                id: 'permission-but-seen',
                pendingRequestKinds: ['permission'],
                pendingRequestsCount: 1,
                contentRevision: 1000,
                metadata: { path: '/p' },
            }),
        ]
        expect(filterUnreadSessionsOnly(sessions, isUnread).map(s => s.id))
            .toEqual(['unread'])
    })

    it('keeps the selected session visible even when it would otherwise filter out', () => {
        const sessions = [
            makeSession({ id: 'unread', contentRevision: 5000, metadata: { path: '/p' } }),
            makeSession({ id: 'selected-quiet', contentRevision: 1000, metadata: { path: '/p' } }),
        ]
        expect(filterUnreadSessionsOnly(sessions, isUnread, 'selected-quiet').map(s => s.id))
            .toEqual(['unread', 'selected-quiet'])
    })

    it('composes with machine filter as empty intersection (unread after machine scope stays selected)', () => {
        // Mirrors SessionList pipeline: unread on visibleSessions, then machine filter.
        // Machine B selected + only machine A unread → empty list, not "all unread".
        const sessions = [
            makeSession({
                id: 'unread-a',
                contentRevision: 5000,
                metadata: { path: '/a', machineId: 'machine-a' },
            }),
            makeSession({
                id: 'seen-b',
                contentRevision: 1000,
                metadata: { path: '/b', machineId: 'machine-b' },
            }),
        ]
        const unreadFiltered = filterUnreadSessionsOnly(sessions, isUnread)
        const machineB = unreadFiltered.filter(
            session => (session.metadata?.machineId ?? UNKNOWN_MACHINE_ID) === 'machine-b'
        )
        expect(unreadFiltered.map(s => s.id)).toEqual(['unread-a'])
        expect(machineB).toEqual([])
    })

    it('keeps an explicitly unread generating session in the unread lens', () => {
        const sessions = [
            makeSession({ id: 'manual-thinking', active: true, thinking: true, contentRevision: 5000, metadata: { path: '/p' } })
        ]

        expect(filterUnreadSessionsOnly(
            sessions,
            isUnread
        ).map(s => s.id)).toEqual(['manual-thinking'])
    })

    it('keeps only unread sessions when nothing is open', () => {
        const sessions = [
            makeSession({ id: 'unread', metadata: { path: '/p' } }),
            makeSession({ id: 'read', metadata: { path: '/p' } }),
            makeSession({ id: 'open', metadata: { path: '/p' } })
        ]
        const byId = (s: { id: string }) => s.id === 'unread'
        expect(filterUnreadSessionsOnly(sessions, byId).map(s => s.id)).toEqual(['unread'])
    })

    it('keeps the open session visible even when read', () => {
        const sessions = [
            makeSession({ id: 'unread', metadata: { path: '/p' } }),
            makeSession({ id: 'read', metadata: { path: '/p' } }),
            makeSession({ id: 'open', metadata: { path: '/p' } })
        ]
        const byId = (s: { id: string }) => s.id === 'unread'
        expect(filterUnreadSessionsOnly(sessions, byId, 'open').map(s => s.id)).toEqual(['unread', 'open'])
    })
})

describe('filterScratchlistSessionsOnly', () => {
    it('keeps sessions with scratchlist entries and drops empty sessions', () => {
        const sessions = [
            makeSession({ id: 'with-draft', metadata: { path: '/p' } }),
            makeSession({ id: 'without-draft', metadata: { path: '/p' } }),
        ]

        expect(filterScratchlistSessionsOnly(sessions, null, new Set(['with-draft'])).map(s => s.id))
            .toEqual(['with-draft'])
    })

    it('keeps the selected session visible even without a scratchlist entry', () => {
        const sessions = [
            makeSession({ id: 'with-draft', metadata: { path: '/p' } }),
            makeSession({ id: 'selected-quiet', metadata: { path: '/p' } }),
        ]

        expect(filterScratchlistSessionsOnly(sessions, 'selected-quiet', new Set(['with-draft'])).map(s => s.id))
            .toEqual(['with-draft', 'selected-quiet'])
    })
})
describe('filterWorkingSessionsOnly', () => {
    it('keeps connected thinking sessions and sessions with a running background task', () => {
        const sessions = [
            makeSession({ id: 'thinking', active: true, thinking: true, metadata: { path: '/p' } }),
            makeSession({ id: 'background-job', active: true, backgroundTaskCount: 1, metadata: { path: '/p' } }),
            makeSession({ id: 'idle', active: true, metadata: { path: '/p' } }),
        ]

        expect(filterWorkingSessionsOnly(sessions).map(s => s.id).sort())
            .toEqual(['background-job', 'thinking'])
    })

    it('keeps the selected session visible even when idle', () => {
        const sessions = [
            makeSession({ id: 'thinking', active: true, thinking: true, metadata: { path: '/p' } }),
            makeSession({ id: 'selected-idle', metadata: { path: '/p' } }),
        ]

        expect(filterWorkingSessionsOnly(sessions, 'selected-idle').map(s => s.id).sort())
            .toEqual(['selected-idle', 'thinking'])
    })

    it('excludes a disconnected session with stale thinking/backgroundTaskCount data', () => {
        const sessions = [
            makeSession({ id: 'disconnected-stale-thinking', active: false, thinking: true, metadata: { path: '/p' } }),
            makeSession({ id: 'disconnected-stale-job', active: false, backgroundTaskCount: 1, metadata: { path: '/p' } }),
            makeSession({ id: 'connected-thinking', active: true, thinking: true, metadata: { path: '/p' } }),
        ]

        expect(filterWorkingSessionsOnly(sessions).map(s => s.id))
            .toEqual(['connected-thinking'])
    })
})
describe('getNextSessionVisibleCount', () => {
    it('reveals one batch of step size per call', () => {
        expect(getNextSessionVisibleCount(8, 8, 20)).toBe(16)
        expect(getNextSessionVisibleCount(16, 8, 20)).toBe(20)
    })

    it('never exceeds the total session count', () => {
        expect(getNextSessionVisibleCount(18, 8, 20)).toBe(20)
        expect(getNextSessionVisibleCount(20, 8, 20)).toBe(20)
    })

    it('always advances by at least one even with a zero step', () => {
        expect(getNextSessionVisibleCount(5, 0, 20)).toBe(6)
    })
})

describe('getExpandedSessionPreviewLimit', () => {
    it.each(['unread', 'required', 'pending'] as const)('reveals a full batch when older %s rows already exceed the limit', kind => {
        const sessions = Array.from({ length: 56 }, (_, index) => {
            const required = (index >= 8 && index < 16) || (index >= 40 && index < 48)
            return makeSession({
                id: `s-${index}`,
                active: kind === 'pending' && required,
                pendingRequestsCount: kind === 'pending' && required ? 1 : 0
            })
        })
        const requiredIds = new Set([...sessions.slice(8, 16), ...sessions.slice(40, 48)].map(session => session.id))
        const isRequired = (session: SessionSummary) => requiredIds.has(session.id)
        const options = {
            isUnread: kind === 'unread' ? isRequired : undefined,
            isRequired: kind === 'required' ? isRequired : undefined
        }
        let currentLimit = 8
        let visible = getVisibleSessionPreview(sessions, { ...options, limit: currentLimit })
        expect(visible).toHaveLength(24)

        for (const expectedLimit of [24, 32, 40, 56]) {
            const nextLimit = getExpandedSessionPreviewLimit(sessions, visible, currentLimit, 8)
            const nextVisible = getVisibleSessionPreview(sessions, { ...options, limit: nextLimit })
            expect(nextLimit).toBe(expectedLimit)
            expect(nextVisible.length - visible.length).toBe(Math.min(8, sessions.length - visible.length))
            expect(visible.every(session => nextVisible.includes(session))).toBe(true)
            currentLimit = nextLimit
            visible = nextVisible
        }
        expect(visible).toEqual(sessions)
    })

    it('reveals the final partial batch through already-visible trailing rows', () => {
        const sessions = Array.from({ length: 16 }, (_, index) => makeSession({ id: `s-${index}` }))
        const options = { isRequired: (session: SessionSummary) => sessions.indexOf(session) >= 10 }
        const visible = getVisibleSessionPreview(sessions, { ...options, limit: 8 })

        const nextLimit = getExpandedSessionPreviewLimit(sessions, visible, 8, 8)
        const nextVisible = getVisibleSessionPreview(sessions, { ...options, limit: nextLimit })

        expect(nextLimit).toBe(sessions.length)
        expect(nextVisible.length - visible.length).toBe(Math.min(8, sessions.length - visible.length))
        expect(nextVisible).toEqual(sessions)
    })

    it('leaves the limit unchanged when required rows already reveal every session', () => {
        const sessions = Array.from({ length: 16 }, (_, index) => makeSession({ id: `s-${index}` }))
        const visible = getVisibleSessionPreview(sessions, { limit: 8, isRequired: () => true })

        expect(visible).toEqual(sessions)
        expect(getExpandedSessionPreviewLimit(sessions, visible, 8, 8)).toBe(8)
    })
})

describe('getCollapsedSessionPreviewLimit', () => {
    it('skips a required tail to restore the initial preview', () => {
        const sessions = Array.from({ length: 17 }, (_, index) => makeSession({ id: `s-${index}` }))
        expect(getCollapsedSessionPreviewLimit(sessions, sessions.slice(9), 17, 8)).toBe(8)
    })

    it('hides a batch of ordinary rows while retaining required rows', () => {
        const sessions = Array.from({ length: 32 }, (_, index) => makeSession({ id: `s-${index}` }))
        expect(getCollapsedSessionPreviewLimit(sessions, sessions.slice(16, 24), 32, 8)).toBe(24)
        expect(getCollapsedSessionPreviewLimit(sessions, sessions.slice(16, 24), 24, 8)).toBe(8)
        expect(getCollapsedSessionPreviewLimit(sessions, [], 8, 8)).toBe(8)
    })
})

describe('getPreviousSessionVisibleCount', () => {
    it('collapses one batch of step size per call', () => {
        expect(getPreviousSessionVisibleCount(20, 8)).toBe(12)
        expect(getPreviousSessionVisibleCount(12, 8)).toBe(8)
    })

    it('never goes below the preview limit', () => {
        expect(getPreviousSessionVisibleCount(10, 8)).toBe(8)
        expect(getPreviousSessionVisibleCount(8, 8)).toBe(8)
    })

    it('uses a minimum batch size of one', () => {
        expect(getPreviousSessionVisibleCount(5, 0)).toBe(4)
    })
})

describe('expandSelectedSessionCollapseOverrides', () => {
    it('expands the collapsed project group, but preserves session preview folding', () => {
        const overrides = new Map<string, boolean>([
            ['machine-1::/work/hapi', true],
            ['sessions::machine-1::/work/hapi', true]
        ])

        const result = expandSelectedSessionCollapseOverrides(overrides, {
            key: 'machine-1::/work/hapi'
        })

        expect(result.get('machine-1::/work/hapi')).toBe(false)
        expect(result.get('sessions::machine-1::/work/hapi')).toBe(true)
    })

    it('leaves missing session preview override unset', () => {
        const overrides = new Map<string, boolean>()

        const result = expandSelectedSessionCollapseOverrides(overrides, {
            key: 'machine-1::/work/hapi'
        })

        expect(result.has('sessions::machine-1::/work/hapi')).toBe(false)
    })
})

describe('getPullToRefreshState', () => {
    it('requires a deliberate pull past the trigger distance', () => {
        expect(getPullToRefreshState(15)).toBe('idle')
        expect(getPullToRefreshState(16)).toBe('pulling')
        expect(getPullToRefreshState(63)).toBe('pulling')
        expect(getPullToRefreshState(64)).toBe('ready')
    })
})

describe('getPullRefreshIndicatorRotation', () => {
    it('turns the pull indicator upward once refresh is ready', () => {
        expect(getPullRefreshIndicatorRotation('pulling')).toBe(0)
        expect(getPullRefreshIndicatorRotation('ready')).toBe(180)
    })
})

describe('bucketRunningSessions', () => {
    // Quiet connected / keepalive-idle never float (#1404). Under mode `all`,
    // only working / pending / running attachedJob reach the In progress section.
    const quiet = makeSession({
        id: 'quiet-1',
        active: true,
        updatedAt: 20,
        metadata: { path: '/p', host: 'h', lifecycleState: 'running' } as SessionSummary['metadata']
    })
    const withJob = makeSession({
        id: 'job-1',
        active: false,
        updatedAt: 30,
        attachedJob: {
            key: 'batch',
            label: 'batch',
            status: 'running',
            heartbeatAt: Date.now(),
            startedAt: 1,
            updatedAt: 1,
        },
        attachedJobUpdatedAt: 1,
    })

    it('leaves quiet connected out of every pin bucket', () => {
        const buckets = bucketRunningSessions([quiet], 'all')
        expect(buckets.jobs).toHaveLength(0)
        expect(buckets.working).toHaveLength(0)
        expect(buckets.pending).toHaveLength(0)
    })

    it('keeps an archived session in Archived even if its job is still reporting', () => {
        const archived = { ...withJob, metadata: { path: '/p', lifecycleState: 'archived' } }
        expect(bucketRunningSessions([archived], 'jobs').jobs).toEqual([])
        expect(bucketRunningSessions([archived], 'all').jobs).toEqual([])
        expect(filterSessionsForListStatus([archived], 'active')).toEqual([])
        const prepared = prepareSidebarSessions([archived])
        expect(filterSessionsForListStatus(prepared, 'archived')).toEqual([archived])
    })

    it('removes a stale job from In progress without archiving the session', () => {
        const stale = { ...withJob, attachedJob: { ...withJob.attachedJob!, heartbeatAt: 1 } }
        expect(bucketRunningSessions([stale], 'jobs').jobs).toEqual([])
        expect(filterSessionsForListStatus([stale], 'active')).toEqual([stale])
        expect(filterSessionsForListStatus([stale], 'archived')).toEqual([])
    })

    it('keeps a session with another reporting job in progress when its primary meter expires', () => {
        const mixed = { ...withJob, attachedJob: { ...withJob.attachedJob!, heartbeatAt: 1, latestRunningHeartbeatAt: Date.now() } }
        expect(bucketRunningSessions([mixed], 'jobs').jobs).toEqual([mixed])
    })

    it('puts running attachedJob into jobs under mode jobs', () => {
        const buckets = bucketRunningSessions([withJob, quiet], 'jobs')
        expect(buckets.jobs.map((s) => s.id)).toEqual(['job-1'])
        expect(buckets.working).toHaveLength(0)
        expect(buckets.pending).toHaveLength(0)
    })

    it('buckets working and pending under mode all', () => {
        expect(bucketRunningSessions([{ ...quiet, backgroundTaskCount: 1 }], 'all').working).toHaveLength(1)
        expect(bucketRunningSessions([{ ...quiet, pendingRequestsCount: 1 }], 'all').pending).toHaveLength(1)
    })

    it('lets pending outrank jobs when both apply', () => {
        const both = {
            ...withJob,
            active: true,
            pendingRequestsCount: 1,
        }
        const buckets = bucketRunningSessions([both], 'all')
        expect(buckets.pending.map((s) => s.id)).toEqual(['job-1'])
        expect(buckets.jobs).toHaveLength(0)
    })

    it('ignores disconnected (no job) and pinned sessions', () => {
        const buckets = bucketRunningSessions([
            { ...quiet, active: false },
            { ...withJob, id: 'job-pinned', pinned: true },
        ], 'all')
        expect(buckets.jobs).toHaveLength(0)
        expect(buckets.working).toHaveLength(0)
        expect(buckets.pending).toHaveLength(0)
    })
})

describe('session list user-activity ordering', () => {
    const session = (id: string, at: number, path = '/proj', extra: Partial<SessionSummary> = {}) =>
        makeSession({ id, createdAt: at, lastUserMessageAt: at, metadata: { path }, ...extra })
    const ids = (sessions: SessionSummary[]) => groupSessionsByDirectory(sessions).flatMap(g => g.sessions.map(s => s.id))

    it('keeps rows and projects stable through output, completion and permission changes', () => {
        const sessions = [session('a', 1_000, '/a'), session('b', 2_000, '/b'), session('c', 3_000, '/b')]
        expect(ids(sessions)).toEqual(['c', 'b', 'a'])
        const noisy = sessions.map(s => ({ ...s, updatedAt: 99_000, active: s.id === 'a', pendingRequestsCount: 4, thinking: true }))
        expect(ids(noisy.reverse())).toEqual(['c', 'b', 'a'])
        expect(ids(sessions.map(s => s.id === 'a' ? { ...s, lastUserMessageAt: 100_000 } : s))).toEqual(['a', 'c', 'b'])
    })

    it('keeps manual pins ahead of user recency', () => {
        expect(ids([session('new', 9_000), session('pinned', 1_000, '/proj', { pinned: true })])).toEqual(['pinned', 'new'])
        expect(ids([session('new', 9_000, '/new'), session('pinned', 1_000, '/old', { pinned: true })])).toEqual(['pinned', 'new'])
    })

    it('uses creation time before any user input and deterministic ties on refetch', () => {
        const sessions = [session('b', 2_000, '/b', { lastUserMessageAt: undefined }), session('a', 2_000, '/a', { lastUserMessageAt: undefined })]
        expect(ids(sessions)).toEqual(['a', 'b'])
        expect(ids([...sessions].reverse())).toEqual(['a', 'b'])
    })

    it('keeps the optional in-progress layout, with stable order inside each bucket', () => {
        const sessions = [session('old', 1_000, '/proj', { active: true, thinking: true, updatedAt: 90_000 }), session('new', 2_000, '/proj', { active: true, thinking: true, updatedAt: 1 })]
        expect(bucketRunningSessions(sessions, 'all').working.map(s => s.id)).toEqual(['new', 'old'])
        expect(bucketRunningSessions(sessions.map(s => ({ ...s, updatedAt: 200_000 })), 'all').working.map(s => s.id)).toEqual(['new', 'old'])
    })

    it('fixed created-at order keeps rows and workspaces when lastUserMessageAt moves', () => {
        const createdView = { sort: 'created' as const, activeFirst: false }
        const fixedIds = (sessions: SessionSummary[]) =>
            groupSessionsByDirectory(sessions, createdView).flatMap(g => g.sessions.map(s => s.id))
        const sessions = [session('old', 1_000, '/old'), session('new', 2_000, '/new')]
        expect(fixedIds(sessions)).toEqual(['new', 'old'])
        const bumped = sessions.map(s => s.id === 'old'
            ? { ...s, lastUserMessageAt: 100_000 }
            : s)
        expect(fixedIds(bumped)).toEqual(['new', 'old'])
        expect(groupSessionsByDirectory(bumped, createdView).map(g => g.directory)).toEqual(['/new', '/old'])
    })
})

describe('session list sort and filter view', () => {
    const session = (id: string, extra: Partial<SessionSummary> & { path?: string } = {}) => {
        const { path = '/proj', ...rest } = extra
        return makeSession({ id, createdAt: 1_000, lastUserMessageAt: 1_000, updatedAt: 1_000, metadata: { path }, ...rest })
    }
    const ids = (sessions: SessionSummary[], view: Parameters<typeof groupSessionsByDirectory>[1]) =>
        groupSessionsByDirectory(sessions, view).flatMap(g => g.sessions.map(s => s.id))

    it('orders by last message or creation time, never by agent output', () => {
        const sessions = [
            session('old-chatty', { createdAt: 1_000, lastUserMessageAt: 9_000, updatedAt: 9_000 }),
            session('new-quiet', { createdAt: 5_000, lastUserMessageAt: 5_000, updatedAt: 5_000 }),
            session('agent-busy', { createdAt: 2_000, lastUserMessageAt: 3_000, updatedAt: 20_000 })
        ]
        expect(ids(sessions, { sort: 'last-message', activeFirst: false })).toEqual(['old-chatty', 'new-quiet', 'agent-busy'])
        expect(ids(sessions, { sort: 'created', activeFirst: false })).toEqual(['new-quiet', 'agent-busy', 'old-chatty'])
    })

    it('puts active sessions and projects ahead of archived ones when active-first is on', () => {
        const sessions = [
            session('archived-recent', { lastUserMessageAt: 9_000, path: '/a' }),
            session('active-older', { lastUserMessageAt: 2_000, path: '/a', active: true }),
            session('archived-project', { lastUserMessageAt: 8_000, path: '/b' }),
            session('active-project', { lastUserMessageAt: 1_000, path: '/c', active: true })
        ]
        expect(ids(sessions, { sort: 'last-message', activeFirst: true }))
            .toEqual(['active-older', 'archived-recent', 'active-project', 'archived-project'])
        expect(ids(sessions, { sort: 'last-message', activeFirst: false }))
            .toEqual(['archived-recent', 'active-older', 'archived-project', 'active-project'])
    })

    it('still keeps manual pins first when active-first is on', () => {
        const sessions = [
            session('active', { active: true }),
            session('pinned-archived', { pinned: true })
        ]
        expect(ids(sessions, { sort: 'last-message', activeFirst: true })).toEqual(['pinned-archived', 'active'])
    })
})

describe('filterSessionsForListStatus', () => {
    const base = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary =>
        makeSession({ id, active: false, metadata: { path: '/p' }, ...extra })

    it('keeps inactive running-job rows under the active status filter', () => {
        const job = base('job', {
            attachedJob: {
                key: 'drain', label: 'drain', status: 'running',
                heartbeatAt: Date.now(), startedAt: 1, updatedAt: 1
            }
        })
        const idle = base('idle')
        const ids = filterSessionsForListStatus([job, idle], 'active', null).map(s => s.id)
        expect(ids).toEqual(['job'])
    })

    it('excludes running-job rows from the archived status filter', () => {
        const job = base('job', {
            attachedJob: {
                key: 'drain', label: 'drain', status: 'running',
                heartbeatAt: Date.now(), startedAt: 1, updatedAt: 1
            }
        })
        const archived = base('archived')
        const ids = filterSessionsForListStatus([job, archived], 'archived', null).map(s => s.id)
        expect(ids).toEqual(['archived'])
    })
})

describe('computeOpenSessionTickRatio', () => {
    it('maps the row midpoint into the scroll extent as a 0..1 rail ratio', () => {
        expect(computeOpenSessionTickRatio({
            scrollHeight: 1000,
            clientHeight: 400,
            contentOffsetTop: 200,
            targetHeight: 40,
        })).toBeCloseTo(0.22)
    })

    it('clamps to the rail ends', () => {
        expect(computeOpenSessionTickRatio({
            scrollHeight: 1000,
            clientHeight: 400,
            contentOffsetTop: -10,
            targetHeight: 20,
        })).toBe(0)
        expect(computeOpenSessionTickRatio({
            scrollHeight: 1000,
            clientHeight: 400,
            contentOffsetTop: 990,
            targetHeight: 40,
        })).toBe(1)
    })

    it('hides when the list does not overflow (no scrollbar)', () => {
        expect(computeOpenSessionTickRatio({
            scrollHeight: 300,
            clientHeight: 400,
            contentOffsetTop: 40,
            targetHeight: 40,
        })).toBeNull()
    })

    it('hides when the row has no laid-out height', () => {
        expect(computeOpenSessionTickRatio({
            scrollHeight: 1000,
            clientHeight: 400,
            contentOffsetTop: 200,
            targetHeight: 0,
        })).toBeNull()
    })
})

describe('shouldShowOpenSessionTick', () => {
    it('shows only when the open session row is present and not collapsed away', () => {
        expect(shouldShowOpenSessionTick({
            selectedSessionId: 's-1',
            rowFound: true,
            insideCollapsedPanel: false,
            tickRatio: 0.4,
        })).toBe(true)
    })

    it('hides when nothing is open, the row is missing, collapsed, or the ratio is null', () => {
        expect(shouldShowOpenSessionTick({
            selectedSessionId: null,
            rowFound: true,
            insideCollapsedPanel: false,
            tickRatio: 0.4,
        })).toBe(false)
        expect(shouldShowOpenSessionTick({
            selectedSessionId: 's-1',
            rowFound: false,
            insideCollapsedPanel: false,
            tickRatio: 0.4,
        })).toBe(false)
        expect(shouldShowOpenSessionTick({
            selectedSessionId: 's-1',
            rowFound: true,
            insideCollapsedPanel: true,
            tickRatio: 0.4,
        })).toBe(false)
        expect(shouldShowOpenSessionTick({
            selectedSessionId: 's-1',
            rowFound: true,
            insideCollapsedPanel: false,
            tickRatio: null,
        })).toBe(false)
    })

    it('lifts pinned sessions into a flat top band and omits them from the remainder', () => {
        const sessions = [
            makeSession({ id: 'proj-a', metadata: { path: '/a' }, updatedAt: 50 }),
            makeSession({ id: 'pinned-old', globalPinned: true, metadata: { path: '/b' }, updatedAt: 10 }),
            makeSession({ id: 'pinned-new', globalPinned: true, active: true, metadata: { path: '/c' }, updatedAt: 20 }),
            makeSession({ id: 'proj-b', metadata: { path: '/b' }, updatedAt: 40 })
        ]

        const { pinned, unpinned } = partitionGlobalPinnedSessions(sessions)
        expect(pinned.map(session => session.id)).toEqual(['pinned-new', 'pinned-old'])
        expect(unpinned.map(session => session.id)).toEqual(['proj-a', 'proj-b'])
    })

    it('sorts pending pinned sessions ahead of quiet active pins', () => {
        const sessions = [
            makeSession({ id: 'quiet', globalPinned: true, active: true, pendingRequestsCount: 0, updatedAt: 100 }),
            makeSession({ id: 'pending', globalPinned: true, active: true, pendingRequestsCount: 2, updatedAt: 50 })
        ]
        expect(sortGlobalPinnedSessions(sessions).map(session => session.id))
            .toEqual(['pending', 'quiet'])
    })

    it('treats the selected end date as inclusive in local time', () => {
        const range = getSessionTimeRange('2026-07-01', '2026-07-18')
        expect(range).toEqual({
            start: new Date(2026, 6, 1).getTime(),
            end: new Date(2026, 6, 19).getTime()
        })
        expect(sessionMatchesTimeRange(makeSession({ id: 'inside', updatedAt: new Date(2026, 6, 18, 23, 59).getTime() }), range)).toBe(true)
        expect(sessionMatchesTimeRange(makeSession({ id: 'outside', updatedAt: new Date(2026, 6, 19).getTime() }), range)).toBe(false)
    })

    it('does not filter until both dates are selected', () => {
        expect(getSessionTimeRange('', '')).toBeNull()
        expect(getSessionTimeRange('2026-07-01', '')).toBeNull()
    })

    it('keeps only thinking / background-task sessions', () => {
        const sessions = [
            makeSession({ id: 'thinking', active: true, thinking: true, metadata: { path: '/p' } }),
            makeSession({
                id: 'bg',
                active: true,
                thinking: false,
                backgroundTaskCount: 2,
                metadata: { path: '/p' }
            }),
            makeSession({ id: 'quiet-active', active: true, thinking: false, metadata: { path: '/p' } }),
            makeSession({ id: 'dead', active: false, thinking: true, metadata: { path: '/p' } }),
        ]
        expect(filterWorkingSessionsOnly(sessions).map(s => s.id)).toEqual(['thinking', 'bg'])
    })

    it('keeps the selected quiet session visible', () => {
        const sessions = [
            makeSession({ id: 'thinking', active: true, thinking: true, metadata: { path: '/p' } }),
            makeSession({ id: 'selected-quiet', active: true, thinking: false, metadata: { path: '/p' } }),
        ]
        expect(filterWorkingSessionsOnly(sessions, 'selected-quiet').map(s => s.id))
            .toEqual(['thinking', 'selected-quiet'])
    })

    const buckets = (overrides: Partial<Record<string, SessionSummary[]>> = {}) => ({
        working: [], pending: [], active: [], idle: [], jobs: [], ...overrides
    } as Record<'working' | 'pending' | 'active' | 'idle' | 'jobs', SessionSummary[]>)
    const s = (id: string) => makeSession({ id, metadata: { path: '/p' } })

    it('returns null without a selection', () => {
        expect(resolveSelectedSessionPinnedSection(null, {
            globalPinned: [s('a')], running: buckets({ working: [s('b')] })
        })).toBeNull()
    })

    it('returns null when the selection is in no pinned section', () => {
        expect(resolveSelectedSessionPinnedSection('elsewhere', {
            globalPinned: [s('a')], running: buckets({ working: [s('b')] })
        })).toBeNull()
    })

    it('finds the globally pinned section', () => {
        expect(resolveSelectedSessionPinnedSection('a', {
            globalPinned: [s('a')], running: buckets()
        })).toBe('pinned')
    })

    it.each([['working'], ['pending']])('finds the running section via %s', (bucket) => {
        expect(resolveSelectedSessionPinnedSection('b', {
            globalPinned: [], running: buckets({ [bucket]: [s('b')] })
        })).toBe('running')
    })

    it.each([['active'], ['idle']])('finds the active section via %s', (bucket) => {
        expect(resolveSelectedSessionPinnedSection('c', {
            globalPinned: [], running: buckets({ [bucket]: [s('c')] })
        })).toBe('active')
    })

    it('prefers the section that renders first', () => {
        expect(resolveSelectedSessionPinnedSection('a', {
            globalPinned: [s('a')], running: buckets({ working: [s('a')] })
        })).toBe('pinned')
    })

    it('never labels when the machine bar is hidden', () => {
        expect(shouldLabelGroupMachine('machine-a', null, false)).toBe(false)
        expect(shouldLabelGroupMachine('machine-a', 'machine-b', false)).toBe(false)
    })

    it('labels every group when no machine is scoped', () => {
        expect(shouldLabelGroupMachine('machine-a', null, true)).toBe(true)
    })

    it('does not label groups that are on the scoped machine', () => {
        expect(shouldLabelGroupMachine('machine-a', 'machine-a', true)).toBe(false)
    })

    it('labels the open session kept visible from another machine', () => {
        // Otherwise a same-named directory renders two identical headers.
        expect(shouldLabelGroupMachine('machine-b', 'machine-a', true)).toBe(true)
    })

    it('treats a missing machine id as the unknown bucket', () => {
        expect(shouldLabelGroupMachine(null, UNKNOWN_MACHINE_ID, true)).toBe(false)
        expect(shouldLabelGroupMachine(null, 'machine-a', true)).toBe(true)
    })

    const sessions = [
        makeSession({ id: 'here', metadata: { path: '/p', machineId: 'machine-a' } }),
        makeSession({ id: 'elsewhere', metadata: { path: '/p', machineId: 'machine-b' } }),
        makeSession({ id: 'nomachine', metadata: { path: '/p' } })
    ]

    it('returns every session when no machine is selected', () => {
        expect(filterSessionsByMachine(sessions, null).map(s => s.id))
            .toEqual(['here', 'elsewhere', 'nomachine'])
    })

    it('keeps only the chosen machine', () => {
        expect(filterSessionsByMachine(sessions, 'machine-a').map(s => s.id)).toEqual(['here'])
    })

    it('buckets sessions without a machine under the unknown id', () => {
        expect(filterSessionsByMachine(sessions, UNKNOWN_MACHINE_ID).map(s => s.id))
            .toEqual(['nomachine'])
    })

    it('keeps the open session visible even when it is on another machine', () => {
        expect(filterSessionsByMachine(sessions, 'machine-a', 'elsewhere').map(s => s.id))
            .toEqual(['here', 'elsewhere'])
    })

    it('does not duplicate the open session when it is on the chosen machine', () => {
        expect(filterSessionsByMachine(sessions, 'machine-a', 'here').map(s => s.id)).toEqual(['here'])
    })

    it('expands collapsed project and machine, but preserves session preview folding', () => {
        const overrides = new Map<string, boolean>([
            ['machine-1::/work/hapi', true],
            ['sessions::machine-1::/work/hapi', true],
            ['machine::machine-1', true]
        ])

        const result = expandSelectedSessionCollapseOverrides(overrides, {
            key: 'machine-1::/work/hapi'
        })

        // Only the selected project path is forced open; session-preview and
        // machine collapses stay under operator control (unread/pin soup).
        expect(result.get('machine-1::/work/hapi')).toBe(false)
        expect(result.get('sessions::machine-1::/work/hapi')).toBe(true)
        expect(result.get('machine::machine-1')).toBe(true)
    })

    it('puts group/session-row on the focusable button, not the wrapper', () => {
        expect(sessionListItemButtonClassName()).toContain('group/session-row')
        expect(sessionListItemWrapperClassName(false)).not.toContain('group/session-row')
        expect(sessionListItemWrapperClassName(true)).toContain('bg-[var(--app-secondary-bg)]')
        expect(sessionListItemWrapperClassName(true)).not.toContain('group/session-row')
    })

    it('uses worktree.basePath when the session path lives under it', () => {
        expect(resolveSessionGroupDirectory({
            path: '/home/heavygee/coding/hapi/worktrees/feat-x',
            worktree: { basePath: '/home/heavygee/coding/hapi' },
        })).toBe('/home/heavygee/coding/hapi')
    })

    it('falls back to metadata.path when basePath is missing', () => {
        expect(resolveSessionGroupDirectory({
            path: '/home/heavygee/coding/server-setup',
        })).toBe('/home/heavygee/coding/server-setup')
    })

    it('rewrites logical path spelling when realpathed worktreePath sits under basePath', () => {
        // Estate: CLI realpaths worktreePath/basePath; metadata.path may keep ~/coding.
        expect(resolveSessionGroupDirectory({
            path: '/home/heavygee/coding/hapi/worktrees/cursor-mcp-isolation',
            worktree: {
                basePath: '/work/coding/hapi',
                worktreePath: '/work/coding/hapi/worktrees/cursor-mcp-isolation',
            },
        })).toBe('/home/heavygee/coding/hapi')
    })

    it('rewrites logical path spelling for HAPI sibling <repo>-worktrees layout', () => {
        expect(resolveSessionGroupDirectory({
            path: '/home/me/coding/hapi-worktrees/feat',
            worktree: {
                basePath: '/work/coding/hapi',
                worktreePath: '/work/coding/hapi-worktrees/feat',
            },
        })).toBe('/home/me/coding/hapi')
    })

    it('matches the worktree suffix at the project boundary, not a nested repeat', () => {
        expect(resolveSessionGroupDirectory({
            path: '/home/me/coding/hapi/worktrees/feat/src/worktrees/feat/file',
            worktree: {
                basePath: '/work/coding/hapi',
                worktreePath: '/work/coding/hapi/worktrees/feat',
            },
        })).toBe('/home/me/coding/hapi')
    })

    it('keeps an external same-suffix worktree under basePath', () => {
        // worktreePath is NOT under basePath — no alias evidence.
        expect(resolveSessionGroupDirectory({
            path: '/home/me/org/repo/worktrees/feature',
            worktree: {
                basePath: '/mnt/clone/org/repo',
                worktreePath: '/home/me/org/repo/worktrees/feature',
            },
        })).toBe('/mnt/clone/org/repo')
    })

    it('keeps a pure realpath session under the realpath root', () => {
        expect(resolveSessionGroupDirectory({
            path: '/work/coding/hapi',
            worktree: { basePath: '/work/coding/hapi' },
        })).toBe('/work/coding/hapi')
    })

    it('preserves POSIX and Windows filesystem roots', () => {
        expect(resolveSessionGroupDirectory({ path: '/' })).toBe('/')
        expect(resolveSessionGroupDirectory({ path: 'C:\\' })).toBe('C:\\')
        expect(resolveSessionGroupDirectory({
            path: 'C:\\',
            worktree: { basePath: 'C:\\' },
        })).toBe('C:\\')
    })

    it('preserves trailing whitespace in filesystem paths', () => {
        expect(resolveSessionGroupDirectory({
            path: '/srv/project ',
        })).toBe('/srv/project ')
        expect(resolveSessionGroupDirectory({
            path: '/srv/project /worktrees/feature',
            worktree: { basePath: '/srv/project ' },
        })).toBe('/srv/project ')
    })

    it('preserves trailing backslash on POSIX paths', () => {
        expect(resolveSessionGroupDirectory({
            path: '/srv/project\\',
        })).toBe('/srv/project\\')
    })

    it('returns Other when neither path nor basePath is set', () => {
        expect(resolveSessionGroupDirectory({})).toBe('Other')
    })

    it('places symlink-prefix and realpath basePath sessions in one project group', () => {
        const homeSpelling = makeSession({
            id: 'home',
            updatedAt: 2,
            metadata: {
                machineId: 'machine-oos',
                path: '/home/heavygee/coding/hapi',
                worktree: {
                    basePath: '/home/heavygee/coding/hapi',
                    branch: 'main',
                    name: 'driver',
                    worktreePath: '/home/heavygee/coding/hapi/driver',
                },
            },
        })
        const realpathBase = makeSession({
            id: 'work',
            updatedAt: 1,
            active: true,
            metadata: {
                machineId: 'machine-oos',
                path: '/home/heavygee/coding/hapi/worktrees/feat-x',
                worktree: {
                    basePath: '/work/coding/hapi',
                    branch: 'feat/x',
                    name: 'feat-x',
                    worktreePath: '/work/coding/hapi/worktrees/feat-x',
                },
            },
        })

        const groups = groupSessionsByDirectory([homeSpelling, realpathBase])
        expect(groups).toHaveLength(1)
        expect(groups[0]?.directory).toBe('/home/heavygee/coding/hapi')
        expect(groups[0]?.displayName).toBe('coding/hapi')
        expect(groups[0]?.sessions.map((s) => s.id).sort()).toEqual(['home', 'work'])
    })

    it('does not invent a home root for an external same-suffix worktree alone', () => {
        const external = makeSession({
            id: 'external-wt',
            updatedAt: 1,
            metadata: {
                machineId: 'machine-oos',
                path: '/home/me/org/repo/worktrees/feature',
                worktree: {
                    basePath: '/mnt/clone/org/repo',
                    branch: 'feature',
                    name: 'feature',
                    worktreePath: '/home/me/org/repo/worktrees/feature',
                },
            },
        })

        const groups = groupSessionsByDirectory([external])
        expect(groups).toHaveLength(1)
        expect(groups[0]?.directory).toBe('/mnt/clone/org/repo')
        expect(groups[0]?.displayName).toBe('org/repo')
    })

    it('keeps an external worktree separate from an unrelated same-suffix clone', () => {
        const unrelatedClone = makeSession({
            id: 'clone',
            updatedAt: 2,
            metadata: {
                machineId: 'machine-oos',
                path: '/home/me/org/repo',
                worktree: {
                    basePath: '/home/me/org/repo',
                    branch: 'main',
                    name: 'main',
                    worktreePath: '/home/me/org/repo',
                },
            },
        })
        const external = makeSession({
            id: 'external-wt',
            updatedAt: 1,
            metadata: {
                machineId: 'machine-oos',
                path: '/home/me/org/repo/worktrees/feature',
                worktree: {
                    basePath: '/mnt/clone/org/repo',
                    branch: 'feature',
                    name: 'feature',
                    worktreePath: '/home/me/org/repo/worktrees/feature',
                },
            },
        })

        const groups = groupSessionsByDirectory([unrelatedClone, external])
        expect(groups).toHaveLength(2)
        expect(groups.map((g) => g.directory).sort()).toEqual([
            '/home/me/org/repo',
            '/mnt/clone/org/repo',
        ])
    })

    it('preserves Windows forward-slash spelling when coalescing alias sessions', () => {
        const homeSpelling = makeSession({
            id: 'home',
            updatedAt: 2,
            metadata: {
                machineId: 'machine-win',
                path: 'C:/Users/me/coding/hapi',
                worktree: {
                    basePath: 'C:/Users/me/coding/hapi',
                    branch: 'main',
                    name: 'main',
                    worktreePath: 'C:/Users/me/coding/hapi',
                },
            },
        })
        const aliased = makeSession({
            id: 'alias',
            updatedAt: 1,
            metadata: {
                machineId: 'machine-win',
                path: 'C:/Users/me/coding/hapi/worktrees/feat',
                worktree: {
                    basePath: 'D:/mirror/coding/hapi',
                    branch: 'feat',
                    name: 'feat',
                    worktreePath: 'D:/mirror/coding/hapi/worktrees/feat',
                },
            },
        })

        expect(resolveSessionGroupDirectory(aliased.metadata ?? {})).toBe('C:/Users/me/coding/hapi')
        const groups = groupSessionsByDirectory([homeSpelling, aliased])
        expect(groups).toHaveLength(1)
        expect(groups[0]?.directory).toBe('C:/Users/me/coding/hapi')
    })

    it('coalesces HAPI sibling worktree layout across symlink spellings', () => {
        const homeSpelling = makeSession({
            id: 'home',
            updatedAt: 2,
            metadata: {
                machineId: 'machine-oos',
                path: '/home/me/coding/hapi',
                worktree: {
                    basePath: '/home/me/coding/hapi',
                    branch: 'main',
                    name: 'main',
                    worktreePath: '/home/me/coding/hapi',
                },
            },
        })
        const sibling = makeSession({
            id: 'sibling',
            updatedAt: 1,
            metadata: {
                machineId: 'machine-oos',
                path: '/home/me/coding/hapi-worktrees/feat',
                worktree: {
                    basePath: '/work/coding/hapi',
                    branch: 'feat',
                    name: 'feat',
                    worktreePath: '/work/coding/hapi-worktrees/feat',
                },
            },
        })

        const groups = groupSessionsByDirectory([homeSpelling, sibling])
        expect(groups).toHaveLength(1)
        expect(groups[0]?.directory).toBe('/home/me/coding/hapi')
        expect(groups[0]?.sessions.map((s) => s.id).sort()).toEqual(['home', 'sibling'])
    })

    it('folds Windows path case when matching alias evidence', () => {
        expect(resolveSessionGroupDirectory({
            path: 'C:/Users/Me/coding/hapi/worktrees/feat',
            worktree: {
                basePath: 'c:/users/me/coding/hapi',
                worktreePath: 'c:/users/me/coding/hapi/worktrees/feat',
            },
        })).toBe('C:/Users/Me/coding/hapi')
    })

    it('groups mixed-case Windows spellings under one map key', () => {
        const upper = makeSession({
            id: 'upper',
            updatedAt: 2,
            metadata: {
                machineId: 'machine-win',
                path: 'C:\\Users\\Me\\coding\\hapi',
                worktree: {
                    basePath: 'C:\\Users\\Me\\coding\\hapi',
                    branch: 'main',
                    name: 'main',
                    worktreePath: 'C:\\Users\\Me\\coding\\hapi',
                },
            },
        })
        const lower = makeSession({
            id: 'lower',
            updatedAt: 1,
            metadata: {
                machineId: 'machine-win',
                path: 'c:/users/me/coding/hapi/worktrees/feat',
                worktree: {
                    basePath: 'c:/users/me/coding/hapi',
                    branch: 'feat',
                    name: 'feat',
                    worktreePath: 'c:/users/me/coding/hapi/worktrees/feat',
                },
            },
        })

        const groups = groupSessionsByDirectory([upper, lower])
        expect(groups).toHaveLength(1)
        expect(groups[0]?.sessions.map((s) => s.id).sort()).toEqual(['lower', 'upper'])
    })

    // tiann/hapi#1820: a keepalive-only session stays `active` (its socket is
    // genuinely up) but must not read as a ready session in the list.
    const idle = makeSession({
        id: 'idle-1',
        active: true,
        updatedAt: 10,
        metadata: { path: '/p', host: 'h', lifecycleState: 'idle' } as SessionSummary['metadata']
    })
    const quiet = makeSession({
        id: 'quiet-1',
        active: true,
        updatedAt: 20,
        metadata: { path: '/p', host: 'h', lifecycleState: 'running' } as SessionSummary['metadata']
    })

    it('separates keepalive-only sessions from quiet-but-ready ones', () => {
        const buckets = bucketRunningSessions([idle, quiet], 'all')

        expect(buckets.idle.map((s) => s.id)).toEqual(['idle-1'])
        expect(buckets.active.map((s) => s.id)).toEqual(['quiet-1'])
        // Exactly one bucket each — the row must not be duplicated.
        expect(buckets.working).toHaveLength(0)
        expect(buckets.pending).toHaveLength(0)
    })

    it('moves a session out of idle once it is working again', () => {
        const woken = { ...idle, thinking: true }
        const buckets = bucketRunningSessions([woken, quiet], 'all')

        expect(buckets.idle).toHaveLength(0)
        expect(buckets.working.map((s) => s.id)).toEqual(['idle-1'])
    })

    it('keeps real work ahead of the idle mark', () => {
        // An idle-marked session that picked up a background task or a pending
        // request belongs in its work bucket, not in idle.
        expect(bucketRunningSessions([{ ...idle, backgroundTaskCount: 1 }], 'all').working).toHaveLength(1)
        expect(bucketRunningSessions([{ ...idle, pendingRequestsCount: 1 }], 'all').pending).toHaveLength(1)
    })

    it('ignores disconnected and pinned sessions', () => {
        const buckets = bucketRunningSessions([
            { ...idle, active: false },
            { ...idle, id: 'idle-pinned', pinned: true }
        ], 'all')

        expect(buckets.idle).toHaveLength(0)
    })

    it('groups UNC roots that differ only by slash style', () => {
        const backslash = makeSession({
            id: 'bs',
            updatedAt: 2,
            metadata: {
                machineId: 'machine-win',
                path: '\\\\SERVER\\Share\\coding\\hapi',
                worktree: {
                    basePath: '\\\\SERVER\\Share\\coding\\hapi',
                    branch: 'main',
                    name: 'main',
                    worktreePath: '\\\\SERVER\\Share\\coding\\hapi',
                },
            },
        })
        const forward = makeSession({
            id: 'fs',
            updatedAt: 1,
            metadata: {
                machineId: 'machine-win',
                path: '//SERVER/Share/coding/hapi/worktrees/feat',
                worktree: {
                    basePath: '\\\\SERVER\\Share\\coding\\hapi',
                    branch: 'feat',
                    name: 'feat',
                    worktreePath: '\\\\SERVER\\Share\\coding\\hapi\\worktrees\\feat',
                },
            },
        })

        expect(resolveSessionGroupDirectory(forward.metadata ?? {})).toBe('//SERVER/Share/coding/hapi')
        const groups = groupSessionsByDirectory([backslash, forward])
        expect(groups).toHaveLength(1)
        expect(groups[0]?.sessions.map((s) => s.id).sort()).toEqual(['bs', 'fs'])
    })

    // Absorb adjudication (upstream 01dabad20 "fix(sessions): stabilize ordering
    // by latest user input"). These cases were written against the fork's
    // `fixedSessionOrder` switch and passed `true` as the second argument. That
    // switch is upstream's own feature (#2033) which upstream later REMOVED
    // across web/iOS/Android, replacing it with user-input ordering plus the
    // per-list view sort. Our copy survived only because keep-tip remats kept
    // reverting useSSE/SessionList, so it is superseded, not un-upstreamed.
    // The behaviour these tests defend — creation order, activity never
    // reorders — is still reachable as the view sort below, so they are
    // re-pointed at it rather than deleted.
    const CREATED_ORDER = { sort: 'created', activeFirst: false } as const

    function dirSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
        return makeSession({ id, metadata: { path: '/proj' }, ...overrides })
    }

    it('sorts by createdAt desc and ignores updatedAt/activity when fixed', () => {
        const groups = groupSessionsByDirectory([
            dirSession('old-created-busy', { createdAt: 1_000, updatedAt: 9_000, active: true, pendingRequestsCount: 3 }),
            dirSession('mid-created', { createdAt: 2_000, updatedAt: 5_000 }),
            dirSession('new-created-stale', { createdAt: 3_000, updatedAt: 1_000 })
        ], CREATED_ORDER)

        expect(groups).toHaveLength(1)
        expect(groups[0]!.sessions.map((session) => session.id)).toEqual([
            'new-created-stale',
            'mid-created',
            'old-created-busy'
        ])
    })

    it('keeps manual pins floating first within the group when fixed', () => {
        const groups = groupSessionsByDirectory([
            dirSession('new-created', { createdAt: 3_000 }),
            dirSession('old-created-pinned', { createdAt: 1_000, pinned: true })
        ], CREATED_ORDER)

        expect(groups[0]!.sessions.map((session) => session.id)).toEqual([
            'old-created-pinned',
            'new-created'
        ])
    })

    it('orders groups by newest creation, not activity, when fixed', () => {
        const groups = groupSessionsByDirectory([
            makeSession({ id: 'a-old-dir', createdAt: 1_000, updatedAt: 9_999, active: true, metadata: { path: '/dir-a' } }),
            makeSession({ id: 'b-new-dir', createdAt: 2_000, updatedAt: 1, metadata: { path: '/dir-b' } })
        ], CREATED_ORDER)

        // dir-a is far more recently active, but dir-b holds the newest
        // created session: dir-b must come first.
        expect(groups.map((group) => group.directory)).toEqual(['/dir-b', '/dir-a'])
    })

    it('does not move a group when only its updatedAt advances (fixed)', () => {
        const before = groupSessionsByDirectory([
            makeSession({ id: 'a', createdAt: 1_000, updatedAt: 1_000, metadata: { path: '/dir-a' } }),
            makeSession({ id: 'b', createdAt: 2_000, updatedAt: 2_000, metadata: { path: '/dir-b' } })
        ], CREATED_ORDER)
        const after = groupSessionsByDirectory([
            makeSession({ id: 'a', createdAt: 1_000, updatedAt: 50_000, active: true, metadata: { path: '/dir-a' } }),
            makeSession({ id: 'b', createdAt: 2_000, updatedAt: 2_000, metadata: { path: '/dir-b' } })
        ], CREATED_ORDER)

        expect(before.map((group) => group.directory)).toEqual(['/dir-b', '/dir-a'])
        expect(after.map((group) => group.directory)).toEqual(['/dir-b', '/dir-a'])
    })

    it('moves a group up only when a newer session is created inside it (fixed)', () => {
        const groups = groupSessionsByDirectory([
            makeSession({ id: 'a', createdAt: 1_000, metadata: { path: '/dir-a' } }),
            makeSession({ id: 'b', createdAt: 2_000, metadata: { path: '/dir-b' } }),
            makeSession({ id: 'a-new', createdAt: 3_000, metadata: { path: '/dir-a' } })
        ], CREATED_ORDER)

        expect(groups.map((group) => group.directory)).toEqual(['/dir-a', '/dir-b'])
    })

    it('orders groups with equal latest-creation instants deterministically (fixed)', () => {
        // Both directories' newest sessions were created in the same instant;
        // without a key tie-break their order follows the incoming array
        // order (which the hub may derive from activity) and shuffles on
        // every refetch.
        const dirA = makeSession({ id: 'a', createdAt: 2_000, updatedAt: 50_000, active: true, metadata: { path: '/dir-a' } })
        const dirB = makeSession({ id: 'b', createdAt: 2_000, updatedAt: 1, metadata: { path: '/dir-b' } })

        const oneWay = groupSessionsByDirectory([dirA, dirB], CREATED_ORDER)
        const otherWay = groupSessionsByDirectory([dirB, dirA], CREATED_ORDER)

        expect(oneWay.map((group) => group.directory)).toEqual(['/dir-a', '/dir-b'])
        expect(otherWay.map((group) => group.directory)).toEqual(['/dir-a', '/dir-b'])
    })

    it('keeps pinned-session groups first when fixed', () => {
        const groups = groupSessionsByDirectory([
            makeSession({ id: 'plain', createdAt: 9_000, metadata: { path: '/dir-plain' } }),
            makeSession({ id: 'pinned', createdAt: 1_000, pinned: true, metadata: { path: '/dir-pinned' } })
        ], CREATED_ORDER)

        expect(groups.map((group) => group.directory)).toEqual(['/dir-pinned', '/dir-plain'])
    })

    // RESTATED (absorb redo, upstream 01dabad20). This asserted the web-local
    // getSessionOrderKey's `createdAt ?? updatedAt` fallback. Upstream deleted
    // web/src/lib/sessionOrder.ts in that commit and the surviving key is
    // getSessionSortKey(s, 'created') === `createdAt ?? 0`, so two createdAt-less
    // rows now tie on the sort key and settle on the id tiebreak instead of
    // activity. The ordering under a missing createdAt is therefore asserted as
    // deterministic rather than activity-ranked — which is the point the old
    // test was really defending (no silent reordering on agent output).
    it('orders createdAt-less rows deterministically rather than by activity', () => {
        const sessions = [
            dirSession('no-created-stale', { createdAt: undefined, updatedAt: 1_000 }),
            dirSession('no-created-busy', { createdAt: undefined, updatedAt: 8_000 })
        ]
        const oneWay = groupSessionsByDirectory(sessions, CREATED_ORDER)
        const otherWay = groupSessionsByDirectory([...sessions].reverse(), CREATED_ORDER)

        expect(oneWay[0]!.sessions.map((session) => session.id)).toEqual([
            'no-created-busy',
            'no-created-stale'
        ])
        expect(otherWay[0]!.sessions.map((session) => session.id))
            .toEqual(oneWay[0]!.sessions.map((session) => session.id))
    })

    // RESTATED (absorb 9a4822484). This anchored the no-argument default to
    // "active + most recently updated wins", which directly contradicts the
    // upstream test 'keeps rows and projects stable through output, completion and
    // permission changes' in this same file — that one requires output and
    // liveness NOT to reorder. Both cannot hold for one default.
    //
    // Upstream's default (LEGACY_LIST_ORDER: last-message key, activeFirst off)
    // wins, and the blast radius is small enough to state exactly: the only
    // no-argument callers are `actionGroupsByKey` (group key -> sessions, for
    // destructive group actions) and resolveBoardItemDirectory's `.find()`. Both
    // use grouping for MEMBERSHIP, not display order; every visible list path
    // passes `fixedSessionOrder` or an explicit view. So this anchored a default
    // no rendered list consumes — while its presence meant those omitted-argument
    // callers got no comparator at all and fell back to array arrival order.
    it('uses the last-message default order when no view is passed', () => {
        const groups = groupSessionsByDirectory([
            dirSession('stale', { createdAt: 3_000, updatedAt: 1_000 }),
            dirSession('busy', { createdAt: 1_000, updatedAt: 9_000, active: true })
        ])

        // createdAt stands in for lastUserMessageAt here; updatedAt and `active`
        // are exactly the agent-liveness signals this order ignores.
        expect(groups[0]!.sessions.map((session) => session.id)).toEqual(['stale', 'busy'])
    })
})
describe('collectOffscreenBlockers (#1717 one list for arrow and target)', () => {
    const bounds = { top: 100, bottom: 500 }
    const row = (id: string, top: number, collapsed = false) => ({
        id, top, bottom: top + 20, height: 20, collapsed
    })

    it('splits mounted rows by where they sit', () => {
        expect(collectOffscreenBlockers({
            bounds,
            mounted: [row('up', 10), row('visible', 200), row('down', 600)],
            collapsedSections: []
        })).toEqual({ above: ['up'], below: ['down'] })
    })

    it("includes a collapsed section's rows at its header, even unmounted", () => {
        // Once the collapse transition settles the rows leave the DOM, so the
        // arrow counted them via the header while the click could not see them
        // at all — an up arrow answered by a click on a visible row below it.
        expect(collectOffscreenBlockers({
            bounds,
            mounted: [row('visible', 200)],
            collapsedSections: [{ ids: ['pinned-blocker'], headerRect: { top: 20, bottom: 40 } }]
        })).toEqual({ above: ['pinned-blocker'], below: [] })
    })

    it('ignores a row still mounted inside a closing panel', () => {
        // During the transition the rows are mounted at full size, so a height
        // check would read them as visible; the section list covers them.
        expect(collectOffscreenBlockers({
            bounds,
            mounted: [row('collapsing', 200, true)],
            collapsedSections: [{ ids: ['collapsing'], headerRect: { top: 20, bottom: 40 } }]
        })).toEqual({ above: ['collapsing'], below: [] })
    })

    it('does not list a row twice when it is both mounted and in a section', () => {
        expect(collectOffscreenBlockers({
            bounds,
            mounted: [row('dup', 10)],
            collapsedSections: [{ ids: ['dup'], headerRect: { top: 600, bottom: 620 } }]
        })).toEqual({ above: ['dup'], below: [] })
    })

    it('orders a collapsed section against mounted rows by actual position, not by which pass found them (#1717 cold-review round 30)', () => {
        // A collapsed Pinned section sitting ABOVE an expanded Blocked
        // section, both off-screen: appending every collapsed section's
        // ids after all mounted ones put Pinned last in `above` regardless
        // of its header's real position, so the "up" jump (which takes
        // `above`'s LAST entry as nearest the viewport) picked Pinned over
        // the mounted Blocked row that actually sits closer.
        const result = collectOffscreenBlockers({
            bounds,
            mounted: [row('blocked-row', 60)],
            collapsedSections: [{ ids: ['pinned-header'], headerRect: { top: 10, bottom: 30 } }]
        })
        expect(result.above).toEqual(['pinned-header', 'blocked-row'])
    })

    it('gives a header already on screen no direction', () => {
        expect(collectOffscreenBlockers({
            bounds,
            mounted: [],
            collapsedSections: [{ ids: ['x'], headerRect: { top: 200, bottom: 220 } }]
        })).toEqual({ above: [], below: [] })
    })

    it('drops filter-hidden blockers, which have no header to sit at', () => {
        expect(collectOffscreenBlockers({
            bounds, mounted: [], collapsedSections: [{ ids: ['x'], headerRect: null }]
        })).toEqual({ above: [], below: [] })
    })
})

describe('chooseBlockedJumpTarget (#1717 jump follows its own arrow)', () => {
    const noneVisited: ReadonlySet<string> = new Set()

    it('travels down to the off-screen row when the arrow points down', () => {
        // The bug: with a newer blocker already visible and an older one below
        // the fold, the arrow pointed down but the cursor selected the visible
        // row, so the first click appeared to do nothing and the operator had
        // to click again to go where the arrow said.
        expect(chooseBlockedJumpTarget({
            direction: 'down',
            above: [],
            below: ['older-below'],
            visited: noneVisited,
            fallbackOrder: ['newer-visible', 'older-below']
        })).toBe('older-below')
    })

    it('travels to the NEAREST row above when the arrow points up', () => {
        // `above` is in document order, so the last entry is the closest one.
        expect(chooseBlockedJumpTarget({
            direction: 'up',
            above: ['far-above', 'near-above'],
            below: [],
            visited: noneVisited,
            fallbackOrder: ['visible', 'far-above', 'near-above']
        })).toBe('near-above')
    })

    it('prefers a measured off-screen row over the fallback order when blockers lie both ways (#1717 cold-review round 36)', () => {
        // `both` used to skip the measured, guaranteed-off-screen `above`/
        // `below` candidates entirely and jump straight to `fallbackOrder`
        // — which is not scoped to off-screen at all — so clicking the
        // bidirectional arrow could center a row already on screen while
        // leaving both real off-screen blockers unvisited.
        expect(chooseBlockedJumpTarget({
            direction: 'both',
            above: ['a'],
            below: ['b'],
            visited: noneVisited,
            fallbackOrder: ['cursor-pick', 'a', 'b']
        })).toBe('a')
    })

    it('keeps cycling through both measured sides, then the fallback, once blockers lie both ways', () => {
        // Repeated clicks must still reach everything: `above` first, then
        // `below`, and only once both are visited does the fallback order
        // (filter-hidden blockers included) take over.
        const visitedA = new Set(['a'])
        expect(chooseBlockedJumpTarget({
            direction: 'both',
            above: ['a'],
            below: ['b'],
            visited: visitedA,
            fallbackOrder: ['cursor-pick', 'a', 'b']
        })).toBe('b')

        const visitedBoth = new Set(['a', 'b'])
        expect(chooseBlockedJumpTarget({
            direction: 'both',
            above: ['a'],
            below: ['b'],
            visited: visitedBoth,
            fallbackOrder: ['cursor-pick', 'a', 'b']
        })).toBe('cursor-pick')
    })

    it('falls back when the arrow points somewhere with nothing measurable', () => {
        // Filter-hidden blockers are not in the DOM, so a direction can be
        // drawn with no row to travel to; the fallback order still has to work.
        expect(chooseBlockedJumpTarget({
            direction: 'down',
            above: [],
            below: [],
            visited: noneVisited,
            fallbackOrder: ['cursor-pick']
        })).toBe('cursor-pick')
    })

    it('falls back when there is no direction at all', () => {
        expect(chooseBlockedJumpTarget({
            direction: 'none',
            above: ['a'],
            below: ['b'],
            visited: noneVisited,
            fallbackOrder: ['cursor-pick', 'a', 'b']
        })).toBe('cursor-pick')
    })

    // Cold-review round 21: a one-way arrow always re-selects the nearest
    // off-screen row in that direction, so a blocker hidden entirely by a
    // filter (never present in `above`/`below`) could never be reached —
    // repeated clicks alternated between the two directionally-visible rows
    // forever. Without `visited`, this would return 'below-one' again.
    it('skips an already-visited directional target and reaches a filtered blocker instead', () => {
        // 'pinned-visible' and 'below-one' were already visited earlier in
        // this cycle (the pinned row is on screen; the arrow already sent a
        // click to the one below the fold) — only 'filtered-out' is new.
        const visited = new Set(['pinned-visible', 'below-one'])
        expect(chooseBlockedJumpTarget({
            direction: 'down',
            above: [],
            below: ['below-one'],
            visited,
            fallbackOrder: ['pinned-visible', 'below-one', 'filtered-out']
        })).toBe('filtered-out')
    })

    it('prefers an unvisited directional candidate over the fallback order', () => {
        const visited = new Set(['near-above'])
        expect(chooseBlockedJumpTarget({
            direction: 'up',
            above: ['far-above', 'near-above'],
            below: [],
            visited,
            fallbackOrder: ['far-above', 'near-above']
        })).toBe('far-above')
    })

    it('still returns a target when every candidate has already been visited', () => {
        // Defensive only: the caller clears `visited` before this can happen
        // in practice, but the picker must not return an empty id.
        const visited = new Set(['only-one'])
        expect(chooseBlockedJumpTarget({
            direction: 'down',
            above: [],
            below: ['only-one'],
            visited,
            fallbackOrder: ['only-one']
        })).toBe('only-one')
    })
})

describe('computeOpenSessionTickRatio', () => {
    it('maps the centered scroll offset into the thumb travel range, then projects onto the thumb center', () => {
        expect(computeOpenSessionTickRatio({
            scrollHeight: 1000,
            clientHeight: 400,
            contentOffsetTop: 200,
            targetHeight: 40,
        })).toBeCloseTo(0.22)
    })

    it("projects onto the thumb's physical center travel, not the full rail", () => {
        // A 400px viewport in 800px of content gives a proportionally-sized
        // 200px thumb. A row centered at content offset 560 requires
        // scrollTop 360 (560 - clientHeight/2), which is 90% of the 400px
        // scroll range — but the thumb's CENTER only travels across
        // (clientHeight - thumbHeight) = 200px, inset by half its own height
        // from each end. Placing the mark at 90% of the full rail (360px)
        // would put it well past where the thumb's center can ever reach
        // (280px, i.e. 70% of the rail).
        expect(computeOpenSessionTickRatio({
            scrollHeight: 800,
            clientHeight: 400,
            contentOffsetTop: 540,
            targetHeight: 40,
        })).toBeCloseTo(0.7)
    })

    it('insets from the rail edges by half the thumb height, even at the scroll extremes', () => {
        // The thumb's center never reaches the literal rail edges: at
        // scrollTop 0 its center sits at `thumbHeight / 2`, and symmetrically
        // at the bottom. Scroll-ratio clamping still happens underneath this
        // (both of these call with out-of-range contentOffsetTop), but the
        // observable rail position is the inset center, not 0%/100%.
        expect(computeOpenSessionTickRatio({
            scrollHeight: 1000,
            clientHeight: 400,
            contentOffsetTop: -10,
            targetHeight: 20,
        })).toBeCloseTo(0.2)
        expect(computeOpenSessionTickRatio({
            scrollHeight: 1000,
            clientHeight: 400,
            contentOffsetTop: 990,
            targetHeight: 40,
        })).toBeCloseTo(0.8)
    })

    it('hides when the list does not overflow (no scrollbar)', () => {
        expect(computeOpenSessionTickRatio({
            scrollHeight: 300,
            clientHeight: 400,
            contentOffsetTop: 40,
            targetHeight: 40,
        })).toBeNull()
    })

    it('hides when the row has no laid-out height', () => {
        expect(computeOpenSessionTickRatio({
            scrollHeight: 1000,
            clientHeight: 400,
            contentOffsetTop: 200,
            targetHeight: 0,
        })).toBeNull()
    })
})

describe('isSessionRowInsideCollapsedPanel', () => {
    it('finds a collapsed ancestor even when a closer panel is open', () => {
        // Nested groups: an inner member-session panel can stay open while
        // its outer project panel closes. `closest()` on `.collapsible-panel`
        // alone would stop at the nearer, open panel and miss the outer one.
        document.body.innerHTML = `
            <div class="collapsible-panel">
                <div class="collapsible-panel" data-open="">
                    <div id="row"></div>
                </div>
            </div>
        `
        const row = document.getElementById('row')!
        expect(isSessionRowInsideCollapsedPanel(row)).toBe(true)
    })

    it('returns false when every ancestor panel is open', () => {
        document.body.innerHTML = `
            <div class="collapsible-panel" data-open="">
                <div class="collapsible-panel" data-open="">
                    <div id="row"></div>
                </div>
            </div>
        `
        const row = document.getElementById('row')!
        expect(isSessionRowInsideCollapsedPanel(row)).toBe(false)
    })

    it('returns false when there is no panel ancestor at all', () => {
        document.body.innerHTML = '<div id="row"></div>'
        const row = document.getElementById('row')!
        expect(isSessionRowInsideCollapsedPanel(row)).toBe(false)
    })
})

describe('shouldShowOpenSessionTick', () => {
    it('shows only when the open session row is present, not collapsed away, and off screen', () => {
        expect(shouldShowOpenSessionTick({
            selectedSessionId: 's-1',
            rowFound: true,
            insideCollapsedPanel: false,
            rowFullyVisible: false,
            tickRatio: 0.4,
        })).toBe(true)
    })

    it('hides when nothing is open, the row is missing, collapsed, visible, or the ratio is null', () => {
        expect(shouldShowOpenSessionTick({
            selectedSessionId: null,
            rowFound: true,
            insideCollapsedPanel: false,
            rowFullyVisible: false,
            tickRatio: 0.4,
        })).toBe(false)
        expect(shouldShowOpenSessionTick({
            selectedSessionId: 's-1',
            rowFound: false,
            insideCollapsedPanel: false,
            rowFullyVisible: false,
            tickRatio: 0.4,
        })).toBe(false)
        expect(shouldShowOpenSessionTick({
            selectedSessionId: 's-1',
            rowFound: true,
            insideCollapsedPanel: true,
            rowFullyVisible: false,
            tickRatio: 0.4,
        })).toBe(false)
        expect(shouldShowOpenSessionTick({
            selectedSessionId: 's-1',
            rowFound: true,
            insideCollapsedPanel: false,
            rowFullyVisible: false,
            tickRatio: null,
        })).toBe(false)
        // The row's own highlight already marks it while visible — the mark
        // hides rather than risk sitting beside a different row (#2639).
        expect(shouldShowOpenSessionTick({
            selectedSessionId: 's-1',
            rowFound: true,
            insideCollapsedPanel: false,
            rowFullyVisible: true,
            tickRatio: 0.4,
        })).toBe(false)
    })
})

describe('isSessionRowFullyVisible', () => {
    it('is true only when the row sits entirely within the container viewport', () => {
        const container = { top: 0, bottom: 400 }
        expect(isSessionRowFullyVisible(container, { top: 50, bottom: 90 })).toBe(true)
        expect(isSessionRowFullyVisible(container, { top: 0, bottom: 400 })).toBe(true)
    })

    it('is false when the row extends above, below, or entirely outside the viewport', () => {
        const container = { top: 0, bottom: 400 }
        expect(isSessionRowFullyVisible(container, { top: -10, bottom: 30 })).toBe(false)
        expect(isSessionRowFullyVisible(container, { top: 380, bottom: 420 })).toBe(false)
        expect(isSessionRowFullyVisible(container, { top: 500, bottom: 540 })).toBe(false)
    })
})

describe('computeEffectiveViewportTop', () => {
    it('extends past a sticky header currently pinned at the container top', () => {
        // Header is pinned exactly at the container's top edge and extends
        // 40px down — anything above 40px is covered, not visible.
        expect(computeEffectiveViewportTop(0, [{ top: 0, bottom: 40 }])).toBe(40)
    })

    it('ignores a sticky header that is not currently pinned (still in normal flow, scrolled past)', () => {
        // The header's natural position is below the container top, so it
        // isn't stuck there yet and covers nothing.
        expect(computeEffectiveViewportTop(0, [{ top: 120, bottom: 160 }])).toBe(0)
    })

    it('takes the lowest covered point across multiple pinned headers', () => {
        expect(computeEffectiveViewportTop(0, [{ top: 0, bottom: 40 }, { top: -5, bottom: 75 }])).toBe(75)
    })

    it('is a no-op with no sticky headers', () => {
        expect(computeEffectiveViewportTop(10, [])).toBe(10)
    })
})
