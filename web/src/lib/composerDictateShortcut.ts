import type { ConversationStatus } from '@/realtime/types'
import { DEFAULT_CHAT_SHORTCUTS, matchesChatShortcut } from './chatShortcuts'

/**
 * True if the keystroke matches the composer dictation / voice toggle shortcut
 * (Ctrl/Cmd + Shift + D, no Alt). Pure for unit tests.
 *
 * Modifier shape matches scratchlist (Ctrl/Cmd+Shift+S) and model cycle
 * (Ctrl/Cmd+M). Shift+D avoids browser bookmark / devtools clashes on bare D.
 */
export function isDictateToggleHotkey(e: {
    metaKey: boolean
    ctrlKey: boolean
    shiftKey: boolean
    altKey: boolean
    key: string
}, shortcut: string | null = DEFAULT_CHAT_SHORTCUTS.dictation): boolean {
    return matchesChatShortcut(e, shortcut)
}

/**
 * True if the keystroke matches the dedicated "start voice assistant"
 * shortcut (Ctrl/Cmd+Shift+A by default — Shift+V is the native
 * paste-as-plain-text chord in most browsers/editors and must stay free).
 * Unlike isDictateToggleHotkey this
 * always targets assistant mode specifically — it does not toggle whichever
 * mode is the stored default (see shouldInvokeVoiceAssistantShortcut).
 */
export function isVoiceAssistantHotkey(e: {
    metaKey: boolean
    ctrlKey: boolean
    shiftKey: boolean
    altKey: boolean
    key: string
}, shortcut: string | null = DEFAULT_CHAT_SHORTCUTS.voiceAssistant): boolean {
    return matchesChatShortcut(e, shortcut)
}

/**
 * True when the global dictate hotkey should be SKIPPED for the event target.
 *
 * Same dialog / single-line input guards as scratchlist
 * (`isScratchlistHotkeyBlockedTarget`), but the rich composer (contentEditable)
 * is allowed so the shortcut works while typing in the main input.
 */
export function isDictateHotkeyBlockedTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false
    if (target.closest('[data-testid="rich-composer-input"]') !== null) return false
    if (target.closest('[role="dialog"]') !== null) return true
    if (target instanceof HTMLInputElement) return true
    if (target instanceof HTMLSelectElement) return true
    if (target.isContentEditable === true) return true
    return target.getAttribute('contenteditable') === 'true'
}

/**
 * Mirrors DictationButton + UnifiedButton voice-start/stop rules so the hotkey
 * does not send chat text or start voice when the mic UI would not.
 *
 * With a draft, primary is Send but the toolbar DictationButton still
 * starts/stops voice — hotkey follows that control.
 */
export function shouldInvokeComposerDictateShortcut(args: {
    controlsDisabled: boolean
    voiceEnabled: boolean
    dictationActive: boolean
    voiceStatus: ConversationStatus
    canSend: boolean
    routesToScratchlist: boolean
}): boolean {
    if (args.controlsDisabled || !args.voiceEnabled) return false
    const isVoiceActive = args.voiceStatus === 'connecting' || args.voiceStatus === 'connected'
    if (isVoiceActive) return true
    // Scratchlist owns Send — same suppress as UnifiedButton / draft voice button.
    if (args.routesToScratchlist) return false
    // Empty primary voice/dictate, or draft toolbar DictationButton.
    return true
}

/**
 * Gates the dedicated voice-assistant shortcut (unconditional — starts
 * assistant mode regardless of the stored default; one-shot — never writes
 * the preference). Blocked while dictation is actively capturing audio so
 * the shortcut cannot open a second microphone session; once assistant
 * audio itself is live the same shortcut acts as the existing stop toggle.
 */
export function shouldInvokeVoiceAssistantShortcut(args: {
    controlsDisabled: boolean
    dictationStatus: ConversationStatus
}): boolean {
    if (args.controlsDisabled) return false
    return args.dictationStatus !== 'connecting' && args.dictationStatus !== 'connected'
}
