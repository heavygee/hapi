import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { SessionRowSummary } from './SessionRowSummary'

afterEach(() => cleanup())

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 'density-demo',
        active: true,
        thinking: false,
        activeAt: 0,
        updatedAt: Date.now() - 23 * 60 * 60_000,
        metadata: { path: '/demo/status', name: 'upstream issue/pr discovery with a long title', flavor: 'claude' },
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
        contentRevision: overrides.updatedAt ?? 0,
        ...overrides
    }
}

describe('SessionRowSummary density', () => {
    it('gives the title column a guaranteed minimum share', () => {
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary()} />
            </I18nProvider>
        )
        const header = container.querySelector('.session-row-header')
        expect(header?.className).toContain('flex-wrap')
        expect(header?.querySelector('.session-row-title-cluster')).not.toBeNull()
        const title = screen.getByTitle('upstream issue/pr discovery with a long title')
        expect(title.className).toContain('session-row-title')
        expect(title.className).toContain('min-w-[min(100%,max(12rem,55%))]')
    })

    it('does not truncate the relative age', () => {
        render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: false })} />
            </I18nProvider>
        )
        const age = screen.getByTestId('session-row-age')
        expect(age.className).not.toContain('truncate')
        expect(age.className).toContain('shrink-0')
        expect(age.getAttribute('title') ?? '').toMatch(/Last activity/)
        expect(age).toHaveAttribute('data-time-referent', 'lastActivity')
    })

    it('labels stop time when a stopped row is ordered by it', () => {
        render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({ active: false, thinking: false })}
                    showStoppedTime
                />
            </I18nProvider>
        )
        const age = screen.getByTestId('session-row-age')
        expect(age).toHaveAttribute('data-time-referent', 'stoppedAt')
        expect(age.getAttribute('title') ?? '').toMatch(/Stopped/)
    })

    it('hides the age while a turn is running unless unread', () => {
        const { rerender } = render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: true, active: true })} />
            </I18nProvider>
        )
        expect(screen.queryByTestId('session-row-age')).toBeNull()

        rerender(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: false, active: true })} />
            </I18nProvider>
        )
        expect(screen.getByTestId('session-row-age')).toBeInTheDocument()
    })

    it('still shows incomplete todo progress', () => {
        render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        todoProgress: { completed: 0, total: 1 }
                    })}
                />
            </I18nProvider>
        )
        expect(screen.getByText('0/1')).toBeInTheDocument()
    })
})
