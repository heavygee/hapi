import type { TranscriptionProvider } from '@hapi/protocol/voice'

/** Curated cloud presets shown when onboarding dictation credentials. */
export const DICTATION_PROVIDER_PRESETS = [
    'elevenlabs',
    'openai',
    'groq',
] as const satisfies readonly TranscriptionProvider[]

export type DictationProviderPreset = typeof DICTATION_PROVIDER_PRESETS[number]

/**
 * Providers offered in the dictation credential onboard panel: the curated
 * hosted presets, plus OpenAI-compatible as the always-available generic
 * endpoint escape hatch (local Whisper / faster-whisper / any
 * `/v1/audio/transcriptions` server — base URL and model are required, the
 * API key is optional), and Deepgram when credentials already exist so an
 * existing key stays rotatable/clearable from the UI.
 */
export function dictationOnboardProviders(
    includeDeepgram: boolean
): Array<DictationProviderPreset | 'deepgram' | 'openai-compatible'> {
    return [
        ...DICTATION_PROVIDER_PRESETS,
        ...(includeDeepgram ? ['deepgram' as const] : []),
        'openai-compatible' as const,
    ]
}
