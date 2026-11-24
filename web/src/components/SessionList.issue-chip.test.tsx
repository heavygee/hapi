import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
        ...overrides
    }
}

function renderWithProviders(children: ReactNode) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>{children}</I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

// Regression for hapi#238 Codex review, three passes: (1) IssueRefChip used
// to render inside the row's own native <button>, so clicking it also
// selected the session and the link was unreachable via keyboard/touch; (2)
// switching to `role="button"` fixed the keyboard trap but WAI-ARIA still
// forbids a focusable descendant of a button role, so the chip is now a true
// DOM sibling of the row's role="button" div, not nested inside it — which
// also means it never needs to stop event propagation to avoid
// double-activating the row, since it's no longer inside the element
// useLongPress binds its handlers to.
describe('SessionList issue-ref chip isolation', () => {
    it('renders as a DOM sibling of the row, not a descendant of its role="button"', () => {
        const session = makeSession({
            id: 'session-1',
            active: true,
            updatedAt: Date.now(),
            metadata: {
                path: '/home/ubuntu',
                name: 'Fix the thing',
                flavor: 'codex',
                externalRefs: [
                    { kind: 'github_issue', url: 'https://github.com/heavygee/hapi/issues/235', repo: 'heavygee/hapi', number: 235, linkedAt: 1 }
                ]
            }
        })

        renderWithProviders(
            <SessionList
                sessions={[session]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const chip = screen.getByTestId('issue-ref-chip')
        // `[role="button"], button` — this fork test was written against the
        // fork's `<div role="button">` row, which existed so an <a> chip would
        // not nest inside a <button> (invalid ARIA). This tree uses upstream's
        // native <button>: it has the implicit role but no role ATTRIBUTE, so the
        // attribute selector matched nothing and this read as "no row found"
        // rather than as a structural failure. The chip already renders in the
        // outer shell, outside the control, so the invariant this test exists for
        // holds; accepting either element keeps it true if the row changes again.
        const row = screen.getByText('Fix the thing').closest('[role="button"], button')
        expect(row).not.toBeNull()
        expect(row?.contains(chip)).toBe(false)
    })

    it('does not select the session when the issue chip is clicked', () => {
        const onSelect = vi.fn()
        const session = makeSession({
            id: 'session-1',
            active: true,
            updatedAt: Date.now(),
            metadata: {
                path: '/home/ubuntu',
                name: 'Fix the thing',
                flavor: 'codex',
                externalRefs: [
                    { kind: 'github_issue', url: 'https://github.com/heavygee/hapi/issues/235', repo: 'heavygee/hapi', number: 235, linkedAt: 1 }
                ]
            }
        })

        renderWithProviders(
            <SessionList
                sessions={[session]}
                selectedSessionId={null}
                onSelect={onSelect}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const chip = screen.getByTestId('issue-ref-chip')
        expect(chip.tagName).toBe('A')
        expect(chip).toHaveAttribute('href', 'https://github.com/heavygee/hapi/issues/235')

        fireEvent.mouseDown(chip, { button: 0 })
        fireEvent.mouseUp(chip)
        fireEvent.click(chip)

        expect(onSelect).not.toHaveBeenCalled()
    })

    it('still selects the session when the row itself is clicked', () => {
        const onSelect = vi.fn()
        const session = makeSession({
            id: 'session-1',
            active: true,
            updatedAt: Date.now(),
            metadata: {
                path: '/home/ubuntu',
                name: 'Fix the thing',
                flavor: 'codex',
                externalRefs: [
                    { kind: 'github_issue', url: 'https://github.com/heavygee/hapi/issues/235', repo: 'heavygee/hapi', number: 235, linkedAt: 1 }
                ]
            }
        })

        renderWithProviders(
            <SessionList
                sessions={[session]}
                selectedSessionId={null}
                onSelect={onSelect}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        // useLongPress gates the long-press on mousedown/mouseup but now lets
        // the browser's native click drive mouse activation, so the full
        // sequence is required — mousedown/mouseup alone no longer selects.
        const title = screen.getByText('Fix the thing')
        fireEvent.mouseDown(title, { button: 0 })
        fireEvent.mouseUp(title)
        fireEvent.click(title)
        expect(onSelect).toHaveBeenCalledWith('session-1')
    })
})
