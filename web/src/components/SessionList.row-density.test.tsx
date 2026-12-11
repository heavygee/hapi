import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

vi.mock('@/hooks/queries/useFeatures', () => ({
    useFeatures: () => ({
        features: {
            githubPrAwareness: { enabled: true, envControlled: false },
            prChipDisplay: undefined
        },
        isLoading: false,
        error: null
    })
}))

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

describe('SessionList row density', () => {
    it('stacks a linked issue and its PR into one trailing column', async () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'stacked-refs',
                    metadata: {
                        path: '/tmp/density',
                        name: 'Issue and pull request session with a long title',
                        flavor: 'codex',
                        externalRefs: [
                            {
                                kind: 'github_issue',
                                url: 'https://github.com/heavygee/hapi/issues/2020',
                                repo: 'heavygee/hapi',
                                number: 2020,
                                linkedAt: 1
                            },
                            {
                                kind: 'github_pr',
                                repo: 'heavygee/hapi',
                                number: 2740,
                                url: 'https://github.com/heavygee/hapi/pull/2740',
                                role: 'primary',
                                source: 'user',
                                linkedAt: 2
                            }
                        ]
                    }
                })]}
                selectedSessionId="stacked-refs"
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const issue = await screen.findByTestId('issue-ref-chip')
        const pr = await screen.findByTestId('session-pr-chip')
        const stack = screen.getByTestId('session-row-ref-stack')
        expect(stack).toHaveAttribute('data-stacked', '1')
        expect(stack.className).toContain('session-row-refs')
        expect(stack.className).toContain('flex-row')
        expect(issue.closest('.session-list-row')).toHaveAttribute('data-ref-chips', 'both')
        expect(stack.contains(issue)).toBe(true)
        expect(stack.contains(pr)).toBe(true)
        expect(issue.closest('[role="button"]')).toBeNull()
        expect(pr.closest('button')).toBeNull()
    })

    it('does not wrap a lone issue chip in a stacked column', async () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'issue-only',
                    metadata: {
                        path: '/tmp/density',
                        name: 'Issue only session',
                        flavor: 'codex',
                        externalRefs: [{
                            kind: 'github_issue',
                            url: 'https://github.com/heavygee/hapi/issues/2020',
                            repo: 'heavygee/hapi',
                            number: 2020,
                            linkedAt: 1
                        }]
                    }
                })]}
                selectedSessionId="issue-only"
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const issue = await screen.findByTestId('issue-ref-chip')
        expect(issue).toBeInTheDocument()
        expect(issue.closest('.session-list-row')).toHaveAttribute('data-ref-chips', 'issue')
        const stack = screen.queryByTestId('session-row-ref-stack')
        if (stack) {
            expect(stack).toHaveAttribute('data-stacked', '0')
        }
    })

    it('keeps the issue chip a sibling of the row button after stacking', async () => {
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'stacked-click',
                    metadata: {
                        path: '/tmp/density',
                        name: 'Stacked click session',
                        flavor: 'codex',
                        externalRefs: [
                            {
                                kind: 'github_issue',
                                url: 'https://github.com/heavygee/hapi/issues/2020',
                                repo: 'heavygee/hapi',
                                number: 2020,
                                linkedAt: 1
                            },
                            {
                                kind: 'github_pr',
                                repo: 'heavygee/hapi',
                                number: 2740,
                                url: 'https://github.com/heavygee/hapi/pull/2740',
                                role: 'primary',
                                source: 'user',
                                linkedAt: 2
                            }
                        ]
                    }
                })]}
                selectedSessionId="stacked-click"
                onSelect={onSelect}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const chip = await screen.findByTestId('issue-ref-chip')
        fireEvent.click(chip)
        expect(onSelect).not.toHaveBeenCalled()
    })
})
