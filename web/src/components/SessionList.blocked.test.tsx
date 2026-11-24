import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

afterEach(() => {
    cleanup()
    localStorage.removeItem('hapi-session-preview-limit')
    localStorage.removeItem('hapi-pin-in-progress-sessions')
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
        model: null,
        effort: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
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
        />
    )
}

/** Skip the offscreen toolbar measure clone (#2039 measure-actions tip). */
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
        if (visibleBlockedJumpPills().length === 0) {
            fireEvent.click(screen.getByTestId('session-list-header-overflow'))
        }
        expect(visibleBlockedJumpPill()).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Clear search' })).toBeTruthy()
    })

    it('floats blocked sessions into their own section with a rail and a chip', () => {
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        const section = screen.getByTestId('blocked-section')
        expect(section.querySelector('[role="button"]')?.getAttribute('title')).toBe('Blocked')
        expect(within(section).getAllByTestId('session-blocked-chip')).toHaveLength(1)

        const row = document.querySelector('[data-session-id="stuck-one"]')
        expect(row?.getAttribute('data-session-blocked')).toBe('active')
        // Rail classes live on the outer row shell (wrapper around the row
        // control and the issue chip), not on the interactive element itself —
        // hapi#238 ARIA restructure split those concerns. That intent is
        // unchanged; only the handle moved. This used to select the shell via
        // `[data-session-scroll-anchor]`, but that attribute has to sit on the
        // same element as `session-list-item` for SessionListScrollAnchor to tell
        // a row from a group header, so it now lives on the control.
        // `data-session-row-id` is the shell's own attribute and says what this
        // assertion actually means.
        expect(row?.closest('[data-session-row-id]')?.className).toContain(
            'border-[var(--app-badge-warning-text)]'
        )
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
        expect(document.querySelectorAll('[data-session-id="stuck-one"]')).toHaveLength(1)
        expect(document.querySelectorAll('[data-session-id="idle-one"]')).toHaveLength(1)
    })

    it('counts all blocked work in the header pill', () => {
        renderList([blocked('stuck-one'), blocked('stuck-two'), makeSession({ id: 'fine-one' })])

        const pill = visibleBlockedJumpPill()
        expect(within(pill).getByText('2')).toBeTruthy()
    })

    it('narrows to blocked work through the combined filter menu', () => {
        renderList([blocked('stuck-one'), blocked('stuck-two'), makeSession({ id: 'fine-one', active: true })])

        expect(screen.queryByTestId('blocked-lens-toggle')).toBeNull()
        expect(screen.getByText('fine-one')).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        const option = screen.getByRole('menuitemcheckbox', { name: 'Blocked only' })
        expect(option.getAttribute('aria-checked')).toBe('false')
        fireEvent.click(option)

        expect(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }).getAttribute('aria-checked')).toBe('true')
        expect(screen.queryByText('fine-one')).toBeNull()
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(2)
        // Jump pill stays — navigation, not a filter (#1996).
        expect(visibleBlockedJumpPill()).toBeTruthy()
    })

    it('counts a session awaiting a permission prompt as blocked', () => {
        // Operator's rule: pending means the agent cannot proceed without them,
        // so it shares the count, the section and the row treatment.
        renderList([pending('awaiting-one'), makeSession({ id: 'fine-one' })])

        const section = screen.getByTestId('blocked-section')
        expect(within(section).getByText('Permission')).toBeTruthy()
        expect(within(visibleBlockedJumpPill()).getByText('1')).toBeTruthy()
        expect(document.querySelector('[data-session-id="awaiting-one"]')?.getAttribute('data-session-blocked'))
            .toBe('active')
    })

    it('counts self-reported and prompt-parked agents in one number', () => {
        renderList([blocked('stuck-one'), pending('awaiting-one'), makeSession({ id: 'fine-one' })])

        expect(within(visibleBlockedJumpPill()).getByText('2')).toBeTruthy()
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(2)
    })

    it('does not strand a pending session in both Blocked and the pending bucket', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
        renderList([pending('awaiting-one')])

        expect(document.querySelectorAll('[data-session-id="awaiting-one"]')).toHaveLength(1)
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

        const row = document.querySelector('[data-session-id="stuck-one"]') as HTMLElement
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

    it('does not offer Mark unblocked on an unblocked row', async () => {
        renderList([makeSession({ id: 'fine-one', active: true })])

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
        expect(screen.queryByTestId('blocked-section')).toBeNull()
    })

    it('drops blocked chrome once the agent starts a new turn', () => {
        renderList([blocked('stuck-one', { active: true, thinking: true })])

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(visibleBlockedJumpPills()).toHaveLength(0)
    })
})
