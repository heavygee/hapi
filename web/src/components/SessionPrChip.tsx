import { useId } from 'react'
import type { ExternalRef, GithubPrExternalRef, GithubPrStatus } from '@/types/api'
import { getPrimaryGithubPrRef, githubPrStatusEmoji } from '@hapi/protocol'
import { cn } from '@/lib/utils'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'
import { HoverTooltip } from '@/components/HoverTooltip'
import { FueDot } from '@/components/Fue'

type RelativeTimeTFunc = (key: string, params?: Record<string, string | number>) => string

/** Chip cache older than this is treated as honesty-❓ (muted tone).
 *  Default 3h — Meta refreshes hourly; see config/pr-chip-states.yaml staleMs. */
export const GITHUB_PR_CHIP_STALE_MS = 3 * 60 * 60 * 1000
import type { ExternalRef, GithubPrExternalRef } from '@/types/api'
import {
    DEFAULT_PR_CHIP_DISPLAY,
    formatGithubPrChipLabel,
    getPrimaryGithubPrRef,
    resolveGithubPrChipDisplay,
    type PrChipDisplayProfile,
    type PrChipTone,
    type ResolvedPrChipDisplay
} from '@hapi/protocol'
import { cn } from '@/lib/utils'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'
import { HoverTooltip, SESSION_ROW_TOOLTIP_FOCUS_CLASS } from '@/components/HoverTooltip'
import { useMinuteTick } from '@/hooks/useMinuteTick'

type TFunc = (key: string, params?: Record<string, string | number>) => string

/** Built-in forge labels from DEFAULT_PR_CHIP_DISPLAY → i18n keys. Estate labels pass through. */
const DEFAULT_PR_STATUS_LABEL_KEYS: Readonly<Record<string, string>> = {
    'merged': 'session.item.prStatus.merged',
    'closed': 'session.item.prStatus.closed',
    'draft': 'session.item.prStatus.draft',
    'checks failed': 'session.item.prStatus.checksFailed',
    'conflicts': 'session.item.prStatus.conflicts',
    'merge blocked': 'session.item.prStatus.mergeBlocked',
    'checks running': 'session.item.prStatus.checksRunning',
    'unstable': 'session.item.prStatus.unstable',
    'behind base': 'session.item.prStatus.behindBase',
    'ready to merge': 'session.item.prStatus.readyToMerge',
    'mergeable': 'session.item.prStatus.mergeable',
    'checks passed': 'session.item.prStatus.checksPassed',
}

function localizePrStatusLabel(label: string | undefined, t: TFunc): string | undefined {
    if (!label) return undefined
    const key = DEFAULT_PR_STATUS_LABEL_KEYS[label]
    return key ? t(key) : label
}

export type SessionPrChipProps = {
    refs: readonly ExternalRef[] | null | undefined
    className?: string
    /** Injectable clock for tests (ms since epoch). */
    nowMs?: number
}

export type GithubPrChipDisplay = {
    /** Status used for emoji + tone (unknown when cache is stale). */
    status: GithubPrStatus | undefined
    stale: boolean
}

// `GithubPrExternalRef.status` is a plain string at the wire level now —
// the shared schema stopped enforcing this fork's own chip-status
// vocabulary (operator decision, hapi#238 schema reconciliation: a project
// with its own PR-workflow status values must be able to write them without
// the wire schema rejecting the whole ref). This chip's own emoji/tone
// display is still this project's business, so it narrows to the known
// subset here and falls back to the neutral "uncached" display — matching
// the existing `!ref.status` early-return below — for anything else, rather
// than assuming the wire value is always one of these.
const KNOWN_GITHUB_PR_STATUSES = new Set<GithubPrStatus>(
    ['unknown', 'pending', 'clean', 'needs_work', 'needs_operator', 'pre_pr', 'merged', 'complete']
)

function toKnownGithubPrStatus(status: string | undefined): GithubPrStatus | undefined {
    return status !== undefined && KNOWN_GITHUB_PR_STATUSES.has(status as GithubPrStatus)
        ? (status as GithubPrStatus)
        : undefined
}

/**
 * Resolve display status from cached `externalRefs` fields.
 * Never live-queries GitHub — when `statusCheckedAt` is older than staleMs
 * (default 3h), mute to `unknown` / ❓.
 */
export function resolveGithubPrChipDisplay(
    ref: GithubPrExternalRef,
    nowMs: number = Date.now(),
    staleMs: number = GITHUB_PR_CHIP_STALE_MS
): GithubPrChipDisplay {
    const knownStatus = toKnownGithubPrStatus(ref.status)
    if (!knownStatus) return { status: undefined, stale: false }
    if (
        typeof ref.statusCheckedAt === 'number'
        && nowMs - ref.statusCheckedAt > staleMs
    ) {
        return { status: 'unknown', stale: true }
    }
    return { status: knownStatus, stale: false }
}

/** Pulse on the existing PR chip while Meta hold is latched (not a new FUE id). */
export function isGithubPrHoldPulse(display: GithubPrChipDisplay): boolean {
    return display.status === 'needs_operator' && !display.stale
}

/**
 * Compact chip glyph: status emoji only (or `PR` when uncached).
 * Full `repo#N` + status copy lives in the tooltip / action-menu header.
 */
export function formatGithubPrChipLabel(
    ref: GithubPrExternalRef,
    nowMs?: number
): string {
    const { status } = resolveGithubPrChipDisplay(ref, nowMs ?? Date.now())
    const emoji = githubPrStatusEmoji(status)
    if (emoji) return emoji
    return 'PR'
}

function statusToneClass(status: GithubPrStatus | undefined): string {
    switch (status) {
        case 'clean':
            return 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
        case 'needs_work':
            return 'border-amber-500/50 text-amber-800 dark:text-amber-200'
        case 'needs_operator':
            return 'border-rose-500/70 text-rose-800 dark:text-rose-200'
        case 'pending':
            return 'border-sky-500/40 text-sky-700 dark:text-sky-300'
        case 'merged':
            return 'border-violet-500/40 text-violet-700 dark:text-violet-300'
        case 'complete':
            return 'border-stone-500/40 text-stone-700 dark:text-stone-300'
        case 'pre_pr':
            return 'border-[var(--app-border)] text-[var(--app-muted-fg)]'
        case 'unknown':
            return 'border-dashed border-[var(--app-border)] text-[var(--app-muted-fg)]'
        default:
            return 'border-[var(--app-border)] text-[var(--app-link)]'
    }
}

/**
 * Glyph + status body shared by chip tooltip and session action menus.
 */
export function formatGithubPrChipDetailParts(
    ref: GithubPrExternalRef,
    display: GithubPrChipDisplay,
    t: RelativeTimeTFunc,
    nowMs?: number
): { glyph: string; detail: string } {
    const glyph = formatGithubPrChipLabel(ref, nowMs)
    const identity = `${ref.repo}#${ref.number}`
    if (!ref.status && !display.status) return { glyph, detail: identity }
    const relative = typeof ref.statusCheckedAt === 'number'
        ? formatRelativeTime(ref.statusCheckedAt, t)
        : null
    const checked = relative ? ` · checked ${relative}` : ''
    const staleHours = Math.round(GITHUB_PR_CHIP_STALE_MS / (60 * 60 * 1000))
    const staleNote = display.stale ? ` · stale (>${staleHours}h)` : ''
    const shown = display.status ?? ref.status
    const action = !display.stale && ref.statusAction ? ` — ${ref.statusAction}` : ''
    return { glyph, detail: `${identity} · ${shown}${checked}${staleNote}${action}` }
}

/** Same string as chip mouseover tooltip: `glyph owner/repo#N · status…`. */
export function formatGithubPrChipTitle(
    ref: GithubPrExternalRef,
    display: GithubPrChipDisplay,
    t: RelativeTimeTFunc,
    nowMs?: number
): string {
    const { glyph, detail } = formatGithubPrChipDetailParts(ref, display, t, nowMs)
    return `${glyph} ${detail}`
}

/**
 * Compact primary GitHub PR chip for session list rows.
 * Glyph stays compact; mouseover/focus on *this chip* reveals the same
 * detail string as the session action menu (emoji + status explanation).
 */
export function SessionPrChip(props: SessionPrChipProps) {
    const { t } = useTranslation()
    const tooltipId = useId()
    const clockTick = useMinuteTick(props.nowMs === undefined)
    void clockTick
    const nowMs = props.nowMs ?? Date.now()
    const profile = props.displayProfile ?? DEFAULT_PR_CHIP_DISPLAY

    const primary = getPrimaryGithubPrRef(props.refs)
    if (!primary) return null

    const nowMs = props.nowMs ?? Date.now()
    const display = resolveGithubPrChipDisplay(primary, nowMs)
    const glyph = formatGithubPrChipLabel(primary, nowMs)
    const detail = formatGithubPrChipTitle(primary, display, t, nowMs)
    const holdPulse = isGithubPrHoldPulse(display)

    return (
        <HoverTooltip
            id={tooltipId}
            side="bottom"
            align="end"
            hoverGroup="help"
            className={cn('relative z-20 shrink-0 overflow-visible', props.className)}
            tooltipClassName="max-w-[18rem] whitespace-normal"
            target={(
                <a
                    href={primary.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="session-pr-chip"
                    data-pr-status={display.status ?? 'unset'}
                    data-pr-stale={display.stale ? '1' : '0'}
                    data-pr-hold={holdPulse ? '1' : '0'}
                    aria-describedby={tooltipId}
                    title={detail}
                    aria-label={
                        display.status
                            ? t('session.item.prChipWithStatus', {
                                number: primary.number,
                                status: display.status
                            })
                            : t('session.item.prChip', { number: primary.number })
                    }
                    onClick={(event) => event.stopPropagation()}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    className={cn(
                        'relative inline-flex min-w-[1.35rem] shrink-0 items-center justify-center rounded-md border',
                        'bg-[var(--app-subtle-bg)] px-1 py-0.5 text-[12px] font-medium leading-none',
                        'hover:opacity-90 focus-visible:outline-none',
                        'focus-visible:ring-2 focus-visible:ring-[var(--app-link)]',
                        statusToneClass(display.status)
                    )}
                >
                    {glyph}
                    {holdPulse ? (
                        <FueDot pulsing color="bg-rose-500" ariaLabel="operator hold" />
                    ) : null}
                </a>
            )}
        >
            <span className="block font-medium">{detail}</span>
        </HoverTooltip>
    )
}
