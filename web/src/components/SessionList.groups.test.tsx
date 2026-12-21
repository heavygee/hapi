import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

const PROJECT_PATH = '/work/proj'

afterEach(() => {
    cleanup()
    localStorage.clear()
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
})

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
        model: null,
        effort: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        ...overrides,
    }
}

function groupSessions(memberOverrides: Partial<SessionSummary> = {}): SessionSummary[] {
    return [
        makeSession({
            id: 'leader',
            active: true,
            updatedAt: 300,
            metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
        }),
        makeSession({
            id: 'member-a',
            active: true,
            updatedAt: 200,
            metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
            ...memberOverrides,
        }),
        makeSession({
            id: 'member-b',
            active: true,
            updatedAt: 100,
            metadata: { path: '/work/other', name: 'Update docs', flavor: 'claude', groupLeaderId: 'leader' },
        }),
    ]
}

function renderList(sessions: SessionSummary[], selectedSessionId: string | null = null) {
    return render(
        <QueryClientProvider
            client={new QueryClient({
                defaultOptions: {
                    queries: { retry: false },
                    mutations: { retry: false },
                },
            })}
        >
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={sessions}
                        selectedSessionId={selectedSessionId}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        renderHeader={false}
                        api={null}
                        blockedSectionEnabled
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

describe('SessionList session groups', () => {
    it('folds members under their leader and opens them on request', () => {
        renderList(groupSessions())

        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Fix login/ })).not.toBeInTheDocument()
        // The member in another directory does not get a folder of its own.
        expect(screen.queryByTitle('/work/other')).not.toBeInTheDocument()

        const toggle = screen.getByRole('button', { name: /2 members/ })
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        // The summary is the leader row's own line, beside (not inside) its button.
        expect(toggle.closest('[data-session-row-id]')).toHaveAttribute('data-session-row-id', 'leader')
        expect(screen.getByRole('button', { name: /Release leader/ })).not.toContainElement(toggle)
        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'true')

        const members = within(screen.getByTestId('session-group-members'))
        expect(members.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(members.getByRole('button', { name: /Update docs/ })).toBeInTheDocument()
        // A member working elsewhere says where.
        expect(members.getByText('work/other')).toBeInTheDocument()
        // Members are single rows: no member carries a group line of its own.
        expect(screen.getAllByTestId('session-group-summary')).toHaveLength(1)

        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
    })

    it('keeps a waiting member nested under its folded leader, with a roll-up badge and a Blocked index reference (tiann/hapi#2730 amendment)', () => {
        renderList(groupSessions({ pendingRequestsCount: 1, pendingRequestKinds: ['permission'] }))

        // A pending permission request is one of the things sessionIsBlocked
        // counts, so member-a is both a group member and blocked — nothing
        // relocates it (reverted from the original #2730 fix): it stays
        // nested under its leader exactly like any other member, the
        // leader's roll-up shows "blocked" rather than the narrower
        // "waiting" (a blocked member outranks a merely-waiting one in the
        // same badge slot), and the index — if enabled — only references it.
        const toggle = screen.getByRole('button', { name: /2 members\b/ })
        expect(toggle).toHaveTextContent(/blocked/)
        expect(toggle).not.toHaveTextContent(/waiting/)
        fireEvent.click(toggle)
        expect(within(screen.getByTestId('session-group-members')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(within(screen.getByTestId('blocked-section')).getByTestId('blocked-reference-row')).toBeInTheDocument()
    })

    it('keeps the leader as the container of a member that matches a search', () => {
        renderList(groupSessions())

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'login' } })

        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /1 member\b/ })).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Update docs/ })).not.toBeInTheDocument()
    })

    it('shows a matching member even after its list was folded by hand', () => {
        renderList(groupSessions())
        const toggle = () => screen.getByRole('button', { name: /\d+ members?\b/ })
        fireEvent.click(toggle())
        fireEvent.click(toggle())
        expect(toggle()).toHaveAttribute('aria-expanded', 'false')

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'login' } })
        expect(screen.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()

        // A fold made during the search does not outlive it.
        // (Folded rows stay mounted until the close transition ends.)
        fireEvent.click(toggle())
        expect(toggle()).toHaveAttribute('aria-expanded', 'false')
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'docs' } })
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: '' } })
        expect(toggle()).toHaveAttribute('aria-expanded', 'false')
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'login' } })
        expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    })

    it('ranks a leader by its best matching member', () => {
        renderList([
            // Weak match: the query only appears in the path.
            makeSession({ id: 'path-only', updatedAt: 900, metadata: { path: PROJECT_PATH + '/zebra', name: 'Unrelated', flavor: 'claude' } }),
            makeSession({ id: 'leader', updatedAt: 300, metadata: { path: PROJECT_PATH + '/zebra', name: 'Release leader', flavor: 'claude' } }),
            makeSession({ id: 'weak-member', updatedAt: 800, metadata: { path: PROJECT_PATH + '/zebra', name: 'Other work', flavor: 'claude', groupLeaderId: 'leader' } }),
            makeSession({ id: 'exact-member', updatedAt: 100, metadata: { path: PROJECT_PATH + '/zebra', name: 'zebra', flavor: 'claude', groupLeaderId: 'leader' } }),
        ])

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'zebra' } })

        const rows = screen.getAllByRole('button')
            .map(row => row.closest('[data-session-row-id]')?.getAttribute('data-session-row-id'))
            .filter((id, index, all): id is string => Boolean(id) && all.indexOf(id) === index)
        expect(rows).toEqual(['leader', 'exact-member', 'weak-member', 'path-only'])
    })

    it('keeps a quiet leader in the folder preview while a blocked member stays nested, referenced from Blocked (tiann/hapi#2730 amendment)', () => {
        localStorage.setItem('hapi-session-preview-limit', '1')
        const waiting = { active: true, pendingRequestsCount: 1, pendingRequestKinds: ['permission' as const] }
        renderList([
            makeSession({ id: 'newer', active: true, updatedAt: 900, metadata: { path: PROJECT_PATH, name: 'Newer row', flavor: 'claude' } }),
            makeSession({ id: 'leader', updatedAt: 300, metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' } }),
            makeSession({ id: 'member', updatedAt: 100, ...waiting, metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' } }),
        ])

        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        // The member is blocked (a pending permission request) but nothing
        // relocates it: it stays nested under the leader, foldable exactly
        // like any other member, with the index only pointing at it.
        const toggle = screen.getByRole('button', { name: /1 member\b/ })
        expect(toggle).toHaveTextContent(/blocked/)
        fireEvent.click(toggle)
        expect(within(screen.getByTestId('session-group-members')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(within(screen.getByTestId('blocked-section')).getByTestId('blocked-reference-row')).toBeInTheDocument()
    })

    it('opens the folder of an inactive leader whose member is active', () => {
        renderList([
            makeSession({ id: 'leader', updatedAt: 300, metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' } }),
            makeSession({ id: 'member', active: true, updatedAt: 100, metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' } }),
        ])

        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
    })

    it('lists a project-pinned member before newer members', () => {
        const sessions = groupSessions()
        sessions[2] = { ...sessions[2]!, pinned: true }
        renderList(sessions)

        fireEvent.click(screen.getByRole('button', { name: /\d+ members?\b/ }))

        const rows = within(screen.getByTestId('session-group-members')).getAllByRole('button')
            .map(row => row.closest('[data-session-row-id]')?.getAttribute('data-session-row-id'))
            .filter((id, index, all): id is string => Boolean(id) && all.indexOf(id) === index)
        expect(rows).toEqual(['member-b', 'member-a'])
    })

    it('opens the member list that holds the selected session', () => {
        renderList(groupSessions(), 'member-a')

        expect(screen.getByRole('button', { name: /2 members/ })).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
    })

    it('keeps a blocked leader in its usual spot, with its non-blocked member still nested and an index reference alongside (tiann/hapi#2730 amendment)', () => {
        renderList([
            makeSession({
                id: 'leader',
                active: false,
                updatedAt: 300,
                metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
            makeSession({
                id: 'member-a',
                active: true,
                updatedAt: 200,
                metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
            }),
        ])

        // Nothing relocates the leader any more: it renders in its usual
        // directory spot, member-a stays nested under it exactly as before
        // (the active member keeps the group open by default), and the
        // Blocked index — if enabled — only points at the leader.
        expect(screen.queryByTestId('blocked-section')).not.toBeNull()
        const leaderRow = screen.getAllByRole('button', { name: /Release leader/ })
        expect(leaderRow.length).toBeGreaterThanOrEqual(1)
        fireEvent.click(screen.getByRole('button', { name: /1 member\b/ }))
        expect(within(screen.getByTestId('session-group-members')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(within(screen.getByTestId('blocked-section')).getByTestId('blocked-reference-row')).toBeInTheDocument()
    })

    it('keeps a blocked member nested under its non-blocked leader, roll-up badge and index reference alongside (tiann/hapi#2730 amendment)', () => {
        renderList([
            makeSession({
                id: 'leader',
                active: true,
                updatedAt: 300,
                metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
            }),
            makeSession({
                id: 'member-a',
                active: false,
                updatedAt: 200,
                metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
        ])

        // The blocked member renders once, nested under its leader exactly
        // like any other member — the leader's roll-up badge says so, and
        // the index only adds a reference alongside, never a second copy.
        const toggle = screen.getByRole('button', { name: /1 member\b/ })
        expect(toggle).toHaveTextContent(/blocked/)
        fireEvent.click(toggle)
        expect(within(screen.getByTestId('session-group-members')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(within(screen.getByTestId('blocked-section')).getByTestId('blocked-reference-row')).toBeInTheDocument()
    })

    it('counts a blocked member in a globally-pinned leader\'s own member roll-up, not excluded (tiann/hapi#2730 amendment)', () => {
        renderList([
            makeSession({
                id: 'leader',
                globalPinned: true,
                active: true,
                updatedAt: 300,
                metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
            }),
            makeSession({
                id: 'member-a',
                active: true,
                updatedAt: 200,
                metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
            }),
            makeSession({
                id: 'member-b',
                active: false,
                updatedAt: 100,
                metadata: { path: PROJECT_PATH, name: 'Update docs', flavor: 'claude', groupLeaderId: 'leader' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
        ])

        // The leader lives in Pinned, unaffected. Both members stay nested
        // — nothing excludes the blocked one any more — so the roll-up
        // reports both and flags one as blocked, same as it would for any
        // other leader's summary.
        const pinned = within(screen.getByTestId('pinned-section'))
        expect(pinned.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        const toggle = pinned.getByRole('button', { name: /2 members\b/ })
        expect(toggle).toHaveTextContent(/blocked/)
        expect(within(screen.getByTestId('blocked-section')).getByRole('button', { name: /Update docs/ })).toBeInTheDocument()
    })

    it('reveals a blocked member whose leader sits in a collapsed Running section (tiann/hapi#2730 amendment)', () => {
        // `bucketRunningGroups` only ever pushes a LEADER into a running
        // bucket, never a member directly — a reveal that checked the
        // MEMBER's own id against that bucket never found it, so clicking
        // the member's Blocked-index reference silently did nothing.
        // jsdom ships no `scrollIntoView` at all.
        Element.prototype.scrollIntoView = vi.fn()
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        renderList([
            makeSession({
                id: 'leader',
                active: true,
                thinking: true,
                updatedAt: 300,
                metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
            }),
            makeSession({
                id: 'member-a',
                active: false,
                updatedAt: 200,
                metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
        ])

        // Collapse Running (open by default) so the reveal has something to
        // do. `.collapsible-panel` only unmounts its children once a CSS
        // transition settles (not simulated in jsdom), so `aria-expanded`
        // on the section header is the collapsed signal here — same
        // convention as the other toggle tests in this file.
        const runningHeader = screen.getByTitle('In progress')
        fireEvent.click(runningHeader)
        expect(runningHeader).toHaveAttribute('aria-expanded', 'false')

        fireEvent.click(within(screen.getByTestId('blocked-section')).getByTestId('blocked-reference-row'))

        expect(runningHeader).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(within(screen.getByTestId('session-group-members')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
    })

    it('keeps a blocked row visible past the directory preview limit, and still scrolls/flashes it on reveal (tiann/hapi#2730 amendment)', () => {
        // Cold review Major 2 (heavygee/hapi#386): with the index off, a
        // notify-footer blocker past a directory group's preview cap had NO
        // signal anywhere — `rowHasWaitingMember` (the group's `isRequired`
        // predicate) only covered a live waiting MEMBER, not the session's
        // own blocked state. It now also checks `sessionIsBlocked`, so a
        // blocked row is never trimmed by the cap in the first place —
        // unlike this test's previous premise ("beyond the cap until
        // revealed"), which the fix below made structurally impossible for
        // every real reveal target (every target of this pathway IS a
        // blocked session).
        const scrollIntoViewMock = vi.fn()
        Element.prototype.scrollIntoView = scrollIntoViewMock
        localStorage.setItem('hapi-session-preview-limit', '1')
        renderList([
            makeSession({ id: 'newer', active: true, updatedAt: 900, metadata: { path: PROJECT_PATH, name: 'Newer row', flavor: 'claude' } }),
            makeSession({
                id: 'older-blocked',
                active: false,
                updatedAt: 100,
                metadata: { path: PROJECT_PATH, name: 'Older blocked row', flavor: 'claude' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
        ])

        // Already present, with no click and no reveal — the preview cap
        // (limit 1, two sessions in the group) never trims it.
        expect(document.querySelector('[data-session-row-id="older-blocked"]')).not.toBeNull()

        // The row existing and the row having been REVEALED (scrolled to,
        // flash-highlighted) are different claims — assert the effect's own
        // side effects fire too, not just that the row was already there.
        fireEvent.click(within(screen.getByTestId('blocked-section')).getByTestId('blocked-reference-row'))

        const row = document.querySelector('[data-session-row-id="older-blocked"]')
        expect(row).not.toBeNull()
        expect(scrollIntoViewMock).toHaveBeenCalled()
        const button = row?.querySelector('[data-session-id="older-blocked"]:not([data-blocked-reference])')
        expect(button?.className).toMatch(/ring-2/)
    })

    it('expands Pinned when revealing a blocked member of a globally pinned leader (tiann/hapi#2730 amendment)', () => {
        // The clicked session's OWN `globalPinned` flag is false for a
        // normally nested member — only the leader carries it — so a
        // reveal that checked only the clicked id never expanded Pinned.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([
            makeSession({
                id: 'leader',
                globalPinned: true,
                active: true,
                updatedAt: 300,
                metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
            }),
            makeSession({
                id: 'member-a',
                active: false,
                updatedAt: 200,
                metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
        ])

        const pinnedHeader = screen.getByTitle('Pinned sessions')
        fireEvent.click(pinnedHeader)
        expect(pinnedHeader).toHaveAttribute('aria-expanded', 'false')

        fireEvent.click(within(screen.getByTestId('blocked-section')).getByTestId('blocked-reference-row'))

        expect(pinnedHeader).toHaveAttribute('aria-expanded', 'true')
        expect(within(screen.getByTestId('pinned-section')).getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(within(screen.getByTestId('session-group-members')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
    })

    it('reveals a blocked row the jump pill had to clear a search filter to reach (tiann/hapi#2730 amendment)', () => {
        // `jumpToNextBlocked` clears the search query via a state setter,
        // then (previously) called the reveal synchronously in the SAME
        // call — but `groups` is a `useMemo` over THIS render's not-yet-
        // cleared search state, so a target the search filtered out was
        // also absent from `groups` on that exact call, and the reveal
        // silently found nothing to expand.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([
            makeSession({ id: 'matches-search', active: true, updatedAt: 900, metadata: { path: '/work/other-proj', name: 'login helper', flavor: 'claude' } }),
            makeSession({
                id: 'filtered-out-blocked',
                active: false,
                updatedAt: 100,
                metadata: { path: PROJECT_PATH, name: 'Totally unrelated name', flavor: 'claude' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
        ])

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'login' } })
        expect(document.querySelector('[data-session-row-id="filtered-out-blocked"]')).toBeNull()

        fireEvent.click(screen.getByTestId('blocked-jump-pill'))

        expect(document.querySelector('[data-session-row-id="filtered-out-blocked"]')).not.toBeNull()
    })

    it('counts only the members the current filter shows', () => {
        localStorage.setItem('hapi-session-list-status', 'active')
        const archived = (session: SessionSummary): SessionSummary => ({
            ...session,
            active: false,
            metadata: { ...session.metadata!, lifecycleState: 'archived' },
        })
        const [leader, memberA, memberB] = groupSessions() as [SessionSummary, SessionSummary, SessionSummary]

        // Every member archived: no count for rows the Active view cannot show.
        const view = renderList([leader, archived(memberA), archived(memberB)])
        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(screen.queryByTestId('session-group-summary')).not.toBeInTheDocument()
        view.unmount()

        renderList([leader, memberA, archived(memberB)])
        expect(screen.getByRole('button', { name: /1 member\b/ })).toBeInTheDocument()
    })
})

function openLeaderMenu() {
    const row = screen.getByRole('button', { name: /Release leader/ })
    fireEvent.mouseDown(row, { button: 2, clientX: 10, clientY: 10 })
    fireEvent.mouseUp(row, { button: 2, clientX: 10, clientY: 10 })
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 })
}

describe('SessionList dissolve group', () => {
    const openDissolve = () => {
        openLeaderMenu()
        fireEvent.click(screen.getByRole('menuitem', { name: 'Dissolve group' }))
    }

    function renderWithApi(
        sessions: SessionSummary[],
        archiveSession: (id: string) => Promise<void>,
        // What the hub lists when the leader's turn comes. By default, the
        // sessions whose archive succeeded read as archived.
        getSessionsOverride?: () => Promise<{ sessions: SessionSummary[] }>
    ) {
        const done = new Set<string>()
        const requestArchive = archiveSession
        archiveSession = async (id) => {
            await requestArchive(id)
            done.add(id)
        }
        const getSessions = getSessionsOverride
            ?? (async () => ({ sessions: sessions.map(session => done.has(session.id) ? archived(session) : session) }))
        return render(
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={sessions}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={{ archiveSession, getSessions, getReadStateScope: () => 'test' } as never}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
    }

    it('warns about what it interrupts, then archives the members before the leader', async () => {
        const archived: string[] = []
        const sessions = groupSessions({ thinking: true })
        sessions[2] = {
            ...sessions[2]!,
            metadata: { ...sessions[2]!.metadata!, worktree: { basePath: '/work/other', branch: 'docs', name: 'docs' } },
        }
        // An archived member has nothing left to stop.
        sessions.push(makeSession({
            id: 'member-done',
            metadata: { path: PROJECT_PATH, name: 'Done earlier', flavor: 'claude', groupLeaderId: 'leader', lifecycleState: 'archived' },
        }))
        renderWithApi(sessions, async (id) => { archived.push(id) })

        openDissolve()
        const dialog = within(screen.getByRole('dialog'))
        expect(dialog.getByText(/Archive the 3 running sessions of the group led by "Release leader"\?/)).toBeInTheDocument()
        expect(dialog.getByText(/1 still working\./)).toBeInTheDocument()
        expect(dialog.getByText(/1 in a worktree/)).toBeInTheDocument()

        fireEvent.click(dialog.getByRole('button', { name: 'Archive' }))
        await vi.waitFor(() => expect(archived).toHaveLength(3))
        expect(archived.slice(0, 2).sort()).toEqual(['member-a', 'member-b'])
        expect(archived[2]).toBe('leader')
    })

    it('keeps the leader running when a member cannot be archived', async () => {
        const attempted: string[] = []
        renderWithApi(groupSessions(), async (id) => {
            attempted.push(id)
            if (id === 'member-a') throw new Error('runner reports the session is still alive')
        })

        openDissolve()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))

        // The dialog closes once the whole run, leader step included, has settled.
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        expect(attempted.sort()).toEqual(['member-a', 'member-b'])
    })

    it('retries a member whose archive failed even after it shows as archived', async () => {
        const attempted: string[] = []
        let failMember = true
        const sessions = groupSessions()
        const view = renderWithApi(sessions, async (id) => {
            attempted.push(id)
            if (id === 'member-a' && failMember) throw new Error('cleanup not confirmed')
        })
        const dissolve = async () => {
            openDissolve()
            fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
            await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        }
        await dissolve()
        expect(attempted).not.toContain('leader')

        // Both members now read as archived; member-a's cleanup was never confirmed.
        const archivedMember = (session: SessionSummary): SessionSummary => ({
            ...session, active: false, metadata: { ...session.metadata!, lifecycleState: 'archived' },
        })
        const next = [sessions[0]!, archivedMember(sessions[1]!), archivedMember(sessions[2]!)]
        view.rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={next}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={{
                                archiveSession: async (id: string) => { attempted.push(id) },
                                getSessions: async () => ({ sessions: next }),
                                getReadStateScope: () => 'test',
                            } as never}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        failMember = false
        attempted.length = 0
        await dissolve()

        expect(attempted).toEqual(['member-a', 'leader'])
    })

    it('keeps the leader running when a member joined during the dissolve', async () => {
        const attempted: string[] = []
        const sessions = groupSessions()
        const joined = makeSession({
            id: 'member-late',
            active: true,
            metadata: { path: PROJECT_PATH, name: 'Spawned late', flavor: 'claude', groupLeaderId: 'leader' },
        })
        renderWithApi(sessions, async (id) => { attempted.push(id) }, async () => ({ sessions: [...sessions, joined] }))

        openDissolve()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

        expect(attempted.sort()).toEqual(['member-a', 'member-b'])
    })

    const archived = (session: SessionSummary): SessionSummary => ({
        ...session, active: false, metadata: { ...session.metadata!, lifecycleState: 'archived' },
    })
    const confirmDissolve = async () => {
        openDissolve()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    }

    it('keeps the leader running when an archived member was reopened meanwhile', async () => {
        const attempted: string[] = []
        const sessions = groupSessions()
        // Reopen reuses the session id, so the hub lists member-a as live again.
        renderWithApi(sessions, async (id) => { attempted.push(id) }, async () => ({
            sessions: [sessions[0]!, sessions[1]!, archived(sessions[2]!)],
        }))

        await confirmDissolve()

        expect(attempted.sort()).toEqual(['member-a', 'member-b'])
    })

    it('still retries an unconfirmed member when browser storage cannot be written', async () => {
        const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('quota', 'QuotaExceededError')
        })
        const [leader, memberA, memberB] = groupSessions()
        const view = renderWithApi([leader!, memberA!, memberB!], async (id) => {
            if (id === 'member-a') throw new Error('cleanup not confirmed')
        })
        try {
            await confirmDissolve()
        } finally {
            setItem.mockRestore()
        }

        view.unmount()
        const attempted: string[] = []
        renderWithApi([leader!, archived(memberA!), archived(memberB!)], async (id) => { attempted.push(id) })
        await confirmDissolve()

        expect(attempted).toEqual(['member-a', 'leader'])
    })

    it('keeps the leader running while a newly spawned member is still starting', async () => {
        const attempted: string[] = []
        const sessions = groupSessions()
        // The hub creates the row before the member's agent connects.
        const starting = makeSession({
            id: 'member-starting',
            createdAt: Date.now(),
            metadata: { path: PROJECT_PATH, flavor: 'claude', groupLeaderId: 'leader' },
        })
        renderWithApi(sessions, async (id) => { attempted.push(id) }, async () => ({ sessions: [...sessions, starting] }))

        await confirmDissolve()

        expect(attempted.sort()).toEqual(['member-a', 'member-b'])
    })

    it('retries an unconfirmed member archive after a reload', async () => {
        localStorage.setItem('hapi.dissolve-unconfirmed.v1:test', JSON.stringify({ leader: ['member-a'] }))
        const attempted: string[] = []
        const [leader, memberA, memberB] = groupSessions()
        renderWithApi([leader!, archived(memberA!), archived(memberB!)], async (id) => { attempted.push(id) })

        await confirmDissolve()

        expect(attempted).toEqual(['member-a', 'leader'])
        expect(localStorage.getItem('hapi.dissolve-unconfirmed.v1:test')).toBe('{}')
    })

    it('keeps a retry for a leader whose archive was not confirmed', async () => {
        const sessions = groupSessions()
        const view = renderWithApi(sessions, async (id) => {
            if (id === 'leader') throw new Error('cleanup not confirmed')
        })
        await confirmDissolve()
        expect(JSON.parse(localStorage.getItem('hapi.dissolve-unconfirmed.v1:test')!)).toEqual({ leader: ['leader'] })

        // The whole group now reads as archived, yet the leader is still owed a retry.
        view.unmount()
        const attempted: string[] = []
        renderWithApi(sessions.map(archived), async (id) => { attempted.push(id) })
        // A folder of archived sessions starts folded.
        fireEvent.click(screen.getByTitle(PROJECT_PATH))
        await confirmDissolve()

        expect(attempted).toEqual(['leader'])
        openLeaderMenu()
        expect(screen.getByRole('menu')).toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Dissolve group' })).not.toBeInTheDocument()
    })

    it('stays available when no member is nested under the leader', () => {
        const sessions = groupSessions()
        sessions[1] = { ...sessions[1]!, globalPinned: true }
        sessions[2] = { ...sessions[2]!, globalPinned: true }
        renderWithApi(sessions, async () => {})

        // No toggle: nothing is nested, but the leader still says it leads a group.
        expect(screen.queryByRole('button', { name: /\d+ members?\b/ })).not.toBeInTheDocument()
        expect(screen.getByTestId('session-group-summary')).toHaveTextContent('2 members')
        openDissolve()
        expect(within(screen.getByRole('dialog')).getByText(/Archive the 3 running sessions/)).toBeInTheDocument()
    })

    it('offers no dissolve on a running leader whose members are all archived', () => {
        const [leader, ...members] = groupSessions()
        renderWithApi([leader!, ...members.map(archived)], async () => {})

        openLeaderMenu()
        expect(screen.getByRole('menu')).toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Dissolve group' })).not.toBeInTheDocument()
    })

    it('keeps dissolve on a running leader while its only remaining member is starting', () => {
        const [leader, ...members] = groupSessions()
        const starting = makeSession({
            id: 'member-starting',
            createdAt: Date.now(),
            metadata: { path: PROJECT_PATH, flavor: 'claude', groupLeaderId: 'leader' },
        })
        renderWithApi([leader!, ...members.map(archived), starting], async () => {})

        openLeaderMenu()
        expect(screen.getByRole('menuitem', { name: 'Dissolve group' })).toBeInTheDocument()
    })

    it('keeps dissolve on a running leader that is owed an archive retry', () => {
        localStorage.setItem('hapi.dissolve-unconfirmed.v1:test', JSON.stringify({ leader: ['leader'] }))
        const [leader, ...members] = groupSessions()
        renderWithApi([leader!, ...members.map(archived)], async () => {})

        openLeaderMenu()
        expect(screen.getByRole('menuitem', { name: 'Dissolve group' })).toBeInTheDocument()
    })

    it('offers nothing to dissolve once the whole group is archived', () => {
        const archivedGroup = groupSessions().map(session => ({
            ...session,
            active: false,
            metadata: { ...session.metadata!, lifecycleState: 'archived' },
        }))
        renderWithApi(archivedGroup, async () => {})
        // A folder of archived sessions starts folded.
        fireEvent.click(screen.getByTitle(PROJECT_PATH))

        openLeaderMenu()
        expect(screen.getByRole('menu')).toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Dissolve group' })).not.toBeInTheDocument()
    })
})

describe('SessionList session drag', () => {
    it('lets a session with a conversation be dragged as a mention', () => {
        renderList([
            makeSession({ id: 'chat', hasConversationContent: true, metadata: { path: PROJECT_PATH, name: 'Fix login' } }),
            makeSession({ id: 'empty', active: true, metadata: { path: PROJECT_PATH, name: 'Empty stub' } }),
        ])
        expect(screen.getByRole('button', { name: /Empty stub/ })).toHaveAttribute('draggable', 'false')

        const row = screen.getByRole('button', { name: /Fix login/ })
        expect(row).toHaveAttribute('draggable', 'true')
        const setData = vi.fn()
        fireEvent.dragStart(row, { dataTransfer: { setData } })
        expect(setData).toHaveBeenCalledWith(
            'application/x-hapi-session-mention',
            JSON.stringify({ id: 'chat', title: 'Fix login' })
        )
    })
})
