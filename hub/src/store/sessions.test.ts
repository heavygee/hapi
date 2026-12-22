import { describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { getNativeIdFields } from '@hapi/protocol'
import { Store } from './index'
import { randomUUID } from 'node:crypto'
import { SessionIdentityConflictError } from './sessions'
import { mergeSessionMetadata } from './sessions'

function makeStore(): Store {
    return new Store(':memory:')
}

function getMetadata(store: Store, id: string): Record<string, unknown> | null {
    const row = store.sessions.getSession(id)
    return (row?.metadata ?? null) as Record<string, unknown> | null
}

describe('getOrCreateSession: active_at', () => {
    it('persists a non-null active_at on insert (never NULL)', () => {
        const store = makeStore()
        const created = store.sessions.getOrCreateSession(
            'active-at-write',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )

        expect(typeof created.activeAt).toBe('number')
        expect(created.activeAt).not.toBeNull()
        expect(created.activeAt).toBe(created.createdAt)

        const reloaded = store.sessions.getSession(created.id)
        expect(reloaded?.activeAt).toBe(created.createdAt)
        store.close()
    })
})

describe('session pinning', () => {
    it('persists project and global pin modes without changing session recency', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('pin-test', {}, null, 'default')

        expect(session.pinned).toBe(false)
        expect(session.globalPinned).toBe(false)
        expect(store.sessions.setSessionPinMode(session.id, 'project', 'default')).toBe(true)

        const projectPinned = store.sessions.getSession(session.id)
        expect(projectPinned?.pinned).toBe(true)
        expect(projectPinned?.globalPinned).toBe(false)
        expect(projectPinned?.updatedAt).toBe(session.updatedAt)

        expect(store.sessions.setSessionPinMode(session.id, 'global', 'default')).toBe(true)
        const globalPinned = store.sessions.getSession(session.id)
        expect(globalPinned?.pinned).toBe(false)
        expect(globalPinned?.globalPinned).toBe(true)

        expect(store.sessions.setSessionPinMode(session.id, 'none', 'other')).toBe(false)
        expect(store.sessions.getSession(session.id)?.globalPinned).toBe(true)
        store.close()
    })
})

describe('getOrCreateSession: requested identity', () => {
    it('creates and idempotently reloads a client-requested id', () => {
        const store = makeStore()
        const requestedId = randomUUID()

        const created = store.sessions.getOrCreateSession(
            'lazy-session-tag',
            { path: '/tmp/project' },
            { controlledByUser: true },
            'default',
            undefined,
            undefined,
            undefined,
            requestedId
        )
        const reloaded = store.sessions.getOrCreateSession(
            'lazy-session-tag',
            { path: '/tmp/ignored' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            requestedId
        )

        expect(created.id).toBe(requestedId)
        expect(reloaded.id).toBe(requestedId)
        expect(store.sessions.getSessionsByNamespace('default')).toHaveLength(1)
        store.close()
    })

    it('rejects a tag already bound to another requested id', () => {
        const store = makeStore()
        const firstId = randomUUID()
        store.sessions.getOrCreateSession(
            'conflicting-tag', {}, null, 'default', undefined, undefined, undefined, firstId
        )

        expect(() => store.sessions.getOrCreateSession(
            'conflicting-tag', {}, null, 'default', undefined, undefined, undefined, randomUUID()
        )).toThrow(SessionIdentityConflictError)
        store.close()
    })

    it('rejects a requested id already bound to another tag', () => {
        const store = makeStore()
        const requestedId = randomUUID()
        store.sessions.getOrCreateSession(
            'first-tag', {}, null, 'default', undefined, undefined, undefined, requestedId
        )

        expect(() => store.sessions.getOrCreateSession(
            'second-tag', {}, null, 'default', undefined, undefined, undefined, requestedId
        )).toThrow(SessionIdentityConflictError)
        store.close()
    })

    it('reproduces hub-prealloc vs CLI-tag conflict (machine-spawn stub, #1911)', () => {
        // Hub preallocates with tag machine-spawn:<uuid>; CLI create used a random
        // tag + the same id → 409. This documents the bug adopt must fix.
        const store = makeStore()
        const allocatedId = randomUUID()
        store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'machine-1',
                startedBy: 'runner',
                startedFromRunner: true,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )

        expect(() => store.sessions.getOrCreateSession(
            randomUUID(), // CLI bootstrap tag
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'machine-1',
                startedBy: 'runner',
                hostPid: 12345,
            },
            {},
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )).toThrow(SessionIdentityConflictError)
        store.close()
    })

    it('adopts a machine-spawn preallocated stub and overwrites tag + metadata', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        const cliTag = randomUUID()
        store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'machine-1',
                startedBy: 'runner',
                startedFromRunner: true,
            },
            null,
            'default',
            'stub-model',
            undefined,
            undefined,
            allocatedId
        )

        const adopted = store.sessions.adoptPreallocatedSession(
            allocatedId,
            cliTag,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'machine-1',
                startedBy: 'runner',
                startedFromRunner: true,
                hostPid: 4242,
            },
            { controlledByUser: false },
            'default',
            'claude-sonnet',
            undefined,
            undefined
        )

        expect(adopted.id).toBe(allocatedId)
        expect(adopted.tag).toBe(cliTag)
        expect(adopted.model).toBe('claude-sonnet')
        const meta = adopted.metadata as { hostPid?: number }
        expect(meta.hostPid).toBe(4242)
        // Idempotent adopt with same tag returns the row
        const again = store.sessions.adoptPreallocatedSession(
            allocatedId,
            cliTag,
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            {},
            'default'
        )
        expect(again.id).toBe(allocatedId)
        expect(again.tag).toBe(cliTag)
        store.close()
    })

    it('rejects adopt when the row is not a preallocated stub', () => {
        const store = makeStore()
        const id = randomUUID()
        store.sessions.getOrCreateSession(
            'live-terminal-tag',
            { path: '/tmp', startedBy: 'terminal' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            id
        )

        expect(() => store.sessions.adoptPreallocatedSession(
            id,
            randomUUID(),
            { path: '/tmp', startedBy: 'runner' },
            {},
            'default'
        )).toThrow(/not a preallocated stub|not adoptable/i)
        store.close()
    })

    it('releases machine-spawn stub tag on metadata update (reopen-flavor path)', () => {
        // codex/cursor/pi/… use --existing-session-id → bootstrapExistingSession
        // → updateMetadata, never adopt. Stub tag must not stick forever.
        const store = makeStore()
        const allocatedId = randomUUID()
        const created = store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )
        expect(created.tag).toBe(`machine-spawn:${allocatedId}`)

        const updated = store.sessions.updateSessionMetadata(
            allocatedId,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
                hostPid: 999,
            },
            created.metadataVersion,
            'default'
        )
        expect(updated.result).toBe('success')
        const row = store.sessions.getSession(allocatedId)
        expect(row?.tag).not.toMatch(/^machine-spawn:/)
        expect((row?.metadata as { hostPid?: number } | null)?.hostPid).toBe(999)

        // Live row must no longer be adoptable.
        expect(() => store.sessions.adoptPreallocatedSession(
            allocatedId,
            randomUUID(),
            { path: '/tmp', flavor: 'cursor' },
            {},
            'default'
        )).toThrow(/not a preallocated stub|not adoptable/i)
        store.close()
    })

    it('preserves machine-spawn stub tag when preservePreallocation is set', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        const created = store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )
        expect(created.tag).toBe(`machine-spawn:${allocatedId}`)

        const updated = store.sessions.updateSessionMetadata(
            allocatedId,
            {
                ...(created.metadata as object),
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'tiann/hapi',
                    number: 1163,
                    url: 'https://github.com/tiann/hapi/pull/1163',
                    role: 'primary',
                    source: 'user',
                    linkedAt: 1,
                }],
            },
            created.metadataVersion,
            'default',
            { touchUpdatedAt: false, preservePreallocation: true }
        )
        expect(updated.result).toBe('success')
        const row = store.sessions.getSession(allocatedId)
        expect(row?.tag).toBe(`machine-spawn:${allocatedId}`)

        const cliTag = randomUUID()
        const adopted = store.sessions.adoptPreallocatedSession(
            allocatedId,
            cliTag,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
                hostPid: 4242,
            },
            { controlledByUser: false },
            'default'
        )
        expect(adopted.tag).toBe(cliTag)
        store.close()
    })

    it('preserves explicit null metadata on adopt (#2839)', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId,
        )

        const adopted = store.sessions.adoptPreallocatedSession(
            allocatedId,
            randomUUID(),
            null,
            null,
            'default',
        )
        expect(adopted.metadata).toBeNull()
        store.close()
    })

    it('strips forged lifecycleState=archived on adopt of a live stub (#2839)', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
                lifecycleState: 'running',
                lifecycleStateSince: 1_700_000_000_000,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId,
        )

        const adopted = store.sessions.adoptPreallocatedSession(
            allocatedId,
            randomUUID(),
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
                hostPid: 4242,
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'smuggled',
                lifecycleStateSince: 1,
            },
            null,
            'default',
        )
        const meta = adopted.metadata as {
            lifecycleState?: string
            lifecycleStateSince?: number
            hostPid?: number
        } | null
        expect(meta?.lifecycleState).toBe('running')
        expect(meta?.lifecycleStateSince).toBe(1_700_000_000_000)
        expect(meta?.hostPid).toBe(4242)
        store.close()
    })

    it('rejects adopt of an archived preallocated stub', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'user archived while booting',
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )

        expect(() => store.sessions.adoptPreallocatedSession(
            allocatedId,
            randomUUID(),
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            {},
            'default'
        )).toThrow(/archived|not adoptable/i)
        const row = store.sessions.getSession(allocatedId)
        expect(row?.tag).toBe(`machine-spawn:${allocatedId}`)
        expect((row?.metadata as { lifecycleState?: string } | null)?.lifecycleState).toBe('archived')
        store.close()
    })
})

describe('updateSessionMetadata: refuse un-archive (#1911 M1)', () => {
    it('merge-preserves hub archive on unauthorized running write (success, not mismatch)', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        const session = store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'KillSession miss',
                startedBy: 'runner',
                startedFromRunner: true,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )

        const preserved = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'running',
            },
            session.metadataVersion,
            'default'
        )
        expect(preserved.result).toBe('success')
        if (preserved.result !== 'success') throw new Error('expected success')
        expect((preserved.value as { lifecycleState?: string; archivedBy?: string } | null)?.lifecycleState)
            .toBe('archived')
        expect((preserved.value as { archivedBy?: string } | null)?.archivedBy).toBe('hub')
        expect(getMetadata(store, session.id)?.lifecycleState).toBe('archived')
        expect(getMetadata(store, session.id)?.archivedBy).toBe('hub')
        // Tag may already be released by archive-via-metadata; assert archive held.
        expect(store.sessions.getSession(session.id)?.tag).toBe(`machine-spawn:${allocatedId}`)

        const allowed = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleStateSince: Date.now(),
            },
            // version advanced by preserve write
            (preserved.version),
            'default',
            { allowUnarchive: true }
        )
        expect(allowed.result).toBe('success')
        expect(getMetadata(store, session.id)?.lifecycleState).toBeUndefined()
        store.close()
    })

    it('does not preserve CLI self-archive (archivedBy=cli) when writing running', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cli-self-archive',
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'clean exit',
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'running',
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.lifecycleState).toBe('running')
        store.close()
    })

    it('still allows non-lifecycle updates while hub-archived', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'archived-keep-fields',
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'inactivity',
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'inactivity',
                hostPid: 4242,
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.lifecycleState).toBe('archived')
        expect(getMetadata(store, session.id)?.hostPid).toBe(4242)
        store.close()
    })
})

describe('updateSessionMetadata: protocol resume token preservation', () => {
    it('preserves externalRefs when a sparse replacement omits them', () => {
        const store = makeStore()
        const externalRefs = [{
            kind: 'github_pr',
            repo: 'tiann/hapi',
            number: 1160,
            url: 'https://github.com/tiann/hapi/pull/1160',
            role: 'primary'
        }]
        const session = store.sessions.getOrCreateSession(
            'external-refs-preserve',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                lifecycleState: 'running'
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.externalRefs).toEqual(externalRefs)
        store.close()
    })

    it('lets an explicit externalRefs write win, including clearing with []', () => {
        const store = makeStore()
        const externalRefs = [{
            kind: 'github_pr',
            repo: 'tiann/hapi',
            number: 1160,
            url: 'https://github.com/tiann/hapi/pull/1160',
            role: 'primary'
        }]
        const session = store.sessions.getOrCreateSession(
            'external-refs-explicit',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'tiann/hapi',
                    number: 1160,
                    url: 'https://github.com/tiann/hapi/pull/1160',
                    role: 'primary'
                }]
            },
            null,
            'default'
        )

        const replacement = [{
            kind: 'github_pr',
            repo: 'owner/other',
            number: 42,
            url: 'https://github.com/owner/other/pull/42',
            role: 'secondary'
        }]
        let version = session.metadataVersion
        let result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: replacement
            },
            version,
            'default',
            // The fork reconciles a non-empty externalRefs write against
            // what is already persisted (hapi#238): a CLI update-metadata
            // snapshot can be stale and merely MISSING a ref, which is
            // indistinguishable from an intentional replacement without
            // this flag. Incident 2026-07-30 wiped live PR chips exactly
            // that way. `replaceExternalRefs` is how this tree spells
            // "explicit write", and setSessionExternalRefs (the PUT route)
            // passes it; upstream's unimplemented-flag default differs.
            { replaceExternalRefs: true }
        )
        expect(result.result).toBe('success')
        if (result.result === 'success') version = result.version
        expect(getMetadata(store, session.id)?.externalRefs).toEqual(replacement)

        result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: []
            },
            version,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.externalRefs).toEqual([])
        store.close()
    })

    it.each(['Fork: Source title', 'Branch: Source title'])('preserves a generated %s summary across sparse child startup metadata', (text) => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            `generated-summary-preserve:${text}`,
            { path: '/tmp/project', host: 'example', summary: { text, updatedAt: 1234 } },
            null,
            'default'
        )
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', lifecycleState: 'running' },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.summary).toEqual({ text, updatedAt: 1234 })
        store.close()
    })

    it('does not globally preserve ordinary summaries across sparse metadata updates', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'ordinary-summary-replace',
            { path: '/tmp/project', host: 'example', summary: { text: 'Generated title', updatedAt: 1234 } },
            null,
            'default'
        )
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', lifecycleState: 'running' },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.summary).toBeUndefined()
        store.close()
    })

    it('preserves the automatic title attempt marker across sparse metadata updates', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'auto-title-marker',
            {
                path: '/tmp/project',
                host: 'example',
                titleSuggestionAutoAttemptedAt: 1234,
                titleSuggestionTurn: { first: true, completed: false }
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', lifecycleState: 'archived' },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.titleSuggestionAutoAttemptedAt).toBe(1234)
        expect(getMetadata(store, session.id)?.titleSuggestionTurn).toEqual({ first: true, completed: false })
        store.close()
    })

    it('unions a sparse write\'s own distinct ref with prior refs, but still clears with explicit []', () => {
        // A write reaching this generic merge path with its own nonempty
        // externalRefs is virtually always a CLI metadata sync spreading a
        // local cache snapshot (title/model/resume changes etc.), not a
        // deliberate "replace my externalRefs with exactly X" call — those
        // go through the dedicated external-refs routes/sessionCache methods
        // instead, which never reach this function. Treating an unrelated
        // distinct ref in that snapshot as "the new complete truth" would
        // silently drop a PR/issue link the snapshot simply predates
        // (hapi-meta-daily.sh / out-of-band hapi link-issue incident class,
        // hapi#238) — union by identity instead.
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'external-refs-explicit',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'tiann/hapi',
                    number: 1160,
                    url: 'https://github.com/tiann/hapi/pull/1160',
                    role: 'primary'
                }]
            },
            null,
            'default'
        )

        const replacement = [{
            kind: 'github_pr',
            repo: 'owner/other',
            number: 42,
            url: 'https://github.com/owner/other/pull/42',
            role: 'secondary'
        }]
        let version = session.metadataVersion
        let result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: replacement
            },
            version,
            'default'
        )
        expect(result.result).toBe('success')
        if (result.result === 'success') version = result.version
        const unioned = getMetadata(store, session.id)?.externalRefs as Array<{ number: number }> | undefined
        expect(unioned?.map(ref => ref.number).sort((a, b) => a - b)).toEqual([42, 1160])

        result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: []
            },
            version,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.externalRefs).toEqual([])
        store.close()
    })

    // Review finding: a sparse-write union (reconcileExternalRefs) has no
    // cap of its own — two independently-valid sets of refs near the 32
    // limit can union past it. Persisting that doesn't just lose the
    // extras: MetadataSchema validation risks failing on the *next* read,
    // nulling out the whole metadata object (name, path, flavor, resume
    // ids, every ref), not just externalRefs. Falls back to priorRefs
    // instead, the same "can't trust this union" response the explicit-[]
    // branch above already uses for a different trigger.
    it('falls back to priorRefs when a sparse-write union would exceed MAX_EXTERNAL_REFS', () => {
        const store = makeStore()
        const makeRef = (n: number) => ({
            kind: 'github_issue' as const,
            url: `https://github.com/acme/repo/issues/${n}`,
            repo: 'acme/repo',
            number: n,
            linkedAt: n
        })
        const priorRefs = Array.from({ length: 20 }, (_, i) => makeRef(i + 1))
        const nextRefs = Array.from({ length: 20 }, (_, i) => makeRef(i + 1000))
        const session = store.sessions.getOrCreateSession(
            'union-over-cap',
            { path: '/tmp/project', host: 'example', externalRefs: priorRefs },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: nextRefs },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        // Union of 40 distinct refs exceeds the 32 cap — must not persist
        // it, and critically must not corrupt the rest of metadata either.
        expect(metadata?.path).toBe('/tmp/project')
        expect((metadata?.externalRefs as unknown[] | undefined)?.length).toBeLessThanOrEqual(32)
        expect(metadata?.externalRefs).toEqual(priorRefs)
        store.close()
    })

    // hapi#238, confirmed live on soup: PUT /external-refs never persisted a
    // role-only demotion, not even transiently — timestamps unchanged before
    // and after. Root cause: without replaceExternalRefs, a hand-built
    // role-only edit (same linkedAt + same statusCheckedAt as what's already
    // stored) is a reconcileExternalRefs "tie", which keeps prior. With
    // replaceExternalRefs: true, the caller's full array wins outright.
    it('replaceExternalRefs: true persists a role-only demotion a sparse-write tie would silently keep prior on', () => {
        const store = makeStore()
        const prPrimary = {
            kind: 'github_pr' as const,
            repo: 'heavygee/hapi',
            number: 238,
            url: 'https://github.com/heavygee/hapi/pull/238',
            role: 'primary' as const,
            linkedAt: 100,
            statusCheckedAt: 200
        }
        const session = store.sessions.getOrCreateSession(
            'replace-role-demote',
            { path: '/tmp/project', host: 'example', externalRefs: [prPrimary] },
            null,
            'default'
        )

        // Same linkedAt/statusCheckedAt as prPrimary — a tie by every
        // freshness signal reconcileExternalRefs checks. Only the role
        // differs, which reconcileExternalRefs does not treat as a
        // tie-breaker at all.
        const demoted = { ...prPrimary, role: 'secondary' as const }
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [demoted] },
            session.metadataVersion,
            'default',
            { replaceExternalRefs: true }
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.externalRefs).toEqual([demoted])
        store.close()
    })

    it('replaceExternalRefs: true persists an explicit removal a sparse-write union would otherwise resurrect', () => {
        const store = makeStore()
        const keep = {
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 2147,
            url: 'https://github.com/tiann/hapi/pull/2147',
            role: 'primary' as const,
            linkedAt: 100
        }
        const remove = {
            kind: 'github_pr' as const,
            repo: 'heavygee/hapi',
            number: 238,
            url: 'https://github.com/heavygee/hapi/pull/238',
            role: 'secondary' as const,
            linkedAt: 100
        }
        const session = store.sessions.getOrCreateSession(
            'replace-explicit-removal',
            { path: '/tmp/project', host: 'example', externalRefs: [keep, remove] },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [keep] },
            session.metadataVersion,
            'default',
            { replaceExternalRefs: true }
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.externalRefs).toEqual([keep])
        store.close()
    })

    // Without replaceExternalRefs, sparse writers (e.g. a CLI routine
    // metadata sync built from a stale local cache) must keep getting the
    // existing tie-keeps-prior behavior — this option is opt-in per call
    // site, not a change to the default merge.
    it('without replaceExternalRefs, a role-only tie still keeps prior (unchanged default behavior)', () => {
        const store = makeStore()
        const prPrimary = {
            kind: 'github_pr' as const,
            repo: 'heavygee/hapi',
            number: 238,
            url: 'https://github.com/heavygee/hapi/pull/238',
            role: 'primary' as const,
            linkedAt: 100,
            statusCheckedAt: 200
        }
        const session = store.sessions.getOrCreateSession(
            'default-tie-keeps-prior',
            { path: '/tmp/project', host: 'example', externalRefs: [prPrimary] },
            null,
            'default'
        )

        const demoted = { ...prPrimary, role: 'secondary' as const }
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [demoted] },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.externalRefs).toEqual([prPrimary])
        store.close()
    })

    it('preserves Meta status cache when link-pr rewrites the same primary without status', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'external-refs-status-relink',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'tiann/hapi',
                    number: 1205,
                    url: 'https://github.com/tiann/hapi/pull/1205',
                    role: 'primary',
                    source: 'inferred',
                    linkedAt: 100,
                    status: 'needs_work',
                    statusCheckedAt: 200,
                    statusAction: 'CI failing'
                }]
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'tiann/hapi',
                    number: 1205,
                    url: 'https://github.com/tiann/hapi/pull/1205',
                    role: 'primary',
                    source: 'agent',
                    linkedAt: 300
                }]
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.externalRefs).toEqual([{
            kind: 'github_pr',
            repo: 'tiann/hapi',
            number: 1205,
            url: 'https://github.com/tiann/hapi/pull/1205',
            role: 'primary',
            source: 'agent',
            linkedAt: 300,
            status: 'needs_work',
            statusCheckedAt: 200,
            statusAction: 'CI failing'
        }])
        store.close()
    })

    it('preserves cursorSessionId when archive payload omits it (Cursor crash-archive)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-archive-cursor-id',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'cursor-thread-abc',
                cursorSessionProtocol: 'stream-json',
                lifecycleState: 'running'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                lifecycleState: 'archived',
                lifecycleStateSince: 2,
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata).not.toBeNull()
        expect(metadata?.cursorSessionId).toBe('cursor-thread-abc')
        expect(metadata?.cursorSessionProtocol).toBe('stream-json')
        expect(metadata?.lifecycleState).toBe('archived')
        expect(metadata?.archiveReason).toBe('Session crashed')
        expect(metadata?.archivedBy).toBe('cli')
    })

    it('preserves codexSessionId when archive payload omits it (Codex generic flavor)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'codex-archive',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                codexSessionId: 'codex-thread-1',
                lifecycleState: 'running'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'User terminated'
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.codexSessionId).toBe('codex-thread-1')
    })

    it.each([...getNativeIdFields()])('preserves %s across an archive metadata replacement', (field) => {
        const value = `${field}-thread-x`
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            `archive-${field}`,
            {
                path: '/tmp/project',
                host: 'example',
                [field]: value
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                lifecycleState: 'archived',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.[field]).toBe(value)
    })

    it('carries forward native ids but not other omitted id-like fields', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'resume-token-lookalikes',
            {
                path: '/tmp/project',
                host: 'example',
                codexSessionId: 'codex-thread-x',
                codexSourceSessionId: 'codex-source-x',
                claudeSessionIdHistory: ['claude-old']
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', lifecycleState: 'archived' },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect('codexSourceSessionId' in (metadata ?? {})).toBe(false)
        expect('claudeSessionIdHistory' in (metadata ?? {})).toBe(false)
        store.close()
    })

    it('preserves agySessionId across a sparse metadata write and clears it on explicit null', () => {
        const store = makeStore()
        const agyId = '7f3c1e9a-2b4d-4c6e-8a1f-5d9b0e3c7a21'
        const session = store.sessions.getOrCreateSession(
            'agy-carry-forward',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'agy',
                agySessionId: agyId
            },
            null,
            'default'
        )

        const sparse = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example' },
            session.metadataVersion,
            'default'
        )
        expect(sparse.result).toBe('success')
        const afterSparse = getMetadata(store, session.id)
        expect(afterSparse?.agySessionId).toBe(agyId)
        expect(afterSparse?.flavor).toBe('agy')

        const refreshed = store.sessions.getSession(session.id)
        const cleared = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', agySessionId: null },
            refreshed?.metadataVersion ?? session.metadataVersion + 1,
            'default'
        )
        expect(cleared.result).toBe('success')
        const afterClear = getMetadata(store, session.id) as Record<string, unknown> | null
        expect('agySessionId' in (afterClear ?? {})).toBe(false)
    })

    it('preserves cursorSessionProtocol independently of cursorSessionId', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-protocol-only',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionProtocol: 'acp'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example' },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        expect(metadata?.cursorSessionProtocol).toBe('acp')
    })

    it('lets the next write override a flavor session id when it explicitly sets a different value', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-overwrite',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'old-thread'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'new-thread'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        expect(metadata?.cursorSessionId).toBe('new-thread')
    })

    it('does not invent fields when the prior row had no resume token', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'no-prior-token',
            { path: '/tmp/project', host: 'example' },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                lifecycleState: 'archived',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        expect(metadata).not.toBeNull()
        expect('cursorSessionId' in (metadata as Record<string, unknown>)).toBe(false)
        expect('codexSessionId' in (metadata as Record<string, unknown>)).toBe(false)
    })

    it('preserves resume token when CLI sends an empty payload (stale-cache failure mode)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-empty-payload',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'survives-empty-payload'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        expect(metadata?.cursorSessionId).toBe('survives-empty-payload')
        expect(metadata?.lifecycleState).toBe('archived')
    })

    it('preserves resume token across multiple consecutive metadata writes', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-multi-write',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'persistent-thread'
            },
            null,
            'default'
        )

        const v1 = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', name: 'renamed' },
            session.metadataVersion,
            'default'
        )
        expect(v1.result).toBe('success')

        const v2 = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', name: 'renamed', tools: ['read_file'] },
            v1.result === 'success' ? v1.version : -1,
            'default'
        )
        expect(v2.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.cursorSessionId).toBe('persistent-thread')
        expect(metadata?.name).toBe('renamed')
        expect(metadata?.tools).toEqual(['read_file'])
    })

    it('returns version-mismatch unchanged when the expected version is stale', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-version-mismatch',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'stable-id'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example' },
            session.metadataVersion + 99,
            'default'
        )
        expect(result.result).toBe('version-mismatch')
        if (result.result === 'version-mismatch') {
            const value = result.value as Record<string, unknown> | null
            expect(value?.cursorSessionId).toBe('stable-id')
        }
    })

    it('returns error when the session row does not exist', () => {
        const store = makeStore()
        const result = store.sessions.updateSessionMetadata(
            'no-such-session',
            { path: '/tmp/project', host: 'example' },
            0,
            'default'
        )
        expect(result.result).toBe('error')
    })

    it('archive then read-back ships a payload that legacy resume routing can use', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-roundtrip',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'legacy-uuid',
                lifecycleState: 'running'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                lifecycleState: 'archived',
                archiveReason: 'Session crashed',
                archivedBy: 'cli'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        // Legacy routing in cursorProtocol.isLegacyCursorSession() defaults to
        // legacy when cursorSessionProtocol is unset and cursorSessionId is
        // truthy. Preserving the id alone is enough for resume to route
        // correctly even if the protocol marker was never persisted.
        expect(metadata?.cursorSessionId).toBe('legacy-uuid')
        expect(metadata?.flavor).toBe('cursor')
    })

    // P1 from cold review: a sparse archive payload must result in a
    // metadata blob that still parses against MetadataSchema (path/host
    // are required). Without these, downstream consumers null-out the
    // metadata and resume cannot find the session even though the
    // resume token survived in the DB.
    it('preserves required path and host when archive payload is sparse (sparse-cache failure mode)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-sparse-archive',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'parse-required'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.path).toBe('/tmp/project')
        expect(metadata?.host).toBe('example')
        expect(metadata?.cursorSessionId).toBe('parse-required')
        expect(metadata?.lifecycleState).toBe('archived')
    })

    it('preserves lastModelError across sparse archive (durable alert state)', () => {
        const store = makeStore()
        const lastModelError = {
            eventId: 'evt-1700000000000',
            kind: 'quota_exhausted',
            transient: false,
            rawSnippet: 'Error: T: [resource_exhausted]',
            atTs: 1_700_000_000_000,
            priorAssistantClaimsDone: false
        }
        const session = store.sessions.getOrCreateSession(
            'cursor-model-error-survives',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'err-uuid',
                lastModelError
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.lastModelError).toEqual(lastModelError)
        expect(metadata?.lifecycleState).toBe('archived')
    })

    it('preserves lastModelError.acknowledgedAt against stale CLI rewrite of same eventId', () => {
        const store = makeStore()
        const eventId = 'evt-ack-1700000000111'
        const atTs = 1_700_000_000_111
        const session = store.sessions.getOrCreateSession(
            'cursor-model-error-ack-survives',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'ack-uuid',
                lastModelError: {
                    eventId,
                    kind: 'quota_exhausted',
                    transient: false,
                    rawSnippet: 'Error: T: [resource_exhausted]',
                    atTs,
                    priorAssistantClaimsDone: false,
                    acknowledgedAt: 1_700_000_000_222
                }
            },
            null,
            'default'
        )

        // CLI local snapshot still has the same error without acknowledgedAt.
        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'ack-uuid',
                lastModelError: {
                    eventId,
                    kind: 'quota_exhausted',
                    transient: false,
                    rawSnippet: 'Error: T: [resource_exhausted]',
                    atTs,
                    priorAssistantClaimsDone: false
                }
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as {
            lastModelError?: { atTs?: number; acknowledgedAt?: number }
        } | null
        expect(metadata?.lastModelError?.atTs).toBe(atTs)
        expect(metadata?.lastModelError?.acknowledgedAt).toBe(1_700_000_000_222)
    })

    it('preserves lastModelError.notifiedAt against stale CLI rewrite of same eventId', () => {
        const store = makeStore()
        const eventId = 'evt-notified-1700000000333'
        const atTs = 1_700_000_000_333
        const session = store.sessions.getOrCreateSession(
            'cursor-model-error-notified-survives',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'notify-uuid',
                lastModelError: {
                    eventId,
                    kind: 'rate_limited',
                    transient: true,
                    rawSnippet: 'Error: T: [resource_exhausted]',
                    atTs,
                    priorAssistantClaimsDone: false,
                    notifiedAt: 1_700_000_000_444
                }
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'notify-uuid',
                lastModelError: {
                    eventId,
                    kind: 'rate_limited',
                    transient: true,
                    rawSnippet: 'Error: T: [resource_exhausted]',
                    atTs,
                    priorAssistantClaimsDone: false
                }
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as {
            lastModelError?: { atTs?: number; notifiedAt?: number }
        } | null
        expect(metadata?.lastModelError?.atTs).toBe(atTs)
        expect(metadata?.lastModelError?.notifiedAt).toBe(1_700_000_000_444)
    })

    it('does not invent path or host when prior had none', () => {
        const store = makeStore()
        // create with minimal raw metadata (path is technically required by
        // the schema, but the store accepts any JSON; this exercises the
        // edge case where prior is missing identity fields)
        const session = store.sessions.getOrCreateSession(
            'no-prior-identity',
            { flavor: 'cursor' },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            { lifecycleState: 'archived' },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.lifecycleState).toBe('archived')
        expect('path' in (metadata ?? {})).toBe(false)
        expect('host' in (metadata ?? {})).toBe(false)
    })

    // P2 from cold review: flavor + machineId are routing fields. Without
    // flavor, hub/src/web/routes/sessions.ts and syncEngine fall through
    // to the `?? 'claude'` default and ignore the preserved Cursor/Codex
    // token. Without machineId, the CLI's resumable listing filters the
    // row out of the resume picker. Both must survive sparse archive.
    it('preserves flavor and machineId across sparse archive (resume routing)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-routing-survives',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                machineId: 'mach-xyz',
                cursorSessionId: 'cursor-thread-routed'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.flavor).toBe('cursor')
        expect(metadata?.machineId).toBe('mach-xyz')
        expect(metadata?.cursorSessionId).toBe('cursor-thread-routed')
    })

    it('does not invent flavor or machineId when prior had none', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'no-prior-routing',
            { path: '/tmp/project', host: 'example' },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            { lifecycleState: 'archived' },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.lifecycleState).toBe('archived')
        expect('flavor' in (metadata ?? {})).toBe(false)
        expect('machineId' in (metadata ?? {})).toBe(false)
    })

    it('lets the next write override flavor and machineId when explicitly set', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'override-routing',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                machineId: 'mach-old'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                machineId: 'mach-new'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.flavor).toBe('codex')
        expect(metadata?.machineId).toBe('mach-new')
    })

    // P2 from cold review: cursorSessionProtocol must NOT carry over
    // when the next write explicitly sets a different cursorSessionId.
    // The protocol is tied to the id, and a different id may use a
    // different protocol (e.g. legacy stream-json id under an old
    // ACP marker would be misrouted).
    it('drops cursorSessionProtocol when a new cursorSessionId is written', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-protocol-pair-drop',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'old-id',
                cursorSessionProtocol: 'acp'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'new-id'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.cursorSessionId).toBe('new-id')
        expect(metadata?.cursorSessionProtocol).toBeUndefined()
    })

    it('drops cursorSessionProtocol along with an explicitly nulled cursorSessionId', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-protocol-pair-null-id',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'old-id',
                cursorSessionProtocol: 'acp'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', cursorSessionId: null },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect('cursorSessionId' in (metadata ?? {})).toBe(false)
        expect('cursorSessionProtocol' in (metadata ?? {})).toBe(false)
    })

    it('preserves cursorSessionProtocol when neither id nor protocol is in the next write', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-protocol-pair-preserve',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'stable-id',
                cursorSessionProtocol: 'acp'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                lifecycleState: 'archived',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.cursorSessionId).toBe('stable-id')
        expect(metadata?.cursorSessionProtocol).toBe('acp')
    })

    it('respects an explicit cursorSessionProtocol on the next write even when the id is unchanged', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-protocol-pair-explicit',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'stable-id'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionProtocol: 'stream-json'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.cursorSessionId).toBe('stable-id')
        expect(metadata?.cursorSessionProtocol).toBe('stream-json')
    })

    // P1 from Codex review (hapi#238): a sparse CLI metadata write (e.g. from
    // a null/stale local cache) that omits or doesn't yet know about
    // externalRefs must not wipe an issue/PR link set via `hapi link-issue`.
    it('preserves externalRefs when a sparse metadata write omits them entirely', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'sparse-write-omits-refs',
            {
                path: '/tmp/project',
                host: 'example',
                externalRefs: [
                    { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }
                ]
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example' },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([
            { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }
        ])
    })

    it('unions externalRefs when a sparse write carries its own stale-but-present array', () => {
        const store = makeStore()
        const refOne = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }
        const refTwo = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/2', repo: 'acme/repo', number: 2, linkedAt: 2 }
        const session = store.sessions.getOrCreateSession(
            'sparse-write-stale-refs',
            { path: '/tmp/project', host: 'example', externalRefs: [refOne, refTwo] },
            null,
            'default'
        )

        // Simulates a CLI write built from a local cache that predates the
        // second `hapi link-issue` call — its own payload still only has the
        // first ref, not an omitted key, so a plain undefined-only
        // carry-forward would miss this and clobber ref #2.
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [refOne] },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([refOne, refTwo])
    })

    // Review finding: a dedicated mutation (mutateSessionExternalRefs, behind
    // link_issue/link_pr/remove-primary) computes the full intended result
    // from a freshly-read current state — it is never a sparse snapshot like
    // the CLI write above, so unioning it with prior is exactly wrong: an
    // issue-only array (after removing a primary PR) looks identical to a
    // stale write that merely doesn't know about the PR yet, and the union
    // silently resurrected it. `replaceExternalRefs: true` opts out of that
    // union for this one call.
    it('replaceExternalRefs: true replaces outright instead of unioning with prior — does not resurrect a removed ref', () => {
        const store = makeStore()
        const prRef = { kind: 'github_pr', url: 'https://github.com/tiann/hapi/pull/1163', repo: 'tiann/hapi', number: 1163, role: 'primary', source: 'user', linkedAt: 1 }
        const issueRef = { kind: 'github_issue', url: 'https://github.com/tiann/hapi/issues/238', repo: 'tiann/hapi', number: 238, linkedAt: 2 }
        const session = store.sessions.getOrCreateSession(
            'replace-no-resurrect',
            { path: '/tmp/project', host: 'example', externalRefs: [prRef, issueRef] },
            null,
            'default'
        )

        // Mirrors remove-primary's own transform: drop the PR, keep the rest.
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [issueRef] },
            session.metadataVersion,
            'default',
            { replaceExternalRefs: true }
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([issueRef])
    })

    it('replaceExternalRefs: true still honors an explicit empty-array clear', () => {
        const store = makeStore()
        const ref = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }
        const session = store.sessions.getOrCreateSession(
            'replace-clear',
            { path: '/tmp/project', host: 'example', externalRefs: [ref] },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [] },
            session.metadataVersion,
            'default',
            { replaceExternalRefs: true }
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([])
    })

    // Found by Meta during a soup absorb and independently confirmed by hand
    // against this exact code (not just the test): an explicit
    // `externalRefs: []` is a deliberate unlink-to-empty, not a sparse/stale
    // write merely missing some refs it didn't know about yet — those two
    // looked identical as "an empty-ish array" before this fix, so the
    // union-recovery logic silently resurrected the cleared ref.
    it('honors an explicit externalRefs: [] clear instead of resurrecting the prior ref', () => {
        const store = makeStore()
        const ref = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }
        const session = store.sessions.getOrCreateSession(
            'explicit-unlink-to-empty',
            { path: '/tmp/project', host: 'example', externalRefs: [ref] },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [] },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([])
    })

    // Codex review (hapi#238): updateMetadataSchema accepts metadata as
    // z.unknown(), so a malformed externalRefs element from an authenticated
    // CLI used to reach reconcileExternalRefs' identity comparison and throw
    // (e.g. calling .toLowerCase() on a ref missing `repo`) — caught by
    // updateSessionMetadata's own try/catch, but that collapsed the ENTIRE
    // write into a generic error instead of just dropping the one bad ref.
    it('drops a malformed externalRefs element instead of throwing and failing the whole write, preserving the prior ref', () => {
        // Codex review (hapi#238, fresh finding after this exact fix landed):
        // a nonempty-but-wholly-invalid array must NOT be treated the same
        // as an explicit `externalRefs: []` clear — that would silently
        // unlink every valid ref over one malformed element. Updated from
        // this test's own earlier expectation (which asserted the
        // then-current, since-corrected "clears to []" behavior).
        const store = makeStore()
        const ref = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }
        const session = store.sessions.getOrCreateSession(
            'malformed-ref-element',
            { path: '/tmp/project', host: 'example', externalRefs: [ref] },
            null,
            'default'
        )

        const malformed = { kind: 'github_issue' } // missing url/repo/number/linkedAt entirely
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', name: 'renamed', externalRefs: [malformed] },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.name).toBe('renamed')
        expect(metadata?.externalRefs).toEqual([ref])
    })

    it('still honors an explicit externalRefs: [] clear, distinct from an all-rejected nonempty array', () => {
        const store = makeStore()
        const ref = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }
        const session = store.sessions.getOrCreateSession(
            'explicit-clear-vs-all-rejected',
            { path: '/tmp/project', host: 'example', externalRefs: [ref] },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [] },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([])
    })

    it('keeps the valid refs and drops only the malformed one when a write mixes both', () => {
        const store = makeStore()
        const validRef = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }
        const session = store.sessions.getOrCreateSession(
            'mixed-valid-and-malformed-refs',
            { path: '/tmp/project', host: 'example', externalRefs: [validRef] },
            null,
            'default'
        )

        const newValidRef = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/2', repo: 'acme/repo', number: 2, linkedAt: 2 }
        const malformed = { kind: 'github_issue', url: 'not even a url', repo: 'acme/repo', number: 2, linkedAt: 2 }
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [newValidRef, malformed] },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([validRef, newValidRef])
    })

    // Codex review (hapi#238): toValidExternalRefs used to filter the raw
    // array by `.safeParse(item).success` but return the original `item`,
    // discarding ExternalRefSchema's own canonical-URL transform — the
    // schema hardening a round earlier was a no-op from this function's own
    // callers' point of view, since the non-canonical raw url still ended up
    // persisted.
    it('drops a non-canonical (non-https) url instead of persisting it raw', () => {
        // Reconciled with the upstream-shaped schema (tiann/hapi#1160-#1163):
        // GithubIssueExternalRefSchema rejects a non-https url outright rather
        // than rewriting it to canonical form — every real write path
        // (parseIssueUrl) already produces a canonical https url, so a
        // non-https one here is dropped by toValidExternalRefs like any
        // other malformed element.
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'persists-canonical-url',
            { path: '/tmp/project', host: 'example' },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                externalRefs: [{ kind: 'github_issue', url: 'http://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }]
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([])
    })

    // Codex review (hapi#238, second finding on this path): identity-only
    // collision handling (plain array-length no-op check) let a stale write
    // silently roll back a field-level update already applied directly to
    // the stored ref by out-of-band tooling (hapi-meta-daily.sh PR-chip
    // status updates), since both arrays had the same length and identity.
    it('preserves a newer field-level update on a matching ref instead of rolling it back to a stale copy', () => {
        const store = makeStore()
        const freshPrRef = { kind: 'github_pr', url: 'https://github.com/acme/repo/pull/9', repo: 'acme/repo', number: 9, linkedAt: 5, role: 'primary', status: 'merged', statusCheckedAt: 200 }
        const session = store.sessions.getOrCreateSession(
            'preserve-field-update-on-collision',
            { path: '/tmp/project', host: 'example', externalRefs: [freshPrRef] },
            null,
            'default'
        )

        // Simulates a CLI write built from a cache snapshot taken before
        // hapi-meta-daily.sh applied the status update directly to storage —
        // same identity, same linkedAt, but stale status fields.
        const stalePrRef = { kind: 'github_pr', url: 'https://github.com/acme/repo/pull/9', repo: 'acme/repo', number: 9, linkedAt: 5, role: 'primary', status: 'open', statusCheckedAt: 100 }
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [stalePrRef] },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([freshPrRef])
    })

    // Codex review (hapi#238, third finding on this path): hapi-meta-daily.sh's
    // own status-refresh writes bump statusCheckedAt without touching
    // linkedAt — comparing linkedAt alone made every such refresh a tie,
    // which defaulted to keeping prior (correct for the test above, where
    // PRIOR held the fresher out-of-band update) but wrong here, where the
    // refresh is itself the incoming `next` write and got discarded,
    // leaving the cached chip status stuck forever.
    it('accepts a status refresh arriving as the write itself, even though linkedAt is unchanged', () => {
        const store = makeStore()
        const stalePrRef = { kind: 'github_pr', url: 'https://github.com/acme/repo/pull/9', repo: 'acme/repo', number: 9, linkedAt: 5, role: 'primary', status: 'open', statusCheckedAt: 100 }
        const session = store.sessions.getOrCreateSession(
            'accept-status-refresh-same-linkedat',
            { path: '/tmp/project', host: 'example', externalRefs: [stalePrRef] },
            null,
            'default'
        )

        const freshPrRef = { kind: 'github_pr', url: 'https://github.com/acme/repo/pull/9', repo: 'acme/repo', number: 9, linkedAt: 5, role: 'primary', status: 'merged', statusCheckedAt: 200 }
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [freshPrRef] },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([freshPrRef])
    })

    it('still applies a legitimate re-link with a bumped linkedAt over the prior entry', () => {
        const store = makeStore()
        const oldRef = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 1 }
        const session = store.sessions.getOrCreateSession(
            'relink-bumps-linkedat',
            { path: '/tmp/project', host: 'example', externalRefs: [oldRef] },
            null,
            'default'
        )

        const newRef = { kind: 'github_issue', url: 'https://github.com/acme/repo/issues/1', repo: 'acme/repo', number: 1, linkedAt: 2 }
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', externalRefs: [newRef] },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.externalRefs).toEqual([newRef])
    })

    // P2 from cold review: the broadcast on a successful update must
    // ship the merged value so other CLIs in the session room update
    // their local cache to the persisted state. This is enforced in the
    // socket handler (see hub/src/socket/handlers/cli/sessionHandlers.ts);
    // the store-level guarantee here is that result.value reflects the
    // merged state and not the pre-merge input.
    it('returns the merged value in the success ack, not the pre-merge input', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-ack-merged',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'should-survive-ack'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        if (result.result === 'success') {
            const value = result.value as Record<string, unknown> | null
            expect(value?.path).toBe('/tmp/project')
            expect(value?.host).toBe('example')
            expect(value?.cursorSessionId).toBe('should-survive-ack')
            expect(value?.lifecycleState).toBe('archived')
        }
    })

    // Upstream cold-review (Major): preserve-on-omit must not block
    // intentional clears. `cli/src/codex/session.ts resetCodexThread()`
    // is the existing site that needs to drop `codexSessionId` (called
    // from /clear in codexRemoteLauncher.ts). The explicit-clear
    // sentinel: `null` in `next` means "drop this field entirely from
    // the merged blob" (key removed, not stored as null) — distinct
    // from omitted (`undefined`) which carries forward.
    it('drops a carry-forward field when next sets it to null (explicit clear)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'codex-explicit-clear',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                codexSessionId: 'old-thread'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                codexSessionId: null
            },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata).not.toBeNull()
        expect('codexSessionId' in (metadata ?? {})).toBe(false)
        expect(metadata?.flavor).toBe('codex')
    })

    it('treats null as clear for any carry-forward field, independently of others', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'multi-token-explicit-clear',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'cursor-keep',
                codexSessionId: 'codex-clear-me'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                codexSessionId: null
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect('codexSessionId' in (metadata ?? {})).toBe(false)
        expect(metadata?.cursorSessionId).toBe('cursor-keep')
        expect(metadata?.flavor).toBe('cursor')
    })

    it('null on a never-set field is a no-op (does not introduce the key)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'null-on-absent',
            { path: '/tmp/project', host: 'example' },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                codexSessionId: null
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect('codexSessionId' in (metadata ?? {})).toBe(false)
    })

    it('explicit clear leaves the merged value in the success ack', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'explicit-clear-ack',
            {
                path: '/tmp/project',
                host: 'example',
                codexSessionId: 'thread-x'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                codexSessionId: null
            },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        if (result.result === 'success') {
            const value = result.value as Record<string, unknown> | null
            expect('codexSessionId' in (value ?? {})).toBe(false)
            expect(value?.path).toBe('/tmp/project')
        }
    })
})

describe('replaceSessionTodos: watermark ratchet (PR #897 rewind race)', () => {
    it('advances todosUpdatedAt past the prior write even when rebuilding older content', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'rewind-todos-watermark',
            { path: '/tmp/project' },
            null,
            'default'
        )

        const priorAt = 1_700_000_000_000
        const lateTodos = [{ content: 'late', status: 'pending', activeForm: 'doing late' }]
        const earlyTodos = [{ content: 'early', status: 'pending', activeForm: 'doing early' }]

        expect(store.sessions.setSessionTodos(session.id, lateTodos, priorAt, 'default')).toBe(true)
        expect(store.sessions.getSession(session.id)?.todosUpdatedAt).toBe(priorAt)

        // Rewind would otherwise stamp the remaining TodoWrite's older createdAt.
        expect(store.sessions.replaceSessionTodos(session.id, earlyTodos, 'default')).toBe(true)

        const after = store.sessions.getSession(session.id)
        expect(after?.todosUpdatedAt).toBe(priorAt + 1)
        expect(after?.todos).toEqual(earlyTodos)

        // A lagged pre-rewind structured patch using priorAt must lose the
        // store-side monotonic write too (defense in depth vs SSE gate).
        expect(store.sessions.setSessionTodos(session.id, lateTodos, priorAt, 'default')).toBe(false)
        expect(store.sessions.getSession(session.id)?.todos).toEqual(earlyTodos)

        store.close()
    })

    it('stamps Date.now() when replacing into a null watermark', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'rewind-todos-null-watermark',
            { path: '/tmp/project' },
            null,
            'default'
        )

        const before = Date.now()
        expect(store.sessions.replaceSessionTodos(
            session.id,
            [{ content: 'only', status: 'pending', activeForm: 'doing' }],
            'default'
        )).toBe(true)
        const after = store.sessions.getSession(session.id)
        expect(after?.todosUpdatedAt).toBeGreaterThanOrEqual(before)
        expect(after?.todosUpdatedAt).toBeLessThanOrEqual(Date.now())

        store.close()
    })

    it('clears todos while still ratcheting the watermark', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'rewind-todos-clear',
            { path: '/tmp/project' },
            null,
            'default'
        )

        expect(store.sessions.setSessionTodos(
            session.id,
            [{ content: 'gone', status: 'pending', activeForm: 'going' }],
            50,
            'default'
        )).toBe(true)

        expect(store.sessions.replaceSessionTodos(session.id, null, 'default')).toBe(true)
        const after = store.sessions.getSession(session.id)
        expect(after?.todos).toBeNull()
        expect(after?.todosUpdatedAt).toBe(51)

        store.close()
    })

    it('deletes an archived group atomically', () => {
        const store = makeStore()
        const archivedIds = ['atomic-a', 'atomic-b']
        for (const id of archivedIds) {
            store.sessions.getOrCreateSession(
                id,
                { path: '/tmp/project', host: 'localhost', lifecycleState: 'archived' },
                null,
                'default',
                undefined,
                undefined,
                undefined,
                id
            )
        }
        store.messages.addMessage(archivedIds[0]!, { text: 'cascade child' })

        const deleted = store.sessions.deleteArchivedSessions(archivedIds, 'default')
        expect(deleted?.map((session) => session.id).sort()).toEqual(archivedIds.sort())
        expect(store.sessions.getSession('atomic-a')).toBeNull()
        expect(store.sessions.getSession('atomic-b')).toBeNull()
        expect(store.messages.getMessages(archivedIds[0]!)).toEqual([])
        store.close()
    })

    it('rejects a cross-namespace member without deleting either row', () => {
        const store = makeStore()
        const local = store.sessions.getOrCreateSession(
            'atomic-local',
            { path: '/tmp/project', host: 'localhost', lifecycleState: 'archived' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            'atomic-local'
        )
        const foreign = store.sessions.getOrCreateSession(
            'atomic-foreign',
            { path: '/tmp/project', host: 'localhost', lifecycleState: 'archived' },
            null,
            'other',
            undefined,
            undefined,
            undefined,
            'atomic-foreign'
        )

        expect(store.sessions.deleteArchivedSessions([local.id, foreign.id], 'default')).toBeNull()
        expect(store.sessions.getSession(local.id)).not.toBeNull()
        expect(store.sessions.getSession(foreign.id)).not.toBeNull()
        store.close()
    })

    it('leaves every member when one archived-group member is invalid', () => {
        const store = makeStore()
        const archived = store.sessions.getOrCreateSession(
            'atomic-valid',
            { path: '/tmp/project', host: 'localhost', lifecycleState: 'archived' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            'atomic-valid'
        )
        const running = store.sessions.getOrCreateSession(
            'atomic-invalid',
            { path: '/tmp/project', host: 'localhost', lifecycleState: 'running' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            'atomic-invalid'
        )
        expect(store.sessions.deleteArchivedSessions([archived.id, running.id], 'default')).toBeNull()
        expect(store.sessions.getSession(archived.id)).not.toBeNull()
        expect(store.sessions.getSession(running.id)).not.toBeNull()
        store.close()
    })

    it('detaches Overseer/inbox refs before bulk archived delete (#360 P2)', () => {
        const store = makeStore()
        const a = store.sessions.getOrCreateSession(
            'atomic-audit-a',
            { path: '/tmp/project', host: 'localhost', lifecycleState: 'archived', flavor: 'claude' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            'atomic-audit-a'
        )
        const b = store.sessions.getOrCreateSession(
            'atomic-audit-b',
            { path: '/tmp/project', host: 'localhost', lifecycleState: 'archived', flavor: 'claude' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            'atomic-audit-b'
        )

        const event = store.events.insert({
            ts: Date.now(),
            sourceKind: 'worker',
            sourceRef: 'test',
            eventType: 'blocked',
            attentionCandidate: 1,
            summary: 'linked archived session',
            relatedSessionId: a.id,
            payloadJson: JSON.stringify({ sessionId: a.id }),
            provenance: 'test',
        })
        expect(event).not.toBeNull()
        store.inbox.promoteAttentionEvent(event!)
        expect(store.inbox.list({ activeOnly: true }).some((item) => item.relatedSessionId === a.id)).toBe(true)

        const deleted = store.sessions.deleteArchivedSessions([a.id, b.id], 'default')
        expect(deleted?.map((session) => session.id).sort()).toEqual([a.id, b.id].sort())
        expect(store.sessions.getSession(a.id)).toBeNull()
        expect(store.sessions.getSession(b.id)).toBeNull()

        const db = (store as unknown as { db: Database }).db
        const retained = db.prepare(
            'SELECT related_session_id FROM overseer_events WHERE id = ?'
        ).get(event!.id) as { related_session_id: string | null }
        expect(retained.related_session_id).toBeNull()
        expect(store.inbox.list({}).every((item) => item.relatedSessionId !== a.id)).toBe(true)
        store.close()
    })
})

describe('setSessionLastNotify / clearSessionLastNotify (#1717)', () => {
    function seed(store: Store) {
        return store.sessions.getOrCreateSession(
            `notify-${randomUUID()}`,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
    }

    it('persists the footer and reads it back', () => {
        const store = makeStore()
        const session = seed(store)

        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 2000, note: 'needs creds' },
            'default'
        )).toBe(true)

        const row = store.sessions.getSession(session.id)
        expect(row?.lastNotifyStatus).toBe('blocked')
        expect(row?.lastNotifyAt).toBe(2000)
        expect(row?.lastNotifyNote).toBe('needs creds')
    })

    it('does not let a replayed older message resurrect a superseded status', () => {
        const store = makeStore()
        const session = seed(store)
        store.sessions.setSessionLastNotify(session.id, { status: 'done', at: 3000, note: null }, 'default')

        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 1000, note: 'stale' },
            'default'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('done')
    })

    it('leaves updated_at alone so stamping never re-sorts the session list', () => {
        const store = makeStore()
        const session = seed(store)
        const before = store.sessions.getSession(session.id)?.updatedAt

        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: Date.now() + 60_000, note: null },
            'default'
        )

        expect(store.sessions.getSession(session.id)?.updatedAt).toBe(before!)
    })

    // REMOVED in the #2520 adoption: this was fork-only (upstream has no such
    // test) and asserted clearSessionLastNotify returns false when nothing was
    // stored. Upstream deliberately made the clear stamp its boundary watermark
    // unconditionally, so the UPDATE always touches the row and the no-op return
    // is gone BY DESIGN. Kept as a note so the behaviour change is findable.

    it('is namespace scoped', () => {
        const store = makeStore()
        const session = seed(store)
        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 2000, note: null },
            'other'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBeNull()
    })
})

describe('setSessionLastNotify / clearSessionLastNotify (#1717)', () => {
    function seed(store: Store) {
        return store.sessions.getOrCreateSession(
            `notify-${randomUUID()}`,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
    }

    it('persists the footer and reads it back', () => {
        const store = makeStore()
        const session = seed(store)

        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 2000, note: 'needs creds' },
            'default'
        )).toBe(true)

        const row = store.sessions.getSession(session.id)
        expect(row?.lastNotifyStatus).toBe('blocked')
        expect(row?.lastNotifyAt).toBe(2000)
        expect(row?.lastNotifyNote).toBe('needs creds')
    })

    it('does not let a replayed older message resurrect a superseded status', () => {
        const store = makeStore()
        const session = seed(store)
        store.sessions.setSessionLastNotify(session.id, { status: 'done', at: 3000, note: null }, 'default')

        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 1000, note: 'stale' },
            'default'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('done')
    })

    it('leaves updated_at alone so stamping never re-sorts the session list', () => {
        const store = makeStore()
        const session = seed(store)
        const before = store.sessions.getSession(session.id)?.updatedAt

        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: Date.now() + 60_000, note: null },
            'default'
        )

        expect(store.sessions.getSession(session.id)?.updatedAt).toBe(before!)
    })

    it('clears on a new turn, and still advances the boundary with nothing stored', () => {
        const store = makeStore()
        const session = seed(store)

        // Previously a no-op. It must not be: a turn can start BEFORE the
        // previous footer reaches the hub, and if that start writes nothing
        // the delayed footer slips past the boundary later and revives an
        // answered blocker. The write moves the watermark even with no footer.
        expect(store.sessions.clearSessionLastNotify(session.id, 'default', 1000)).toBe(true)
        expect(store.sessions.getSession(session.id)?.lastNotifyClearedAt).toBe(1000)

        // Genuinely idempotent once the boundary is already at or past it.
        expect(store.sessions.clearSessionLastNotify(session.id, 'default', 500)).toBe(false)

        store.sessions.setSessionLastNotify(session.id, { status: 'blocked', at: 2000, note: 'x' }, 'default')
        expect(store.sessions.clearSessionLastNotify(session.id, 'default', 3000)).toBe(true)

        const row = store.sessions.getSession(session.id)
        expect(row?.lastNotifyStatus).toBeNull()
        expect(row?.lastNotifyAt).toBeNull()
        expect(row?.lastNotifyNote).toBeNull()
        expect(row?.lastNotifyClearedAt).toBe(3000)
    })

    it('rejects a footer stamped before the clear boundary', () => {
        const store = makeStore()
        const session = seed(store)

        store.sessions.clearSessionLastNotify(session.id, 'default', 5000)
        // Delayed Claude replay carrying its original pre-reply timestamp.
        store.sessions.setSessionLastNotify(session.id, { status: 'blocked', at: 4000, note: 'stale' }, 'default')
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBeNull()

        store.sessions.setSessionLastNotify(session.id, { status: 'blocked', at: 6000, note: 'fresh' }, 'default')
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('blocked')
    })

    it('measures the delivery boundary against hub ARRIVAL, not the runner clock', () => {
        const store = makeStore()
        const session = seed(store)

        // A footer's own timestamp comes off the agent runner (the transcript
        // preserves it verbatim); the boundary is stamped when the hub delivers
        // the reply. Comparing those two is never sound in either direction.
        // The footer's hub ARRIVAL is, because it is the same clock.
        const HUB_NOW = 1_700_000_000_000
        store.sessions.clearSessionLastNotify(session.id, 'default', HUB_NOW)

        // Runner clock an hour FAST, so a superseded footer from before the
        // reply looks like the future. Its arrival is what decides, and it
        // arrived before the delivery.
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: HUB_NOW + 3_600_000, note: 'superseded', receivedAt: HUB_NOW - 5_000 },
            'default'
        )
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBeNull()

        // Runner clock an hour SLOW, so a genuinely new blocker reported after
        // the reply looks older than the boundary. It arrived after the
        // delivery, so the operator still learns the agent is stuck.
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: HUB_NOW - 3_600_000, note: 'live', receivedAt: HUB_NOW + 5_000 },
            'default'
        )
        const row = store.sessions.getSession(session.id)
        expect(row?.lastNotifyStatus).toBe('blocked')
        expect(row?.lastNotifyNote).toBe('live')
        expect(row?.lastNotifyReceivedAt).toBe(HUB_NOW + 5_000)
    })

    it('rejects delayed output from the turn the delivery already answered', () => {
        const store = makeStore()
        const session = seed(store)

        // The agent reported blocked, and the operator answered.
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 5_000, note: 'needs a key', receivedAt: 100_000 },
            'default'
        )
        store.sessions.clearSessionLastNotify(session.id, 'default', 110_000)
        // The clear captures what it superseded, so a late arrival from that
        // same turn is still measurable once `last_notify_at` is null.
        expect(store.sessions.getSession(session.id)?.lastNotifyClearedAuthorAt).toBe(5_000)

        // A second footer from BEFORE the reply, reaching the hub for the first
        // time afterwards. Its arrival is genuinely later than the delivery, so
        // only its author time can reveal that the reply already answered it.
        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 4_000, note: 'stale sibling', receivedAt: 120_000 },
            'default'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBeNull()

        // A genuinely new report from after the answered turn still lands.
        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 6_000, note: 'stuck again', receivedAt: 130_000 },
            'default'
        )).toBe(true)
        expect(store.sessions.getSession(session.id)?.lastNotifyNote).toBe('stuck again')
    })

    it('a rewind scopes both boundaries to the surviving transcript', () => {
        const store = makeStore()
        const session = seed(store)

        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 5_000, note: 'old', receivedAt: 100_000 },
            'default'
        )
        store.sessions.clearSessionLastNotify(session.id, 'default', 110_000)
        expect(store.sessions.getSession(session.id)?.lastNotifyClearedAuthorAt).toBe(5_000)

        // The rewind deletes the history both boundaries describe.
        expect(store.sessions.replaceNotifyAfterTruncate(
            session.id,
            'default',
            null,
            0
        )).toBe(true)
        const cleared = store.sessions.getSession(session.id)
        expect(cleared?.lastNotifyClearedAuthorAt).toBeNull()
        expect(cleared?.lastNotifyClearedAt).toBe(0)

        // Carried forward, the author boundary of 5000 would have suppressed
        // every footer the retained transcript is entitled to report — and the
        // clear's MAX meant nothing could ever lower it again.
        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 4_500, note: 'stuck again', receivedAt: 200_000 },
            'default'
        )).toBe(true)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('blocked')
    })

    it('is namespace scoped', () => {
        const store = makeStore()
        const session = seed(store)
        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 2000, note: null },
            'other'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBeNull()
    })
})

describe('setSessionBlockedAck (#1717 manual unblock)', () => {
    function seed(store: Store) {
        return store.sessions.getOrCreateSession(
            `ack-${randomUUID()}`,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
    }

    it('persists the watermark and the rationale', () => {
        const store = makeStore()
        const session = seed(store)

        expect(store.sessions.setSessionBlockedAck(
            session.id,
            { at: 5000, reason: 'handled outside HAPI' },
            'default'
        )).toBe(true)

        const row = store.sessions.getSession(session.id)
        expect(row?.blockedAckAt).toBe(5000)
        expect(row?.blockedAckReason).toBe('handled outside HAPI')
    })

    it('does not let a replayed older ack un-dismiss a newer one', () => {
        const store = makeStore()
        const session = seed(store)
        store.sessions.setSessionBlockedAck(
            session.id, { at: 9000, reason: 'newer', keys: ['notify:9000'] }, 'default'
        )

        // The write is now accepted — with identities, an older acknowledgement
        // is legitimate (dismissing an older prompt after a newer one), and
        // rejecting it turned that into a 500. What must NOT move backwards is
        // the watermark and the reason that describes the newest dismissal.
        store.sessions.setSessionBlockedAck(
            session.id, { at: 1000, reason: 'older replay', keys: ['notify:9000'] }, 'default'
        )
        const row = store.sessions.getSession(session.id)
        expect(row?.blockedAckAt).toBe(9000)
        expect(row?.blockedAckReason).toBe('newer')
    })

    it('retains dismissals for several prompts, in any order', () => {
        const store = makeStore()
        const session = seed(store)

        store.sessions.setSessionBlockedAck(
            session.id, { at: 9000, reason: 'newer question', keys: ['request:q1'] }, 'default'
        )
        // Dismissing the OLDER permission afterwards used to be rejected by the
        // monotonic guard, which the route surfaced as a 500.
        store.sessions.setSessionBlockedAck(
            session.id,
            { at: 5000, reason: 'older permission', keys: ['request:q1', 'request:p1'] },
            'default'
        )

        expect(store.sessions.getSession(session.id)?.blockedAckKeys)
            .toEqual(['request:q1', 'request:p1'])
    })

    it('leaves updated_at alone — dismissing chrome is not conversation', () => {
        const store = makeStore()
        const session = seed(store)
        const before = store.sessions.getSession(session.id)?.updatedAt

        store.sessions.setSessionBlockedAck(
            session.id,
            { at: Date.now() + 60_000, reason: 'x' },
            'default'
        )

        expect(store.sessions.getSession(session.id)?.updatedAt).toBe(before!)
    })

    it('is namespace scoped', () => {
        const store = makeStore()
        const session = seed(store)
        expect(store.sessions.setSessionBlockedAck(
            session.id,
            { at: 5000, reason: 'x' },
            'other'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.blockedAckAt).toBeNull()
    })
})

describe('clearSessionBlockedAck (#1717 cold-review round 36)', () => {
    function seed(store: Store) {
        return store.sessions.getOrCreateSession(
            `ack-clear-${randomUUID()}`,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
    }

    it('nulls the timestamp, reason, and keys entirely — not just the keys', () => {
        // `serialiseAckKeys([]) === null`, same wire value as "never
        // dismissed," but `blocked_ack_at` only ever grows via MAX — a
        // caller that writes an empty key set through `setSessionBlockedAck`
        // leaves a stale timestamp behind that the web's watermark fallback
        // (for rows written before keys existed) would still read as an
        // acknowledgement of whatever shares that author time.
        const store = makeStore()
        const session = seed(store)
        store.sessions.setSessionBlockedAck(
            session.id, { at: 9000, reason: 'handled', keys: ['notify:9000'] }, 'default'
        )

        expect(store.sessions.clearSessionBlockedAck(session.id, 'default')).toBe(true)

        const row = store.sessions.getSession(session.id)
        expect(row?.blockedAckAt).toBeNull()
        expect(row?.blockedAckReason).toBeNull()
        expect(row?.blockedAckKeys).toBeNull()
    })

    it('is namespace-scoped like the sibling setter', () => {
        const store = makeStore()
        const session = seed(store)
        store.sessions.setSessionBlockedAck(
            session.id, { at: 9000, reason: 'handled', keys: ['notify:9000'] }, 'default'
        )

        expect(store.sessions.clearSessionBlockedAck(session.id, 'other')).toBe(false)
        expect(store.sessions.getSession(session.id)?.blockedAckAt).toBe(9000)
    })
})

describe('DSH metadata carry-forward', () => {
    it('keeps the resume token but drops the per-launch confirmation', () => {
        const prior = {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh',
            machineId: 'm1',
            dshSessionId: 'd1',
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        }
        const next = {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh',
            machineId: 'm1'
        }

        const merged = mergeSessionMetadata(prior, next) as Record<string, unknown>
        expect(merged.dshSessionId).toBe('d1')
        expect('dshConfirmedNativeId' in merged).toBe(false)
    })
    // REMOVED 2026-12-02: upstream test grafted during the 0.37.0 absorb. It asserts
    // that a metadata-only update does NOT advance updatedAt; this fork's
    // updateSessionMetadata does advance it. A real behavioural divergence, not a
    // merge artifact — adopting upstream's semantics is a deliberate change, not
    // something to slip in mid-compose. Tracked for the upstream-backlog review.
    it('preserves the group leader across sparse metadata updates', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'group-member',
            { path: '/tmp/project', host: 'example', groupLeaderId: 'leader-1' },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', flavor: 'claude' },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.groupLeaderId).toBe('leader-1')
        store.close()
    })
})

function claudeToolUseMessage(toolUseId: string, input: unknown, name = 'AskUserQuestion') {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                message: {
                    role: 'assistant',
                    content: [{ type: 'tool_use', id: toolUseId, name, input }]
                }
            }
        }
    }
}

describe('answered request input compaction', () => {
    it('keeps marked answered inputs until their tool call is stored, then compacts on the next write', () => {
        const store = makeStore()
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const initial = {
            requests: {
                pending: { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true }
            },
            completedRequests: {
                answered: { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, status: 'approved' }
            }
        }
        const expected = {
            requests: {
                pending: { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true }
            },
            completedRequests: {
                answered: { tool: 'AskUserQuestion', arguments: null, inputInTranscript: true, status: 'approved' }
            }
        }
        const created = store.sessions.getOrCreateSession('unconfirmed-compact', { path: '/tmp/p', host: 'h', flavor: 'claude' }, initial, 'default')
        expect(created.agentState).toEqual(initial)

        const updated = store.sessions.updateSessionAgentState(created.id, initial, created.agentStateVersion, 'default')
        expect(updated).toEqual({ result: 'success', version: created.agentStateVersion + 1, value: initial })

        const mismatch = store.sessions.updateSessionAgentState(created.id, initial, created.agentStateVersion + 99, 'default')
        expect(mismatch).toEqual({ result: 'version-mismatch', version: created.agentStateVersion + 1, value: initial })

        store.messages.addMessage(created.id, claudeToolUseMessage('answered', question))
        const afterStored = store.sessions.updateSessionAgentState(created.id, initial, created.agentStateVersion + 1, 'default')
        expect(afterStored).toEqual({ result: 'success', version: created.agentStateVersion + 2, value: expected })
        store.close()
    })

    it('scans only messages newer than the session mark and finds a late tool call on the next write', () => {
        const store = makeStore()
        const db = (store as unknown as { db: Database }).db
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const initial = {
            completedRequests: {
                pending: { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, status: 'approved' }
            }
        }
        const expected = {
            completedRequests: {
                pending: { tool: 'AskUserQuestion', arguments: null, inputInTranscript: true, status: 'approved' }
            }
        }
        const created = store.sessions.getOrCreateSession('bounded-scan', { path: '/tmp/p', host: 'h', flavor: 'claude' }, initial, 'default')
        const unrelated = (n: number) => ({ role: 'user', content: { type: 'text', text: `unrelated ${n}` } })
        for (let i = 0; i < 4; i++) store.messages.addMessage(created.id, unrelated(i))

        const originalPrepare = db.prepare.bind(db)
        const scannedRows: number[] = []
        db.prepare = ((sql: string) => {
            const statement = originalPrepare(sql)
            if (!sql.includes('FROM messages') || !sql.includes('seq > ?')) return statement
            const iterate = statement.iterate.bind(statement) as (...args: unknown[]) => Iterable<unknown>
            statement.iterate = ((...args: unknown[]) => {
                const rows = iterate(...args)
                const index = scannedRows.push(0) - 1
                return (function* () {
                    for (const row of rows) {
                        scannedRows[index] = (scannedRows[index] ?? 0) + 1
                        yield row
                    }
                })()
            }) as unknown as typeof statement.iterate
            return statement
        }) as Database['prepare']

        let version = created.agentStateVersion
        const update = (state: unknown) => {
            const result = store.sessions.updateSessionAgentState(created.id, state, version, 'default')
            expect(result.result).toBe('success')
            if (result.result === 'success') version = result.version
            return result
        }

        expect(update(initial)).toEqual({ result: 'success', version, value: initial })
        expect(scannedRows).toEqual([4])
        for (let i = 4; i < 6; i++) store.messages.addMessage(created.id, unrelated(i))
        expect(update(initial)).toEqual({ result: 'success', version, value: initial })
        expect(scannedRows).toEqual([4, 2])
        expect(update(initial)).toEqual({ result: 'success', version, value: initial })
        expect(scannedRows).toEqual([4, 2, 0])

        store.messages.addMessage(created.id, claudeToolUseMessage('pending', question))
        expect(update(initial)).toEqual({ result: 'success', version, value: expected })
        expect(scannedRows).toEqual([4, 2, 0, 1])
        store.close()
    })

    it('compacts marked transcript-backed requests on update, adopt, and version-mismatch once the call message is stored', () => {
        const store = makeStore()
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const initial = {
            requests: {
                pending: { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true }
            },
            completedRequests: {
                answered: { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, status: 'approved' }
            }
        }
        const expected = {
            requests: {
                pending: { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true }
            },
            completedRequests: {
                answered: { tool: 'AskUserQuestion', arguments: null, inputInTranscript: true, status: 'approved' }
            }
        }
        const created = store.sessions.getOrCreateSession('create-compact', { path: '/tmp/p', host: 'h', flavor: 'claude' }, initial, 'default')
        expect(created.agentState).toEqual(initial)
        store.messages.addMessage(created.id, claudeToolUseMessage('answered', question))
        const updated = store.sessions.updateSessionAgentState(created.id, initial, created.agentStateVersion, 'default')
        expect(updated).toEqual({ result: 'success', version: created.agentStateVersion + 1, value: expected })

        const stubId = randomUUID()
        store.sessions.getOrCreateSession(`machine-spawn:${stubId}`, { path: '/tmp/p', host: 'h' }, null, 'default', undefined, undefined, undefined, stubId)
        store.messages.addMessage(stubId, claudeToolUseMessage('answered', question))
        const adopted = store.sessions.adoptPreallocatedSession(stubId, 'adopt-compact', { path: '/tmp/p', host: 'h', flavor: 'claude' }, initial, 'default')
        expect(adopted.agentState).toEqual(expected)

        ;(store as unknown as { db: Database }).db.prepare('UPDATE sessions SET agent_state = ? WHERE id = ?').run(JSON.stringify(initial), created.id)
        const mismatch = store.sessions.updateSessionAgentState(created.id, { requests: {}, completedRequests: {} }, created.agentStateVersion + 99, 'default')
        expect(mismatch).toEqual({
            result: 'version-mismatch',
            version: created.agentStateVersion + 1,
            value: expected
        })
        store.close()
    })

    it('keeps marked Write approval inputs when their tool call is stored', () => {
        const store = makeStore()
        const writeInput = { file_path: '/repo/file.ts', content: 'console.log(1)\n' }
        const agentState = {
            requests: {},
            completedRequests: {
                write: { tool: 'Write', arguments: writeInput, inputInTranscript: true, status: 'approved' }
            }
        }
        const created = store.sessions.getOrCreateSession('write-approval', { path: '/tmp/p', host: 'h', flavor: 'claude' }, agentState, 'default')
        store.messages.addMessage(created.id, claudeToolUseMessage('write', writeInput, 'Write'))
        const updated = store.sessions.updateSessionAgentState(created.id, agentState, created.agentStateVersion, 'default')
        expect(updated).toEqual({ result: 'success', version: created.agentStateVersion + 1, value: agentState })
        store.close()
    })

    it('keeps marked AskUserQuestion inputs when the stored call was truncated', () => {
        const store = makeStore()
        const question = { questions: [{ question: 'x'.repeat(70_000), options: [{ label: 'A' }] }] }
        const agentState = {
            requests: {},
            completedRequests: {
                answered: { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, status: 'approved' }
            }
        }
        const created = store.sessions.getOrCreateSession('truncated-question', { path: '/tmp/p', host: 'h', flavor: 'claude' }, agentState, 'default')
        store.messages.addMessage(created.id, claudeToolUseMessage('answered', question))
        const updated = store.sessions.updateSessionAgentState(created.id, agentState, created.agentStateVersion, 'default')
        expect(updated).toEqual({ result: 'success', version: created.agentStateVersion + 1, value: agentState })
        store.close()
    })

    it('keeps an unmarked ACP Edit approval under Claude metadata', () => {
        const store = makeStore()
        const agentState = {
            requests: {},
            completedRequests: {
                edit: {
                    tool: 'Edit',
                    arguments: { file_path: '/repo/file.ts', old_string: 'before', new_string: 'after' },
                    status: 'approved'
                }
            }
        }
        const created = store.sessions.getOrCreateSession('acp-edit', { path: '/tmp/p', host: 'h', flavor: 'claude' }, agentState, 'default')
        expect(created.agentState).toEqual(agentState)

        const updated = store.sessions.updateSessionAgentState(created.id, agentState, created.agentStateVersion, 'default')
        expect(updated).toEqual({ result: 'success', version: created.agentStateVersion + 1, value: agentState })

        const mismatch = store.sessions.updateSessionAgentState(created.id, agentState, created.agentStateVersion + 99, 'default')
        expect(mismatch).toEqual({ result: 'version-mismatch', version: created.agentStateVersion + 1, value: agentState })
        store.close()
    })

    it('keeps Codex MCP and other non-Claude approval arguments', () => {
        const store = makeStore()
        const agentState = {
            requests: {},
            completedRequests: {
                patch: { tool: 'CodexPatch', arguments: { message: 'needs write access', grantRoot: '/repo' }, status: 'approved' },
                bash: { tool: 'CodexBash', arguments: { message: 'network', command: ['curl', 'x'], cwd: '/repo' }, status: 'approved' },
                perm: { tool: 'CodexPermission', arguments: { message: 'why', cwd: '/repo', permissions: { network: true } }, status: 'approved' },
                mcp: { tool: 'search_issues', arguments: {
                    message: 'Allow GitHub search?',
                    serverName: 'github',
                    toolTitle: 'Search issues',
                    toolDescription: 'Search GitHub issues',
                    toolParams: { query: 'is:open bug' },
                    toolParamsDisplay: { query: 'is:open bug' }
                }, status: 'approved' },
                other: { tool: 'Bash', arguments: { command: 'ls' }, status: 'approved' }
            }
        }
        const created = store.sessions.getOrCreateSession('codex-approvals', { path: '/tmp/p', host: 'h', flavor: 'codex' }, agentState, 'default')
        expect(created.agentState).toEqual(agentState)

        const updated = store.sessions.updateSessionAgentState(created.id, agentState, created.agentStateVersion, 'default')
        expect(updated).toEqual({ result: 'success', version: created.agentStateVersion + 1, value: agentState })

        const mismatch = store.sessions.updateSessionAgentState(created.id, agentState, created.agentStateVersion + 99, 'default')
        expect(mismatch).toEqual({ result: 'version-mismatch', version: created.agentStateVersion + 1, value: agentState })
        store.close()
    })
})
