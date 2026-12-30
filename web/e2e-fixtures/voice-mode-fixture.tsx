import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { UnifiedButton } from '../src/components/AssistantChat/ComposerButtons'
import { I18nProvider } from '../src/lib/i18n-context'
import { initializeTheme } from '../src/hooks/useTheme'
import '../src/index.css'

initializeTheme()

declare global {
    interface Window {
        __voiceModeE2E?: { defaultCalls: number; alternateCalls: number }
    }
}

window.__voiceModeE2E = { defaultCalls: 0, alternateCalls: 0 }

function Fixture() {
    const params = new URLSearchParams(window.location.search)
    const dictationDefault = params.get('mode') === 'dictation'
    const defaultLabel = dictationDefault ? 'Dictate' : 'Voice assistant'
    const alternateLabel = dictationDefault ? 'Voice assistant' : 'Dictate'
    const [log, setLog] = useState('idle')

    return (
        <div className="flex min-h-screen flex-col items-start gap-6 bg-[var(--app-bg)] p-12">
            <p className="text-sm text-[var(--app-fg)]/70">
                Default mode: <strong>{defaultLabel}</strong> — a plain tap starts this.
                Long-press (touch) or right-click starts <strong>{alternateLabel}</strong> instead, just once.
            </p>
            <div data-testid="voice-event-log" className="text-sm font-medium text-[var(--app-fg)]">
                Last action: {log}
            </div>
            <div className="h-20 w-20 overflow-hidden rounded-[20px]">
                <UnifiedButton
                    canSend={false}
                    voiceStatus="disconnected"
                    voiceEnabled
                    dictationEnabled={dictationDefault}
                    controlsDisabled={false}
                    onSend={() => {}}
                    onVoiceToggle={() => {
                        window.__voiceModeE2E!.defaultCalls += 1
                        setLog(`started ${defaultLabel} (default, plain tap)`)
                    }}
                    onVoiceAlternateToggle={() => {
                        window.__voiceModeE2E!.alternateCalls += 1
                        setLog(`started ${alternateLabel} (alternate, long-press/right-click)`)
                    }}
                    voiceLabel={defaultLabel}
                    voiceAlternateLabel={alternateLabel}
                    fillHeight
                />
            </div>
        </div>
    )
}

createRoot(document.getElementById('root')!).render(
    <I18nProvider><Fixture /></I18nProvider>,
)
