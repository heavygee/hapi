import { act, cleanup, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
let observers: TestResizeObserver[] = []

/** Same recording double as SessionList.open-tick.test.tsx — records what
 *  each observer watches, so "did anything get observed" is answerable. */
class TestResizeObserver {
    readonly targets = new Set<Element>()
    constructor(_callback: ResizeObserverCallback) {
        observers.push(this)
    }
    observe(target: Element) { this.targets.add(target) }
    unobserve(target: Element) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
}

beforeEach(() => {
    observers = []
    Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        value: TestResizeObserver,
    })
})

afterEach(() => {
    cleanup()
    if (originalResizeObserver) {
        Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserver)
    } else {
        Reflect.deleteProperty(globalThis, 'ResizeObserver')
    }
})

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        metadata: { path: '/work/proj', name: overrides.id, flavor: 'claude' },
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

function blocked(id: string): SessionSummary {
    return makeSession({
        id,
        lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
    })
}

function renderList(blockedSectionEnabled: boolean) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={[blocked('stuck-one')]}
                        selectedSessionId={null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        api={null}
                        blockedSectionEnabled={blockedSectionEnabled}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

describe('offscreen-blocker measurement (connector cold review)', () => {
    it('creates fewer ResizeObserver instances when the opt-in index is off, even with a blocked session present', () => {
        // The jump pill the measurement exists for never renders with the
        // setting off — the opt-in guarantee is partial if this effect runs
        // its scroll/resize listeners and ResizeObserver regardless. The
        // component has an UNRELATED ResizeObserver (`useTransientScrollbar`)
        // on the same container mounted unconditionally, so the right
        // comparison is instance COUNT between on/off, not "any observer
        // exists" — that would also be true for the unrelated one.
        act(() => { renderList(false) })
        const offCount = observers.length

        cleanup()
        observers = []
        act(() => { renderList(true) })
        const onCount = observers.length

        expect(onCount).toBeGreaterThan(offCount)
    })
})
