import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { BLOCKED_NOTIFY_STALE_MS } from '@hapi/protocol'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

/**
 * The session's one real row's interactive button — never the Blocked
 * index's reference row, which also carries `data-session-id` for the jump
 * pill but has none of the real row's context menu / action wiring
 * (tiann/hapi#2730 amendment). `data-session-row-id` only ever lands on the
 * real row's wrapper, so scoping the lookup through it is unambiguous.
 */
function realRow(sessionId: string): HTMLElement | null {
    return document.querySelector(`[data-session-row-id="${sessionId}"] [data-session-id="${sessionId}"]`)
}

afterEach(() => {
    cleanup()
    localStorage.removeItem('hapi-session-preview-limit')
    localStorage.removeItem('hapi-pin-in-progress-sessions')
    localStorage.removeItem('hapi-session-list-status')
    localStorage.removeItem('hapi-session-list-unread-only')
    localStorage.removeItem('hapi-session-list-machine-filter')
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
})

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: Date.now(),
        metadata: { path: '/home/ubuntu', name: overrides.id, flavor: 'claude' },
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

function blocked(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
    return makeSession({
        id,
        lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
        ...overrides
    })
}

function pending(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
    return makeSession({
        id,
        active: true,
        pendingRequestsCount: 1,
        pendingRequestKinds: ['permission'],
        pendingRequests: [{ id: `${id}-r1`, kind: 'permission', tool: 'Bash', since: Date.now() }],
        ...overrides
    })
}

function renderList(sessions: SessionSummary[]) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    const wrap = (children: ReactNode) => (
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>{children}</I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    return render(wrapList(sessions, wrap))
}

// `blockedSectionEnabled` deliberately left off — `renderList` hardcodes it
// on, which cannot tell apart "no signal because the gate works" from "no
// signal because the gate was never wired in" (cold review Major 4).
function renderListFlagOff(sessions: SessionSummary[]) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={sessions}
                        selectedSessionId={null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        api={null}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

function renderListWithApi(sessions: SessionSummary[], api: unknown) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={sessions}
                        selectedSessionId={null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        api={api as never}
                        blockedSectionEnabled
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

let lastWrap: ((children: ReactNode) => ReactNode) | null = null

function wrapList(
    sessions: SessionSummary[],
    wrap?: (children: ReactNode) => ReactNode
): ReactNode {
    if (wrap) lastWrap = wrap
    const apply = wrap ?? lastWrap
    if (!apply) throw new Error('renderList must run first')
    return apply(
        <SessionList
            sessions={sessions}
            selectedSessionId={null}
            onSelect={vi.fn()}
            onNewSession={vi.fn()}
            onRefresh={vi.fn()}
            isLoading={false}
            api={null}
            blockedSectionEnabled
        />
    )
}

/**
 * Skip the offscreen toolbar measure clone (#2039 measure-actions tip).
 *
 * The soup renders a hidden measuring copy of the toolbar, so two nodes carry
 * this test id. Upstream has no measure clone, which is why its own tests query
 * the pill directly — do not "simplify" these helpers away.
 */
function visibleBlockedJumpPills(): HTMLElement[] {
    return screen.queryAllByTestId('blocked-jump-pill').filter(
        (el) => el.closest('[data-testid="session-toolbar-measure"]') == null
    )
}

function visibleBlockedJumpPill(): HTMLElement {
    const pills = visibleBlockedJumpPills()
    expect(pills).toHaveLength(1)
    return pills[0]!
}

describe('SessionList blocked chrome (#1717)', () => {
    it('indexes a blocked session with a reference, and its real row keeps the rail and chip (tiann/hapi#2730 amendment)', () => {
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        // Both sessions are inactive and share a directory, so the group
        // starts collapsed (unrelated to this amendment) — expand it to
        // reach the real row.
        fireEvent.click(screen.getByTitle('/home/ubuntu'))

        // The index itself: a pointer, not a second copy of the row.
        const section = screen.getByTestId('blocked-section')
        expect(section.querySelector('[role="button"]')?.getAttribute('title')).toBe('Blocked')
        expect(within(section).getAllByTestId('blocked-reference-row')).toHaveLength(1)

        // The real row stays in its own directory group, unaffected, and
        // still carries the rail + chip exactly as before this amendment.
        // `data-session-row-id` only ever lands on the real row — the
        // reference row above carries `data-session-id` but not this — so
        // it stays unambiguous without needing a `:not()` exclusion.
        const rowWrapper = document.querySelector('[data-session-row-id="stuck-one"]') as HTMLElement
        const button = rowWrapper.querySelector('[data-session-id="stuck-one"]')
        expect(button?.getAttribute('data-session-blocked')).toBe('active')
        // The rail lives on the outer row shell here, not on the focusable
        // control — hapi#238 split those concerns.
        expect(rowWrapper.className).toContain('border-[var(--app-badge-warning-text)]')
        expect(within(rowWrapper).getAllByTestId('session-blocked-chip')).toHaveLength(1)
    })

    it('keeps a blocked-but-connected session in the in-progress pin, indexed but not relocated (tiann/hapi#2730 amendment)', () => {
        // Pre-amendment, a blocked-but-connected agent was excluded from the
        // pin and floated to Blocked instead — the exact relocation this PR
        // removes. It now stays in In progress, its real row unaffected,
        // with the Blocked index holding a reference alongside it.
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        renderList([
            blocked('stuck-one', { active: true }),
            makeSession({ id: 'busy-one', active: true, thinking: true })
        ])

        expect(screen.getByTitle('In progress')).toBeTruthy()
        // One real row's chip ('stuck-one') — 'busy-one' is not blocked.
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(1)
        // Real row (In progress) + index reference (Blocked) — two nodes,
        // not the duplication this test used to guard against: one is a
        // pointer, not a second copy of the row.
        expect(document.querySelectorAll('[data-session-id="stuck-one"]')).toHaveLength(2)
        expect(document.querySelector('[data-session-row-id="stuck-one"]')).toBeTruthy()
        expect(within(screen.getByTestId('blocked-section')).getByTestId('blocked-reference-row')).toBeTruthy()
        expect(document.querySelectorAll('[data-session-id="busy-one"]')).toHaveLength(1)
    })

    it('renders no index and no jump pill with the setting off, while the real row keeps its chip (tiann/hapi#2730 amendment, cold review Major 4)', () => {
        // Every other test in this file renders through `renderList`, which
        // hardcodes `blockedSectionEnabled` on — none of them can tell apart
        // "the gate works" from "the gate was never wired in". Render
        // directly instead, with the prop left off entirely so the
        // component's own default (false) is what's under test.
        renderListFlagOff([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(screen.queryByTestId('blocked-jump-pill')).toBeNull()

        // Dropping the `blockedSectionEnabled &&` guard anywhere would pass
        // every assertion above (there would just be nothing to find) — the
        // real row's own chip is what actually proves the gate ran rather
        // than nothing having rendered at all.
        fireEvent.click(screen.getByTitle('/home/ubuntu'))
        const rowWrapper = document.querySelector('[data-session-row-id="stuck-one"]') as HTMLElement
        const button = rowWrapper.querySelector('[data-session-id="stuck-one"]')
        expect(button?.getAttribute('data-session-blocked')).toBe('active')
        expect(within(rowWrapper).getAllByTestId('session-blocked-chip')).toHaveLength(1)
    })

    it('surfaces an attention dot on the collapsed In progress header when the index is off (cold review pass 3, tiann/hapi#386)', () => {
        // With blockedSectionEnabled off, a blocked session pinned into
        // in-progress has no other signal once this header's own row
        // unmounts on collapse — the pulse dot is generic activity, not
        // attention, and the jump pill is gone along with the index.
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        renderListFlagOff([blocked('stuck-one', {
            active: true,
            pendingRequestsCount: 1,
            pendingRequestKinds: ['permission'],
            pendingRequests: [{ id: 'stuck-one-r1', kind: 'permission', tool: 'Bash', since: Date.now() }]
        })])

        expect(screen.queryByTestId('running-section-attention-dot')).toBeNull()
        fireEvent.click(screen.getByTitle('In progress'))
        expect(screen.getByTestId('running-section-attention-dot')).toBeTruthy()
    })

    it('surfaces an attention dot on the collapsed Pinned header when the index is off (cold review pass 3, tiann/hapi#386)', () => {
        renderListFlagOff([blocked('stuck-one', { globalPinned: true })])

        expect(screen.queryByTestId('pinned-section-attention-dot')).toBeNull()
        fireEvent.click(screen.getByTitle('Pinned sessions'))
        expect(screen.getByTestId('pinned-section-attention-dot')).toBeTruthy()
    })

    // A plain live pending request already satisfies `sessionIsBlocked`
    // itself (its own pending-request branch) — these two tests would pass
    // even without the combined-condition fix below, since `sessionIsBlocked`
    // alone already covers that case. The one case it does NOT cover is a
    // pending request the operator already acknowledged: `blockedAck`
    // suppresses it from `sessionIsBlocked`, but `pendingRequestsCount` stays
    // > 0 and the directory-group dot (the sibling this is matching) still
    // fires on the raw count regardless of acknowledgement. That is the
    // actual, narrow case the combined condition exists for.
    it('surfaces an attention dot for an acknowledged-but-still-pending request, same as a collapsed directory group (cold review round 4, tiann/hapi#386)', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        renderListFlagOff([makeSession({
            id: 'waiting-one',
            active: true,
            pendingRequestsCount: 1,
            pendingRequestKinds: ['permission'],
            pendingRequests: [{ id: 'waiting-one-r1', kind: 'permission', tool: 'Bash', since: Date.now() }],
            blockedAck: { at: Date.now(), reason: 'seen', keys: ['request:waiting-one-r1'] }
        })])

        expect(screen.queryByTestId('running-section-attention-dot')).toBeNull()
        fireEvent.click(screen.getByTitle('In progress'))
        expect(screen.getByTestId('running-section-attention-dot')).toBeTruthy()
    })

    it('surfaces an attention dot on the collapsed Pinned header for an acknowledged-but-still-pending request (cold review round 4, tiann/hapi#386)', () => {
        renderListFlagOff([makeSession({
            id: 'waiting-one',
            globalPinned: true,
            active: true,
            pendingRequestsCount: 1,
            pendingRequestKinds: ['permission'],
            pendingRequests: [{ id: 'waiting-one-r1', kind: 'permission', tool: 'Bash', since: Date.now() }],
            blockedAck: { at: Date.now(), reason: 'seen', keys: ['request:waiting-one-r1'] }
        })])

        expect(screen.queryByTestId('pinned-section-attention-dot')).toBeNull()
        fireEvent.click(screen.getByTitle('Pinned sessions'))
        expect(screen.getByTestId('pinned-section-attention-dot')).toBeTruthy()
    })

    it('counts all blocked work in the header pill', () => {
        renderList([blocked('stuck-one'), blocked('stuck-two'), makeSession({ id: 'fine-one' })])

        const pill = visibleBlockedJumpPill()
        expect(within(pill).getByText('2')).toBeTruthy()
    })

    it('narrows to blocked work through the Sort-and-filter menu (tiann/hapi#1996 fold)', () => {
        // The standalone toolbar lens is gone — "Blocked only" now lives in
        // the combined Sort-and-filter menu, alongside unread/active/working.
        renderList([blocked('stuck-one'), blocked('stuck-two'), makeSession({ id: 'fine-one' })])

        // 'fine-one' is an inactive, unpinned session, so its directory group
        // starts collapsed — expand it to see the row before narrowing.
        fireEvent.click(screen.getByTitle('/home/ubuntu'))
        expect(screen.getByText('fine-one')).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        expect(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' })).toHaveAttribute('aria-checked', 'false')
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))

        // The menu itself stays open across a checkbox toggle (matching the
        // other filter rows), so re-check in place rather than reopening.
        expect(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' })).toHaveAttribute('aria-checked', 'true')
        expect(screen.queryByText('fine-one')).toBeNull()
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(2)
    })

    it('still offers the blocked lens from the search bar when expanded (tiann/hapi#1996 fold)', () => {
        // The search-expanded escape hatch survives the fold: that toolbar
        // unmounts the combined menu along with the rest of the actions row,
        // so this is the only way to reach the lens while search is open.
        renderList([blocked('stuck-one'), blocked('stuck-two'), makeSession({ id: 'fine-one' })])
        fireEvent.click(screen.getByTitle('/home/ubuntu'))

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        const toggle = screen.getByTestId('blocked-lens-toggle')
        expect(toggle.getAttribute('aria-pressed')).toBe('false')

        fireEvent.click(toggle)

        expect(screen.queryByText('fine-one')).toBeNull()
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(2)
    })

    it('offers neither the menu nor the search-bar blocked lens with the setting off (connector P2 cold review, tiann/hapi#386)', () => {
        // The PR's own stated contract: with blockedSectionEnabled off,
        // "no menu lens filtering anything out" — both entry points, not
        // just the section and jump pill.
        renderListFlagOff([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        expect(screen.queryByRole('menuitemcheckbox', { name: 'Blocked only' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        expect(screen.queryByTestId('blocked-lens-toggle')).toBeNull()
    })

    it('clears an already-active blocked lens the instant the setting is disabled mid-session (connector P2 cold review, tiann/hapi#386)', () => {
        // Turning the lens on, then disabling the owner-level setting, must
        // eventually stop the list from staying narrowed, not just hide the
        // toggle/menu entry points. Honest caveat: this does NOT by itself
        // distinguish the derived `blockedOnlyActive` gate from the reset
        // effect alone — RTL's `act()`-wrapped `rerender` flushes the effect
        // synchronously before any assertion can observe the one render in
        // between (confirmed by temporarily dropping the gate: this test
        // still passed). The derived gate exists for the real one-tick
        // window `act()` hides here, same reasoning as the orchestrator's
        // correction; this test only guards the end state.
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
        })
        const sessions = [blocked('stuck-one'), makeSession({ id: 'fine-one' })]
        const tree = (enabled: boolean) => (
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={sessions}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            api={null}
                            blockedSectionEnabled={enabled}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        const { rerender } = render(tree(true))
        fireEvent.click(screen.getByTitle('/home/ubuntu'))
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(screen.queryByText('fine-one')).toBeNull()

        rerender(tree(false))

        expect(screen.getByText('fine-one')).toBeTruthy()
        expect(screen.queryByTestId('blocked-section')).toBeNull()
    })

    it('expands a collapsed Blocked section when Blocked only is turned on (#1996)', () => {
        renderList([blocked('stuck-one')])

        const header = screen.getByTitle('Blocked')
        expect(header.getAttribute('aria-expanded')).toBe('true')
        fireEvent.click(header)
        expect(header.getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))

        expect(screen.getByTitle('Blocked').getAttribute('aria-expanded')).toBe('true')
    })

    it('collapses Blocked immediately while Blocked only is on, then restores the previous fold (#1996)', () => {
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        const header = () => screen.getByTitle('Blocked')
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
    })

    it('restores a Blocked section that was collapsed before Blocked only (#1996)', () => {
        renderList([blocked('stuck-one')])

        const header = () => screen.getByTitle('Blocked')
        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('false')
    })

    it('reopens Blocked when Blocked only is enabled after another filter collapsed it (#1996)', () => {
        renderList([
            blocked('stuck-working', { active: true, backgroundTaskCount: 1 }),
            makeSession({ id: 'busy-one', active: true, thinking: true })
        ])

        const header = () => screen.getByTitle('Blocked')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="stuck-working"]')).toBeTruthy()
    })

    it('reopens Pinned when Blocked only is enabled after another filter collapsed it (#1996)', () => {
        renderList([
            blocked('stuck-pin', { active: true, backgroundTaskCount: 1, globalPinned: true }),
            makeSession({ id: 'busy-pin', active: true, thinking: true, globalPinned: true })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="stuck-pin"]')).toBeTruthy()
    })

    it('reopens Pinned when a search starts after Unread only collapsed it (#1996)', () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderList([
            makeSession({
                id: 'pinned-unread',
                globalPinned: true,
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(0),
                metadata: { path: '/home/ubuntu', name: 'Pinned unread session', flavor: 'claude' }
            }),
            makeSession({
                id: 'pinned-seen',
                globalPinned: true,
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(1),
                metadata: { path: '/home/ubuntu', name: 'Pinned seen session', flavor: 'claude' }
            })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'Pinned unread session' } })
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="pinned-unread"]')).toBeTruthy()
    })

    it('reopens Pinned when a search starts after a date range collapsed it (#1996)', () => {
        vi.useFakeTimers()
        try {
            vi.setSystemTime(new Date(2026, 5, 15))
            renderList([
                makeSession({
                    id: 'pinned-date',
                    globalPinned: true,
                    updatedAt: new Date(2026, 5, 10).getTime(),
                    metadata: { path: '/home/ubuntu', name: 'Pinned date session', flavor: 'claude' }
                })
            ])

            const header = () => screen.getByTitle('Pinned sessions')
            fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
            fireEvent.click(screen.getByRole('menuitem', { name: 'Updated date' }))
            const dialog = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
            const dayButtons = within(dialog).getAllByRole('button').filter(b => /^\d+$/.test(b.textContent?.trim() || ''))
            // June 2026: day 1 .. day 20 brackets the session's day-10 update.
            fireEvent.click(dayButtons[0])
            fireEvent.click(dayButtons[19])
            expect(screen.queryByRole('dialog', { name: 'Filter sessions by update date' })).toBeNull()
            expect(header().getAttribute('aria-expanded')).toBe('true')

            fireEvent.click(header())
            expect(header().getAttribute('aria-expanded')).toBe('false')

            // The date range alone already makes isSearchFiltering true, so a
            // text query starting on top of it must not be a no-op fold reset.
            fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
            fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'Pinned date session' } })
            expect(header().getAttribute('aria-expanded')).toBe('true')
            expect(document.querySelector('[data-session-id="pinned-date"]')).toBeTruthy()
        } finally {
            vi.useRealTimers()
        }
    })

    it('reopens Pinned when switching to Exclude mode without editing the query (#1996)', () => {
        renderList([
            makeSession({ id: 'pinned-alpha', globalPinned: true, metadata: { path: '/home/ubuntu', name: 'Alpha', flavor: 'claude' } }),
            makeSession({ id: 'pinned-beta', globalPinned: true, metadata: { path: '/home/ubuntu', name: 'Beta', flavor: 'claude' } })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'Alpha' } })
        expect(document.querySelector('[data-session-id="pinned-alpha"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="pinned-beta"]')).toBeNull()

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        // The query text never changes — only match mode does — so the fold
        // reset must not depend solely on the query/date inputs either.
        fireEvent.click(screen.getByRole('button', { name: 'Search scope' }))
        fireEvent.click(screen.getByRole('button', { name: 'Exclude' }))

        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="pinned-beta"]')).toBeTruthy()
    })

    it('reopens Pinned when Blocked only is cleared while Working only stays on (#1996)', () => {
        renderList([
            blocked('stuck-pin', { active: true, backgroundTaskCount: 1, globalPinned: true }),
            makeSession({
                id: 'busy-pin',
                active: true,
                backgroundTaskCount: 1,
                globalPinned: true,
                metadata: { path: '/home/ubuntu', name: 'busy-pin', flavor: 'claude' }
            })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="busy-pin"]')).toBeNull()

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        // Clearing the narrower lens brings the unblocked working pin back.
        // Working only keeps the list filtered, so the temporary fold must
        // not keep that newly included row hidden.
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="busy-pin"]')).toBeTruthy()
    })

    it('reopens Pinned when search is cleared while Blocked only stays on (#1996)', () => {
        renderList([
            blocked('pin-alpha', { globalPinned: true, metadata: { path: '/home/ubuntu', name: 'Alpha pin', flavor: 'claude' } }),
            blocked('pin-beta', { globalPinned: true, metadata: { path: '/home/ubuntu', name: 'Beta pin', flavor: 'claude' } })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        fireEvent.keyDown(screen.getByRole('menu', { name: 'Sort and filter' }), { key: 'Escape' })

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'Alpha pin' } })
        expect(document.querySelector('[data-session-id="pin-alpha"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="pin-beta"]')).toBeNull()

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        // Clearing the last search constraint widens the match set again while
        // Blocked only keeps the list filtered, so the fold from the narrower
        // results must not keep the newly matching pin hidden.
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: '' } })
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="pin-beta"]')).toBeTruthy()
    })

    it('reopens Pinned when Unread only is cleared while Working only stays on (#1996)', () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderList([
            makeSession({
                id: 'unread-pin',
                active: true,
                backgroundTaskCount: 1,
                globalPinned: true,
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(0),
                metadata: { path: '/home/ubuntu', name: 'Unread working pin', flavor: 'claude' }
            }),
            makeSession({
                id: 'seen-pin',
                active: true,
                backgroundTaskCount: 1,
                globalPinned: true,
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(1),
                metadata: { path: '/home/ubuntu', name: 'Seen working pin', flavor: 'claude' }
            })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="unread-pin"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="seen-pin"]')).toBeNull()

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        // Clearing the narrower lens brings the read working pin back.
        // Working only keeps the list filtered, so the temporary fold must
        // not keep that newly included row hidden.
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="seen-pin"]')).toBeTruthy()
    })

    it('collapses Pinned immediately while Blocked only is on, then restores the previous fold (#1996)', () => {
        renderList([
            blocked('stuck-pin', { globalPinned: true }),
            makeSession({ id: 'fine-pin', globalPinned: true }),
            makeSession({ id: 'fine-one' })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
    })

    it('counts a session awaiting a permission prompt as blocked', () => {
        // Operator's rule: pending means the agent cannot proceed without them,
        // so it shares the count, the section and the row treatment.
        renderList([pending('awaiting-one'), makeSession({ id: 'fine-one' })])

        const section = screen.getByTestId('blocked-section')
        expect(within(section).getByText('Permission')).toBeTruthy()
        expect(within(visibleBlockedJumpPill()).getByText('1')).toBeTruthy()
        const rowWrapper = document.querySelector('[data-session-row-id="awaiting-one"]') as HTMLElement
        expect(rowWrapper.querySelector('[data-session-id="awaiting-one"]')?.getAttribute('data-session-blocked'))
            .toBe('active')
    })

    it('counts self-reported and prompt-parked agents in one number', () => {
        renderList([blocked('stuck-one'), pending('awaiting-one'), makeSession({ id: 'fine-one' })])

        expect(within(visibleBlockedJumpPill()).getByText('2')).toBeTruthy()
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(2)
    })

    it('keeps a pending session in the pending bucket, indexed but not relocated (tiann/hapi#2730 amendment)', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
        renderList([pending('awaiting-one')])

        // Real row (pending bucket) + index reference (Blocked) — a pointer,
        // not the stranding-in-two-copies this test used to guard against.
        expect(document.querySelectorAll('[data-session-id="awaiting-one"]')).toHaveLength(2)
        expect(document.querySelectorAll('[data-session-row-id="awaiting-one"]')).toHaveLength(1)
    })

    it('drops the blocked flag once the prompt is answered', () => {
        const { rerender } = renderList([pending('awaiting-one')])
        expect(screen.getByTestId('blocked-section')).toBeTruthy()

        // No hub round-trip: pending is live state, so clearing the request
        // clears the chrome on the next render.
        rerender(wrapList([makeSession({ id: 'awaiting-one', active: true })]))

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(visibleBlockedJumpPills()).toHaveLength(0)
    })

    it('offers Mark unblocked only on blocked rows, and demands a reason', async () => {
        renderList([blocked('stuck-one')])

        // Inactive, unpinned, alone in its directory: the group starts
        // collapsed (unrelated to this amendment) — expand it to reach the
        // real row.
        fireEvent.click(screen.getByTitle('/home/ubuntu'))

        const row = realRow('stuck-one') as HTMLElement
        fireEvent.contextMenu(row)

        const item = await screen.findByTestId('session-action-mark-unblocked')
        fireEvent.click(item)

        const dialog = await screen.findByTestId('unblock-reason-dialog')
        expect(dialog).toBeTruthy()

        // Empty reason must be refused — a silent dismissal is the whole thing
        // this dialog exists to prevent.
        fireEvent.click(screen.getByTestId('unblock-confirm'))
        expect(await screen.findByRole('alert')).toBeTruthy()
        expect(screen.getByTestId('unblock-reason-dialog')).toBeTruthy()
    })

    it('keeps an open dismissal draft when the row leaves the Blocked section', async () => {
        // A reply from another client clears the blocker, so the next session
        // update moves the row out of Blocked. The row used to own the dialog,
        // so React unmounted it and discarded the reason the operator was
        // part-way through typing. The dialog lives in SessionList now, which
        // outlives any row movement.
        const { rerender } = renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        fireEvent.click(screen.getByTitle('/home/ubuntu'))

        const row = realRow('stuck-one') as HTMLElement
        fireEvent.contextMenu(row)
        fireEvent.click(await screen.findByTestId('session-action-mark-unblocked'))
        fireEvent.change(screen.getByRole('textbox'), {
            target: { value: 'half-typed rationale' }
        })

        // The blocker clears underneath the operator.
        rerender(wrapList([makeSession({ id: 'stuck-one' }), makeSession({ id: 'fine-one' })]))

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(screen.getByTestId('unblock-reason-dialog')).toBeTruthy()
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value)
            .toBe('half-typed rationale')
    })

    it('returns focus to the row when the dismissal dialog closes', async () => {
        // The selector looked for a button INSIDE the element carrying
        // `data-session-id` — but that element is the row button itself, so it
        // matched nothing and focus fell to the document body.
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        fireEvent.click(screen.getByTitle('/home/ubuntu'))

        const row = realRow('stuck-one') as HTMLElement
        fireEvent.contextMenu(row)
        fireEvent.click(await screen.findByTestId('session-action-mark-unblocked'))
        expect(screen.getByTestId('unblock-reason-dialog')).toBeTruthy()

        fireEvent.keyDown(screen.getByTestId('unblock-reason-dialog'), { key: 'Escape' })

        expect(screen.queryByTestId('unblock-reason-dialog')).toBeNull()
        expect(document.activeElement).toBe(row)
    })

    it('still has somewhere to put focus when the last blocker is dismissed', async () => {
        // The jump pill was the fallback, but dismissing the LAST blocker
        // unmounts it — so with the row gone too, focus had nowhere to go but
        // the document body. The header row is always mounted.
        const { rerender } = renderList([blocked('stuck-one')])

        fireEvent.click(screen.getByTitle('/home/ubuntu'))

        const row = realRow('stuck-one') as HTMLElement
        fireEvent.contextMenu(row)
        fireEvent.click(await screen.findByTestId('session-action-mark-unblocked'))

        // The blocker clears and the row drops out of the list entirely.
        rerender(wrapList([]))
        fireEvent.keyDown(screen.getByTestId('unblock-reason-dialog'), { key: 'Escape' })

        expect(visibleBlockedJumpPills()).toHaveLength(0)
        expect(document.activeElement).not.toBe(document.body)
        expect(document.activeElement).toBe(screen.getByTestId('session-list-header-row'))
    })

    it('goes muted when the blocker crosses the stale deadline with no prop change', async () => {
        // Age is computed at render, and a memoized row on an open list has no
        // update scheduled when its blocker passes 24h — so an abandoned row
        // kept its loud styling until something unrelated re-rendered it. The
        // row schedules its own render at the deadline now. Session props are
        // deliberately untouched throughout: only the clock moves.
        vi.useFakeTimers()
        try {
            const at = Date.now()
            renderList([blocked('stuck-one', { lastNotify: { status: 'blocked', at, note: 'needs a key' } })])

            fireEvent.click(screen.getByTitle('/home/ubuntu'))

            const row = () => realRow('stuck-one')
            expect(row()?.getAttribute('data-session-blocked')).toBe('active')

            await act(async () => {
                vi.advanceTimersByTime(BLOCKED_NOTIFY_STALE_MS + 1_000)
            })

            expect(row()?.getAttribute('data-session-blocked')).toBe('stale')
        } finally {
            vi.useRealTimers()
        }
    })

    it('goes muted on the Blocked-index reference too, with no prop change (cold review, tiann/hapi#386)', async () => {
        // Same gap as the real row above, but on the lightweight index
        // reference: the parent computed its `blocked` state once per list
        // render with no update scheduled at the staleness deadline, and
        // `useMinuteTick` is conditionally disabled when GitHub PR awareness
        // and attached jobs are both absent — so a reference on an
        // otherwise-quiet list kept its loud styling indefinitely. The row
        // now schedules its own render at the deadline, same as the real row.
        vi.useFakeTimers()
        try {
            const at = Date.now()
            renderList([blocked('stuck-one', { lastNotify: { status: 'blocked', at, note: 'needs a key' } })])

            const reference = () => within(screen.getByTestId('blocked-section')).getByTestId('blocked-reference-row')
            expect(reference().getAttribute('data-session-blocked')).toBe('active')

            await act(async () => {
                vi.advanceTimersByTime(BLOCKED_NOTIFY_STALE_MS + 1_000)
            })

            expect(reference().getAttribute('data-session-blocked')).toBe('stale')
        } finally {
            vi.useRealTimers()
        }
    })

    it('does not let a late dismissal success close the dialog opened after it', async () => {
        // Submit on a slow connection, dismiss with Escape, open Mark
        // unblocked on another row. The first request's handler still held the
        // shared close callback after its host unmounted, so when it finally
        // resolved it cleared the NEW target and discarded a second
        // half-written reason.
        // A controllable api, so the first dismissal can actually be held in
        // flight. With `api: null` the mutation rejects immediately and the
        // scenario never occurs — a first attempt at this test passed with the
        // bug present for exactly that reason.
        let releaseFirst: (() => void) | undefined
        let calls = 0
        const api = {
            acknowledgeSessionBlocked: () => {
                calls += 1
                return calls === 1
                    ? new Promise<void>((resolve) => { releaseFirst = resolve })
                    : Promise.resolve()
            }
        }
        renderListWithApi([blocked('stuck-one'), blocked('stuck-two')], api)

        fireEvent.click(screen.getByTitle('/home/ubuntu'))

        const openFor = async (id: string) => {
            const row = realRow(id) as HTMLElement
            fireEvent.contextMenu(row)
            fireEvent.click(await screen.findByTestId('session-action-mark-unblocked'))
        }

        await openFor('stuck-one')
        // The shortcut handler lives on the TEXTAREA, not the dialog box — an
        // earlier attempt fired on the dialog, so no submit happened at all
        // and the test passed with the bug present.
        const firstBox = screen.getByRole('textbox')
        fireEvent.change(firstBox, { target: { value: 'first reason' } })
        await act(async () => {
            fireEvent.keyDown(firstBox, { key: 'Enter', ctrlKey: true })
            await new Promise((resolve) => setTimeout(resolve, 0))
        })
        // The request is genuinely in flight; without this the rest of the
        // test proves nothing.
        expect(calls).toBe(1)

        // Operator gives up waiting and dismisses, then starts another.
        fireEvent.keyDown(screen.getByTestId('unblock-reason-dialog'), { key: 'Escape' })
        expect(screen.queryByTestId('unblock-reason-dialog')).toBeNull()

        await openFor('stuck-two')
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'second reason' } })

        // The first request lands now. It must not touch this dialog.
        await act(async () => {
            releaseFirst?.()
            await new Promise((resolve) => setTimeout(resolve, 0))
        })

        expect(screen.getByTestId('unblock-reason-dialog')).toBeTruthy()
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('second reason')
    })

    it('does not offer Mark unblocked on an unblocked row', async () => {
        renderList([makeSession({ id: 'fine-one' })])

        // Inactive, unpinned session: its directory group starts collapsed.
        fireEvent.click(screen.getByTitle('/home/ubuntu'))

        const row = document.querySelector('[data-session-id="fine-one"]') as HTMLElement
        fireEvent.contextMenu(row)

        expect(screen.queryByTestId('session-action-mark-unblocked')).toBeNull()
    })

    it('hides a row whose blocker the operator already acknowledged', () => {
        renderList([
            makeSession({
                id: 'acked-one',
                lastNotify: { status: 'blocked', at: Date.now() - 1000, note: 'old' },
                blockedAck: { at: Date.now(), reason: 'handled outside HAPI' }
            })
        ])

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(visibleBlockedJumpPills()).toHaveLength(0)
    })

    it('counts a disconnected blocked agent even with "active sessions only" on', () => {
        // The count is meant to be fleet-wide. A blocked agent whose CLI
        // dropped is precisely the one worth surfacing, and it is not active.
        localStorage.setItem('hapi-show-active-sessions-only', 'true')
        try {
            renderList([blocked('stuck-offline'), makeSession({ id: 'live-one', active: true })])
            expect(within(visibleBlockedJumpPill()).getByText('1')).toBeTruthy()
        } finally {
            localStorage.removeItem('hapi-show-active-sessions-only')
        }
    })

    it('renders no controls and no section when nothing is blocked', () => {
        renderList([makeSession({ id: 'fine-one' }), makeSession({ id: 'fine-two' })])

        expect(visibleBlockedJumpPills()).toHaveLength(0)
        expect(screen.queryByTestId('blocked-lens-toggle')).toBeNull()
        expect(screen.queryByTestId('blocked-jump-pill')).toBeNull()
        expect(screen.queryByTestId('blocked-toolbar-controls')).toBeNull()
        expect(screen.queryByTestId('blocked-section')).toBeNull()
    })

    it('drops blocked chrome once the agent starts a new turn', () => {
        renderList([blocked('stuck-one', { active: true, thinking: true })])

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(visibleBlockedJumpPills()).toHaveLength(0)
    })

    it('keeps the blocked counter and lens reachable while the search is expanded', () => {
        // The actions row unmounts while the search field is expanded, and it
        // carries the blocked controls. An operator typing a query that hides
        // the blocked rows therefore lost both the off-screen cue and the jump
        // control until they left the field — and an arrival pulse could expire
        // unseen in the meantime. The lens toggle matters just as much: with
        // the lens on and the control gone, there was no way to turn it off.
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        expect(screen.getByTestId('blocked-toolbar-controls')).toBeTruthy()
        expect(screen.queryByTestId('blocked-search-controls')).toBeNull()

        fireEvent.click(within(screen.getByTestId('session-list-search')).getAllByRole('button')[0]!)

        // The toolbar row is gone, as designed — but the controls are not.
        expect(screen.queryByTestId('blocked-toolbar-controls')).toBeNull()
        const compact = screen.getByTestId('blocked-search-controls')
        expect(within(compact).getByTestId('blocked-jump-pill')).toBeTruthy()
        expect(within(compact).getByTestId('blocked-lens-toggle')).toBeTruthy()
    })

    it('collapses the expanded search once focus leaves the blocked controls too', () => {
        // The controls are siblings of the search container, so once that
        // container stopped collapsing on focus moving INTO them, nothing
        // noticed focus leaving them again: tabbing search -> controls -> list
        // left the bar expanded and the normal toolbar hidden with focus
        // already gone from both.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        fireEvent.click(within(screen.getByTestId('session-list-search')).getAllByRole('button')[0]!)
        const compact = screen.getByTestId('blocked-search-controls')
        const pill = within(compact).getByTestId('blocked-jump-pill')

        // Focus crosses into the controls: still expanded, as it must be for
        // the click to land at all.
        fireEvent.blur(screen.getByTestId('session-list-search'), { relatedTarget: pill })
        expect(screen.getByTestId('blocked-search-controls')).toBeTruthy()

        // Then on past them, into the list.
        const row = document.querySelector('[data-session-id="stuck-one"]')!
        fireEvent.blur(compact, { relatedTarget: row })

        expect(screen.queryByTestId('blocked-search-controls')).toBeNull()
        expect(screen.getByTestId('blocked-toolbar-controls')).toBeTruthy()
    })

    it('orders the Blocked section by the configured list order', () => {
        // The section sorted by `updatedAt`, which is neither the operator's
        // configured order nor the search ranking. The default comparator
        // orders by last USER message, so agent output must not reorder the
        // section — and a row touched recently by the agent must not jump
        // above one the operator spoke to more recently.
        const now = Date.now()
        renderList([
            blocked('agent-chatty', {
                updatedAt: now,
                createdAt: now - 100_000,
                lastUserMessageAt: now - 90_000
            }),
            blocked('operator-recent', {
                updatedAt: now - 50_000,
                createdAt: now - 100_000,
                lastUserMessageAt: now - 10_000
            })
        ])

        const order = Array.from(
            screen.getByTestId('blocked-section').querySelectorAll('[data-session-id]')
        ).map((row) => row.getAttribute('data-session-id'))

        expect(order).toEqual(['operator-recent', 'agent-chatty'])
    })

    it('does not collapse the expanded search when focus moves to the blocked controls', () => {
        // The controls sit beside the search container, not inside it, so
        // moving focus onto them read as focus leaving: the bar collapsed and
        // unmounted the button BEFORE the click dispatched, swallowing it.
        // Tabbing across from the field lost the control the same way.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        fireEvent.click(within(screen.getByTestId('session-list-search')).getAllByRole('button')[0]!)
        const compact = screen.getByTestId('blocked-search-controls')
        const pill = within(compact).getByTestId('blocked-jump-pill')

        // The blur that happens as focus crosses from the field to the pill.
        fireEvent.blur(screen.getByTestId('session-list-search'), { relatedTarget: pill })

        // Still mounted, so the click that follows the blur actually lands.
        // A real mouse click, not the keyboard-detail-0 convention this file
        // uses elsewhere (#1717 cold-review round 26) — otherwise the jump's
        // own keyboard-activation focus move reproduces the exact "focus
        // left for an unrecognized destination" collapse this test guards
        // against, for an unrelated reason.
        expect(screen.getByTestId('blocked-search-controls')).toBeTruthy()
        fireEvent.click(pill, { detail: 1 })
        expect(screen.getByTestId('blocked-search-controls')).toBeTruthy()
    })

    it('still collapses the expanded search when focus leaves it entirely', () => {
        // Positive control: the escape hatch must be scoped to those controls,
        // not a blanket "never collapse".
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        fireEvent.click(within(screen.getByTestId('session-list-search')).getAllByRole('button')[0]!)
        expect(screen.getByTestId('blocked-search-controls')).toBeTruthy()

        fireEvent.blur(screen.getByTestId('session-list-search'), { relatedTarget: document.body })

        expect(screen.queryByTestId('blocked-search-controls')).toBeNull()
    })

    it('does not let the selected session escape the machine filter', () => {
        // The machine filter had no selected-session exception before the
        // blocked jump, and must not gain one: with a machine-A session open,
        // switching the list to machine B left A's row on screen. Only an
        // in-flight jump may cross machines, and only while it holds its
        // exemption — so the exception keys off `revealBlockedSessionId`, not
        // `filterExemptId`, which falls back to the selected session.
        localStorage.setItem('hapi-session-list-machine-filter', 'machine-b')
        const onA = makeSession({
            id: 'on-machine-a',
            active: true,
            metadata: { path: '/a', name: 'on-machine-a', flavor: 'claude', machineId: 'machine-a' }
        })
        const onB = makeSession({
            id: 'on-machine-b',
            active: true,
            metadata: { path: '/b', name: 'on-machine-b', flavor: 'claude', machineId: 'machine-b' }
        })
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
        })
        const wrap = (children: ReactNode) => (
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>{children}</I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        render(wrap(
            <SessionList
                sessions={[onA, onB]}
                selectedSessionId="on-machine-a"
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        ))

        // The machine-B row proves the filter is active and the list rendered.
        expect(document.querySelector('[data-session-id="on-machine-b"]')).not.toBeNull()
        expect(document.querySelector('[data-session-id="on-machine-a"]')).toBeNull()
    })

    it('reveals a jump target that the operator\'s saved status filter hides', () => {
        // The pill refuses to rewrite persisted preferences, so an exemption is
        // the only thing that can bring this row on screen. "Archived" hides
        // every active session, and an agent parked on a permission prompt is
        // active by definition — so the row the pill is counting is one the
        // list will not render until the jump exempts it.
        // jsdom has no layout, so it ships no `scrollIntoView` at all.
        Element.prototype.scrollIntoView = vi.fn()
        localStorage.setItem('hapi-session-list-status', 'archived')
        renderList([pending('stuck-one'), makeSession({ id: 'old-one' })])

        expect(document.querySelector('[data-session-id="stuck-one"]')).toBeNull()

        fireEvent.click(visibleBlockedJumpPill())

        // Regression: the exemption was released on the very next render,
        // before the scroll effect could use it, so the row was filtered
        // straight back out and clicking the pill did nothing at all.
        expect(document.querySelector('[data-session-id="stuck-one"]')).not.toBeNull()
    })

    it('moves focus to the revealed row on keyboard activation of the jump pill (cold-review round 26)', () => {
        // Activating the pill with Enter/Space scrolled to the blocker while
        // focus stayed on the pill — the next Tab followed toolbar order and
        // could scroll away from the row just jumped to, leaving a keyboard
        // user to traverse every intervening control to act on it.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([blocked('stuck-one')])

        fireEvent.click(visibleBlockedJumpPill(), { detail: 0 })

        const row = realRow('stuck-one')
        expect(row).not.toBeNull()
        expect(document.activeElement).toBe(row)
    })

    it('leaves focus on the pill after a mouse-click activation (cold-review round 26)', () => {
        // A mouse click already leaves focus exactly where the operator put
        // it; only keyboard activation needs the destination row to become
        // the new focus.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([blocked('stuck-one')])

        const pill = visibleBlockedJumpPill()
        pill.focus()
        fireEvent.click(pill, { detail: 1 })

        expect(document.activeElement).toBe(pill)
    })

    it('keeps a keyboard-jump target\'s filter exemption while focus remains on it after the flash expires (cold-review round 27)', async () => {
        // The flash timeout releases the filter exemption after 2s
        // regardless of where focus is. A keyboard jump moves focus onto
        // the revealed row (round 26) — if the operator is still ON that
        // row (reading it, about to act) when the timeout fires, releasing
        // the exemption unmounts the row out from under the keystroke and
        // keyboard navigation loses its place.
        Element.prototype.scrollIntoView = vi.fn()
        localStorage.setItem('hapi-session-list-status', 'archived')
        vi.useFakeTimers()
        try {
            renderList([pending('stuck-one'), makeSession({ id: 'old-one' })])
            const row = () => realRow('stuck-one')
            expect(row()).toBeNull()

            fireEvent.click(visibleBlockedJumpPill(), { detail: 0 })
            expect(row()).not.toBeNull()
            expect(document.activeElement).toBe(row())

            await act(async () => {
                vi.advanceTimersByTime(3000)
            })

            // Still focused on the row: the exemption must survive.
            expect(row()).not.toBeNull()
            expect(document.activeElement).toBe(row())

            await act(async () => {
                fireEvent.focusOut(row()!, { relatedTarget: document.body })
            })

            // Focus has left: NOW the exemption releases and the filter
            // hides the row again.
            expect(document.querySelector('[data-session-id="stuck-one"]')).toBeNull()
        } finally {
            vi.useRealTimers()
        }
    })

    it('keeps a jump-revealed row visible while its action menu is open past the flash timeout (#1717 cold-review round 36)', async () => {
        // The row's action menu renders as a SIBLING of the row button,
        // not a descendant (it needs `position: fixed` to escape the
        // row's own overflow clipping). Opening it on a filter-hidden
        // jump target moves focus to a menu item outside the row —
        // outside the element the round-27 focus check actually looked
        // at — so the flash timeout released the exemption underneath
        // the open menu and unmounted the row (and the menu with it)
        // while the operator was choosing an action.
        Element.prototype.scrollIntoView = vi.fn()
        localStorage.setItem('hapi-session-list-status', 'archived')
        vi.useFakeTimers()
        try {
            renderList([pending('stuck-one'), makeSession({ id: 'old-one' })])
            const row = () => realRow('stuck-one')
            expect(row()).toBeNull()

            fireEvent.click(visibleBlockedJumpPill(), { detail: 0 })
            expect(row()).not.toBeNull()

            // Opens the action menu via the row's context-menu gesture,
            // which `useLongPress` treats the same as a long press — no
            // timer involved, so this does not interact with the fake
            // clock used for the flash timeout below.
            await act(async () => {
                fireEvent.contextMenu(row()!)
            })
            const menu = () => document.querySelector<HTMLElement>('[role="menu"]')
            expect(menu()).not.toBeNull()

            // The menu auto-focuses its first item via `requestAnimationFrame`,
            // which fake timers do not drive here — move focus into it
            // directly, matching what the operator ends up doing (tabbing
            // or clicking onto an item) regardless of that detail.
            const firstItem = menu()?.querySelector<HTMLElement>('[role="menuitem"]')
            expect(firstItem).not.toBeNull()
            firstItem!.focus()
            expect(menu()?.contains(document.activeElement)).toBe(true)

            await act(async () => {
                vi.advanceTimersByTime(3000)
            })

            // The flash timeout fired while focus was in the menu, not the
            // row — both must still be mounted.
            expect(row()).not.toBeNull()
            expect(menu()).not.toBeNull()

            await act(async () => {
                fireEvent.focusOut(document.activeElement as HTMLElement, { relatedTarget: document.body })
            })

            // Focus has genuinely left both the row and its menu: NOW the
            // exemption releases.
            expect(document.querySelector('[data-session-id="stuck-one"]')).toBeNull()
        } finally {
            vi.useRealTimers()
        }
    })

    // ---- Fork-only coverage grafted over upstream's reviewed #2520 file.
    // These three exercise fork-only surfaces (#2019 collapsed search, the
    // combined filter menu, and the Active-bucket split) that upstream has no
    // equivalent for. Do not delete as duplicates of upstream's tests.
    it('keeps collapsed search with a query from overlapping the blocked jump pill (#2019)', () => {
        const SEARCH_LABEL = 'Search sessions (title, path, Agent, machine name, ID, and more)'
        const SEARCH_PLACEHOLDER = 'Search title/path/Agent/machine/ID…'
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one', metadata: { path: '/home/ubuntu', name: 'DJ session', flavor: 'claude' } })])

        expect(visibleBlockedJumpPill()).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(input, { target: { value: 'DJ' } })
        fireEvent.blur(input)

        const search = screen.getByTestId('session-list-search')
        expect(search).toHaveAttribute('data-expanded', 'false')
        // #2019: collapsed search must not be w-full (that ate the header and sat on the pill).
        // #2040 / 3b85c2cfb: with a query chip, the group may min-w-0 + shrink so More and
        // trailing actions keep a reserved strip. Idle (no query) still uses shrink-0.
        expect(search.className.split(/\s+/)).not.toContain('w-full')
        expect(search.className.split(/\s+/)).toContain('min-w-0')
        expect(search.className.split(/\s+/)).toContain('max-w-full')
        expect(search.className.split(/\s+/)).toContain('shrink')
        expect(search.className.split(/\s+/)).not.toContain('shrink-0')
        // Pill stays reachable: on a measured actions box it may remain visible;
        // on a tight row it sheds into More. Either way Clear search must work.
        if (screen.queryAllByTestId('blocked-jump-pill').length === 0) {
            fireEvent.click(screen.getByTestId('session-list-header-overflow'))
        }
        expect(visibleBlockedJumpPill()).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Clear search' })).toBeTruthy()
    })
    it('does not leave a blocked-but-connected session duplicated in the Active bucket', () => {
        // The pre-#1717 failure mode: a blocked agent whose CLI is still
        // connected sat silently in the quiet grey "Active" pinned bucket.
        // That bucket only exists with the in-progress pin turned on, so the
        // test has to enable it or the duplication path is never exercised.
        localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
        renderList([blocked('stuck-one', { active: true }), makeSession({ id: 'idle-one', active: true })])

        // The unblocked connected session still populates the Active bucket,
        // proving the section renders and the blocked row was excluded from it
        // rather than the whole section being absent.
        expect(screen.getByText('Active sessions')).toBeTruthy()
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(1)
        // Scoped past the Blocked index's own lightweight reference row,
        // which also carries `data-session-id` for the jump pill to query
        // but is not a second render of the real row (tiann/hapi#2730
        // amendment) — an unscoped count now legitimately finds 2.
        expect(document.querySelectorAll('[data-session-id="stuck-one"]:not([data-blocked-reference])')).toHaveLength(1)
        expect(document.querySelectorAll('[data-session-id="idle-one"]')).toHaveLength(1)
    })
    // REMOVED: I grafted this fork test during the #2520 adoption, then
    // measured that its test ids (session-list-filter-menu /
    // session-list-filter-blocked) exist in NO tree — not the fork, not
    // upstream, not the merge. It tested UI that no longer exists. I had
    // already declined to graft the same test into the e2e spec for this
    // reason and should have been consistent here.
})
