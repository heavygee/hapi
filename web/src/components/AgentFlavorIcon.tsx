// Deep component imports on purpose: the package root re-exports ./features,
// which pulls in uninstalled peer deps (@lobehub/ui, antd). The Mono/Color
// components only depend on react and es-toolkit.
import AntigravityColor from '@lobehub/icons/es/Antigravity/components/Color'
import ClaudeColor from '@lobehub/icons/es/Claude/components/Color'
import CodexColor from '@lobehub/icons/es/Codex/components/Color'
import CursorMono from '@lobehub/icons/es/Cursor/components/Mono'
import DeepSeekColor from '@lobehub/icons/es/DeepSeek/components/Color'
import GeminiColor from '@lobehub/icons/es/Gemini/components/Color'
import GrokMono from '@lobehub/icons/es/Grok/components/Mono'
import KimiMono from '@lobehub/icons/es/Kimi/components/Mono'
import OpenCodeMono from '@lobehub/icons/es/OpenCode/components/Mono'
import type { IconType } from '@lobehub/icons/es/types'
import { CopilotIcon } from '@/components/icons/CopilotIcon'
import { MuseIcon } from '@/components/icons/MuseIcon'

// Brand logos per agent flavor. Color variant where it stays visible on both
// light and dark surfaces (claude/codex/gemini); Mono (currentColor) where the
// package ships no Color variant — or where, like KimiColor, the main glyph is
// hard-coded #fff and would vanish on the default light theme.
const FLAVOR_LOGOS: Record<string, IconType> = {
    agy: AntigravityColor,
    claude: ClaudeColor,
    codex: CodexColor,
    dsh: DeepSeekColor,
    cursor: CursorMono,
    gemini: GeminiColor,
    grok: GrokMono,
    kimi: KimiMono,
    opencode: OpenCodeMono,
}

function PiLogo() {
    return (
        <svg viewBox="0 0 800 800" width="100%" height="100%" fill="currentColor">
            <path fillRule="evenodd" d="M165.29 165.29h352.07V400H400v117.36H282.65v117.36H165.29zM282.65 282.65V400H400V282.65z" />
            <path d="M517.36 400h117.36v234.72H517.36z" />
        </svg>
    )
}

// Grok Bot (grokbot-t3-bridge) is an unofficial reverse-engineered bridge —
// neither xAI's Grok (the existing `grok` flavor) nor Cursor's own branding
// is ours to reuse here, so this is a plain geometric "bot" glyph distinct
// from both.
function GrokBotLogo() {
    return (
        <svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="8" width="16" height="11" rx="3" />
            <path d="M12 8V4" />
            <circle cx="12" cy="3" r="1.1" fill="currentColor" stroke="none" />
            <circle cx="8.5" cy="13" r="1.3" fill="currentColor" stroke="none" />
            <circle cx="15.5" cy="13" r="1.3" fill="currentColor" stroke="none" />
            <path d="M9 17h6" />
            <path d="M2 11.5h2M20 11.5h2" />
        </svg>
    )
}

const UNKNOWN_FLAVOR_BADGE = {
    label: 'Un',
    colors: 'bg-[var(--app-secondary-bg)] text-[var(--app-hint)]',
}

export function AgentFlavorIcon({
    flavor,
    className,
    'data-testid': dataTestId,
}: {
    flavor?: string | null
    className?: string
    'data-testid'?: string
}) {
    const normalized = (flavor ?? '').trim().toLowerCase()
    const sizeClass = className ?? 'h-4 w-4'
    if (normalized === 'copilot') {
        return (
            <span
                aria-hidden="true"
                data-testid={dataTestId}
                className={`inline-flex items-center justify-center leading-none text-[#24292f] dark:text-[#e6edf3] ${sizeClass}`}
            >
                <CopilotIcon size="100%" />
            </span>
        )
    }

    if (normalized === 'museai') {
        return (
            <span
                aria-hidden="true"
                className={`inline-flex items-center justify-center leading-none ${sizeClass}`}
            >
                <MuseIcon size="100%" />
            </span>
        )
    }

    const Logo = FLAVOR_LOGOS[normalized]

    if (Logo) {
        return (
            <span
                aria-hidden="true"
                data-testid={dataTestId}
                className={`inline-flex items-center justify-center leading-none ${sizeClass}`}
            >
                <Logo size="100%" />
            </span>
        )
    }

    if (normalized === 'pi') {
        return (
            <span
                aria-hidden="true"
                data-testid={dataTestId}
                className={`inline-flex items-center justify-center leading-none text-[var(--app-fg)] ${sizeClass}`}
            >
                <PiLogo />
            </span>
        )
    }

    if (normalized === 'grokbot') {
        return (
            <span
                aria-hidden="true"
                data-testid={dataTestId}
                className={`inline-flex items-center justify-center leading-none text-[var(--app-fg)] ${sizeClass}`}
            >
                <GrokBotLogo />
            </span>
        )
    }

    const badge = UNKNOWN_FLAVOR_BADGE
    return (
        <span
            aria-hidden="true"
            data-testid={dataTestId}
            className={`inline-flex items-center justify-center rounded-sm text-[8px] font-semibold leading-none ${badge.colors} ${sizeClass}`}
        >
            {badge.label}
        </span>
    )
}
