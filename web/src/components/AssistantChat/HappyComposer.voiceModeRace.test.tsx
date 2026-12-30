import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode, TextareaHTMLAttributes } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { HappyComposer } from './HappyComposer'

/**
 * Regression coverage for the double-mic race: the mic's long-press/
 * right-click gesture can start the mode that is NOT the stored default
 * (one-shot, never flips the default). Before this test existed,
 * `effectiveVoiceStatus`/`effectiveVoiceToggle` tracked only the stored
 * default's own channel, so once the alternate gesture made the OTHER
 * channel live, the button never reflected it — a following plain tap
 * started a second capture instead of stopping the first.
 */

type MockComposerInputProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
    asChild?: boolean
    maxRows?: number
    submitOnEnter?: boolean
    cancelOnEscape?: boolean
}

const runtime = vi.hoisted(() => ({
    dictation: { status: 'disconnected' as string, supported: true, partialTranscript: '', error: null, toggle: vi.fn(), stopAndSend: vi.fn() },
    snapshot: {
        composer: { text: '', attachments: [] as Array<{ id: string }> },
        thread: { isRunning: false, isDisabled: false },
    },
}))

vi.mock('@assistant-ui/react', async () => {
    const React = await import('react')
    const api = {
        composer: () => ({
            getState: () => runtime.snapshot.composer,
            setText: () => {},
            send: () => {},
            addAttachment: async () => {},
        }),
        thread: () => ({ cancelRun: () => {} }),
    }
    return {
        useAui: () => api,
        useAuiState: (selector: (state: typeof runtime.snapshot) => unknown) => selector(runtime.snapshot),
        ComposerPrimitive: {
            Root: ({ children, onSubmit }: { children: ReactNode; onSubmit?: () => void }) => (
                <form onSubmit={onSubmit}>{children}</form>
            ),
            Input: React.forwardRef<HTMLTextAreaElement, MockComposerInputProps>(
                ({ asChild: _asChild, maxRows: _maxRows, submitOnEnter: _submitOnEnter, cancelOnEscape: _cancelOnEscape, ...props }, ref) => (
                    <textarea {...props} ref={ref} value="" onChange={() => {}} />
                ),
            ),
            Attachments: () => null,
        },
    }
})

vi.mock('@/lib/composerSegments', () => ({
    isRichComposerMentionsEnabled: () => false,
    resolveComposerPlaceholderKey: () => 'misc.typeAMessage',
}))
vi.mock('@/hooks/useComposerDraft', () => ({
    useComposerDraft: (sessionId: string | undefined) => ({ sessionId, complete: true, restoredAny: false, hasStoredAttachments: false }),
}))
vi.mock('@/hooks/useDictation', () => ({ useDictation: () => runtime.dictation }))
vi.mock('@/hooks/useVoiceInputPreferences', () => ({
    useVoiceInputPreferences: () => ({ voiceMode: 'dictation', provider: 'openai', transcriptionMode: 'standard' }),
}))
vi.mock('@/hooks/useComposerEnterBehavior', () => ({ useComposerEnterBehavior: () => ({ composerEnterBehavior: 'send' }) }))
vi.mock('@/hooks/usePlatform', () => ({ usePlatform: () => ({ haptic: { impact: () => {}, notification: () => {} }, isTouch: false }) }))
vi.mock('@/hooks/usePWAInstall', () => ({ usePWAInstall: () => ({ isStandalone: false, isIOS: false }) }))
vi.mock('@/hooks/useActiveWord', () => ({ useActiveWord: () => null }))
vi.mock('@/hooks/useActiveSuggestions', () => ({ useActiveSuggestions: () => [[], -1, () => {}, () => {}, () => {}] }))
vi.mock('@/components/ChatInput/FloatingOverlay', () => ({ FloatingOverlay: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('@/components/ChatInput/Autocomplete', () => ({ Autocomplete: () => null }))
vi.mock('@/components/AssistantChat/StatusBar', () => ({ StatusBar: () => null }))
vi.mock('@/components/AssistantChat/SortableComposerAttachments', () => ({ SortableComposerAttachments: () => null }))
vi.mock('@/components/AssistantChat/ComposerButtons', () => ({
    ComposerButtons: () => null,
    // Thin pass-through exposing exactly the props the race depends on —
    // the real UnifiedButton's own rendering is covered by ComposerButtons.test.tsx.
    UnifiedButton: (props: {
        voiceStatus: string
        onVoiceToggle: () => void
        onVoiceAlternateToggle?: () => void
        dictationEnabled?: boolean
    }) => (
        <div>
            <span data-testid="voice-status">{props.voiceStatus}</span>
            <span data-testid="voice-mode">{props.dictationEnabled ? 'dictation' : 'assistant'}</span>
            <button type="button" data-testid="voice-tap" onClick={props.onVoiceToggle}>tap</button>
            <button
                type="button"
                data-testid="voice-alternate"
                disabled={!props.onVoiceAlternateToggle}
                onClick={() => props.onVoiceAlternateToggle?.()}
            >
                alternate
            </button>
        </div>
    ),
    DictationButton: () => null,
    isComposerPrimaryFillHeight: () => true,
}))

afterEach(() => {
    cleanup()
    runtime.dictation.status = 'disconnected'
    runtime.dictation.toggle.mockClear()
})

it('tracks whichever channel the alternate-mode gesture actually started, not just the stored default', () => {
    const onVoiceToggle = vi.fn()
    const view = render(
        <I18nProvider>
            <HappyComposer sessionId="s" voiceStatus="disconnected" onVoiceToggle={onVoiceToggle} />
        </I18nProvider>,
    )

    // Default mode is dictation: idle, a plain tap would start dictation.
    expect(screen.getByTestId('voice-mode')).toHaveTextContent('dictation')
    // Exact match: 'disconnected' containing the substring 'connected'
    // makes a plain toHaveTextContent('connected') pass on EITHER status.
    expect(screen.getByTestId('voice-status')).toHaveTextContent(/^disconnected$/)

    // Long-press/right-click fires the one-shot alternate (assistant) —
    // this calls the real onVoiceToggle prop directly, never dictation.toggle.
    fireEvent.click(screen.getByTestId('voice-alternate'))
    expect(onVoiceToggle).toHaveBeenCalledOnce()
    expect(runtime.dictation.toggle).not.toHaveBeenCalled()

    // The assistant connection comes up (parent reports it via voiceStatus).
    // The stored default is still dictation — only the gesture used
    // assistant, just this once.
    view.rerender(
        <I18nProvider>
            <HappyComposer sessionId="s" voiceStatus="connected" onVoiceToggle={onVoiceToggle} />
        </I18nProvider>,
    )

    // The bug: effectiveVoiceStatus tracked only the default (dictation,
    // still 'disconnected'), so this would have stayed 'disconnected' and a
    // following tap would have started dictation on top of the live
    // assistant call instead of stopping it.
    expect(screen.getByTestId('voice-status')).toHaveTextContent(/^connected$/)
    // Same bug class, caught by cold review on the fork-stage PR: mode-
    // dependent controls (icon, direct-send eligibility, mute toggle) were
    // still keyed on dictationActive (the stored default), so they'd have
    // kept reading 'dictation' here even though assistant is what's live.
    expect(screen.getByTestId('voice-mode')).toHaveTextContent('assistant')

    act(() => { fireEvent.click(screen.getByTestId('voice-tap')) })
    expect(onVoiceToggle).toHaveBeenCalledTimes(2)
    expect(runtime.dictation.toggle).not.toHaveBeenCalled()
})
