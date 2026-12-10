import { isLiveLifecycleState } from '@hapi/protocol/sessionLifecycle'
import {
    Children,
    cloneElement,
    createContext,
    Fragment,
    isValidElement,
    memo,
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type MutableRefObject,
    type KeyboardEvent,
    type MouseEvent,
    type ReactElement,
    type ReactNode
} from 'react'
import * as Popover from '@radix-ui/react-popover'
import { SessionListScrollAnchor } from './SessionListScrollAnchor'
import type { SessionContentSearchResponse, SessionSummary, Machine } from '@/types/api'
import type { ExternalRef } from '@hapi/protocol/types'
import { SESSION_LIFECYCLE_IDLE, getPrimaryGithubPrRef, compareDescWithKeyTiebreak, compareSessionsByOrderKeyDesc, DEFAULT_PR_CHIP_DISPLAY, resolveGithubPrChipDisplay } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import {
    buildSessionSearchScoreIndex,
    compareSessionsBySearchRelevance,
    rankSessionGroupsBySearchRelevance,
    sessionMatchesQuery,
    sortSessionsBySearchRelevance
} from '@/lib/sessionListSearch'
import { useLongPress } from '@/hooks/useLongPress'
import { useHoldToTalk } from '@/hooks/useHoldToTalk'
import { useDictation } from '@/hooks/useDictation'
import { useVoiceInputPreferences } from '@/hooks/useVoiceInputPreferences'
import { usePlatform } from '@/hooks/usePlatform'
import { sessionArchiveMutationKey, useSessionActions, sessionPinMutationKey } from '@/hooks/mutations/useSessionActions'
import { useLowRateAnimation } from '@/hooks/useLowRateAnimation'
import { useIsMutating } from '@tanstack/react-query'
import { SessionActionMenu } from '@/components/SessionActionMenu'
import { ProjectGroupActionMenu } from '@/components/ProjectGroupActionMenu'
import { SessionExportDialog } from '@/components/SessionExportDialog'
import { RenameSessionDialog } from '@/components/RenameSessionDialog'
import { LinkPrDialog } from '@/components/LinkPrDialog'
import { SessionPrChip, formatGithubPrChipDetailParts } from '@/components/SessionPrChip'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { CopyIcon, CheckIcon, InfoIcon, MarkAllReadIcon, ArchiveIcon, LoaderIcon, PinOffIcon } from '@/components/icons'
import { safeCopyToClipboard } from '@/lib/clipboard'
import { useProjectGroupActions } from '@/hooks/mutations/useProjectGroupActions'
import { getProjectGroupActionAvailability } from '@/lib/projectGroupActions'
import { ArchiveSessionDialog } from '@/components/ArchiveSessionDialog'
import { DeleteSessionDialog } from '@/components/DeleteSessionDialog'
import { useFue } from '@/lib/use-fue'
import { FueCallout, FueDot } from '@/components/Fue'
function PinnedSectionIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className={props.className} aria-hidden="true">
            <path d="M12 17v5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
            <path d="M5 17h14" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
            <path d="M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z" />
        </svg>
    )
}
import { cn } from '@/lib/utils'
import { normalizeSearchDictation } from '@/lib/normalizeSearchDictation'
import { useTranslation } from '@/lib/use-translation'
import { DEFAULT_SESSION_PREVIEW_LIMIT, useSessionPreviewLimit } from '@/hooks/useSessionPreviewLimit'
import { useSessionListStatusMode } from '@/hooks/useSessionListStatusMode'
import { DEFAULT_SESSION_LIST_VIEW, useSessionListView, type SessionListView } from '@/hooks/useSessionListView'
import { SessionListViewMenu } from '@/components/SessionListViewMenu'
import {
    BLOCKED_ALERT_PULSE_MS,
    useBlockedAlertMode,
    type BlockedAlertMode
} from '@/hooks/useBlockedAlertMode'
import { playBlockedAlertSound } from '@/lib/blockedAlertSound'
import { useShowActiveSessionsOnly } from '@/hooks/useShowActiveSessionsOnly'
import { usePinInProgressSessions, type PinInProgressMode } from '@/hooks/usePinInProgressSessions'
import { useKeepUnreadSessionsVisible } from '@/hooks/useKeepUnreadSessionsVisible'
import { createSessionComparator, getSessionSortKey } from '@/lib/sessionListOrder'
import { classifySessionAttention, getSessionBlockedLabelKey, getSessionBlockedState, sessionBlockedIsError, sessionIsBlocked, sessionIsUnread } from '@/lib/sessionAttention'
import { hasAgentForegroundWork, hasRunningAttachedJob } from '@/lib/sessionInProgress'
import { getSessionLastSeenAt, getSessionLastSeenSnapshot, getSessionManualUnreadAt, getUnreadSessionCount, markAllSessionsSeen, markSessionUnread, useSessionLastSeenVersion } from '@/lib/sessionLastSeen'
import { useSessionRowTooltipIds } from '@/components/HoverTooltip'
import { formatReopenError } from '@/lib/reopenError'
import { resolveCursorReopenGate } from '@/lib/sessionResume'
import { getSessionTitle, hasSessionTitleSignal } from '@/lib/sessionTitle'
import { getWorktreeSessionLabel } from '@/lib/sessionWorktreeLabel'
import { retargetSharePendingTransfer } from '@/lib/sharePendingState'
import { getGroupDisplayName, getSessionProjectLabel, getSessionProjectPath } from '@/lib/sessionProjectLabel'
import { getMachinePlatform, presentMachineHealth } from '@/lib/machineHealth'
import { MachineFilterBar, MachineSummaryRow } from '@/components/MachineFilterBar'
import { useSessionListMachineFilter } from '@/hooks/useSessionListMachineFilter'
import { useTransientScrollbar } from '@/hooks/useTransientScrollbar'
import { useScrollSelectedSessionIntoView } from '@/hooks/useScrollSelectedSessionIntoView'
import { useCursorChatStoreStatus } from '@/hooks/queries/useCursorChatStoreStatus'
import { useFeatures, type FeaturesResponse } from '@/hooks/queries/useFeatures'
import { useScratchlistSessionIds } from '@/hooks/queries/useScratchlistSessionIds'
import { SessionRowSummary } from '@/components/SessionRowSummary'
import { KitchenStatusChip } from '@/components/KitchenStatusChip'
import { UnblockReasonDialog } from '@/components/UnblockReasonDialog'
import { CalendarIcon, formatDateValue, parseLocalDate, SessionDateRangePicker } from '@/components/SessionDateFilter'
import { IssueRefChip } from '@/components/IssueRefChip'
import { sessionRowRefChips, shouldStackIssueAndPr } from '@/lib/sessionRowDensity'
import { getLinkedGithubIssue, type BoardItemMatch } from '@/lib/externalRefs'
import { Spinner } from '@/components/Spinner'
import { useToast, useAddToast } from '@/lib/toast-context'
import { transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { getPathDisplayName } from '@/utils/path'
import { shedToolbarSlots, toolbarActionBudget, TOOLBAR_GAP_PX, TOOLBAR_ICON_PX, TOOLBAR_MORE_PX, type ToolbarShedSlot } from '@/components/sessionToolbarShed'
function MoreHorizontalIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" />
            <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
            <circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" />
        </svg>
    )
}

/**
 * Small status dot whose pulse (when enabled) comes from the shared low-rate
 * ticker rather than a running CSS animation. `className` carries size/color.
 */
function LowRatePulseDot({ pulse, className }: { pulse: boolean; className: string }) {
    const ref = useRef<HTMLSpanElement | null>(null)
    useLowRateAnimation(ref, 'pulse', pulse)
    return <span ref={ref} className={className} aria-hidden="true" />
}

/** Narrow-header overflow for shed secondary actions (tiann/hapi#2039). */
function SessionListHeaderOverflow(props: { children: ReactNode }) {
    const { t } = useTranslation()
    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    data-testid="session-list-header-overflow"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                    title={t('sessions.toolbar.more')}
                    aria-label={t('sessions.toolbar.more')}
                >
                    <MoreHorizontalIcon className="h-5 w-5" />
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    align="end"
                    sideOffset={6}
                    className="z-50 flex max-w-[min(100vw-1rem,20rem)] flex-wrap items-center justify-end gap-1 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-1.5 shadow-xl"
                >
                    {props.children}
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
import {
    hasInProgressJobSession,
    hasUnarchivedJob
} from '@/lib/sessionInProgress'
import { useForkFlow } from '@/hooks/useForkFlow'
import { ForkPreviewDialog } from '@/components/AssistantChat/ForkPreviewDialog'
import { useMinuteTick } from '@/hooks/useMinuteTick'

/** Hit targets that must stay visible: icon, clear, calendar. Not the query text. */
function measureSearchChrome(
    search: HTMLElement,
    onMeasurePart?: (el: HTMLElement, width: number) => void
): number {
    const parts = [...search.querySelectorAll<HTMLElement>('[data-toolbar-chrome]')]
    if (parts.length === 0) return search.offsetWidth
    const gap = Number.parseFloat(getComputedStyle(search).columnGap) || 0
    const trigger = search.querySelector('button')
    const triggerStyle = trigger ? getComputedStyle(trigger) : null
    const triggerPad = triggerStyle
        ? (Number.parseFloat(triggerStyle.paddingLeft) || 0) + (Number.parseFloat(triggerStyle.paddingRight) || 0)
        : 0
    let total = 0
    for (const el of parts) {
        const width = el.offsetWidth
        total += width
        onMeasurePart?.(el, width)
    }
    return total + triggerPad + gap * Math.max(0, parts.length - 1)
}

export type SessionToolbarExtra = {
    id: string
    /** Higher sheds into More first. See sessionToolbarShed.ts. */
    keep: number
    node: ReactNode
    widthPx?: number
}

/** Offscreen measure clones must not duplicate data-testid for Testing Library. */
function stripTestIds(node: ReactNode): ReactNode {
    if (node == null || typeof node === 'boolean') return node
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return Children.map(node, stripTestIds)
    if (!isValidElement(node)) return node
    const element = node as ReactElement<{ 'data-testid'?: string; children?: ReactNode }>
    const nextChildren = element.props.children !== undefined
        ? stripTestIds(element.props.children)
        : element.props.children
    if (element.type === Fragment) {
        return cloneElement(element, undefined, nextChildren)
    }
    return cloneElement(element, { 'data-testid': undefined }, nextChildren)
}

export { getWorktreeSessionLabel } from '@/lib/sessionWorktreeLabel'

/** Outer row chrome — selected background lives here, not on the button. */
export function sessionListItemWrapperClassName(selected: boolean): string {
    return `session-list-item flex w-full items-stretch rounded-lg transition-colors${selected ? ' bg-[var(--app-secondary-bg)]' : ''}`
}

/** Focusable row control — owns `group/session-row` for keyboard tooltip reveal. */
export function sessionListItemButtonClassName(): string {
    return 'group/session-row flex min-w-0 flex-1 flex-col gap-1 px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] select-none rounded-lg'
}

export type SessionGroup = {
    key: string
    directory: string
    displayName: string
    machineId: string | null
    sessions: SessionSummary[]
    latestUpdatedAt: number
    /** Newest creation-time key in the group. Drives the fixed-order group
     *  sort: a group only moves when a NEW session is created inside it. */
    latestOrderAt: number
    hasActiveSession: boolean
    hasPinnedSession: boolean
}

export type SessionSearchMode = 'default' | 'exclude'
const MIN_CONTENT_SEARCH_QUERY_LENGTH = 2

const RUNNING_BUCKETS = [
    { key: 'jobs', labelKey: 'session.item.attachedJob', colorClass: 'text-[var(--app-badge-success-text)]', pulse: true },
    { key: 'working', labelKey: 'session.item.running', colorClass: 'text-[var(--app-badge-success-text)]', pulse: true },
    { key: 'pending', labelKey: 'session.item.pending', colorClass: 'text-[var(--app-badge-warning-text)]', pulse: true },
    { key: 'active', labelKey: 'session.item.active', colorClass: 'text-[var(--app-hint)]', pulse: false },
    // tiann/hapi#1820: connected, but the hub has seen nothing except
    // keepalives for the configured window. Split out so a fleet of zombies
    // does not read as a fleet of ready sessions.
    { key: 'idle', labelKey: 'session.item.idle', colorClass: 'text-[var(--app-hint)]', pulse: false },
] as const

type RunningBucketKey = (typeof RUNNING_BUCKETS)[number]['key']

function hasAgentInProgressActivity(session: SessionSummary): boolean {
    if (!session.active) {
        return false
    }
    // Durable project/global pins stay in project groups / top band (#1115).
    if (session.pinned || session.globalPinned) {
        return false
    }
    return hasAgentForegroundWork(session)
        || (session.pendingRequestsCount ?? 0) > 0
}

export function emptyRunningBuckets(): Record<RunningBucketKey, SessionSummary[]> {
    return { jobs: [], working: [], pending: [], active: [], idle: [] }
}

/**
 * Split the connected sessions into the in-progress / active sub-buckets the
 * pinned sections render. Pure so the bucketing rules stay testable.
 */
export function bucketRunningSessions(
    sessions: SessionSummary[],
    pinInProgressMode: PinInProgressMode,
    compare: (a: SessionSummary, b: SessionSummary) => number = compareSessionsByOrderKeyDesc,
    now = Date.now()
): Record<RunningBucketKey, SessionSummary[]> {
    const buckets = emptyRunningBuckets()
    if (pinInProgressMode === 'off') {
        return buckets
    }
    for (const session of sessions) {
        if (session.globalPinned || session.pinned) {
            continue
        }
        if (!isPinnedInProgressSession(session, pinInProgressMode, now)) {
            continue
        }
        const agentWorking = hasAgentForegroundWork(session)
        const agentPending = session.active
            && (session.pendingRequestsCount ?? 0) > 0
            && !agentWorking
        if (agentWorking) {
            buckets.working.push(session)
        } else if (agentPending) {
            // Operator action outranks the Jobs meter when both apply.
            buckets.pending.push(session)
        } else if (hasRunningAttachedJob(session)) {
            // Outliving job while agent is idle — not foreground "Running".
            buckets.jobs.push(session)
        } else if (session.metadata?.lifecycleState === SESSION_LIFECYCLE_IDLE) {
            // Keepalive-only: socket up, no agent progress for hours.
            buckets.idle.push(session)
        } else {
            // Quiet but connected: finished executing, operator will continue.
            buckets.active.push(session)
        }
    }
    for (const key of Object.keys(buckets) as RunningBucketKey[]) {
        buckets[key].sort(compare)
    }
    return buckets
}

/**
 * Sessions that float into the pinned In progress section.
 * Mode is a degree: off → jobs (outliving attachedJob) → all (jobs + agent activity).
 */
export function isPinnedInProgressSession(
    session: SessionSummary,
    mode: PinInProgressMode,
    now = Date.now()
): boolean {
    if (mode === 'off') {
        return false
    }
    // Durable project/global pins stay in project groups / top band (#1115).
    if (session.pinned || session.globalPinned) {
        return false
    }
    if (mode === 'jobs') {
        return hasInProgressJobSession(session, now)
    }
    return hasInProgressJobSession(session, now) || hasAgentInProgressActivity(session)
        // Fork: a session doing only background work, with nothing in the
        // foreground and no pending requests, still counts as in progress.
        || (session.active === true
            && !hasAgentForegroundWork(session)
            && (session.pendingRequestsCount ?? 0) === 0)
}

/**
 * Fires the arrival alert when a session *becomes* blocked (#1717).
 *
 * Keyed on session ids rather than the count, because a count alone cannot
 * tell "one resolved, another arrived" from "nothing happened" — that swap
 * nets to zero and would silently skip the alert on the new blocker.
 *
 * The alert deadline is state, not a timer owned by this effect: the blocked
 * id list churns constantly at fleet scale, and an effect that re-runs would
 * otherwise cancel its own pending clear and leave the counter pulsing
 * forever.
 *
 * `ready` gates the baseline. The router mounts this list with `sessions={[]}`
 * while `/sessions` is in flight, so seeding on the literal first render would
 * make every cold page load read its entire pre-existing backlog as brand new
 * and — in sound mode — buzz at you on every refresh.
 */
function useBlockedArrivalAlert(
    blockedIds: string[],
    mode: BlockedAlertMode,
    ready: boolean
): boolean {
    const [alertUntil, setAlertUntil] = useState(0)
    const [now, setNow] = useState(0)
    const seenRef = useRef<Set<string> | null>(null)

    const key = blockedIds.join(',')
    useEffect(() => {
        if (!ready) return
        const current = new Set(blockedIds)
        const seen = seenRef.current
        seenRef.current = current

        if (seen === null) return
        const arrived = blockedIds.some(id => !seen.has(id))
        if (!arrived || mode === 'count') return

        setAlertUntil(Date.now() + BLOCKED_ALERT_PULSE_MS)
        if (mode === 'sound') playBlockedAlertSound()
    }, [key, mode, ready]) // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (alertUntil === 0) return
        const remaining = alertUntil - Date.now()
        if (remaining <= 0) {
            setAlertUntil(0)
            return
        }
        const timer = setTimeout(() => {
            setAlertUntil(0)
            setNow(value => value + 1)
        }, remaining)
        return () => clearTimeout(timer)
    }, [alertUntil])

    void now
    return alertUntil > 0
}

export type BlockedJumpDirection = 'none' | 'up' | 'down' | 'both'

const BLOCKED_DIRECTION_GLYPH: Record<BlockedJumpDirection, string | null> = {
    none: null,
    up: '\u2191',
    down: '\u2193',
    both: '\u2195'
}

function BlockedFlagIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M4 21V4h13l-2 4 2 4H4" />
        </svg>
    )
}

/**
 * Always-visible blocked counter (#1717).
 *
 * This is the off-viewport answer. Edge chevrons cannot do this job: the
 * session list collapses directory groups and caps each group's preview, so a
 * blocked row is frequently not merely scrolled out of view but absent from
 * the DOM entirely — a "scroll down" hint would strand the operator on a
 * collapsed header. A header counter is always on screen, states a number, and
 * its click makes the row reachable before travelling to it.
 *
 * Deliberately a plain action button, not a filter toggle: blocked-only
 * narrowing lives in the combined filter menu (#1996 / #1772). This pill only
 * jumps to the next blocker.
 */
function BlockedJumpPill(props: {
    count: number
    direction: BlockedJumpDirection
    /** Briefly true after a NEW blocker arrives — see `useBlockedArrivalAlert`. */
    alerting: boolean
    onJump: () => void
}) {
    const { t } = useTranslation()
    const glyph = BLOCKED_DIRECTION_GLYPH[props.direction]
    const label = t('sessions.blocked.jump', { count: props.count })

    return (
        <button
            type="button"
            onClick={props.onJump}
            data-testid="blocked-jump-pill"
            title={label}
            aria-label={label}
            className={cn(
                'flex h-9 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs font-semibold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]',
                'border-[var(--app-badge-warning-border)] text-[var(--app-badge-warning-text)] hover:bg-[var(--app-badge-warning-bg)]',
                // Pulse only on arrival, never continuously: a permanent pulse
                // at fleet scale is wallpaper within a day, and this needs to
                // still mean something on day 200.
                props.alerting ? 'bg-[var(--app-badge-warning-bg)] animate-blocked-alert' : ''
            )}
        >
            <BlockedFlagIcon className="h-3.5 w-3.5" />
            <span>{props.count}</span>
            {glyph ? <span aria-hidden="true">{glyph}</span> : null}
        </button>
    )
}

export type SessionTimeRange = {
    start: number | null
    end: number | null
}

export function getSessionTimeRange(start: string, end: string): SessionTimeRange | null {
    const startDate = parseLocalDate(start)
    const endDate = parseLocalDate(end)
    if (!startDate || !endDate) return null
    if (endDate) endDate.setDate(endDate.getDate() + 1)
    return { start: startDate.getTime(), end: endDate.getTime() }
}

export function sessionMatchesTimeRange(
    session: SessionSummary,
    range: SessionTimeRange | null,
    selectedSessionId?: string | null
): boolean {
    if (!range || session.id === selectedSessionId) return true
    if (range.start !== null && session.updatedAt < range.start) return false
    if (range.end !== null && session.updatedAt >= range.end) return false
    return true
}


function SessionsEmptyState(props: {
    onNewSession: () => void
    onBrowse?: () => void
}) {
    const { t } = useTranslation()
    return (
        <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
            <svg
                xmlns="http://www.w3.org/2000/svg"
                width="44"
                height="44"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="text-[var(--app-hint)] opacity-60"
            >
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M3 9h18" />
                <path d="M8 14h8" />
                <path d="M8 17h5" />
            </svg>
            <div className="text-base font-medium text-[var(--app-fg)]">
                {t('sessions.empty.title')}
            </div>
            <div className="max-w-sm text-sm text-[var(--app-hint)]">
                {t('sessions.empty.hint')}
            </div>
            <div className="flex items-center gap-2 mt-2">
                <button
                    type="button"
                    onClick={props.onNewSession}
                    className="px-4 py-1.5 text-sm rounded-lg bg-[var(--app-button)] text-[var(--app-button-text)] font-medium hover:opacity-90 transition-opacity"
                >
                    {t('sessions.empty.startSession')}
                </button>
                {props.onBrowse && (
                    <button
                        type="button"
                        onClick={props.onBrowse}
                        className="px-4 py-1.5 text-sm rounded-lg border border-[var(--app-border)] text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
                    >
                        {t('sessions.empty.browse')}
                    </button>
                )}
            </div>
        </div>
    )
}

type MachineGroup = {
    machineId: string | null
    label: string
    projectGroups: SessionGroup[]
    totalSessions: number
    hasActiveSession: boolean
    latestUpdatedAt: number
    latestOrderAt: number
}

function usesWindowsSeparators(path: string): boolean {
    // Drive paths, plus UNC with either \\SERVER or //SERVER spelling.
    return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]/.test(path)
}

function stripTrailingSeparators(path: string): string {
    if (!usesWindowsSeparators(path)) {
        if (/^\/+$/.test(path)) return '/'
        return path.replace(/\/+$/, '')
    }
    if (/^[A-Za-z]:[\\/]+$/.test(path)) return path.slice(0, 3)
    return path.replace(/[\\/]+$/, '')
}

function normalizePathForCompare(path: string): string {
    const stripped = stripTrailingSeparators(path)
    return usesWindowsSeparators(path) ? stripped.replace(/\\/g, '/') : stripped
}

function pathComparisonKey(path: string): string {
    const normalized = normalizePathForCompare(path)
    return usesWindowsSeparators(path) ? normalized.toLowerCase() : normalized
}

function pathIsUnder(parent: string, child: string): boolean {
    const parentNorm = pathComparisonKey(parent)
    const childNorm = pathComparisonKey(child)
    return childNorm === parentNorm || childNorm.startsWith(`${parentNorm}/`)
}

function isHapiSiblingWorktree(basePath: string, worktreePath: string): boolean {
    const baseNorm = pathComparisonKey(basePath)
    const worktreeNorm = pathComparisonKey(worktreePath)
    return worktreeNorm.startsWith(`${baseNorm}-worktrees/`)
}

export type SessionGroupDirectorySource = {
    path?: string | null
    worktree?: { basePath?: string | null; worktreePath?: string | null } | null
}

/**
 * Directory used as the sidebar project-group key.
 *
 * Prefer worktree.basePath when the session path lives under it. When basePath
 * is a realpath of a symlink prefix (CLI realpaths worktreePath/basePath while
 * metadata.path may still use the logical spelling), require worktreePath to
 * sit under basePath before rewriting the group root from path — display-name
 * collision alone is not alias evidence.
 */
export function resolveSessionGroupDirectory(source: SessionGroupDirectorySource): string {
    // Do not trim(): trailing/leading spaces are valid POSIX path characters and
    // group.directory feeds Copy Path / New Session.
    const path = source.path ?? ''
    const basePath = source.worktree?.basePath ?? ''
    const worktreePath = source.worktree?.worktreePath ?? ''
    if (!basePath && !path) return 'Other'
    if (!basePath) return stripTrailingSeparators(path)
    if (!path) return stripTrailingSeparators(basePath)

    const normBase = stripTrailingSeparators(basePath)
    if (pathIsUnder(normBase, path)) {
        // On Windows, prefer path's casing for the shared root so a mixed-case
        // logical spelling and a lowercased realpath base still share one key.
        if (usesWindowsSeparators(path) || usesWindowsSeparators(basePath)) {
            const rootLen = normalizePathForCompare(normBase).length
            return stripTrailingSeparators(path.slice(0, rootLen))
        }
        return normBase
    }

    // Alias evidence: realpathed worktreePath under realpathed basePath (or
    // HAPI's sibling `<repo>-worktrees/<name>` layout), while path still uses a
    // logical spelling of the same checkout.
    const nestedUnderBase = pathIsUnder(normBase, worktreePath)
    const siblingBesideBase = isHapiSiblingWorktree(normBase, worktreePath)
    if (!worktreePath || (!nestedUnderBase && !siblingBesideBase)) {
        return normBase
    }

    const baseNorm = normalizePathForCompare(normBase)
    const worktreeNorm = normalizePathForCompare(worktreePath)
    const pathNorm = normalizePathForCompare(path)
    const suffix = worktreeNorm.slice(baseNorm.length)
    if (!suffix) return normBase

    // Prefer the occurrence whose parent matches basePath's display name so a
    // nested cwd that repeats the worktree suffix does not win via lastIndexOf.
    // Slice the original path so Windows forward-slash spelling is preserved.
    const windowsPath = usesWindowsSeparators(path) || usesWindowsSeparators(basePath)
    const baseDisplay = getPathDisplayName(baseNorm)
    const suffixFlags = windowsPath ? 'gi' : 'g'
    const suffixPattern = new RegExp(`${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$)`, suffixFlags)
    for (const match of pathNorm.matchAll(suffixPattern)) {
        const index = match.index
        if (index === undefined) continue
        const candidateDisplay = getPathDisplayName(pathNorm.slice(0, index))
        const displayMatches = windowsPath
            ? candidateDisplay.toLowerCase() === baseDisplay.toLowerCase()
            : candidateDisplay === baseDisplay
        if (!displayMatches) continue
        return stripTrailingSeparators(path.slice(0, index))
    }
    return normBase
}

export const UNKNOWN_MACHINE_ID = '__unknown__'
export const GROUP_SESSION_PREVIEW_LIMIT = DEFAULT_SESSION_PREVIEW_LIMIT

const MACHINE_LOCAL_AGENT_FLAVORS = new Set(['codex', 'claude', 'pi', 'opencode'])

export function getSessionDedupKey(session: SessionSummary): string | null {
    const agentId = session.metadata?.agentSessionId?.trim()
    if (!agentId) return null
    // Scope by flavor: agentSessionId is flattened from native ids and can retain a
    // stale cross-flavor value (codexSessionId ?? claudeSessionId ?? ...).
    const flavor = session.metadata?.flavor ?? 'unknown'
    // These native ids live in one machine's local store, and the hub keeps
    // sessions recorded on different machines apart: hiding one behind the
    // other would make an imported session look deleted.
    const machineId = MACHINE_LOCAL_AGENT_FLAVORS.has(flavor) ? session.metadata?.machineId : undefined
    return machineId ? `${flavor}:${machineId}:${agentId}` : `${flavor}:${agentId}`
}

export function deduplicateSessionsByAgentId(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    const byAgentId = new Map<string, SessionSummary[]>()
    const result: SessionSummary[] = []

    for (const session of sessions) {
        const dedupKey = getSessionDedupKey(session)
        if (!dedupKey) {
            result.push(session)
            continue
        }
        const group = byAgentId.get(dedupKey)
        if (group) {
            group.push(session)
        } else {
            byAgentId.set(dedupKey, [session])
        }
    }

    for (const group of byAgentId.values()) {
        group.sort((a, b) => {
            // Active session always wins — it's the live connection
            if (a.active !== b.active) return a.active ? -1 : 1
            // Among inactive duplicates, keep the selected one visible
            if (a.id === selectedSessionId) return -1
            if (b.id === selectedSessionId) return 1
            // Preserve an explicit pin when otherwise choosing by recency
            if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
            return b.updatedAt - a.updatedAt
        })
        const winner = group[0]!
        result.push(winner)
        // Hub skips merge when two rows stay active — keep job-bearing losers so the
        // outliving meter is not hidden behind a jobless duplicate winner.
        // A second live Claude row is a real process the hub will not merge;
        // hiding it would leave no way to reach (or stop) it.
        for (const duplicate of group.slice(1)) {
            if (hasRunningAttachedJob(duplicate) || (duplicate.active && duplicate.metadata?.flavor === 'claude')) {
                result.push(duplicate)
            }
        }
    }

    return result
}

export function isSidebarEmptySessionStub(session: SessionSummary): boolean {
    if (session.active || session.hasConversationContent) return false
    const meta = session.metadata
    if (!meta) return true
    if (meta.agentSessionId?.trim()) return false
    if (hasSessionTitleSignal(session)) return false
    return true
}

export function shouldShowSessionInSidebar(session: SessionSummary, selectedSessionId?: string | null): boolean {
    if (session.id === selectedSessionId) return true
    // Running attached jobs must survive before the empty-stub filter — a job can
    // register before agentSessionId/name/summary land, and idle agents still
    // need the outliving meter visible in the list. Without the job check an
    // idle session whose only signal IS its running job was filtered out as an
    // empty stub, which hides exactly the case session jobs exist for.
    if (
        session.active
        || session.pinned
        || session.globalPinned
        || hasRunningAttachedJob(session)
    ) {
        return true
    }
    return !isSidebarEmptySessionStub(session)
}

/** Global durable pin — floats into the top Pinned sessions band. */
export function isExplicitlyPinnedSession(session: SessionSummary): boolean {
    return Boolean(session.globalPinned)
}

/** Sort for the global top Pinned band: pending/active first, then recency. */
export function sortGlobalPinnedSessions(sessions: SessionSummary[]): SessionSummary[] {
    return [...sessions].sort((a, b) => {
        const rankA = a.active ? (a.pendingRequestsCount > 0 ? 0 : 1) : 2
        const rankB = b.active ? (b.pendingRequestsCount > 0 ? 0 : 1) : 2
        if (rankA !== rankB) return rankA - rankB
        return b.updatedAt - a.updatedAt
    })
}

/**
 * Lift durable pins into a flat top band; omit them from project groups.
 * In-progress preference still applies only to the unpinned remainder.
 */
export function partitionGlobalPinnedSessions(sessions: SessionSummary[]): {
    pinned: SessionSummary[]
    unpinned: SessionSummary[]
} {
    const pinned: SessionSummary[] = []
    const unpinned: SessionSummary[] = []
    for (const session of sessions) {
        if (isExplicitlyPinnedSession(session)) {
            pinned.push(session)
        } else {
            unpinned.push(session)
        }
    }
    return { pinned: sortGlobalPinnedSessions(pinned), unpinned }
}

export function prepareSidebarSessions(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    return deduplicateSessionsByAgentId(sessions, selectedSessionId)
        .filter(session => shouldShowSessionInSidebar(session, selectedSessionId))
}

// "Active sessions only" view: hide inactive sessions, but never hide the one the
// operator currently has open — otherwise toggling the filter would yank the
// selected session out from under them. Idle sessions with a running attached
// job stay visible too — that is the headline use case for session jobs.
export function filterActiveSessionsOnly(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    return sessions.filter(session =>
        session.active
        || session.id === selectedSessionId
        || hasUnarchivedJob(session)
    )
}

/**
 * Working lens (#2002): match the In-progress "working" bucket — connected and
 * mid-turn (`thinking`) or running background agent tasks. Keep the open
 * session visible so toggling never yanks the main pane.
 */
// Transient unread lens: hide sessions the operator has already seen.
// Keep the open session visible. Not Overseer / "needs attention" — just unread.
export function filterSessionsForListStatus(
    sessions: SessionSummary[],
    status: SessionListView['status'],
    selectedSessionId?: string | null
): SessionSummary[] {
    if (status === 'all') return sessions
    if (status === 'active') return filterActiveSessionsOnly(sessions, selectedSessionId)
    // An inactive session whose attached job is still running is not archived.
    return sessions.filter(session =>
        session.id === selectedSessionId
        || (!session.active && !hasUnarchivedJob(session))
    )
}

// "Unread only" view: same rule as above, the open session always stays visible.
export function filterUnreadSessionsOnly<T extends Pick<SessionSummary, 'id'>>(
    sessions: T[],
    isUnread: (session: T) => boolean,
    selectedSessionId?: string | null
): T[] {
    return sessions.filter(session => session.id === selectedSessionId || isUnread(session))
}

// Keep the open session visible while filtering so changing the lens never
// removes the conversation currently shown in the main pane.
export function filterScratchlistSessionsOnly(
    sessions: SessionSummary[],
    selectedSessionId: string | null | undefined,
    scratchlistSessionIds: ReadonlySet<string>
): SessionSummary[] {
    return sessions.filter(session =>
        session.id === selectedSessionId
        || scratchlistSessionIds.has(session.id)
    )
}

// Machine scope lens: show one machine's sessions. Like the active-only and
// unread-only lenses, it never hides the session the operator currently has
// open — selecting a session on another machine would otherwise leave the list
// with no row for it at all.
export function filterSessionsByMachine(
    sessions: SessionSummary[],
    machineId: string | null,
    selectedSessionId?: string | null
): SessionSummary[] {
    if (machineId === null) return sessions
    return sessions.filter(session =>
        session.id === selectedSessionId
        || (session.metadata?.machineId ?? UNKNOWN_MACHINE_ID) === machineId
    )
}

/** The pinned sections, in render order, that a selected row can hide inside. */
export type PinnedSectionKey = 'pinned' | 'running' | 'active'

/**
 * Which pinned section holds `selectedSessionId`, or `null` when it is not in
 * one. Directory groups auto-expand around the selected session; the pinned
 * sections are collapsed by hand and had no equivalent, so a selection inside a
 * closed one stayed clipped with nothing to reveal.
 */
export function resolveSelectedSessionPinnedSection(
    selectedSessionId: string | null | undefined,
    sections: {
        globalPinned: SessionSummary[]
        running: Record<RunningBucketKey, SessionSummary[]>
    }
): PinnedSectionKey | null {
    if (!selectedSessionId) return null
    const holds = (sessions: SessionSummary[]) =>
        sessions.some(session => session.id === selectedSessionId)
    if (holds(sections.globalPinned)) return 'pinned'
    if (holds(sections.running.working) || holds(sections.running.pending)) return 'running'
    if (holds(sections.running.active) || holds(sections.running.idle)) return 'active'
    return null
}

/**
 * Whether a group's header has to name its machine. With no machine scope the
 * bar labels every group; with a scope active only the groups that are *not*
 * on it need naming — which is exactly the open session kept visible by
 * `filterSessionsByMachine`, whose directory can collide with a scoped one.
 */
export function shouldLabelGroupMachine(
    groupMachineId: string | null,
    activeMachineFilter: string | null,
    showMachineFilterBar: boolean
): boolean {
    if (!showMachineFilterBar) return false
    if (activeMachineFilter === null) return true
    return (groupMachineId ?? UNKNOWN_MACHINE_ID) !== activeMachineFilter
}

// "Working only" view (#2002): same predicate as the running-sessions
// "working" bucket — mid-turn or driving a background task, not merely
// connected. The selected session stays visible, same rule as the other
// ephemeral lenses.
export function filterWorkingSessionsOnly(
    sessions: SessionSummary[],
    selectedSessionId?: string | null
): SessionSummary[] {
    return sessions.filter(session =>
        session.id === selectedSessionId
        || hasAgentForegroundWork(session)
    )
}

// Keep the open session visible while filtering so changing the lens never
// removes the conversation currently shown in the main pane.
// Paginated session previews move one batch at a time in either direction.
// Counts always stay within the configured preview floor and the group total.
export function getNextSessionVisibleCount(current: number, step: number, total: number): number {
    return Math.min(current + Math.max(1, step), total)
}

export function getPreviousSessionVisibleCount(current: number, step: number): number {
    const normalizedStep = Math.max(1, step)
    return Math.max(normalizedStep, current - normalizedStep)
}

// Without a view this is the long-standing order: by the user's last message,
// so agent output and liveness never reorder the list.
const LEGACY_LIST_ORDER: Pick<SessionListView, 'sort' | 'activeFirst'> = { sort: 'last-message', activeFirst: false }

// Exported for tests. Ordering follows the list view's sort key, so agent
// output and liveness never reorder the list; a group moves only when the
// ordering key of a session inside it moves.
export function groupSessionsByDirectory(
    sessions: SessionSummary[],
    order: Pick<SessionListView, 'sort' | 'activeFirst'> = LEGACY_LIST_ORDER
): SessionGroup[] {
    const compare = createSessionComparator(order)
    const groups = new Map<string, { directory: string; machineId: string | null; sessions: SessionSummary[] }>()

    sessions.forEach(session => {
        const directory = resolveSessionGroupDirectory(session.metadata ?? {})
        const machineId = session.metadata?.machineId ?? null
        const directoryKey = usesWindowsSeparators(directory)
            ? pathComparisonKey(directory)
            : directory
        const key = `${machineId ?? UNKNOWN_MACHINE_ID}::${directoryKey}`
        if (!groups.has(key)) {
            groups.set(key, {
                directory,
                machineId,
                sessions: []
            })
        }
        groups.get(key)!.sessions.push(session)
    })

    return Array.from(groups.entries())
        .map(([key, group]) => {
            const sortedSessions = [...group.sessions].sort((a, b) => {
                // Project pins stay first inside the folder (#1457 / intra-group only).
                if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
                return compare(a, b)
            })
            const latestUpdatedAt = group.sessions.reduce(
                (max, s) => (s.updatedAt > max ? s.updatedAt : max),
                -Infinity
            )
            const latestOrderAt = group.sessions.reduce(
                (max, s) => Math.max(max, getSessionSortKey(s, order.sort)),
                -Infinity
            )
            const hasActiveSession = group.sessions.some(s => s.active)
            const hasPinnedSession = group.sessions.some(s => s.pinned || s.globalPinned)
            const displayName = getGroupDisplayName(group.directory)

            return {
                key,
                directory: group.directory,
                displayName,
                machineId: group.machineId,
                sessions: sortedSessions,
                latestUpdatedAt,
                latestOrderAt,
                hasActiveSession,
                hasPinnedSession
            }
        })
        .sort((a, b) => {
            if (a.hasPinnedSession !== b.hasPinnedSession) {
                return a.hasPinnedSession ? -1 : 1
            }
            if (order.activeFirst && a.hasActiveSession !== b.hasActiveSession) {
                return a.hasActiveSession ? -1 : 1
            }
            return compareDescWithKeyTiebreak(
                { key: a.key, order: a.latestOrderAt },
                { key: b.key, order: b.latestOrderAt }
            )
        })
}


function readClosedProjects(storageKey: string | null): Set<string> {
    if (!storageKey) return new Set()
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
        return new Set(Array.isArray(stored) ? stored.filter((key): key is string => typeof key === 'string') : [])
    } catch { return new Set() }
}

export function expandSelectedSessionCollapseOverrides(
    overrides: Map<string, boolean>,
    group: { key: string }
): Map<string, boolean> {
    // Keep auto-expanded paths open after selection moves so content above the
    // clicked row does not collapse and displace the sidebar viewport.
    if (overrides.get(group.key) === false) {
        return overrides
    }

    const next = new Map(overrides)
    next.set(group.key, false)
    return next
}

function groupByMachine(
    groups: SessionGroup[],
    resolveMachineLabel: (id: string | null) => string
): MachineGroup[] {
    const map = new Map<string, MachineGroup>()
    for (const g of groups) {
        const key = g.machineId ?? UNKNOWN_MACHINE_ID
        let mg = map.get(key)
        if (!mg) {
            mg = {
                machineId: g.machineId,
                label: resolveMachineLabel(g.machineId),
                projectGroups: [],
                totalSessions: 0,
                hasActiveSession: false,
                latestUpdatedAt: 0,
                latestOrderAt: -Infinity,
            }
            map.set(key, mg)
        }
        mg.projectGroups.push(g)
        mg.totalSessions += g.sessions.length
        if (g.hasActiveSession) mg.hasActiveSession = true
        if (g.latestUpdatedAt > mg.latestUpdatedAt) mg.latestUpdatedAt = g.latestUpdatedAt
        if (g.latestOrderAt > mg.latestOrderAt) mg.latestOrderAt = g.latestOrderAt
    }
    return [...map.values()].sort((a, b) => {
        return compareDescWithKeyTiebreak(
            { key: a.machineId ?? UNKNOWN_MACHINE_ID, order: a.latestOrderAt },
            { key: b.machineId ?? UNKNOWN_MACHINE_ID, order: b.latestOrderAt }
        )
    })
}

function CopyPathButton({ path, className }: { path: string; className?: string }) {
    const [copied, setCopied] = useState(false)
    const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined)

    const handleClick = (e: React.MouseEvent) => {
        e.stopPropagation()
        void safeCopyToClipboard(path).then(
            () => {
                setCopied(true)
                clearTimeout(timerRef.current)
                timerRef.current = setTimeout(() => setCopied(false), 1500)
            },
            () => {
                // Copy is a convenience action; stay quiet when the browser blocks it.
            }
        )
    }

    useEffect(() => () => clearTimeout(timerRef.current), [])

    return (
        <button
            type="button"
            className={`shrink-0 p-0.5 rounded transition-colors ${copied ? 'text-[var(--app-badge-success-text)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'} ${className ?? ''}`}
            title={copied ? 'Copied!' : `Copy: ${path}`}
            onClick={handleClick}
        >
            {copied
                ? <CheckIcon className="h-3.5 w-3.5" />
                : <CopyIcon className="h-3.5 w-3.5" />
            }
        </button>
    )
}


const stopRowPressPropagation = {
    onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
    onMouseUp: (e: React.MouseEvent) => e.stopPropagation(),
    onTouchStart: (e: React.TouchEvent) => e.stopPropagation(),
    onTouchEnd: (e: React.TouchEvent) => e.stopPropagation(),
}

function ProjectGroupHeader(props: {
    group: SessionGroup
    actionSessions: SessionSummary[]
    groupTitle: string
    isCollapsed: boolean
    onToggle: () => void
    collapsible?: boolean
    onNewSessionInDirectory?: (args: { machineId: string | null; directory: string }) => void
    api: ApiClient | null
}) {
    const { t } = useTranslation()
    const { haptic } = usePlatform()
    const { group, actionSessions, groupTitle, isCollapsed, onToggle, collapsible = true, onNewSessionInDirectory, api } = props
    const [menuOpen, setMenuOpen] = useState(false)
    const [menuAnchorPoint, setMenuAnchorPoint] = useState({ x: 0, y: 0 })
    const [archiveAllOpen, setArchiveAllOpen] = useState(false)
    const [deleteOpen, setDeleteOpen] = useState(false)
    const { archiveAll, deleteGroup, isPending } = useProjectGroupActions(api, actionSessions)
    const { canArchiveAll, canDelete } = getProjectGroupActionAvailability(actionSessions)
    const canStartInGroupDirectory = group.directory !== 'Other'
    const longPressHandlers = useLongPress({
        onLongPress: (point) => {
            haptic.impact('medium')
            setMenuAnchorPoint(point)
            setMenuOpen(true)
        },
        onClick: () => {
            if (collapsible && !menuOpen) onToggle()
        },
        threshold: 500
    })

    const handleCopyPath = async () => {
        try {
            await safeCopyToClipboard(group.directory)
            haptic.notification('success')
        } catch {
            haptic.notification('error')
        }
    }

    return (
        <>
            <div
                {...longPressHandlers}
                data-session-group-header
                // role="button" — this element IS the group toggle
                // (longPressHandlers.onClick calls onToggle) and is focusable, but
                // carried no role, so it was a clickable div that assistive tech
                // announced as nothing. It also made upstream's quick-unpin tests
                // unable to reach the toggle: their
                // getAllByRole('button', { name: /alpha/i }) matched the nested
                // CopyPathButton (named from its `Copy: <path>` title) instead, so
                // "expand the group" actually copied the path and the group stayed
                // collapsed.
                role="button"
                tabIndex={0}
                aria-haspopup="menu"
                // aria-expanded describes the COLLAPSIBLE GROUP, not the context
                // menu. This element's click calls onToggle(), so the group is the
                // region it expands; the menu relationship is already carried by
                // aria-haspopup, and the menu is opened by long-press/ContextMenu
                // rather than by activating the button. It was bound to menuOpen,
                // which reported every expanded group as collapsed. The running
                // and pinned section headers already bind it this way, and no test
                // depended on the menu meaning.
                aria-expanded={collapsible ? !isCollapsed : undefined}
                onKeyDown={(event) => {
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                        event.preventDefault()
                        const rect = event.currentTarget.getBoundingClientRect()
                        setMenuAnchorPoint({ x: rect.left + rect.width / 2, y: rect.bottom })
                        setMenuOpen(true)
                        return
                    }
                    longPressHandlers.onKeyDown(event)
                }}
                className="group/project sticky top-0 z-10 flex items-center gap-2 bg-[var(--app-bg)] py-1.5 pl-2 pr-2 text-left rounded-lg transition-colors hover:bg-[var(--app-secondary-bg)] cursor-pointer min-w-0 w-full select-none"
                style={{ WebkitTouchCallout: 'none' }}
                title={group.directory}
            >
                <ChevronIcon className="h-3.5 w-3.5 text-[var(--app-hint)] shrink-0" collapsed={collapsible && isCollapsed} />
                <span className="font-medium text-sm truncate flex-1">
                    {groupTitle}
                </span>
                <span {...stopRowPressPropagation}>
                    <CopyPathButton path={group.directory} className="opacity-0 group-hover/project:opacity-100 transition-opacity duration-150" />
                </span>
                {onNewSessionInDirectory && canStartInGroupDirectory ? (
                    <button
                        type="button"
                        onClick={(event) => {
                            event.stopPropagation()
                            onNewSessionInDirectory({
                                machineId: group.machineId,
                                directory: group.directory
                            })
                        }}
                        {...stopRowPressPropagation}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] opacity-70 transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-link)] hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                        title={t('sessions.group.new')}
                        aria-label={t('sessions.group.new')}
                    >
                        <PlusIcon className="h-3.5 w-3.5" />
                    </button>
                ) : null}
                <span className="text-[11px] tabular-nums text-[var(--app-hint)] shrink-0">
                    ({group.sessions.length})
                </span>
            </div>

            <ProjectGroupActionMenu
                isOpen={menuOpen}
                onClose={() => setMenuOpen(false)}
                onCopyPath={handleCopyPath}
                onArchiveAll={() => setArchiveAllOpen(true)}
                canArchiveAll={canArchiveAll}
                onDelete={() => setDeleteOpen(true)}
                canDelete={canDelete}
                anchorPoint={menuAnchorPoint}
            />

            <ConfirmDialog
                isOpen={archiveAllOpen}
                onClose={() => setArchiveAllOpen(false)}
                title={t('dialog.archiveAll.title')}
                description={t('dialog.archiveAll.description', { name: group.displayName })}
                confirmLabel={t('dialog.archiveAll.confirm')}
                confirmingLabel={t('dialog.archiveAll.confirming')}
                onConfirm={archiveAll}
                isPending={isPending}
                destructive
            />

            <ConfirmDialog
                isOpen={deleteOpen}
                onClose={() => setDeleteOpen(false)}
                title={t('dialog.deleteGroup.title')}
                description={t('dialog.deleteGroup.description', { name: group.displayName, count: actionSessions.length })}
                confirmLabel={t('dialog.deleteGroup.confirm')}
                confirmingLabel={t('dialog.deleteGroup.confirming')}
                onConfirm={deleteGroup}
                isPending={isPending}
                destructive
            />
        </>
    )
}

function SearchIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.35-4.35" />
        </svg>
    )
}

function ChevronDownIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <path d="m6 9 6 6 6-6" />
        </svg>
    )
}

function XIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
        </svg>
    )
}

/** Metadata scope: an ID card, for title/summary/path/Agent/machine/ID. */
function ScopeMetadataIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <circle cx="8.5" cy="10" r="1.8" />
            <path d="M5.5 16.6c.5-1.3 1.6-2 3-2s2.5.7 3 2" />
            <path d="M14.5 9.5h4M14.5 13.5h4" />
        </svg>
    )
}

/** Content scope: a speech bubble with text, for the message full-text index. */
function ScopeContentIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z" />
            <path d="M8 8.5h9M8 12.5h6" />
        </svg>
    )
}

function PlusIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
    )
}


function ChevronIcon(props: { className?: string; collapsed?: boolean }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`${props.className ?? ''} transition-transform duration-200 ${props.collapsed ? '' : 'rotate-90'}`}
        >
            <polyline points="9 18 15 12 9 6" />
        </svg>
    )
}

function SessionPreviewArrowIcon(props: { direction: 'up' | 'down'; className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            {props.direction === 'up' ? (
                <path d="M12 19V5m-6 6 6-6 6 6" />
            ) : (
                <path d="M12 5v14m6-6-6 6-6-6" />
            )}
        </svg>
    )
}

export { getSessionTitle } from '@/lib/sessionTitle'
export { sessionMatchesQuery } from '@/lib/sessionListSearch'

export function normalizeSearch(value: string | null | undefined): string {
    return (value ?? '').trim().toLowerCase()
}

export function shouldShowPinnedDivider(sessions: SessionSummary[], index: number): boolean {
    if (index <= 0 || index >= sessions.length) return false
    return Boolean(sessions[index - 1]?.pinned) && !sessions[index]?.pinned
}

export function sessionMatchesSearchMode(
    session: SessionSummary,
    query: string,
    machineLabel: string,
    mode: SessionSearchMode = 'default'
): boolean {
    if (!query) return true
    const matches = sessionMatchesQuery(session, query, machineLabel)
    return mode === 'exclude' ? !matches : matches
}

export function getVisibleSessionPreview(
    sessions: SessionSummary[],
    options: {
        expanded?: boolean
        selectedSessionId?: string | null
        limit?: number
        isUnread?: (session: SessionSummary) => boolean
    } = {}
): SessionSummary[] {
    const limit = options.limit ?? GROUP_SESSION_PREVIEW_LIMIT
    if (options.expanded || sessions.length <= limit) return sessions

    const requiredIds = new Set<string>()
    for (const session of sessions) {
        if (session.active && session.pendingRequestsCount > 0) requiredIds.add(session.id)
        else if (options.isUnread?.(session)) requiredIds.add(session.id)
    }
    if (options.selectedSessionId && sessions.some(session => session.id === options.selectedSessionId)) {
        requiredIds.add(options.selectedSessionId)
    }

    const visible: SessionSummary[] = sessions.filter((session, index) => {
        return index < limit || requiredIds.has(session.id)
    })

    for (let index = visible.length - 1; visible.length > limit && index >= 0; index -= 1) {
        const session = visible[index]
        if (!session || requiredIds.has(session.id)) continue
        visible.splice(index, 1)
    }

    return visible
}

/**
 * Map the open session's row midpoint in the scroll content onto a 0..1 position
 * on the session-list scroll rail. Returns null when a mark would lie: nothing
 * overflows (no scrollbar), or the row has no laid-out height yet.
 */
export function computeOpenSessionTickRatio(input: {
    scrollHeight: number
    clientHeight: number
    contentOffsetTop: number
    targetHeight: number
}): number | null {
    const { scrollHeight, clientHeight, contentOffsetTop, targetHeight } = input
    if (!(scrollHeight > 0) || !(clientHeight > 0)) return null
    if (scrollHeight <= clientHeight) return null
    if (!(targetHeight > 0)) return null
    const ratio = (contentOffsetTop + targetHeight / 2) / scrollHeight
    if (!Number.isFinite(ratio)) return null
    return Math.min(1, Math.max(0, ratio))
}

export function shouldShowOpenSessionTick(input: {
    selectedSessionId: string | null | undefined
    rowFound: boolean
    insideCollapsedPanel: boolean
    tickRatio: number | null
}): boolean {
    if (!input.selectedSessionId) return false
    if (!input.rowFound) return false
    if (input.insideCollapsedPanel) return false
    return input.tickRatio != null
}

/** True when the row sits inside a closed `.collapsible-panel` (group collapsed). */
export function isSessionRowInsideCollapsedPanel(row: Element): boolean {
    const panel = row.closest('.collapsible-panel')
    return panel ? !panel.hasAttribute('data-open') : false
}

export function measureOpenSessionTickContentOffset(
    container: HTMLElement,
    row: HTMLElement
): { contentOffsetTop: number; targetHeight: number } {
    const containerRect = container.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    return {
        contentOffsetTop: rowRect.top - containerRect.top + container.scrollTop,
        targetHeight: rowRect.height,
    }
}

/** Upper bound on how often the open-session tick re-measures during list churn. */
const TICK_RECOMPUTE_THROTTLE_MS = 100

/**
 * Map the open session's row midpoint in the scroll content onto a 0..1 position
 * on the session-list scroll rail. Returns null when a mark would lie: nothing
 * overflows (no scrollbar), or the row has no laid-out height yet.
 */
export function SessionListSearch(props: {
    searchRef?: (node: HTMLDivElement | null) => void
    value: string
    onChange: (value: string) => void
    customStart?: string
    customEnd?: string
    sessionActivityDates?: ReadonlySet<string>
    onDateRangeChange?: (start: string, end: string) => void
    expanded: boolean
    onExpandedChange: (expanded: boolean) => void
    showDateFilter?: boolean
    /** Fork-only (voice input + content search). Optional: upstream's own
     * SessionListSearch has no api prop, so its tests render without one. */
    api?: ApiClient | null
    searchMode?: 'metadata' | 'content'
    onSearchModeChange?: (mode: 'metadata' | 'content') => void
    searchMatchMode?: SessionSearchMode
    onSearchMatchModeChange?: (mode: SessionSearchMode) => void
    /** Minimum width of icon + clear. Query text may shrink; these may not. */
    chromeMinPx?: number
    /**
     * Caps the collapsed query group so machine menu + More stay in the row.
     * The 9rem chip is a ceiling, not a reservation (#2040).
     */
    maxWidthPx?: number
}) {
    const { t } = useTranslation()
    const [datePickerOpen, setDatePickerOpen] = useState(false)
    const [searchMatchModeOpen, setSearchMatchModeOpen] = useState(false)

    const inputRef = useRef<HTMLInputElement>(null)
    const collapsedButtonRef = useRef<HTMLButtonElement>(null)
    const dateButtonRef = useRef<HTMLButtonElement>(null)
    const searchRootRef = useRef<HTMLDivElement>(null)
    // Both refs are load-bearing: searchRootRef is this component's own anchor
    // (anchorRef below), while upstream's `searchRef` prop lets the parent measure
    // the node. React takes one ref per element, so set both here rather than
    // dropping either side's.
    const searchRootRefCallback = useCallback((node: HTMLDivElement | null) => {
        (searchRootRef as MutableRefObject<HTMLDivElement | null>).current = node
        props.searchRef?.(node)
    }, [props.searchRef])
    const scopeButtonRef = useRef<HTMLButtonElement>(null)
    const scopeFue = useFue('session-list-search-scope')
    const hasDateFilter = props.customStart !== undefined
        && props.customEnd !== undefined
        && props.sessionActivityDates !== undefined
        && props.onDateRangeChange !== undefined
    const hasDateRange = hasDateFilter && Boolean(props.customStart && props.customEnd)
    const showDateFilter = props.showDateFilter !== false && hasDateFilter

        && props.customEnd !== undefined
        && props.sessionActivityDates !== undefined
        && props.onDateRangeChange !== undefined

    useEffect(() => {
        if (props.expanded) {
            inputRef.current?.focus()
        } else {
            setDatePickerOpen(false)
            setSearchMatchModeOpen(false)
        }
    }, [props.expanded])

    const formatTimeFilterChipLabel = (start: string, end: string) => {
        const format = (value: string) => {
            const date = parseLocalDate(value)
            return date
                ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
                : value
        }
        return `${format(start)} - ${format(end)}`
    }

    const returnDateFocus = () => {
        if (props.expanded) {
            inputRef.current?.focus()
            return
        }
        dateButtonRef.current?.focus()
    }

    // Layout A (operator 2026-10-15): calendar sits INSIDE the expanded field,
    // immediately left of the 48px clear end-cap (clear stays furthest right).
    // Collapsed chrome: optional standalone chip when showDateFilter (share);
    // session list keeps date in the filter menu while collapsed.
    // tiann/hapi#2019 / Quest: both calendar and clear are min 48x48.
    const renderDateFilter = (variant: 'standalone' | 'embedded') => (
        <div className={cn('shrink-0', variant === 'embedded' && 'flex items-stretch')}>
            <button
                ref={dateButtonRef}
                type="button"
                data-testid={variant === 'embedded'
                    ? 'session-list-search-date-embedded'
                    : 'session-list-search-date-standalone'}
                data-toolbar-chrome=""
                onClick={() => setDatePickerOpen(open => !open)}
                className={cn(
                    'relative flex shrink-0 items-center justify-center transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset',
                    variant === 'standalone'
                        ? cn(
                            'min-h-[48px] gap-2 rounded-full border px-3 py-2 text-sm',
                            'hover:bg-[var(--app-subtle-bg)]',
                            hasDateRange
                                ? 'border-[var(--app-link)] text-[var(--app-link)]'
                                : 'border-[var(--app-border)] text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                        )
                        : cn(
                            'session-list-search-date-embedded min-h-[48px] min-w-[48px] border-l border-[var(--app-border)] px-0',
                            'hover:bg-[var(--app-subtle-bg)]',
                            hasDateRange ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                        )
                )}
                title={hasDateRange
                    ? `${props.customStart} - ${props.customEnd}`
                    : t('sessions.timeFilter.label')}
                aria-label={hasDateRange
                    ? `${t('sessions.timeFilter.label')}: ${props.customStart} - ${props.customEnd}`
                    : t('sessions.timeFilter.label')}
                aria-expanded={datePickerOpen}
            >
                <CalendarIcon className="h-5 w-5 shrink-0" />
                {variant === 'standalone' ? (
                    <span className="font-medium">
                        {hasDateRange
                            ? formatTimeFilterChipLabel(props.customStart!, props.customEnd!)
                            : t('sessions.timeFilter.chip')}
                    </span>
                ) : null}
                {hasDateRange ? (
                    <span
                        className={cn(
                            'absolute h-1.5 w-1.5 rounded-full bg-[var(--app-link)]',
                            variant === 'standalone' ? 'right-1 top-1' : 'right-1.5 top-1.5'
                        )}
                        aria-hidden="true"
                    />
                ) : null}
            </button>
        </div>
    )

    const datePicker = datePickerOpen ? (
        <>
            <button
                type="button"
                aria-label={t('sessions.timeFilter.close')}
                className="fixed inset-0 z-20 cursor-default"
                onClick={() => {
                    setDatePickerOpen(false)
                    returnDateFocus()
                }}
            />
            <SessionDateRangePicker
                start={props.customStart!}
                end={props.customEnd!}
                sessionActivityDates={props.sessionActivityDates!}
                onChange={props.onDateRangeChange!}
                onClear={() => {
                    props.onDateRangeChange!('', '')
                    // The footer Clear button unmounts once the range is
                    // empty; return focus so it does not drop to <body>.
                    returnDateFocus()
                }}
                onClose={() => {
                    setDatePickerOpen(false)
                    returnDateFocus()
                }}
                align={props.expanded ? 'right' : 'left'}
                // Float + clamp to the search group (not the 48px button).
                anchorRef={searchRootRef}
            />
        </>
    ) : null

    const searchMode = props.searchMode ?? 'metadata'
    const searchMatchMode = props.searchMatchMode ?? 'default'
    const canSearchContent = Boolean(props.onSearchModeChange)
    const canChangeSearchMatchMode = Boolean(props.onSearchMatchModeChange)
    const searchLabel = searchMode === 'content'
        ? t('sessions.search.content.placeholder')
        : t('sessions.search.open')
    const hasTextQuery = props.value.length > 0

    // Metadata/content scope is a two-state toggle; include/exclude is an
    // orthogonal metadata-search control and is hidden while searching content.
    const otherSearchMode = searchMode === 'content' ? 'metadata' : 'content'
    const scopeHint = `${t(`sessions.search.scope.${searchMode}.description`)}. `
        + t('sessions.search.scope.switch', {
            scope: t(`sessions.search.scope.${otherSearchMode}.name`),
        })
    const ScopeIcon = searchMode === 'content' ? ScopeContentIcon : ScopeMetadataIcon

    const renderSearchScope = () => canSearchContent ? (
        <>
            <button
                ref={scopeButtonRef}
                type="button"
                data-testid="session-list-search-scope"
                data-search-scope={searchMode}
                onClick={() => {
                    scopeFue.engage()
                    props.onSearchModeChange?.(otherSearchMode)
                }}
                // Hit target matches the clear endcap so the scope is as tappable
                // as the action beside it (tiann/hapi#2081).
                className={cn(
                    'session-list-search-scope relative flex min-h-[48px] min-w-[48px] shrink-0 items-center justify-center',
                    'border-r border-[var(--app-border)] transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset',
                    searchMode === 'content'
                        ? 'bg-[var(--app-subtle-bg)] text-[var(--app-link)] hover:bg-[var(--app-secondary-bg)]'
                        : 'text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                )}
                title={scopeHint}
                aria-label={scopeHint}
            >
                <ScopeIcon className="h-5 w-5 shrink-0" />
                {scopeFue.status !== 'acknowledged' ? (
                    <FueDot
                        pulsing={scopeFue.status === 'unseen'}
                        ariaLabel={t('fue.newFeatureDot')}
                    />
                ) : null}
            </button>
            {scopeFue.status === 'engaging' ? (
                <FueCallout
                    title={t('sessions.search.scope.fueTitle')}
                    body={t('sessions.search.scope.fueBody')}
                    onDismiss={scopeFue.dismiss}
                    dismissLabel={t('fue.gotIt')}
                    closeAriaLabel={t('fue.closeAriaLabel')}
                    anchorRef={scopeButtonRef}
                />
            ) : null}
        </>
    ) : null

    // getCurrentText reads from a ref, not props.value directly, so dictation's
    // onFinalTranscript always appends onto the latest query even if this
    // component re-rendered mid-recording.
    const valueRef = useRef(props.value)
    valueRef.current = props.value
    const getCurrentValue = useCallback(() => valueRef.current, [])

    const voiceInput = useVoiceInputPreferences(props.api ?? null)
    const onDictationTextChange = useCallback((text: string) => {
        props.onChange(normalizeSearchDictation(text))
    }, [props.onChange])
    const dictation = useDictation({
        api: props.api ?? null,
        provider: voiceInput.provider,
        mode: voiceInput.transcriptionMode,
        getCurrentText: getCurrentValue,
        onTextChange: onDictationTextChange
    })
    const dictationListening = dictation.status === 'connecting' || dictation.status === 'connected'
    // Only true while a hold we actually started with dictation is still live —
    // guards the hold-end/press-end handlers so a press that never started
    // dictation (unconfigured provider) does not call toggle()/cancel().
    const dictationHoldActiveRef = useRef(false)
    // True only once the press has been confirmed as a deliberate hold (past
    // the threshold) — gates the "Listening…" UI so the pulsing dot never
    // flashes during the speculative pre-threshold window below, even though
    // dictation itself may already be connecting by then (see onPressStart).
    const [holdConfirmed, setHoldConfirmed] = useState(false)

    const holdToTalkHandlers = useHoldToTalk({
        // Start capturing audio the instant the press begins, not once the
        // threshold confirms a hold. getUserMedia + MediaRecorder setup is
        // real, unavoidable latency (tens to hundreds of ms) — deferring it
        // until onHoldStart meant a short word could be entirely spoken
        // before recording had even begun. Starting speculatively here and
        // discarding via onPressEnd/cancel() if it turns out to be a tap
        // keeps the same tap behavior while erasing that dead time for a
        // genuine hold.
        onPressStart: () => {
            if (!dictation.supported) return
            dictationHoldActiveRef.current = true
            void dictation.toggle()
        },
        onHoldStart: () => {
            if (dictationHoldActiveRef.current) setHoldConfirmed(true)
        },
        onHoldEnd: () => {
            // Release is both the stop and the apply — reveal the field with
            // whatever the transcript resolves to, no separate confirm step.
            setHoldConfirmed(false)
            props.onExpandedChange(true)
            if (dictationHoldActiveRef.current) {
                dictationHoldActiveRef.current = false
                void dictation.toggle()
            }
        },
        onPressEnd: () => {
            // Never became a deliberate hold (tap, drag-off, or cancel before
            // the threshold) — discard the speculative capture without ever
            // sending it for transcription.
            if (dictationHoldActiveRef.current) {
                dictationHoldActiveRef.current = false
                dictation.cancel()
            }
        },
        onTap: () => props.onExpandedChange(true),
        // Shorter than useHoldToTalk's 500ms default: this only needs to
        // disambiguate tap vs. hold now, since the actual recording already
        // started at press-down above — it no longer gates when capture begins.
        threshold: 200,
    })
    const renderSearchMatchMode = () => canChangeSearchMatchMode && searchMode === 'metadata' ? (
        <div className="relative shrink-0">
            <button
                type="button"
                aria-label={t('sessions.search.scope.toggle')}
                aria-expanded={searchMatchModeOpen}
                onClick={() => setSearchMatchModeOpen(open => !open)}
                className="flex h-full w-auto items-center gap-0.5 border-r border-[var(--app-border)] px-1.5 text-xs leading-none text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
            >
                <span className="shrink-0 whitespace-nowrap leading-none">
                    {t(`sessions.search.scope.${searchMatchMode}`)}
                </span>
                <ChevronDownIcon className={cn(
                    'h-3.5 w-3.5 shrink-0 transition-transform duration-200',
                    searchMatchModeOpen && 'rotate-180'
                )} />
            </button>
            {searchMatchModeOpen ? (
                <div className="absolute left-0 top-full z-30 mt-1 flex w-max min-w-full flex-col gap-0.5 overflow-hidden rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-0.5 shadow-lg">
                    {(['default', 'exclude'] as const).map(mode => (
                        <button
                            key={mode}
                            type="button"
                            aria-pressed={searchMatchMode === mode}
                            onClick={() => {
                                props.onSearchMatchModeChange?.(mode)
                                setSearchMatchModeOpen(false)
                                inputRef.current?.focus()
                            }}
                            className={cn(
                                'flex min-h-8 w-full items-center justify-center whitespace-nowrap rounded-md px-2 py-0.5 text-center text-sm leading-none transition-colors',
                                searchMatchMode === mode
                                    ? 'bg-[var(--app-subtle-bg)] text-[var(--app-fg)]'
                                    : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                            )}
                        >
                            {t(`sessions.search.scope.${mode}`)}
                        </button>
                    ))}
                </div>
            ) : null}
        </div>
    ) : null

    if (!props.expanded) {
        const collapsedLabel = holdConfirmed
            ? t('sessions.search.dictationActive')
            : hasTextQuery ? `${searchLabel}: ${props.value}` : searchLabel
        // Deliberately excludes dictationListening: resizing the button mid-hold
        // (e.g. from a small round icon to a wider chip) reflows its bounding
        // box under a still-pressed mouse cursor, firing a spurious mouseleave
        // that stops the recording almost as soon as it starts. The chip only
        // grows for an existing query, which is stable before the hold begins.
        const showsChip = hasTextQuery
        // Idle: shrink-0 so the icon does not crush under neighbors (#2039).
        // Active query: min-w-0 + maxWidth reserves More (+ machine menu) so a
        // 9rem chip cannot shove the overflow control off a phone row (#2040).
        // `chromeMinPx` was declared and passed but never consumed here, so the
        // icon/clear floor was missing: a flex-1 actions box could crush those
        // hit targets to nothing. The cap is raised to the floor so the two
        // cannot contradict each other.
        const chromeFloor = hasTextQuery && props.chromeMinPx && props.chromeMinPx > 0
            ? props.chromeMinPx
            : 0
        const reservedCap = hasTextQuery && props.maxWidthPx && props.maxWidthPx > 0
            ? Math.max(props.maxWidthPx, chromeFloor)
            : 0
        return (
            <div
                ref={searchRootRefCallback}
                data-testid="session-list-search"
                data-expanded="false"
                style={chromeFloor > 0 || reservedCap > 0
                    ? {
                        ...(chromeFloor > 0 ? { minWidth: chromeFloor } : {}),
                        ...(reservedCap > 0 ? { maxWidth: reservedCap } : {}),
                    }
                    : undefined}
                className={cn(
                    'relative flex max-w-full flex-nowrap items-center gap-1.5',
                    // min-w-0 lets the query text shrink; minWidth above is the
                    // icon/clear floor that keeps the hit targets reachable.
                    hasTextQuery ? 'min-w-0 max-w-full shrink' : 'shrink-0'
                )}
            >
                <div className={cn(
                    'relative flex min-w-0 items-center rounded-full transition-colors',
                    showsChip
                        // Keep the query and its clear action inside the same compact chip.
                        ? 'max-w-[9rem] bg-[var(--app-chat-user-chip-bg)] text-[var(--app-chat-user-chip-fg)]'
                        : 'shrink-0'
                )}>
                    <button
                        ref={collapsedButtonRef}
                        type="button"
                        {...holdToTalkHandlers}
                        className={cn(
                            'relative flex min-h-[40px] min-w-[40px] items-center gap-1 transition-colors',
                            showsChip
                                ? 'flex-1 rounded-l-full bg-[var(--app-chat-user-chip-bg)] px-2 py-1 text-[var(--app-chat-user-chip-fg)] hover:opacity-90'
                                : 'shrink-0 rounded-full p-2 text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                        )}
                        title={collapsedLabel}
                        aria-label={collapsedLabel}
                    >
                        {/*
                          * The applying chip keeps the scope glyph so a content-scoped
                          * query stays readable once the field collapses. Idle (no
                          * query) stays a magnifier: there is no scope in effect yet,
                          * and this is also the button that opens search.
                          */}
                        <span
                            data-toolbar-chrome=""
                            data-search-scope={hasTextQuery ? searchMode : undefined}
                            className="inline-flex shrink-0"
                        >
                            {holdConfirmed ? (
                                <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-[#007AFF]" aria-hidden="true" />
                            ) : hasTextQuery && searchMode === 'content' ? (
                                <ScopeContentIcon className="h-5 w-5 shrink-0" />
                            ) : (
                                <SearchIcon className="h-5 w-5 shrink-0" />
                            )}
                        </span>
                        {hasTextQuery ? (
                            <span className="min-w-0 truncate text-xs font-medium">{props.value}</span>
                        ) : null}
                    </button>
                    {hasTextQuery ? (
                        <button
                            type="button"
                            onClick={() => {
                                props.onChange('')
                                // The clear button unmounts with the query; keep focus on
                                // the collapsed search trigger instead of dropping to body.
                                collapsedButtonRef.current?.focus()
                            }}
                            data-toolbar-chrome=""
                            className="flex h-10 w-10 min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-r-full bg-[var(--app-chat-user-chip-action-bg)] text-[var(--app-chat-user-chip-action-fg)] transition-colors hover:text-[var(--app-chat-user-chip-action-hover-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset"
                            title={t('sessions.search.clear')}
                            aria-label={t('sessions.search.clear')}
                        >
                            <XIcon className="h-4 w-4" />
                        </button>
                    ) : null}
                </div>
                {showDateFilter ? renderDateFilter('standalone') : null}
                {showDateFilter ? datePicker : null}
            </div>
        )
    }

    return (
        <div
            ref={searchRootRefCallback}
            data-testid="session-list-search"
            data-expanded="true"
            className="relative min-w-0 flex-1"
            onBlur={(event) => {
                // Losing focus while a hold's transcript is still being applied
                // must not collapse the field out from under it.
                const related = event.relatedTarget as Element | null
                if (dictationListening) return
                // The scope FueCallout portals to document.body, so it is never a
                // DOM descendant of this container — without this check, focusing
                // its "Got it" button reads as focus leaving and collapses the
                // search bar out from under it (operator-reported; upstream #2339).
                if (related?.closest('[data-fue-callout]')) return
                if (!event.currentTarget.contains(related as Node | null)) {
                    props.onExpandedChange(false)
                }
            }}
        >
            <div className="relative flex min-h-12 min-w-0 items-stretch rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] transition-colors focus-within:border-[var(--app-link)]">
                <div className="flex shrink-0 items-center pl-2 text-[var(--app-hint)]">
                    {dictationListening ? (
                        <span className="h-2 w-2 animate-pulse rounded-full bg-[#007AFF]" aria-hidden="true" />
                    ) : (
                        <SearchIcon className="h-5 w-5" />
                    )}
                    {dictationListening ? (
                        <span className="sr-only">{t('sessions.search.dictationActive')}</span>
                    ) : null}
                </div>
                {renderSearchScope()}
                {renderSearchMatchMode()}
                <input
                    ref={inputRef}
                    type="search"
                    value={props.value}
                    onChange={(event) => props.onChange(event.target.value)}
                    disabled={dictationListening}
                    aria-busy={dictationListening}
                    placeholder={dictationListening
                        ? t('sessions.search.dictationProcessing')
                        : searchMode === 'content'
                            ? t('sessions.search.content.placeholder')
                            : t('sessions.search.placeholder')}
                    aria-label={searchLabel}
                    title={searchLabel}
                    className={cn(
                        'min-w-0 flex-1 appearance-none bg-transparent px-2 py-2 text-sm text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] [text-overflow:ellipsis] [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden',
                        dictationListening ? 'cursor-wait opacity-70' : null
                    )}
                />
                {/* Calendar inside the field, left of clear (layout A). Always
                    shown when expanded (independent of showDateFilter, which only
                    suppresses the standalone collapsed chip) — session list hides
                    the standalone chip since the filter menu owns date while collapsed. */}
                {hasDateFilter ? renderDateFilter('embedded') : null}
                {props.value ? (
                    <button
                        type="button"
                        onClick={() => {
                            props.onChange('')
                            // The clear button unmounts with the query; keep focus off <body>
                            // so a later outside click still routes blur through the wrapper.
                            inputRef.current?.focus()
                        }}
                        className="session-list-search-clear-endcap flex min-h-[48px] min-w-[48px] shrink-0 items-center justify-center border-l border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset"
                        title={t('sessions.search.clear')}
                        aria-label={t('sessions.search.clear')}
                    >
                        <XIcon className="h-5 w-5" />
                    </button>
                ) : null}
            </div>
            {dictationListening && dictation.partialTranscript ? (
                <div
                    role="status"
                    aria-live="polite"
                    className="absolute inset-x-0 top-full z-10 mt-1 max-h-20 overflow-y-auto rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-fg)] shadow-sm"
                >
                    {dictation.partialTranscript}
                </div>
            ) : null}
            {dictation.error ? (
                <div
                    role="alert"
                    className="absolute inset-x-0 top-full z-10 mt-1 rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-xs text-red-600"
                >
                    {dictation.error}
                </div>
            ) : null}
            {hasDateFilter ? datePicker : null}
        </div>
    )
}

// A row with an open menu or dialog holds its collapsed panel mounted.
const CollapsiblePanelHoldContext = createContext<((held: boolean) => void) | null>(null)
const CollapsiblePanelOpenContext = createContext(true)

type QuickUnpinFocusTarget = { sessionId: string; pending: boolean }
const QuickUnpinFocusContext = createContext<{ current: QuickUnpinFocusTarget | null } | null>(null)
const QUICK_ACTION_BUTTON_CLASS_NAME = 'flex h-7 w-7 items-center justify-center rounded-md text-[var(--app-hint)] transition-colors hover:bg-[var(--app-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:cursor-wait'

// Collapsed rows unmount after the close transition; mounted-but-hidden rows
// would otherwise re-render on every session or machine update.
function CollapsiblePanel(props: { open: boolean; children: ReactNode }) {
    const [settled, setSettled] = useState(!props.open)
    const [holds, setHolds] = useState(0)
    const hold = useCallback((held: boolean) => setHolds((count) => count + (held ? 1 : -1)), [])
    if (props.open && settled) {
        setSettled(false)
    }
    return (
        <div
            className="collapsible-panel"
            data-open={props.open || undefined}
            onTransitionEnd={(event) => {
                if (!props.open && event.target === event.currentTarget) {
                    setSettled(true)
                }
            }}
        >
            <div className="collapsible-inner">
                <CollapsiblePanelOpenContext.Provider value={props.open}>
                    <CollapsiblePanelHoldContext.Provider value={hold}>
                        {!settled || holds > 0 ? props.children : null}
                    </CollapsiblePanelHoldContext.Provider>
                </CollapsiblePanelOpenContext.Provider>
            </div>
        </div>
    )
}

type SessionItemProps = {
    onRequestDelete: (session: SessionSummary) => void
    session: SessionSummary
    onSelect: (sessionId: string, targetMessageId?: string, targetMessageQuery?: string, pendingRequestId?: string) => void
    showPath?: boolean
    api: ApiClient | null
    features: FeaturesResponse | null
    prNowMs: number
    titleSuggestionAvailable?: boolean
    selected?: boolean
    showDetailedStatus?: boolean
    inRunningSection?: boolean
    projectLabel?: string
    machineLabel?: string
    contentSnippet?: string
    contentSearchTruncated?: boolean
    targetMessageId?: string
    targetMessageQuery?: string
    lastSeenVersion: number
    /** Brief ring after jump-to-next-blocked, so the row the list travelled to
     *  is obvious once the scroll settles. */
    flashHighlight?: boolean
    getBoardMatchForIssue?: (ref: ExternalRef) => BoardItemMatch | null
    onOpenBoardItem?: (match: BoardItemMatch) => void
    // No caller currently passes these — the upstream session-group-leader
    // feature (dissolve dialog, GroupSummaryLine) hasn't been absorbed into
    // this tree. Typed (not ported) so the dormant destructure/className
    // check below compile instead of referencing an untyped identifier.
    groupSummary?: { memberCount: number; waiting: number; working: number; unread: number; open: boolean | null }
    groupMembers?: readonly SessionSummary[]
    onToggleGroup?: (leaderId: string, open: boolean) => void
    /** Stopped rows show the stop time they are ordered by (Active first). */
    showStoppedTime?: boolean
}

function shallowEqualExcept<T extends object>(previous: T, next: T, ignored: keyof T): boolean {
    if (previous === next) return true
    const keys = Object.keys(previous) as Array<keyof T>
    return keys.length === Object.keys(next).length
        && keys.every(key => Object.hasOwn(next, key)
            && (key === ignored || Object.is(previous[key], next[key])))
}

const SessionItem = memo(function SessionItem(props: SessionItemProps) {
    const { t } = useTranslation()
    const addToast = useAddToast()
    const {
        session: s,
        onSelect,
        showPath = true,
        api,
        features,
        prNowMs,
        titleSuggestionAvailable = false,
        selected = false,
        showDetailedStatus = false,
        inRunningSection = false,
        projectLabel,
        machineLabel,
        lastSeenVersion,
        flashHighlight = false,
        contentSnippet,
        contentSearchTruncated,
        targetMessageId,
        targetMessageQuery,
        getBoardMatchForIssue,
        onOpenBoardItem,
        showStoppedTime = false,
        groupSummary,
        groupMembers,
        onToggleGroup
    } = props
    const { haptic } = usePlatform()
    const [menuOpen, setMenuOpen] = useState(false)
    const [menuAnchorPoint, setMenuAnchorPoint] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
    const [renameOpen, setRenameOpen] = useState(false)
    const [linkPrOpen, setLinkPrOpen] = useState(false)
    const [exportOpen, setExportOpen] = useState(false)
    const [archiveOpen, setArchiveOpen] = useState(false)
    const githubPrAwarenessEnabled = Boolean(features?.githubPrAwareness.enabled)
    const prChipDisplay = features?.prChipDisplay
    const forkFlow = useForkFlow({
        session: s,
        api: api!,
        onForked: (childSessionId) => onSelect(childSessionId)
    })
    const forkFlowOpen = forkFlow.flowOpen
    const pendingRequestPressedRef = useRef(false)
    const rowRef = useRef<HTMLDivElement>(null)
    const rowButtonRef = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        const row = rowRef.current
        if (!row) return
        const refs = row.querySelector<HTMLElement>(':scope > .session-row-refs')
        const apply = () => {
            const width = refs ? Math.ceil(refs.getBoundingClientRect().width) : 0
            row.style.setProperty('--session-row-ref-reserve', width > 0 ? `${width + 8}px` : '0px')
        }
        apply()
        if (!refs || typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(apply)
        observer.observe(refs)
        return () => observer.disconnect()
    })
    const quickUnpinFocusRef = useContext(QuickUnpinFocusContext)
    const panelOpen = useContext(CollapsiblePanelOpenContext)
    const [unblockOpen, setUnblockOpen] = useState(false)
    const {
        status: cursorChatStoreStatus,
        isApplicable: cursorChatStoreApplicable,
        error: cursorChatStoreError,
        isLoading: cursorChatStoreLoading,
    } = useCursorChatStoreStatus({
        api,
        session: s,
        enabled: menuOpen
    })
    const cursorReopenGate = resolveCursorReopenGate({
        applicable: cursorChatStoreApplicable,
        onDisk: cursorChatStoreStatus?.onDisk,
        error: cursorChatStoreError,
        isLoading: cursorChatStoreLoading,
    })
    const cursorReopenDisabledReason = cursorReopenGate.disabledReason === 'missing'
        ? t('session.action.reopenCursorMissing')
        : cursorReopenGate.disabledReason === 'checking'
            ? t('session.action.reopenCursorChecking')
            : undefined
    const cursorReopenUnverifiedHint = cursorReopenGate.probeUnverified
        ? t('session.action.reopenCursorUnverified')
        : undefined

    const { archiveSession, reopenSession, renameSession, setExternalRefs, upsertExternalRef, removePrimaryExternalRef, suggestSessionTitle, updateSessionSummary, deleteSession, setPinMode, acknowledgeBlocked, isPending } = useSessionActions(
        api,
        s.id,
        s.metadata?.flavor ?? null
    )
    const [reopenError, setReopenError] = useState<string | null>(null)
    const holdPanel = useContext(CollapsiblePanelHoldContext)
    const overlayOpen = menuOpen || renameOpen || linkPrOpen || exportOpen || archiveOpen || forkFlowOpen || reopenError !== null
    useEffect(() => {
        if (!overlayOpen || !holdPanel) return
        holdPanel(true)
        return () => holdPanel(false)
    }, [overlayOpen, holdPanel])

    const handleSetPinMode = async (mode: 'none' | 'project' | 'global') => {
        try {
            await setPinMode(mode)
        } catch (error) {
            addToast({
                title: t('session.action.pinFailed'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        }
    }

    const handleReopen = async () => {
        setReopenError(null)
        try {
            const result = await reopenSession()
            // resumeSession may merge the row into a freshly-spawned sessionId.
            // Follow it so the operator lands on the live session.
            if (result.sessionId && result.sessionId !== s.id) {
                retargetSharePendingTransfer(s.id, result.sessionId)
                await transferComposerDraftThenNavigate(
                    s.id,
                    result.sessionId,
                    () => onSelect(result.sessionId),
                )
            }
        } catch (error) {
            setReopenError(formatReopenError(error))
        }
    }

    // #2263 fork-from-list: Codex only. A running turn can still fork from the
    // last completed turn when the transcript exposes one.
    const supportsCurrentFork = s.active && s.metadata?.flavor === 'codex'
        && s.metadata?.conversationHistory?.forkCurrent === true
    const supportsArchivedFork = !s.active && s.metadata?.flavor === 'codex'
        && s.metadata?.lifecycleState === 'archived'
        && Boolean(s.metadata.agentSessionId && s.metadata.machineId)
    const supportsCompletedFork = s.metadata?.conversationHistory?.forkLatestCompleted === true
    const forkDisabledReason = supportsCurrentFork && s.thinking && !supportsCompletedFork
        ? t(s.metadata?.conversationHistory?.forkLatestCompleted === false
            ? 'session.action.forkNoCompleted'
            : 'session.action.forkRunning')
        : undefined

    const quickUnpinPending = useIsMutating({
        mutationKey: sessionPinMutationKey(s.id),
        exact: true,
        predicate: (mutation) => mutation.state.variables === 'none',
    }) > 0
    const isPinned = Boolean(s.pinned || s.globalPinned)
    // The row can lose its pinned flags before the unpin request settles;
    // keep the spinner until it does.
    const showQuickUnpin = isPinned || quickUnpinPending
    const handleQuickUnpin = async (event: MouseEvent<HTMLButtonElement>) => {
        const hadFocus = rowRef.current?.contains(document.activeElement) ?? false
        if (event.detail === 0 && hadFocus && quickUnpinFocusRef) {
            quickUnpinFocusRef.current = { sessionId: s.id, pending: true }
            // Keep focus on the row button before disabling or removing the
            // unpin button drops focus to document.body.
            rowButtonRef.current?.focus({ preventScroll: true })
        }
        try {
            await setPinMode('none')
        } catch (error) {
            if (quickUnpinFocusRef?.current?.sessionId === s.id) {
                quickUnpinFocusRef.current = null
            }
            addToast({
                title: t('session.action.pinFailed'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        } finally {
            if (quickUnpinFocusRef?.current?.sessionId === s.id) {
                quickUnpinFocusRef.current.pending = false
            }
        }
    }

    useLayoutEffect(() => {
        const target = quickUnpinFocusRef?.current
        if (!target || target.sessionId !== s.id) return
        const activeEl = document.activeElement
        const activeRowId = activeEl instanceof Element
            ? activeEl.closest('[data-session-row-id]')?.getAttribute('data-session-row-id')
            : null
        if (activeEl && activeEl !== document.body && activeRowId !== s.id) {
            quickUnpinFocusRef.current = null
            return
        }
        if (!panelOpen || rowRef.current?.closest('.collapsible-panel:not([data-open])')) {
            return
        }
        if (activeEl !== rowButtonRef.current) {
            rowButtonRef.current?.focus({ preventScroll: true })
        }
    }, [s.id, isPinned, quickUnpinPending, quickUnpinFocusRef, panelOpen])

    // Hover archive: an idle session archives in one click with a Reopen toast;
    // one that is replying, waiting on approval or running background work
    // still goes through the confirmation, since archiving stops its agent.
    // Read from the shared mutation cache, not row state: the row remounts when
    // an archived session moves between sections (e.g. out of Active), and the
    // spinner must survive that until the request settles.
    const quickArchivePending = useIsMutating({ mutationKey: sessionArchiveMutationKey(s.id), exact: true }) > 0
    const archiveNeedsConfirmation = s.thinking || s.pendingRequestsCount > 0 || (s.backgroundTaskCount ?? 0) > 0
    // The row can turn inactive before the archive request settles (the hub
    // still confirms cleanup); keep the spinner until it does.
    const canArchive = s.active || isLiveLifecycleState(s.metadata?.lifecycleState)
    const showQuickArchive = s.active || quickArchivePending
    const quickActionCount = (showQuickUnpin ? 1 : 0) + (showQuickArchive ? 1 : 0)
    const hasQuickAction = quickActionCount > 0
    const handleQuickArchive = async () => {
        if (archiveNeedsConfirmation) {
            setArchiveOpen(true)
            return
        }
        try {
            await archiveSession()
            addToast({
                title: t('session.archived.title'),
                body: sessionName,
                sessionId: s.id,
                url: `/sessions/${s.id}`,
                action: {
                    label: t('session.action.reopen'),
                    onClick: () => void handleReopen()
                }
            })
        } catch (error) {
            addToast({
                title: t('dialog.archive.error'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        }
    }


    const longPressHandlers = useLongPress({
        onLongPress: (point) => {
            haptic.impact('medium')
            setMenuAnchorPoint(point)
            setMenuOpen(true)
        },
        onClick: () => {
            if (!menuOpen) {
                const pendingRequestId = pendingRequestPressedRef.current
                    ? s.pendingRequests?.[0]?.id
                    : undefined
                pendingRequestPressedRef.current = false
                if (pendingRequestId) {
                    onSelect(s.id, undefined, undefined, pendingRequestId)
                } else {
                    onSelect(s.id, targetMessageId, targetMessageQuery)
                }
            }
        },
        threshold: 500
    })

    const handleRowKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.target !== event.currentTarget || !selected) return
        const pendingRequestId = s.pendingRequests?.[0]?.id
        if (!pendingRequestId || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        onSelect(s.id, undefined, undefined, pendingRequestId)
    }
    const sessionName = getSessionTitle(s)
    const primaryPrRef = getPrimaryGithubPrRef(s.metadata?.externalRefs)
    const linkedPr = useMemo(() => {
        if (!githubPrAwarenessEnabled || !primaryPrRef) return null
        const profile = prChipDisplay ?? DEFAULT_PR_CHIP_DISPLAY
        const display = resolveGithubPrChipDisplay(primaryPrRef, profile, prNowMs)
        const parts = formatGithubPrChipDetailParts(primaryPrRef, display, t)
        return {
            glyph: parts.glyph,
            detail: parts.detail,
            href: primaryPrRef.url
        }
    }, [githubPrAwarenessEnabled, primaryPrRef, prChipDisplay, prNowMs, t])
    const attention = useMemo(
        () => showDetailedStatus
            ? classifySessionAttention(s, {
                selected,
                lastSeenAt: getSessionLastSeenAt(s.id),
                manualUnreadAt: getSessionManualUnreadAt(s.id, s.readState)
            })
            : null,
        [s, selected, showDetailedStatus, lastSeenVersion]
    )
    // The rail lives on the outer shell rather than inside SessionRowSummary so it
    // escapes the `opacity-50` disconnected-row treatment — a blocked agent
    // whose CLI dropped is precisely the one worth spotting.
    const blocked = getSessionBlockedState(s, { now: Date.now() })
    const hasScheduleTooltip = showDetailedStatus && s.futureScheduledMessageCount > 0
    const { attentionId, scheduleId, describedBy } = useSessionRowTooltipIds(
        Boolean(attention),
        hasScheduleTooltip
    )
    const linkedIssue = getLinkedGithubIssue(s.metadata)
    const linkedIssueBoardMatch = linkedIssue ? getBoardMatchForIssue?.(linkedIssue) ?? null : null
    return (
        <>
            {/* The issue chip renders as a sibling of the role="button" div,
                not a descendant — WAI-ARIA disallows a focusable descendant
                of a button role (hiding-semantics guidance), which a merely
                non-native `<button>` tag doesn't exempt. Two prior fixes here
                addressed the *native*-button keyboard-trap case (switching
                `<button>` to `<div role="button">`) but left this ARIA
                validity gap open (hapi#238 Codex review, third pass). The
                chip no longer needs its own stopPropagation handlers now
                that it's outside the row's long-press-bound element.
                Visible side effect, not just internal restructuring: the
                chip moves from inline-beside-the-title (inside
                SessionRowSummary's own layout) to the row's trailing edge,
                top-aligned — true DOM sibling-hood and "still sitting
                exactly where it used to, mid-title-row" aren't both
                achievable without SessionRowSummary exposing its title row
                as a separate slot, which is more surface area than this fix
                warrants. The quick-archive button (upstream) is a sibling
                here too, for the same reason. */}
            {/* `session-list-item` and `data-session-scroll-anchor` must stay
                on this same outer element — SessionListScrollAnchor queries
                by the attribute, then checks the class on that SAME element
                to decide a row (vs. a group header) tolerates being
                partially scrolled off the viewport top and still anchoring.
                Splitting them across the outer/inner divs silently broke
                that distinction for every session row. `session-list-row`
                (upstream, quick-archive hover/focus CSS) lives on the same
                element too, not a separate wrapper — its own `:hover >
                .session-list-item` rule becomes a no-op here, but the plain
                `.session-list-item:hover` rule already covers it since the
                quick-archive button is a descendant of this element.
                Right padding grows to reserve the archive button's own
                footprint (not the `session-row-trailing`/visibility:hidden
                trick SessionRowSummary's own non-interactive trailing
                cluster uses) whenever a quick-archive button can appear —
                the issue/PR chips are real links, and hiding them on
                hover/focus to avoid the overlap made them unreachable
                exactly when a pointer or keyboard user was approaching the
                row to use them (bot review, hapi#2147, second pass). */}
            {/* Naming convention (review finding, hapi#2147, third pass —
                four separate bugs across JS and CSS all traced back to this
                same split before this comment existed): focus concerns
                target `.session-row-control` (the inner role="button" div
                below); row concerns — scroll anchoring, hover/quick-action
                CSS, data attributes — target `.session-list-item` (the
                outer div). `session-list-item` has no relationship to focus
                despite its name being the only one historically in scope at
                this call site; reaching for it to mean "the focusable
                element" has been the actual root cause every time. */}
            {/* Blocked rail stays on the outer shell so it escapes SessionRowSummary's
                disconnected-row opacity treatment (soup #1717). */}
            <div
                ref={rowRef}
                data-session-scroll-anchor
                data-session-row-id={s.id}
                style={hasQuickAction ? { paddingRight: 'var(--session-row-action-span)' } : undefined}
                data-quick-action-count={quickActionCount > 0 ? quickActionCount : undefined}
                data-quick-action-pending={quickArchivePending || quickUnpinPending ? '' : undefined}
                data-ref-chips={sessionRowRefChips(Boolean(linkedIssue), Boolean(githubPrAwarenessEnabled && primaryPrRef))}
                className={cn(
                    'session-list-item session-list-row relative flex w-full flex-wrap items-end gap-1 rounded-lg py-2 pr-2 transition-colors',
                    groupSummary ? 'flex-wrap' : '',
                    selected ? 'bg-[var(--app-secondary-bg)]' : '',
                    // Reserve the rail width on every row so blocked rows do
                    // not shift their neighbours when the flag appears.
                    'border-l-2 pl-2',
                    blocked && blocked.stale
                        ? 'border-[var(--app-hint)]'
                        : blocked && sessionBlockedIsError(blocked)
                            ? 'border-[var(--app-badge-error-text)]'
                            : blocked
                                ? 'border-[var(--app-badge-warning-text)]'
                                : 'border-transparent',
                    flashHighlight ? 'ring-2 ring-[var(--app-badge-warning-text)]' : ''
                )}
            >
                <div
                    role="button"
                    tabIndex={0}
                    ref={rowButtonRef}
                    data-session-id={s.id}
                    data-session-blocked={blocked ? (blocked.stale ? 'stale' : 'active') : undefined}
                    {...longPressHandlers}
                    onKeyDown={(event) => {
                        // handleRowKeyDown only preventDefaults in its own
                        // narrow case (selected row, pending request, Enter/
                        // Space) — otherwise it's a no-op, so falling through
                        // to longPressHandlers.onKeyDown is safe and keeps
                        // this a real <div role="button">'s only path to
                        // keyboard activation (unlike a native <button>,
                        // this div gets no browser-synthesized click on
                        // Enter/Space, so overriding rather than composing
                        // the hook's own onKeyDown would silently break
                        // keyboard selection for every ordinary row).
                        handleRowKeyDown(event)
                        if (!event.defaultPrevented) longPressHandlers.onKeyDown(event)
                    }}
                    onPointerDownCapture={(event) => {
                        pendingRequestPressedRef.current = event.target instanceof Element
                            && event.target.closest('[data-session-pending-request-id]') !== null
                    }}
                    className="session-row-control group/session-row flex min-w-0 flex-[1_1_0%] flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] select-none rounded-lg cursor-pointer"
                    style={{ WebkitTouchCallout: 'none' }}
                    aria-current={selected ? 'page' : undefined}
                    aria-describedby={describedBy}
                >
                    <SessionRowSummary
                        session={s}
                        showPath={showPath}
                        showDetailedStatus={showDetailedStatus}
                        selected={selected}
                        nestedTooltips
                        attentionTooltipId={attentionId}
                        lastSeenVersion={lastSeenVersion}
                        scheduleTooltipId={scheduleId}
                        githubPrAwarenessEnabled={githubPrAwarenessEnabled}
                        showPrChip={!(githubPrAwarenessEnabled && primaryPrRef)}
                        prChipDisplay={prChipDisplay}
                        prNowMs={prNowMs}
                        inRunningSection={inRunningSection}
                        projectLabel={projectLabel}
                        machineLabel={machineLabel}
                        showIssueChip={false}
                        contentSnippet={contentSnippet}
                        contentSearchTruncated={contentSearchTruncated}
                        trailingClassName={hasQuickAction ? 'session-row-trailing' : undefined}
                        showStoppedTime={showStoppedTime}
                    />
                </div>
                {shouldStackIssueAndPr(Boolean(linkedIssue), Boolean(githubPrAwarenessEnabled && primaryPrRef)) ? (
                    <div
                        data-testid="session-row-ref-stack"
                        data-stacked="1"
                        className="session-row-refs ml-auto flex shrink-0 flex-row items-center justify-end gap-1 self-end"
                        style={hasQuickAction
                            ? { paddingRight: 'calc(var(--session-row-action-span, 2rem) + 0.5rem)' }
                            : undefined}
                    >
                        {linkedIssue ? (
                            <IssueRefChip
                                ref={linkedIssue}
                                className="shrink-0"
                                boardMatch={linkedIssueBoardMatch}
                                onOpenBoardItem={onOpenBoardItem}
                            />
                        ) : null}
                        <div
                            data-testid="session-pr-chip-wrap"
                            className="flex shrink-0 items-center self-end"
                        >
                            <SessionPrChip
                                refs={s.metadata?.externalRefs}
                                displayProfile={prChipDisplay}
                                nowMs={prNowMs}
                                interactive
                            />
                        </div>
                    </div>
                ) : (
                    <>
                        {linkedIssue ? (
                            <span className="session-row-refs ml-auto flex shrink-0 flex-row items-center self-end">
                                <IssueRefChip
                                    ref={linkedIssue}
                                    className="shrink-0"
                                    boardMatch={linkedIssueBoardMatch}
                                    onOpenBoardItem={onOpenBoardItem}
                                />
                            </span>
                        ) : null}
                        {githubPrAwarenessEnabled && primaryPrRef ? (
                            <div
                                data-testid="session-pr-chip-wrap"
                                className="session-row-refs flex shrink-0 flex-row items-center self-end pr-2"
                                style={hasQuickAction
                                    ? { paddingRight: 'calc(var(--session-row-action-span, 2rem) + 0.5rem)' }
                                    : undefined}
                            >
                                <SessionPrChip
                                    refs={s.metadata?.externalRefs}
                                    displayProfile={prChipDisplay}
                                    nowMs={prNowMs}
                                    interactive
                                />
                            </div>
                        ) : null}
                    </>
                )}
                {hasQuickAction ? (
                    <div className="session-row-quick-action absolute right-1 top-1.5 items-center gap-0.5">
                        {showQuickUnpin ? (
                            <button
                                type="button"
                                className={QUICK_ACTION_BUTTON_CLASS_NAME}
                                aria-label={t('session.action.unpin')}
                                title={t('session.action.unpin')}
                                disabled={quickUnpinPending}
                                onClick={(event) => void handleQuickUnpin(event)}
                            >
                                {quickUnpinPending
                                    ? <LoaderIcon className="h-4 w-4 animate-spin" />
                                    : <PinOffIcon className="h-4 w-4" />}
                            </button>
                        ) : null}
                        {showQuickArchive ? (
                            <button
                                type="button"
                                className={QUICK_ACTION_BUTTON_CLASS_NAME}
                                aria-label={t('session.action.archive')}
                                title={t('session.action.archive')}
                                disabled={quickArchivePending}
                                onClick={() => void handleQuickArchive()}
                            >
                                {quickArchivePending
                                    ? <LoaderIcon className="h-4 w-4 animate-spin" />
                                    : <ArchiveIcon className="h-4 w-4" />}
                            </button>
                        ) : null}
                    </div>
                ) : null}
            </div>

            <SessionActionMenu
                isOpen={menuOpen}
                onClose={() => setMenuOpen(false)}
                sessionId={s.id}
                sessionTitle={sessionName}
                sessionActive={s.active}
                canArchive={canArchive}
                sessionPinned={Boolean(s.pinned) && !Boolean(s.globalPinned)}
                sessionGlobalPinned={Boolean(s.globalPinned)}
                onSetPinMode={(mode) => void handleSetPinMode(mode)}
                onRename={() => setRenameOpen(true)}
                onLinkPr={githubPrAwarenessEnabled ? () => setLinkPrOpen(true) : undefined}
                linkedPr={linkedPr}
                onExport={() => setExportOpen(true)}
                onMarkUnread={() => markSessionUnread(s.id, s.readState)}
                onMarkUnblocked={blocked ? () => setUnblockOpen(true) : undefined}
                readTarget={s}
                onForkSession={api && ((supportsCurrentFork && (!s.thinking || supportsCompletedFork)) || supportsArchivedFork)
                    ? () => forkFlow.openFork()
                    : undefined}
                forkDisabledReason={forkDisabledReason}
                onArchive={() => setArchiveOpen(true)}
                onReopen={cursorReopenDisabledReason ? undefined : handleReopen}
                reopenDisabledReason={cursorReopenDisabledReason}
                reopenHint={cursorReopenUnverifiedHint}
                onDelete={() => props.onRequestDelete(s)}
                anchorPoint={menuAnchorPoint}
            />

            {unblockOpen ? (
                <UnblockReasonDialog
                    isOpen
                    sessionTitle={sessionName}
                    blockedLabel={blocked ? t(getSessionBlockedLabelKey(blocked)) : null}
                    blockedNote={blocked?.note ?? null}
                    isPending={isPending}
                    onClose={() => setUnblockOpen(false)}
                    onConfirm={acknowledgeBlocked}
                />
            ) : null}

            {reopenError ? (
                <ConfirmDialog
                    isOpen={true}
                    onClose={() => setReopenError(null)}
                    title={t('dialog.reopen.errorTitle')}
                    description={reopenError}
                    confirmLabel={t('dialog.reopen.dismiss')}
                    confirmingLabel={t('dialog.reopen.dismiss')}
                    onConfirm={async () => setReopenError(null)}
                    isPending={false}
                    centerTitle
                />
            ) : null}

            {forkFlow.preview ? (
                <ForkPreviewDialog
                    isOpen
                    view={forkFlow.preview.view}
                    prefixMayHaveMore={forkFlow.preview.view.prefixTruncated}
                    stale={forkFlow.stale}
                    loading={forkFlow.loading}
                    onCancel={forkFlow.closePreview}
                    onConfirm={forkFlow.confirmPreview}
                />
            ) : null}

            {forkFlow.legacyFallback ? (
                <ConfirmDialog
                    isOpen={true}
                    onClose={() => { if (!forkFlow.confirming) forkFlow.closePreview() }}
                    title={t('dialog.sessionFork.title')}
                    description={t(s.thinking && supportsCompletedFork
                        ? 'dialog.sessionFork.completedDescription'
                        : 'dialog.sessionFork.description')}
                    confirmLabel={t('dialog.sessionFork.confirm')}
                    confirmingLabel={t('dialog.sessionFork.confirming')}
                    isPending={forkFlow.confirming}
                    destructive
                    centerTitle
                    onConfirm={forkFlow.confirmLegacy}
                />
            ) : null}

            {forkFlow.errorMessage && !forkFlow.preview ? (
                <ConfirmDialog
                    isOpen={true}
                    onClose={forkFlow.closePreview}
                    title={t('dialog.sessionFork.title')}
                    description={forkFlow.errorMessage}
                    confirmLabel={forkFlow.errorWasConnectFailure ? t('button.retry') : t('dialog.reopen.dismiss')}
                    confirmingLabel={forkFlow.errorWasConnectFailure ? t('button.retry') : t('dialog.reopen.dismiss')}
                    isPending={forkFlow.loading}
                    hideCancel
                    keepOpenAfterConfirm={forkFlow.errorWasConnectFailure}
                    centerTitle
                    onConfirm={async () => {
                        if (forkFlow.errorWasConnectFailure) forkFlow.retryPreview()
                        else forkFlow.closePreview()
                    }}
                />
            ) : null}

            {renameOpen ? (
                <RenameSessionDialog
                    isOpen={true}
                    onClose={() => setRenameOpen(false)}
                    currentName={sessionName}
                    currentTitleLocked={s.metadata?.titleLocked === true}
                    sessionId={s.id}
                    onRename={renameSession}
                    onSuggestTitle={api && titleSuggestionAvailable ? suggestSessionTitle : undefined}
                    onUpdateSummary={api && titleSuggestionAvailable ? updateSessionSummary : undefined}
                    isPending={isPending}
                />
            ) : null}

            <LinkPrDialog
                isOpen={linkPrOpen}
                onClose={() => setLinkPrOpen(false)}
                currentPrimaryLabel={primaryPrRef ? `${primaryPrRef.repo}#${primaryPrRef.number}` : null}
                onUpsert={upsertExternalRef}
                onRemovePrimary={primaryPrRef ? removePrimaryExternalRef : undefined}
                isPending={isPending}
            />

            {exportOpen ? (
                <SessionExportDialog
                    isOpen={true}
                    onClose={() => setExportOpen(false)}
                    sessionId={s.id}
                    api={api}
                />
            ) : null}

            {archiveOpen ? (
                <ConfirmDialog
                    isOpen={true}
                    onClose={() => setArchiveOpen(false)}
                    title={t('dialog.archive.title')}
                    description={t('dialog.archive.description', { name: sessionName })}
                    confirmLabel={t('dialog.archive.confirm')}
                    confirmingLabel={t('dialog.archive.confirming')}
                    onConfirm={archiveSession}
                    isPending={isPending}
                    destructive
                    centerTitle
                />
            ) : null}

            {/* Per-row delete state is gone: the list owns `deleteTarget` and the
                row raises props.onRequestDelete, with one DeleteSessionDialog
                rendered at list level (which also guards a running attached job). */}
        </>
    )
}, (previous, next) =>
    shallowEqualExcept(previous, next, 'session')
    // The watermark orders REST and SSE updates in the cache. The row renders the job value.
    && shallowEqualExcept(previous.session, next.session, 'attachedJobUpdatedAt')
)

// Keep confirmation alive if clearing a meter moves or removes its sidebar row.
function SidebarDeleteDialog({ session, api, onClose }: {
    session: SessionSummary; api: ApiClient | null; onClose: () => void
}) {
    const { t } = useTranslation()
    const { deleteSession, isPending } = useSessionActions(api, session.id)
    return <DeleteSessionDialog isOpen api={api} sessionId={session.id} onClose={onClose}
        description={t('dialog.delete.description', { name: getSessionTitle(session) })}
        onConfirm={deleteSession} isPending={isPending} />
}

type PullToRefreshState = 'idle' | 'pulling' | 'ready'

const PULL_REFRESH_FEEDBACK_PX = 16
const PULL_REFRESH_TRIGGER_PX = 64

export function getPullToRefreshState(distancePx: number): PullToRefreshState {
    if (distancePx >= PULL_REFRESH_TRIGGER_PX) {
        return 'ready'
    }
    if (distancePx >= PULL_REFRESH_FEEDBACK_PX) {
        return 'pulling'
    }
    return 'idle'
}

export function getPullRefreshIndicatorRotation(state: PullToRefreshState): number {
    return state === 'ready' ? 180 : 0
}

function PullRefreshIcon(props: { rotation: number }) {
    return (
        <svg
            aria-hidden="true"
            className="h-4 w-4 shrink-0 transition-transform duration-200"
            viewBox="0 0 24 24"
            fill="none"
            style={{ transform: `rotate(${props.rotation}deg)` }}
        >
            <path d="M12 5v14M6 13l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

export function SessionList(props: {
    sessions: SessionSummary[]
    onSelect: (sessionId: string, targetMessageId?: string, targetMessageQuery?: string, pendingRequestId?: string) => void
    onNewSession: () => void
    onNewSessionInDirectory?: (args: { machineId: string | null; directory: string }) => void
    onBrowse?: () => void
    onRefresh: () => Promise<unknown> | void
    isLoading: boolean
    renderHeader?: boolean
    /** @deprecated Prefer `toolbarExtras` so each control has its own keep rank. */
    headerActions?: React.ReactNode
    toolbarExtras?: SessionToolbarExtra[]
    api: ApiClient | null
    titleSuggestionAvailable?: boolean
    machineLabelsById?: Record<string, string>
    machinesById?: Record<string, Machine>
    selectedSessionId?: string | null
    /** The board item (if any) a session's linked GitHub issue is tracked on — null/absent when Boards isn't configured or the issue isn't on any board. */
    getBoardMatchForIssue?: (ref: ExternalRef) => BoardItemMatch | null
    onOpenBoardItem?: (match: BoardItemMatch) => void
}) {
    const { t } = useTranslation()
    const {
        renderHeader = true,
        api,
        titleSuggestionAvailable = false,
        selectedSessionId,
        machineLabelsById = {},
        machinesById = {},
        onNewSessionInDirectory
    } = props
    const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null)
    const { features } = useFeatures(api)
    const githubPrAwarenessEnabled = Boolean(features?.githubPrAwareness.enabled)
    const hasJobs = useMemo(() => props.sessions.some(hasRunningAttachedJob), [props.sessions])
    const listClockTick = useMinuteTick(githubPrAwarenessEnabled || hasJobs)
    // Stable between minute ticks so memoized SessionItem rows do not
    // remount on unrelated SSE updates when awareness is off (or mid-minute).
    const prNowMs = useMemo(
        () => (githubPrAwarenessEnabled ? Date.now() : 0),
        [listClockTick, githubPrAwarenessEnabled]
    )
    const { sessionPreviewLimit } = useSessionPreviewLimit()
    const { view: listView, setView: setListView } = useSessionListView()
    const { sessionListStatusMode } = useSessionListStatusMode()
    const { showActiveSessionsOnly, setShowActiveSessionsOnly } = useShowActiveSessionsOnly()
    const lastSeenVersion = useSessionLastSeenVersion()
    // Transient session-list lenses (unread lives in the upstream view store;
    // scratchlist / blocked / working are ephemeral — not Settings
    // preferences, cleared on reload, same as today).
    const [showScratchlistOnly, setShowScratchlistOnly] = useState(false)
    const [showBlockedOnly, setShowBlockedOnly] = useState(false)

    // Date, scratchlist, active, and working are transient; unread uses the
    // upstream view store. showActiveOnly is deliberately independent of
    // listView.status (persisted, backs the Settings "Active sessions only"
    // toggle) — #2002 wants a temporary scan, not another write path onto
    // that saved preference.
    const [showActiveOnly, setShowActiveOnly] = useState(false)
    const [showWorkingOnly, setShowWorkingOnly] = useState(false)
    const {
        sessionIds: scratchlistSessionIds,
        isLoading: isScratchlistStatusLoading,
        error: scratchlistStatusError,
        refetch: refetchScratchlistSessionIds
    } = useScratchlistSessionIds(api, showScratchlistOnly)
    const [blockedSectionCollapsed, setBlockedSectionCollapsed] = useState(false)
    const [pendingBlockedScrollId, setPendingBlockedScrollId] = useState<string | null>(null)
    const [flashBlockedSessionId, setFlashBlockedSessionId] = useState<string | null>(null)
    const [blockedOffscreen, setBlockedOffscreen] = useState<{ above: number; below: number }>({ above: 0, below: 0 })
    const blockedJumpCursorRef = useRef(0)
    const { pinInProgressMode: configuredPinInProgressMode } = usePinInProgressSessions()
    // "固定会话顺序": the in-progress buckets are status-driven ordering, which
    // contradicts a frozen list - fixed order pauses the feature entirely.
    const pinInProgressMode: PinInProgressMode = configuredPinInProgressMode
    const { blockedAlertMode } = useBlockedAlertMode()

    // Unread rows stay visible without a filter: collapsed project groups still
    // show them, and the preview limit never hides them.
    const isSessionUnread = useCallback(
        (session: SessionSummary) => sessionIsUnread(session, {
            lastSeenAt: getSessionLastSeenAt(session.id),
            manualUnreadAt: getSessionManualUnreadAt(session.id, session.readState)
        }),
        [lastSeenVersion] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const { keepUnreadSessionsVisible } = useKeepUnreadSessionsVisible()
    // Unread rows may bypass the preview cap, never their parent folder.
    const previewIsUnread = keepUnreadSessionsVisible ? isSessionUnread : undefined
    const { pinInProgressSessions } = usePinInProgressSessions()
    const listComparator = useMemo(() => createSessionComparator(listView), [listView])
    const effectivePinInProgressMode: PinInProgressMode = pinInProgressMode
    const { machineFilter, setMachineFilter } = useSessionListMachineFilter()
    const showDetailedStatus = sessionListStatusMode === 'detailed'
    const [searchQuery, setSearchQuery] = useState('')
    // Header container width — fold primaries into More only when a query chip
    // is present AND the toolbar is actually narrow (tiann/hapi#2040 Minor).
    const [searchMode, setSearchMode] = useState<'metadata' | 'content'>('metadata')
    const [searchMatchMode, setSearchMatchMode] = useState<SessionSearchMode>('default')
    const [contentSearchResponse, setContentSearchResponse] = useState<SessionContentSearchResponse | null>(null)
    const [contentSearchLoading, setContentSearchLoading] = useState(false)
    const [contentSearchError, setContentSearchError] = useState(false)
    const [searchExpanded, setSearchExpanded] = useState(false)
    const [customStart, setCustomStart] = useState('')
    const [customEnd, setCustomEnd] = useState('')
    const [markAllReadOpen, setMarkAllReadOpen] = useState(false)
    const quickUnpinFocusRef = useRef<QuickUnpinFocusTarget | null>(null)
    // Actions-box width is the real icon budget (#2039). Measuring the full
    // row and subtracting a guessed search reserve left empty space after More.
    const headerRowRef = useRef<HTMLDivElement>(null)
    const headerActionsRef = useRef<HTMLDivElement>(null)
    const toolbarMeasureRef = useRef<HTMLDivElement>(null)
    const actionsObserverRef = useRef<ResizeObserver | null>(null)
    const [headerRowWidth, setHeaderRowWidth] = useState(0)
    const [toolbarSlotWidths, setToolbarSlotWidths] = useState<Record<string, number>>({})
    const [toolbarChrome, setToolbarChrome] = useState({ morePx: TOOLBAR_MORE_PX, gapPx: TOOLBAR_GAP_PX })
    const [searchChromePx, setSearchChromePx] = useState(0)
    // jsdom reports clientWidth 0; the row observer publishes the stubbed width.
    const [toolbarRowBoxPx, setToolbarRowBoxPx] = useState(0)
    const [searchMaxPx, setSearchMaxPx] = useState(0)

    const searchChromeDirtyRef = useRef(true)
    const prevSearchExpandedRef = useRef(searchExpanded)
    const prevHasQueryRef = useRef(searchQuery.length > 0)
    const [, bumpSearchChromeTick] = useState(0)
    const searchNodeRef = useRef<HTMLElement | null>(null)
    const searchMutationObserverRef = useRef<MutationObserver | null>(null)
    const observedChromePartsRef = useRef<Set<HTMLElement>>(new Set())
    const searchElementSizesRef = useRef<WeakMap<Element, { width: number; height: number }>>(new WeakMap())

    const syncSearchChromeObservers = useCallback((search: HTMLElement | null) => {
        if (typeof ResizeObserver === 'undefined') {
            searchMutationObserverRef.current?.disconnect()
            searchMutationObserverRef.current = null
            return
        }
        const ro = actionsObserverRef.current
        const prevSearch = searchNodeRef.current
        if (prevSearch && prevSearch !== search) {
            if (ro) {
                ro.unobserve(prevSearch)
                for (const el of observedChromePartsRef.current) ro.unobserve(el)
            }
            observedChromePartsRef.current.clear()
            searchMutationObserverRef.current?.disconnect()
            searchMutationObserverRef.current = null
        }
        searchNodeRef.current = search
        if (!search) {
            return
        }
        if (ro) {
            ro.observe(search)
            const currentParts = new Set(search.querySelectorAll<HTMLElement>('[data-toolbar-chrome]'))
            for (const el of observedChromePartsRef.current) {
                if (!currentParts.has(el)) {
                    ro.unobserve(el)
                    observedChromePartsRef.current.delete(el)
                }
            }
            for (const el of currentParts) {
                if (!observedChromePartsRef.current.has(el)) {
                    ro.observe(el)
                    observedChromePartsRef.current.add(el)
                }
            }
        }
        if (typeof MutationObserver !== 'undefined' && !searchMutationObserverRef.current) {
            const mo = new MutationObserver(() => {
                if (search.dataset.expanded === 'true') {
                    return
                }
                const currentParts = new Set(search.querySelectorAll<HTMLElement>('[data-toolbar-chrome]'))
                const partsChanged = currentParts.size !== observedChromePartsRef.current.size
                    || [...currentParts].some((el) => !observedChromePartsRef.current.has(el))
                if (!partsChanged) return
                syncSearchChromeObservers(search)
                searchChromeDirtyRef.current = true
                bumpSearchChromeTick((v) => v + 1)
            })
            mo.observe(search, { childList: true, subtree: true })
            searchMutationObserverRef.current = mo
        }
    }, [])

    const setSearchNode = useCallback((node: HTMLDivElement | null) => {
        syncSearchChromeObservers(node)
        searchChromeDirtyRef.current = true
    }, [syncSearchChromeObservers])

    // Search expand unmounts the actions box. A callback ref re-observes the
    // new node when search collapses; an effect keyed only on showHeaderRow does not.
    const setHeaderActionsNode = useCallback((node: HTMLDivElement | null) => {
        headerActionsRef.current = node
        actionsObserverRef.current?.disconnect()
        actionsObserverRef.current = null
        observedChromePartsRef.current.clear()
        // Search expand unmounts this node — keep the last positive width so
        // we do not fall back to a permissive unmeasured budget mid-cycle.
        if (!node || typeof ResizeObserver === 'undefined') return
        const publishActions = (reported = 0) => {
            // flex-1 allocation, not the icon cluster and not a crushed-search
            // gutter that follows the retained icons (#2040).
            const allocated = node.clientWidth
            const width = allocated > 0 ? allocated : reported
            if (width > 0) setHeaderRowWidth(width)
        }
        const ro = new ResizeObserver((entries) => {
            let actionsWidth = 0
            let sawActions = false
            let sawSearch = false
            for (const entry of entries) {
                const target = entry.target
                const reported = entry.contentRect.width ?? 0
                const client = target instanceof HTMLElement ? target.clientWidth : 0
                const width = client > 0 ? client : reported
                if (target === headerRowRef.current && target !== node && width > 0) {
                    setToolbarRowBoxPx((previous) => previous === width ? previous : width)
                }
                if (target === node) {
                    sawActions = true
                    actionsWidth = width
                }
                if (target instanceof HTMLElement && (target.dataset.testid === 'session-list-search' || target.hasAttribute('data-toolbar-chrome'))) {
                    const isExpanded = target.dataset.expanded === 'true'
                        || target.closest('[data-testid="session-list-search"]')?.getAttribute('data-expanded') === 'true'
                    if (isExpanded) continue
                    const prev = searchElementSizesRef.current.get(target)
                    const reportedW = entry.contentRect.width ?? 0
                    const targetW = target.offsetWidth || target.clientWidth || (Number.parseFloat(target.style.minWidth) || reportedW)
                    if (!prev || Math.abs(prev.width - targetW) >= 0.5) {
                        sawSearch = true
                        searchElementSizesRef.current.set(target, { width: targetW, height: 0 })
                    }
                }
            }
            if (sawActions) publishActions(actionsWidth)
            if (sawSearch) {
                searchChromeDirtyRef.current = true
                bumpSearchChromeTick((v) => v + 1)
            }
        })
        ro.observe(node)
        const row = headerRowRef.current
        if (row && row !== node) ro.observe(row)
        actionsObserverRef.current = ro
        const search = searchNodeRef.current ?? headerRowRef.current?.querySelector<HTMLElement>('[data-testid="session-list-search"]') ?? null
        syncSearchChromeObservers(search)
        publishActions(node.clientWidth || node.getBoundingClientRect().width)
    }, [syncSearchChromeObservers])
    const [, setCodexImportedSessionsVersion] = useState(0)
    const normalizedQuery = normalizeSearch(searchQuery)
    const timeRange = getSessionTimeRange(customStart, customEnd)
    const isSearchFiltering = normalizedQuery.length > 0 || timeRange !== null
    const ephemeralFilter = isSearchFiltering || showScratchlistOnly || showActiveOnly || showWorkingOnly
    const isFiltering = ephemeralFilter || listView.unreadOnly

    const contentSearchActive = searchMode === 'content' && normalizedQuery.length > 0
    const contentSearchReady = contentSearchActive
        && Array.from(normalizedQuery).length >= MIN_CONTENT_SEARCH_QUERY_LENGTH
    const contentSearchHasIncompleteResults = contentSearchActive
        && contentSearchReady
        && !contentSearchLoading
        && !contentSearchError
        && contentSearchResponse?.hasPotentiallyIncompleteResults === true
    // The four `|| listView.unreadOnly / showWorkingOnly / showScratchlistOnly /
    // showBlockedOnly` terms that used to trail this declaration belong to
    // `isFiltering` (declared just above, and still carrying them). The merge
    // dropped the `const isFiltering = isSearchFiltering` line and glued its
    // operands onto this one. Because && binds tighter than ||, that read as
    // "(content search is incomplete) OR (any lens is active)", so turning on the
    // unread/working/scratchlist/blocked lens marked a content search — which no
    // longer existed — as having incomplete results, and the
    // "No sessions match your filters" empty state is gated on NOT that.

    const resolveMachineLabel = (machineId: string | null): string => {
        if (machineId && machineLabelsById[machineId]) {
            return machineLabelsById[machineId]
        }
        if (machineId) {
            return machineId.slice(0, 8)
        }
        return t('machine.unknown')
    }

    // Split so the blocked count can be taken BEFORE the active-only
    // preference narrows the list. A blocked agent whose CLI disconnected is
    // exactly the one worth surfacing, and it is not "active".
    const preparedSessions = useMemo(
        () => prepareSidebarSessions(props.sessions, selectedSessionId),
        [props.sessions, selectedSessionId]
    )
    const readableSessions = useMemo(
        () => props.sessions.filter(session => shouldShowSessionInSidebar(session, selectedSessionId)),
        [props.sessions, selectedSessionId]
    )
    // Keep status filtering separate from the unread lens. Machine choices are
    // derived from this set, so selecting a machine with no unread matches must
    // stay an empty intersection instead of falling back to another machine.
    const allSessions = useMemo(() => {
        const byStatus = filterSessionsForListStatus(preparedSessions, listView.status, selectedSessionId)
        return showActiveSessionsOnly
            ? filterActiveSessionsOnly(byStatus, selectedSessionId)
            : byStatus
    }, [preparedSessions, selectedSessionId, listView.status, showActiveSessionsOnly])
    const unreadSessionCount = useMemo(
        () => getUnreadSessionCount(readableSessions),
        [lastSeenVersion, readableSessions]
    )
    const sessionActivityDates = useMemo(
        () => new Set(allSessions.map(session => formatDateValue(new Date(session.updatedAt)))),
        [allSessions]
    )
    const hasTextQuery = normalizedQuery.length > 0 && !contentSearchActive
    const timeScopedSessions = useMemo(
        () => timeRange === null
            ? allSessions
            : allSessions.filter(session => sessionMatchesTimeRange(session, timeRange, selectedSessionId)),
        [allSessions, selectedSessionId, timeRange?.start, timeRange?.end] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const searchScoreIndex = useMemo(
        () => searchMatchMode === 'default' && hasTextQuery
            ? buildSessionSearchScoreIndex(timeScopedSessions, normalizedQuery, resolveMachineLabel)
            : null,
        [hasTextQuery, searchMatchMode, timeScopedSessions, normalizedQuery, machineLabelsById] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const visibleSessions = useMemo(
        () => {
            if (contentSearchActive) {
                const results = contentSearchResponse?.results.map((result) => result.session) ?? []
                const prepared = prepareSidebarSessions(results, selectedSessionId)
                const activeFiltered = showActiveSessionsOnly
                    ? filterActiveSessionsOnly(prepared, selectedSessionId)
                    : prepared
                const byStatus = filterSessionsForListStatus(activeFiltered, listView.status, selectedSessionId)
                const unreadFiltered = listView.unreadOnly
                    ? filterUnreadSessionsOnly(byStatus, isSessionUnread, selectedSessionId)
                    : byStatus
                return unreadFiltered.filter(session => sessionMatchesTimeRange(session, timeRange, selectedSessionId))
            }
            if (!isFiltering) return allSessions
            const matched = searchMatchMode === 'exclude'
                ? timeScopedSessions.filter(session => sessionMatchesSearchMode(
                    session,
                    normalizedQuery,
                    resolveMachineLabel(session.metadata?.machineId ?? null),
                    'exclude'
                ))
                : hasTextQuery && searchScoreIndex
                    ? timeScopedSessions.filter(session => searchScoreIndex.matchedIds.has(session.id))
                    : timeScopedSessions.filter(session => sessionMatchesQuery(
                        session,
                        normalizedQuery,
                        resolveMachineLabel(session.metadata?.machineId ?? null)
                    ))
            if (hasTextQuery && searchScoreIndex) {
                return sortSessionsBySearchRelevance(matched, searchScoreIndex)
            }
            return matched
        },
        [allSessions, contentSearchActive, contentSearchResponse, hasTextQuery, isSearchFiltering, isFiltering, normalizedQuery, searchMatchMode, searchScoreIndex, selectedSessionId, showActiveSessionsOnly, listView.status, listView.unreadOnly, isSessionUnread, timeScopedSessions, machineLabelsById, timeRange?.start, timeRange?.end] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const contentSnippetBySessionId = useMemo(() => {
        const snippets = new Map<string, string>()
        for (const result of contentSearchResponse?.results ?? []) {
            snippets.set(result.session.id, result.match.snippet)
        }
        return snippets
    }, [contentSearchResponse])
    const contentTargetMessageIdBySessionId = useMemo(() => {
        const messageIds = new Map<string, string>()
        for (const result of contentSearchResponse?.results ?? []) {
            messageIds.set(result.session.id, result.match.messageId)
        }
        return messageIds
    }, [contentSearchResponse])
    const contentSearchTruncatedBySessionId = useMemo(() => {
        const truncated = new Set<string>()
        for (const result of contentSearchResponse?.results ?? []) {
            if (result.match.truncated) truncated.add(result.session.id)
        }
        return truncated
    }, [contentSearchResponse])
    const allGroups = useMemo(
        () => groupSessionsByDirectory(allSessions),
        [allSessions]
    )
    const machineFilters = useMemo(
        () => groupByMachine(allGroups, resolveMachineLabel),
        [allGroups, machineLabelsById] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const machineFilterItems = useMemo(
        () => machineFilters.map((mg) => {
            const machine = mg.machineId ? machinesById[mg.machineId] : undefined
            return {
                id: mg.machineId ?? UNKNOWN_MACHINE_ID,
                label: mg.label,
                sessionCount: mg.totalSessions,
                healthPresentation: presentMachineHealth(
                    machine?.health,
                    getMachinePlatform(machine)
                )
            }
        }),
        [machineFilters, machinesById]
    )
    // With a single machine there is nothing to filter, but health and the
    // session count still belong in the sidebar: render a compact summary
    // row instead of the filter bar. The row is derived from session groups,
    // but those disappear when the sole machine has no visible sessions
    // (fresh install, or "active only" filtering); fall back to the machines
    // list so its health stays visible (#1259).
    const soleRegisteredMachine = machineFilters.length === 0 && Object.keys(machinesById).length === 1
        ? Object.values(machinesById)[0]
        : null
    const singleMachineItem = machineFilters.length === 1
        ? machineFilterItems[0]
        : soleRegisteredMachine
            ? {
                id: soleRegisteredMachine.id,
                label: resolveMachineLabel(soleRegisteredMachine.id),
                sessionCount: 0,
                healthPresentation: presentMachineHealth(
                    soleRegisteredMachine.health,
                    getMachinePlatform(soleRegisteredMachine)
                )
            }
            : null
    const showMachineFilterBar = machineFilters.length >= 2
    // A persisted filter whose machine no longer has sessions falls back to
    // "All"; with at most one machine the bar is hidden and never filters.
    const activeMachineFilter = showMachineFilterBar && machineFilter !== null
        && machineFilters.some(mg => (mg.machineId ?? UNKNOWN_MACHINE_ID) === machineFilter)
        ? machineFilter
        : null

    const contentSearchCandidateSessions = useMemo(() => {
        let filtered = allSessions.filter(session => sessionMatchesTimeRange(session, timeRange, selectedSessionId))
        if (listView.unreadOnly) {
            filtered = filterUnreadSessionsOnly(
                filtered,
                isSessionUnread,
                selectedSessionId
            )
        }
        if (showActiveOnly) {
            filtered = filterActiveSessionsOnly(filtered, selectedSessionId)
        }
        if (showWorkingOnly) {
            filtered = filterWorkingSessionsOnly(filtered, selectedSessionId)
        }
        if (showScratchlistOnly) {
            if (isScratchlistStatusLoading || scratchlistStatusError) return []
            filtered = filterScratchlistSessionsOnly(filtered, selectedSessionId, scratchlistSessionIds)
        }
        return activeMachineFilter === null
            ? filtered
            : filtered.filter(session =>
                (session.metadata?.machineId ?? UNKNOWN_MACHINE_ID) === activeMachineFilter
            )
    }, [
        allSessions,
        activeMachineFilter,
        isScratchlistStatusLoading,
        lastSeenVersion,
        scratchlistSessionIds,
        scratchlistStatusError,
        selectedSessionId,
        showScratchlistOnly,
        showActiveOnly,
        showWorkingOnly,
        listView.unreadOnly,
        timeRange?.start,
        timeRange?.end
    ])

    const contentSearchSessionIds = useMemo(
        () => contentSearchCandidateSessions.map(session => session.id),
        [contentSearchCandidateSessions]
    )

    useEffect(() => {
        if (!contentSearchReady || !api) {
            setContentSearchResponse(null)
            setContentSearchLoading(false)
            setContentSearchError(false)
            return
        }

        // Do not leave the previous query's targets clickable while the new
        // request is waiting for its debounce window.
        setContentSearchResponse(null)
        setContentSearchError(false)
        if (contentSearchSessionIds.length === 0) {
            setContentSearchResponse({ results: [], hasPotentiallyIncompleteResults: false })
            setContentSearchLoading(false)
            return
        }

        const controller = new AbortController()
        // Before the debounce, not inside it: otherwise stale results stay on
        // screen for the whole debounce window with nothing saying a new search
        // is coming.
        setContentSearchLoading(true)
        const timer = window.setTimeout(() => {
            const limit = Math.min(100, Math.max(50, contentSearchSessionIds.length))
            void api.searchSessionContent(
                normalizedQuery,
                limit,
                controller.signal,
                contentSearchSessionIds
            )
                .then((response) => {
                    if (controller.signal.aborted) return
                    setContentSearchResponse(response)
                })
                .catch(() => {
                    if (controller.signal.aborted) return
                    setContentSearchResponse({ results: [], hasPotentiallyIncompleteResults: false })
                    setContentSearchError(true)
                })
                .finally(() => {
                    if (!controller.signal.aborted) setContentSearchLoading(false)
                })
        }, 180)

        return () => {
            window.clearTimeout(timer)
            controller.abort()
        }
    }, [api, contentSearchReady, contentSearchSessionIds, normalizedQuery])


    // Apply the session lens after search/time and before machine scope — so
    // machineFilters (from allSessions) stay stable. Filtering into allSessions
    // would drop machines with zero matching sessions and clear a persisted
    // machine selection.
    const sessionFilteredSessions = useMemo(() => {
        let filtered = listView.unreadOnly
            ? filterUnreadSessionsOnly(visibleSessions, isSessionUnread, selectedSessionId)
            : visibleSessions
        // Active and Working are AND-composed with the other lenses (#2002).
        // Both are ephemeral, independent of the persisted listView.status
        // ("Active sessions only" in Settings) — a temporary scan should not
        // read or write that saved preference.
        if (showActiveOnly) {
            filtered = filterActiveSessionsOnly(filtered, selectedSessionId)
        }
        if (showWorkingOnly) {
            filtered = filterWorkingSessionsOnly(filtered, selectedSessionId)
        }
        if (showScratchlistOnly) {
            if (isScratchlistStatusLoading || scratchlistStatusError) {
                return []
            }
            filtered = filterScratchlistSessionsOnly(
                filtered,
                selectedSessionId,
                scratchlistSessionIds
            )
        }
        // Blocked is AND-composed with unread/scratchlist (#1996): "you have not
        // looked at this" and "it stopped and needs you" remain different
        // questions — a blocked session you already read is still blocked.
        if (showBlockedOnly) {
            const now = Date.now()
            filtered = filtered.filter(session =>
                session.id === selectedSessionId || sessionIsBlocked(session, { now })
            )
        }
        return filtered
    }, [
        isScratchlistStatusLoading,
        lastSeenVersion,
        scratchlistSessionIds,
        scratchlistStatusError,
        selectedSessionId,
        showScratchlistOnly,
        showWorkingOnly,
        showBlockedOnly,
        showActiveOnly,
        showWorkingOnly,
        listView.unreadOnly,
        visibleSessions
    ])
    const machineFilteredSessions = useMemo(
        () => filterSessionsByMachine(sessionFilteredSessions, activeMachineFilter, selectedSessionId),
        [sessionFilteredSessions, activeMachineFilter, selectedSessionId]
    )
    const { pinned: pinnedSessions, unpinned: unpinnedMachineSessions } = useMemo(() => {
        const { pinned, unpinned } = partitionGlobalPinnedSessions(machineFilteredSessions)
        if (searchScoreIndex && hasTextQuery) {
            return { pinned: sortSessionsBySearchRelevance(pinned, searchScoreIndex), unpinned }
        }
            return { pinned: [...pinned].sort(compareSessionsByOrderKeyDesc), unpinned }
    }, [machineFilteredSessions, searchScoreIndex, hasTextQuery])
    // Fleet-wide count, deliberately computed BEFORE search / time / unread /
    // machine narrowing: the pill exists to tell the operator how much blocked
    // work exists, and a count that silently shrank behind a filter would be
    // worse than no count at all. `jumpToNextBlocked` drops those filters when
    // it has to reach one of these rows.
    const blockedSessions = useMemo(() => {
        const now = Date.now()
        return preparedSessions
            .filter(session => sessionIsBlocked(session, { now }))
            .sort((a, b) => b.updatedAt - a.updatedAt)
    }, [preparedSessions])
    const blockedCount = blockedSessions.length
    const blockedAlerting = useBlockedArrivalAlert(
        useMemo(() => blockedSessions.map(session => session.id), [blockedSessions]),
        blockedAlertMode,
        props.sessions.length > 0
    )

    // Rows for the pinned Blocked section. Globally pinned rows keep their own
    // section (the operator put them there on purpose) and still carry the
    // rail + chip where they sit.
    const blockedSectionSessions = useMemo(() => {
        const now = Date.now()
        return unpinnedMachineSessions
            .filter(session => sessionIsBlocked(session, { now }))
            .sort(compareSessionsByOrderKeyDesc)
    }, [unpinnedMachineSessions])
    const blockedSectionIds = useMemo(
        () => new Set(blockedSectionSessions.map(session => session.id)),
        [blockedSectionSessions]
    )

    const runningSessions = useMemo(() => {
        // Upstream extracted this bucketing into bucketRunningSessions() with the
        // same branches and comments, plus a stale-job clock and a pin skip. The
        // one thing the old inline loop added was excluding rows that float into
        // the Blocked section — a blocked but connected agent would otherwise
        // render twice, and the quiet grey "Active" bucket is exactly where it
        // used to hide. Preserved by filtering the input instead.
        const byRelevanceOrRecent = (a: SessionSummary, b: SessionSummary) => {
            if (searchScoreIndex && hasTextQuery) {
                return compareSessionsBySearchRelevance(a, b, searchScoreIndex)
            }
            return b.updatedAt - a.updatedAt
        }
        return bucketRunningSessions(
            machineFilteredSessions.filter(session => !blockedSectionIds.has(session.id)),
            effectivePinInProgressMode,
            byRelevanceOrRecent,
            api?.hubClock?.now()
        )
    }, [api, listClockTick, machineFilteredSessions, blockedSectionIds, effectivePinInProgressMode, searchScoreIndex, hasTextQuery, listComparator])
    // Stopped rows show their stop time only where the list orders them by it:
    // Active first, and no text query (which orders rows by relevance or, for
    // project rows in either search mode, by the legacy comparator).
    const stoppedTimeShown = listView.activeFirst && !hasTextQuery
    const runningSessionTotal = runningSessions.jobs.length
        + runningSessions.working.length
        + runningSessions.pending.length
    const activeSessionTotal = runningSessions.active.length + runningSessions.idle.length
    const groups = useMemo(
        () => {
            const inProgressIds = new Set(Object.values(runningSessions).flat().map(session => session.id))
            const grouped = groupSessionsByDirectory(
                // unpinnedMachineSessions is machineFilteredSessions minus global pins
                // (partitionGlobalPinnedSessions), so it already does upstream's
                // `!session.globalPinned`. Excluding inProgressIds rather than
                // re-testing isPinnedInProgressSession keeps one source of truth:
                // those ids come from the buckets, which apply the same predicate
                // with the stale-job clock.
                unpinnedMachineSessions.filter((session) => {
                    if (blockedSectionIds.has(session.id)) return false
                    if (inProgressIds.has(session.id)) return false
                    return true
                }),
                // Search keeps its own contract: relevance first, then the stable
                    // Search keeps its own contract: relevance first, then the stable
                    // last-message order for ties, whatever the list view says.
                    hasTextQuery ? undefined : listView
            )
            if (searchScoreIndex && hasTextQuery) {
                return rankSessionGroupsBySearchRelevance(grouped, searchScoreIndex)
            }
            return grouped
        },
        [runningSessions, unpinnedMachineSessions, blockedSectionIds, searchScoreIndex, hasTextQuery, listView]
    )
    // Destructive group actions must scope to the FULL project group, not the
    // rendered subset: `groups` above drops global-pinned/in-progress rows and
    // filters by search/time/unread, so a hidden running session could keep a
    // visible archived row's "Delete Group" misleadingly enabled (#881).
    const actionGroupsByKey = useMemo(
        () => new Map(
            groupSessionsByDirectory(props.sessions).map((group) => [group.key, group.sessions] as const)
        ),
        [props.sessions]
    )
    // Directory groups whose rows all floated to the pinned sections still
    // render an action-only header so copy-path / new-session-in-directory
    // stay available (no rows to group, but the project itself is live).

    // Based on the same machineFilteredSessions set as `groups` so the machine
    // filter stays consistent.

    const allDirectoryGroups = useMemo(
        () => groupSessionsByDirectory(
            machineFilteredSessions.filter((session) => !session.globalPinned),
            listView
        ),
        [machineFilteredSessions, listView]
    )
    const actionOnlyGroups = useMemo(() => {
        // Under the blocked lens the operator asked for blocked rows and
        // nothing else; every directory would otherwise contribute a bare
        // action-only header, which is exactly the noise the lens removes.
        if (showBlockedOnly) {
            return []
        }
        // Otherwise also needed when the Blocked section (not the in-progress
        // pin) is what emptied a directory, or the project's copy-path /
        // new-session actions would vanish with its last row.
        if (pinInProgressMode === 'off' && blockedSectionIds.size === 0) {
            return []
        }
        const visibleKeys = new Set(groups.map((group) => group.key))
        return allDirectoryGroups.filter((group) => !visibleKeys.has(group.key))
    }, [groups, allDirectoryGroups, pinInProgressMode, effectivePinInProgressMode, blockedSectionIds, showBlockedOnly])
    // Save explicit folds only, never temporary search expansion or inferred liveness.
    const identity = api?.getReadStateScope?.()
    const foldKey = identity ? `hapi.closed-projects.v1:${identity}` : null
    const [foldRevision, setFoldRevision] = useState(0)
    const savedFolds = useMemo(() => readClosedProjects(foldKey), [foldKey, foldRevision])
    const [collapseOverrides, setCollapseOverrides] = useState<Map<string, boolean>>(
        () => new Map()
    )
    const [filterCollapseOverrides, setFilterCollapseOverrides] = useState<Map<string, boolean>>(
        () => new Map()
    )
    const [runningSectionCollapsed, setRunningSectionCollapsed] = useState(false)
    const [activeSectionCollapsed, setActiveSectionCollapsed] = useState(false)
    const [pinnedSectionCollapsed, setPinnedSectionCollapsed] = useState(false)
    const autoExpandedSelectedSessionKeyRef = useRef<string | null>(null)
    const previousSelection = useRef(selectedSessionId)
    // Ledger A12 REVERSED (see C3, which flagged it as needing an adjudication
    // or a revert). A12 collapsed upstream's two maps into one on the grounds
    // that "fork test pins the single-state behaviour". It does not: the
    // fork-only test 'keeps a directory group open while searching, and
    // restores its collapse after' REQUIRES the split — it collapses a group,
    // then searches, and expects the group open, which only holds if the
    // filtered view starts from an empty override map. With one map a collapse
    // made before searching survives into the filtered view and hides the very
    // matches the search was for, and the reset effect below then wiped the
    // operator's deliberate folds on filter exit instead of the temporary ones.
    const groupOverrides = ephemeralFilter ? filterCollapseOverrides : collapseOverrides
    const isGroupCollapsed = (group: SessionGroup): boolean => {
        const override = groupOverrides.get(group.key)
        if (override !== undefined) return override
        // Keep matching groups open by default while filtering. Explicit
        // header clicks use a temporary override for the active filter, which is
        // why this sits AFTER the override check rather than before it.
        if (ephemeralFilter) return false
        if (savedFolds.has(group.key)) return true
        // Archived-only would otherwise collapse every group (none has an
        // active session), hiding exactly what was asked for.
        if (listView.status === 'archived') return false
        // Unread-only would otherwise fold unread rows into quiet collapsed groups.
        if (listView.unreadOnly) return false
        const hasSelectedSession = selectedSessionId
            ? group.sessions.some(session => session.id === selectedSessionId)
            : false
        // Project pins should stay findable after reload (upstream #1115).
        return !group.hasActiveSession && !group.hasPinnedSession && !hasSelectedSession
    }

    const toggleGroup = (groupKey: string, isCollapsed: boolean) => {
        if (foldKey && !ephemeralFilter) {
            const closed = readClosedProjects(foldKey)
            if (isCollapsed) closed.delete(groupKey)
            else closed.add(groupKey)
            try {
                localStorage.setItem(foldKey, JSON.stringify([...closed]))
                setFoldRevision(n => n + 1)
            } catch { /* in-memory override still works */ }
        }
        const setOverrides = ephemeralFilter ? setFilterCollapseOverrides : setCollapseOverrides
        setOverrides(prev => {
            const next = new Map(prev)
            next.set(groupKey, !isCollapsed)
            return next
        })
    }

    useEffect(() => {
        if (ephemeralFilter) return
        setFilterCollapseOverrides(prev => prev.size === 0 ? prev : new Map())
    }, [ephemeralFilter])

    // Per-group reveal cap for paginated session previews. Absent = the configured
    // preview limit; expand/collapse controls move the cap by one preview-sized batch.
    const [sessionVisibleCounts, setSessionVisibleCounts] = useState<Map<string, number>>(
        () => new Map()
    )

    const getGroupVisibleCount = (group: SessionGroup): number => {
        return sessionVisibleCounts.get(group.key) ?? sessionPreviewLimit
    }

    const showMoreSessions = (group: SessionGroup) => {
        setSessionVisibleCounts(prev => {
            const next = new Map(prev)
            const currentLimit = Math.min(
                prev.get(group.key) ?? sessionPreviewLimit,
                group.sessions.length
            )
            const currentVisibleCount = getVisibleSessionPreview(group.sessions, {
                selectedSessionId,
                limit: currentLimit,
                isUnread: previewIsUnread
            }).length
            next.set(group.key, getNextSessionVisibleCount(
                Math.max(currentLimit, currentVisibleCount),
                sessionPreviewLimit,
                group.sessions.length
            ))
            return next
        })
    }

    const showFewerSessions = (group: SessionGroup) => {
        setSessionVisibleCounts(prev => {
            const next = new Map(prev)
            const current = Math.min(
                prev.get(group.key) ?? sessionPreviewLimit,
                group.sessions.length
            )
            const previous = getPreviousSessionVisibleCount(current, sessionPreviewLimit)
            if (previous <= sessionPreviewLimit) {
                next.delete(group.key)
            } else {
                next.set(group.key, previous)
            }
            return next
        })
    }

    const getVisibleGroupSessions = (group: SessionGroup): SessionSummary[] => {
        return getVisibleSessionPreview(
            group.sessions,
            {
                selectedSessionId,
                limit: getGroupVisibleCount(group),
                isUnread: previewIsUnread
            }
        )
    }

    const renderPinnedSection = ({
        sectionKey,
        titleKey,
        collapsed,
        onToggle,
        pulse,
        count,
        bucketKeys,
    }: {
        sectionKey: string
        titleKey: string
        collapsed: boolean
        onToggle: () => void
        pulse: boolean
        count: number
        bucketKeys: RunningBucketKey[]
    }) => {
        if (count === 0) {
            return null
        }
        return (
            <div key={sectionKey}>
                <div
                    className="group/running flex min-w-0 w-full select-none cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-2 pr-2 transition-colors hover:bg-[var(--app-secondary-bg)]"
                    role="button"
                    tabIndex={0}
                    aria-expanded={!collapsed || isFiltering}
                    onClick={onToggle}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            onToggle()
                        }
                    }}
                    title={t(titleKey)}
                >
                    <ChevronIcon className="h-3.5 w-3.5 text-[var(--app-hint)] shrink-0" collapsed={collapsed && !isFiltering} />
                    <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                        <LowRatePulseDot
                            pulse={pulse}
                            className="h-1.5 w-1.5 rounded-full bg-[var(--app-badge-success-text)]"
                        />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {t(titleKey)}
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]">
                        ({count})
                    </span>
                </div>
                <CollapsiblePanel open={!collapsed || isFiltering}>
                    <div className="flex flex-col gap-0.5 ml-3 pl-1 py-1">
                        {bucketKeys.map((bucketKey) => {
                            const bucket = RUNNING_BUCKETS.find((b) => b.key === bucketKey)
                            const sessions = runningSessions[bucketKey]
                            if (!bucket || sessions.length === 0) {
                                return null
                            }
                            return (
                                <div key={bucketKey}>
                                    <div className={`flex items-center gap-1 px-1 pt-1 pb-0.5 text-[11px] font-medium ${bucket.colorClass}`}>
                                        <LowRatePulseDot
                                            pulse={bucket.pulse}
                                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-current"
                                        />
                                        {t(bucket.labelKey)} ({sessions.length})
                                    </div>
                                    {sessions.map((s) => (
                                        <SessionItem
                                            onRequestDelete={setDeleteTarget}
                                            key={s.id}
                                            session={s}
                                            onSelect={props.onSelect}
                                            showPath={false}
                                            api={api}
                                            features={features}
                                            prNowMs={prNowMs}
                                            titleSuggestionAvailable={titleSuggestionAvailable}
                                            selected={s.id === selectedSessionId}
                                            showDetailedStatus={showDetailedStatus}
                                            inRunningSection
                                            projectLabel={getSessionProjectLabel(getSessionProjectPath(s.metadata) ?? 'Other')}
                                            machineLabel={showMachineFilterBar && activeMachineFilter === null
                                                ? resolveMachineLabel(s.metadata?.machineId ?? null)
                                                : undefined}
                                            contentSnippet={contentSnippetBySessionId.get(s.id)}
                                            targetMessageId={contentTargetMessageIdBySessionId.get(s.id)}
                                            targetMessageQuery={contentSearchActive ? normalizedQuery : undefined}
                                            lastSeenVersion={lastSeenVersion}
                                            getBoardMatchForIssue={props.getBoardMatchForIssue}
                                            onOpenBoardItem={props.onOpenBoardItem}
                                            showStoppedTime={stoppedTimeShown}
                                        />
                                    ))}
                                </div>
                            )
                        })}
                    </div>
                </CollapsiblePanel>
            </div>
        )
    }

    const renderActionOnlyGroupHeader = (group: SessionGroup) => {
        // With multiple machines in the unfiltered view, disambiguate
        // same-named directories by suffixing the machine label.
        const groupTitle = shouldLabelGroupMachine(group.machineId, activeMachineFilter, showMachineFilterBar)
            ? `${group.displayName} · ${resolveMachineLabel(group.machineId)}`
            : group.displayName
        return (
            <div key={group.key} data-session-scroll-anchor>
                <ProjectGroupHeader
                    group={group}
                    actionSessions={actionGroupsByKey.get(group.key) ?? []}
                    groupTitle={groupTitle}
                    isCollapsed={false}
                    onToggle={() => {}}
                    collapsible={false}
                    onNewSessionInDirectory={onNewSessionInDirectory}
                    api={api}
                />
            </div>
        )
    }

    const renderGroupSessionItem = (s: SessionSummary) => (
        <SessionItem
            onRequestDelete={setDeleteTarget}
            session={s}
            onSelect={props.onSelect}
            showPath={false}
            api={api}
            features={features}
            prNowMs={prNowMs}
            titleSuggestionAvailable={titleSuggestionAvailable}
            selected={s.id === selectedSessionId}
            showDetailedStatus={showDetailedStatus}
            contentSnippet={contentSnippetBySessionId.get(s.id)}
            contentSearchTruncated={contentSearchTruncatedBySessionId.has(s.id)}
            targetMessageId={contentTargetMessageIdBySessionId.get(s.id)}
            targetMessageQuery={contentSearchActive ? normalizedQuery : undefined}
            lastSeenVersion={lastSeenVersion}
            getBoardMatchForIssue={props.getBoardMatchForIssue}
            onOpenBoardItem={props.onOpenBoardItem}
            showStoppedTime={stoppedTimeShown}
        />
    )

    const renderDirectoryGroup = (group: SessionGroup) => {
        const isCollapsed = isGroupCollapsed(group)
        const visibleGroupSessions = getVisibleGroupSessions(group)
        const hiddenSessionCount = group.sessions.length - visibleGroupSessions.length
        const currentLimit = Math.min(
            getGroupVisibleCount(group),
            group.sessions.length
        )
        const previousLimit = getPreviousSessionVisibleCount(currentLimit, sessionPreviewLimit)
        const previousGroupSessions = getVisibleSessionPreview(group.sessions, {
            selectedSessionId,
            limit: previousLimit,
            isUnread: previewIsUnread
        })
        const collapseCount = visibleGroupSessions.length - previousGroupSessions.length
        const canShowFewerSessions = previousLimit < currentLimit && collapseCount > 0
        const expandCount = Math.min(sessionPreviewLimit, hiddenSessionCount)
        // With multiple machines in the unfiltered view, disambiguate
        // same-named directories by suffixing the machine label.
        const groupTitle = shouldLabelGroupMachine(group.machineId, activeMachineFilter, showMachineFilterBar)
            ? `${group.displayName} · ${resolveMachineLabel(group.machineId)}`
            : group.displayName
        return (
            <div key={group.key} data-session-scroll-anchor>
                <ProjectGroupHeader
                    group={group}
                    actionSessions={actionGroupsByKey.get(group.key) ?? []}
                    groupTitle={groupTitle}
                    isCollapsed={isCollapsed}
                    onToggle={() => toggleGroup(group.key, isCollapsed)}
                    onNewSessionInDirectory={onNewSessionInDirectory}
                    api={api}
                />


                {/* Sessions. Spacing lives inside the panels so folded rows take no room. */}
                <div className="flex flex-col ml-3 pl-1" data-open={!isCollapsed || undefined}>
                    <CollapsiblePanel open={!isCollapsed}>
                        <div className="h-1" />
                    </CollapsiblePanel>
                    {visibleGroupSessions.map((s, index) => (
                        <CollapsiblePanel key={s.id} open={!isCollapsed}>
                            {shouldShowPinnedDivider(visibleGroupSessions, index) ? (
                                <CollapsiblePanel open={!isCollapsed}>
                                    <div
                                        data-testid="session-pin-divider"
                                        className="ml-2.5 mr-2 mb-1.5 mt-1 border-t border-[var(--app-border)]"
                                        aria-hidden="true"
                                    />
                                </CollapsiblePanel>
                            ) : null}
                            <div className="pb-0.5">
                                {renderGroupSessionItem(s)}
                            </div>
                        </CollapsiblePanel>
                    ))}
                    {group.sessions.length > sessionPreviewLimit && (hiddenSessionCount > 0 || canShowFewerSessions) ? (
                        <CollapsiblePanel open={!isCollapsed}>
                            <div className="ml-2.5 mr-2 mt-1 mb-1.5 flex gap-1.5">
                                {canShowFewerSessions ? (
                                    <button
                                        type="button"
                                        onClick={() => showFewerSessions(group)}
                                        className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md border border-dashed border-[var(--app-border)] px-2 py-1 text-center text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                                    >
                                        <SessionPreviewArrowIcon direction="up" className="h-3 w-3 shrink-0" />
                                        {t('sessions.group.collapse', { n: collapseCount })}
                                    </button>
                                ) : null}
                                {hiddenSessionCount > 0 ? (
                                    <button
                                        type="button"
                                        onClick={() => showMoreSessions(group)}
                                        className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md border border-dashed border-[var(--app-border)] px-2 py-1 text-center text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                                    >
                                        <SessionPreviewArrowIcon direction="down" className="h-3 w-3 shrink-0" />
                                        {t('sessions.group.expand', { n: expandCount })}
                                    </button>
                                ) : null}
                            </div>
                        </CollapsiblePanel>
                    ) : null}
                    <CollapsiblePanel open={!isCollapsed}>
                        <div className="h-0.5" />
                    </CollapsiblePanel>
                </div>
            </div>
        )
    }

    // Auto-expand group containing the selected session only when
    // the selected-session/group pair changes. Without this guard, every live
    // session-list refresh (for example tool-call updates from a running selected
    // session) reopens a path the user just collapsed.
    useEffect(() => {
        if (!selectedSessionId) {
            autoExpandedSelectedSessionKeyRef.current = null
            previousSelection.current = selectedSessionId
            return
        }

        // Pinned "in progress" sessions are not rendered inside directory
        // groups, so only auto-expand when the selected session actually lives
        // in a visible group. Using `allGroups` here would expand the group
        // below whenever a running session is opened.
        const group = groups.find(g =>
            g.sessions.some(s => s.id === selectedSessionId)
        )
        if (!group) {
            // Selecting a row in a floating bucket is real navigation now,
            // not a second navigation when the job expires and the row moves.
            if (machineFilteredSessions.some(s => s.id === selectedSessionId)) previousSelection.current = selectedSessionId
            // The selected session is not rendered inside any directory group
            // (e.g. it moved to the pinned "in progress" section). Drop the
            // guard so it auto-expands again when it transitions back into a
            // group later.
            //
            // NOT while filtering: a search that simply does not match the
            // selected session removes it from `groups` the same way, and
            // dropping the guard there made clearing the search re-expand a
            // group the operator had collapsed by hand.
            if (!isFiltering) {
                autoExpandedSelectedSessionKeyRef.current = null
            }
            return
        }

        const autoExpandKey = `${selectedSessionId}::${group.key}`
        if (autoExpandedSelectedSessionKeyRef.current === autoExpandKey) return
        autoExpandedSelectedSessionKeyRef.current = autoExpandKey

        const movedWithoutNavigation = previousSelection.current === selectedSessionId
        previousSelection.current = selectedSessionId
        if (movedWithoutNavigation && (groupOverrides.get(group.key) === true || (!ephemeralFilter && savedFolds.has(group.key)))) return
        const setOverrides = ephemeralFilter ? setFilterCollapseOverrides : setCollapseOverrides
        setOverrides(prev => expandSelectedSessionCollapseOverrides(prev, group))
    }, [selectedSessionId, groups, machineFilteredSessions, isFiltering, ephemeralFilter, savedFolds, groupOverrides])

    // Same idea for the pinned sections, which collapse by hand and so can hide
    // the selected row with nothing left to reveal. Guarded on the
    // selection/section pair for the same reason as the group effect: a section
    // the operator just closed must stay closed on live refreshes.
    const autoExpandedSelectedSectionRef = useRef<string | null>(null)
    useEffect(() => {
        const section = resolveSelectedSessionPinnedSection(selectedSessionId, {
            globalPinned: pinnedSessions,
            running: runningSessions,
        })
        if (!section) {
            autoExpandedSelectedSectionRef.current = null
            return
        }
        const autoExpandKey = `${selectedSessionId}::${section}`
        if (autoExpandedSelectedSectionRef.current === autoExpandKey) return
        autoExpandedSelectedSectionRef.current = autoExpandKey

        if (section === 'pinned') setPinnedSectionCollapsed(false)
        else if (section === 'running') setRunningSectionCollapsed(false)
        else setActiveSectionCollapsed(false)
    }, [selectedSessionId, pinnedSessions, runningSessions])
    // Keep a keyboard-unpinned row reachable when it moves into a collapsed or
    // truncated destination section, or fall back to a visible row if removed.
    useLayoutEffect(() => {
        const target = quickUnpinFocusRef.current
        if (!target) return

        const activeEl = document.activeElement
        const activeRowId = activeEl instanceof Element
            ? activeEl.closest('[data-session-row-id]')?.getAttribute('data-session-row-id')
            : null
        if (activeEl && activeEl !== document.body && activeRowId !== target.sessionId) {
            quickUnpinFocusRef.current = null
            return
        }

        if (pinnedSessions.some((session) => session.id === target.sessionId)) {
            if (!target.pending) quickUnpinFocusRef.current = null
            return
        }

        const inRunning = [...runningSessions.jobs, ...runningSessions.working, ...runningSessions.pending]
            .some((session) => session.id === target.sessionId)
        if (inRunning) {
            if (runningSectionCollapsed && !isFiltering) {
                setRunningSectionCollapsed(false)
                return
            }
            if (!target.pending) quickUnpinFocusRef.current = null
            return
        }

        const targetGroup = groups.find((group) =>
            group.sessions.some((session) => session.id === target.sessionId)
        )
        if (targetGroup) {
            const collapsed = isGroupCollapsed(targetGroup)
            let expanding = false
            if (collapsed) {
                expanding = true
                const setOverrides = ephemeralFilter ? setFilterCollapseOverrides : setCollapseOverrides
                setOverrides((prev) => expandSelectedSessionCollapseOverrides(prev, targetGroup))
            }

            const targetIndex = targetGroup.sessions.findIndex((session) => session.id === target.sessionId)
            if (targetIndex >= 0 && !getVisibleGroupSessions(targetGroup).some((session) => session.id === target.sessionId)) {
                expanding = true
                let neededLimit = targetIndex + 1
                for (let i = targetIndex + 1; i < targetGroup.sessions.length; i += 1) {
                    const s = targetGroup.sessions[i]!
                    if (s.id === selectedSessionId || (s.active && s.pendingRequestsCount > 0) || previewIsUnread?.(s)) {
                        neededLimit += 1
                    }
                }
                setSessionVisibleCounts((prev) => {
                    if (neededLimit <= (prev.get(targetGroup.key) ?? sessionPreviewLimit)) return prev
                    const next = new Map(prev)
                    next.set(targetGroup.key, Math.min(neededLimit, targetGroup.sessions.length))
                    return next
                })
            }
            if (!expanding && !target.pending) {
                quickUnpinFocusRef.current = null
            }
            return
        }

        if (!activeEl || activeEl === document.body) {
            const container = scrollContainerRef.current
            const findVisible = (selector: string) =>
                Array.from(container?.querySelectorAll<HTMLElement>(selector) ?? [])
                    .find((el) => !el.closest('.collapsible-panel:not([data-open])'))
            // Prefer a session row over a project-group header when both
            // carry data-session-scroll-anchor — the row's outer element is
            // a <div role="button"> (not a native <button>; see the ARIA
            // comment where this row renders), so `session-list-item` is
            // the distinguishing marker rather than the tag name. Either
            // match is a non-focusable wrapper div (the scroll anchor and
            // the actual interactive element are different nodes here,
            // unlike upstream's single native <button>), so drill down to
            // the focusable role="button" descendant before focusing it.
            const candidate = findVisible('.session-list-item[data-session-scroll-anchor]')
                ?? findVisible('[data-session-scroll-anchor]')
                ?? findVisible('[role="button"], button')
            const fallback = candidate && !candidate.matches('[role="button"], button')
                ? (candidate.querySelector<HTMLElement>('[role="button"], button') ?? candidate)
                : candidate
            fallback?.focus({ preventScroll: true })
        }
        quickUnpinFocusRef.current = null
    }, [
        pinnedSessions, runningSessions, groups, runningSectionCollapsed,
        collapseOverrides, filterCollapseOverrides, sessionVisibleCounts,
        isFiltering, ephemeralFilter, selectedSessionId, keepUnreadSessionsVisible,
        isSessionUnread, sessionPreviewLimit, previewIsUnread,
    ])

    // Clean up stale collapse overrides
    useEffect(() => {
        setCollapseOverrides(prev => {
            if (prev.size === 0) return prev
            const next = new Map(prev)
            const knownKeys = new Set<string>()
            for (const g of allGroups) {
                knownKeys.add(g.key)
                knownKeys.add(`sessions::${g.key}`)
            }
            let changed = false
            for (const key of next.keys()) {
                if (!knownKeys.has(key)) {
                    next.delete(key)
                    changed = true
                }
            }
            return changed ? next : prev
        })
    }, [allGroups])

    // Clean up reveal caps for groups that no longer exist.
    useEffect(() => {
        setSessionVisibleCounts(prev => {
            if (prev.size === 0) return prev
            const knownKeys = new Set(allGroups.map(g => g.key))
            const next = new Map(prev)
            let changed = false
            for (const key of next.keys()) {
                if (!knownKeys.has(key)) {
                    next.delete(key)
                    changed = true
                }
            }
            return changed ? next : prev
        })
    }, [allGroups])

    // The search control unmounts when the list empties; reset the expansion so
    // it cannot suppress header actions (or re-expand on its own when sessions
    // return) while no search control is rendered.
    const showSearch = props.sessions.length > 0
    useEffect(() => {
        if (!showSearch) setSearchExpanded(false)
    }, [showSearch])

    const showHeaderRow = showSearch || renderHeader || Boolean(props.headerActions) || Boolean(props.toolbarExtras?.length)
    const sessionListRef = useRef<HTMLDivElement>(null)

    useEffect(() => () => {
        actionsObserverRef.current?.disconnect()
        searchMutationObserverRef.current?.disconnect()
    }, [])

    useLayoutEffect(() => {
        const hasQuery = searchQuery.length > 0
        if (prevSearchExpandedRef.current !== searchExpanded || prevHasQueryRef.current !== hasQuery) {
            prevSearchExpandedRef.current = searchExpanded
            prevHasQueryRef.current = hasQuery
            searchChromeDirtyRef.current = true
            const searchNode = headerRowRef.current?.querySelector<HTMLElement>('[data-testid="session-list-search"]') ?? null
            syncSearchChromeObservers(searchNode)
        }
        const search = headerRowRef.current?.querySelector<HTMLElement>('[data-testid="session-list-search"]')
        if (searchChromeDirtyRef.current || typeof ResizeObserver === 'undefined') {
            searchChromeDirtyRef.current = false
            const hasRO = typeof ResizeObserver !== 'undefined'
            const nextChrome = search && search.dataset.expanded !== 'true'
                ? measureSearchChrome(search, hasRO ? (el, width) => {
                    searchElementSizesRef.current.set(el, { width, height: 0 })
                } : undefined)
                : 0
            if (hasRO && search && search.dataset.expanded !== 'true') {
                const searchWidth = search.offsetWidth || search.clientWidth || (Number.parseFloat(search.style.minWidth) || nextChrome)
                searchElementSizesRef.current.set(search, { width: searchWidth, height: 0 })
            }
            setSearchChromePx((previous) => previous === nextChrome ? previous : nextChrome)
        }
        const root = toolbarMeasureRef.current
        if (!root) return
        // Measure clones mirror live controls; strip test ids so Testing Library
        // does not see duplicates under aria-hidden (#2039).
        for (const el of root.querySelectorAll('[data-testid]')) {
            el.removeAttribute('data-testid')
        }
        const next: Record<string, number> = {}
        for (const node of root.querySelectorAll<HTMLElement>('[data-measure-id]')) {
            const id = node.dataset.measureId
            if (!id || id === '__more') continue
            const width = node.offsetWidth
            if (width > 0) next[id] = width
        }
        setToolbarSlotWidths((previous) => {
            const previousKeys = Object.keys(previous)
            const nextKeys = Object.keys(next)
            if (previousKeys.length === nextKeys.length && nextKeys.every((key) => previous[key] === next[key])) {
                return previous
            }
            return next
        })
        const moreNode = root.querySelector<HTMLElement>('[data-measure-id="__more"]')
        const parsedGap = Number.parseFloat(getComputedStyle(root).columnGap)
        const morePx = moreNode && moreNode.offsetWidth > 0 ? moreNode.offsetWidth : TOOLBAR_MORE_PX
        const gapPx = Number.isFinite(parsedGap) && parsedGap > 0 ? parsedGap : TOOLBAR_GAP_PX
        setToolbarChrome((previous) => (
            previous.morePx === morePx && previous.gapPx === gapPx
                ? previous
                : { morePx, gapPx }
        ))
        // Reserve padding + gap + More so search cannot eat the trailing controls (#2040).
        const row = headerRowRef.current
        const rowBox = row && row.clientWidth > 0 ? row.clientWidth : toolbarRowBoxPx
        const rowStyle = row ? getComputedStyle(row) : null
        const rowPad = rowStyle
            ? (Number.parseFloat(rowStyle.paddingLeft) || 0) + (Number.parseFloat(rowStyle.paddingRight) || 0)
            : 0
        const trailing = gapPx
            + morePx
        const nextSearchMax = rowBox > 0 ? Math.max(0, rowBox - rowPad - trailing) : 0
        setSearchMaxPx((previous) => previous === nextSearchMax ? previous : nextSearchMax)
    })

    // Pull-to-refresh on the scrollable list. Touch-only gesture mirroring the
    // pull-to-load-older pattern in HappyThread; desktop has no overscroll
    // bounce to make a wheel pull feel right, so it stays on live updates.
    const scrollContainerRef = useRef<HTMLDivElement>(null)
    useTransientScrollbar(scrollContainerRef, 'left')
    useScrollSelectedSessionIntoView(scrollContainerRef, selectedSessionId)
    const [pullState, setPullState] = useState<PullToRefreshState>('idle')
    const pullStateRef = useRef<PullToRefreshState>('idle')
    const [isRefreshing, setIsRefreshing] = useState(false)
    const isRefreshingRef = useRef(false)
    const onRefreshRef = useRef(props.onRefresh)
    const scratchlistFilterEnabledRef = useRef(showScratchlistOnly)
    const refetchScratchlistSessionIdsRef = useRef(refetchScratchlistSessionIds)
    useEffect(() => {
        onRefreshRef.current = props.onRefresh
        scratchlistFilterEnabledRef.current = showScratchlistOnly
        refetchScratchlistSessionIdsRef.current = refetchScratchlistSessionIds
    }, [props.onRefresh, refetchScratchlistSessionIds, showScratchlistOnly])

    // Visual-only tick on the session-list scroll rail showing where the open
    // session sits in the whole list. The mark is not a button — you drag the
    // native scrollbar to it. Hidden when the row is filtered out or collapsed
    // away so it never points somewhere wrong.
    const [openSessionTickRatio, setOpenSessionTickRatio] = useState<number | null>(null)
    useEffect(() => {
        const container = scrollContainerRef.current
        if (!container || !selectedSessionId) {
            setOpenSessionTickRatio(null)
            return
        }

        let frame = 0
        let throttle: ReturnType<typeof setTimeout> | undefined
        let measuredAt = 0

        const measureTick = () => {
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(() => {
                measuredAt = Date.now()
                // `aria-current="page"` marks the open row; measure the whole
                // list item it belongs to, not just whichever node carries it.
                const marked = container.querySelector<HTMLElement>('[aria-current="page"]')
                const row = marked?.closest<HTMLElement>('.session-list-item') ?? marked
                const insideCollapsedPanel = row ? isSessionRowInsideCollapsedPanel(row) : false
                const tickRatio = row && !insideCollapsedPanel
                    ? computeOpenSessionTickRatio({
                        scrollHeight: container.scrollHeight,
                        clientHeight: container.clientHeight,
                        ...measureOpenSessionTickContentOffset(container, row),
                    })
                    : null
                const visible = shouldShowOpenSessionTick({
                    selectedSessionId,
                    rowFound: Boolean(row),
                    insideCollapsedPanel,
                    tickRatio,
                })
                setOpenSessionTickRatio(visible ? tickRatio : null)
            })
        }

        // Sidebar churn is chatty — rows reorder as sessions update, badges and
        // spinners mount — and each measurement reads layout. The mark only has
        // to look right, not be frame-exact, so coalesce bursts to ~10/s. The
        // first measurement and the transition handler still run promptly.
        const updateTick = () => {
            if (throttle !== undefined) return
            throttle = setTimeout(() => {
                throttle = undefined
                measureTick()
            }, Math.max(0, TICK_RECOMPUTE_THROTTLE_MS - (Date.now() - measuredAt)))
        }

        measureTick()

        // Sections animate `grid-template-rows` for 250ms (see `.collapsible-panel`),
        // so the scroll container's own box never changes while a group above the
        // open row collapses — only the scrolled content grows or shrinks. Observe
        // the content element as well, and recompute once the transition lands, so
        // the tick settles on the final layout instead of an intermediate frame.
        // Observing the container also covers viewport resizes: the sidebar is
        // flex-sized, so a window resize changes its box (or rewraps the content).
        const content = container.firstElementChild
        const resizeObserver = typeof ResizeObserver !== 'undefined'
            ? new ResizeObserver(updateTick)
            : null
        resizeObserver?.observe(container)
        if (content instanceof HTMLElement) {
            resizeObserver?.observe(content)
        }
        const mutationObserver = typeof MutationObserver !== 'undefined'
            ? new MutationObserver(updateTick)
            : null
        mutationObserver?.observe(container, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-open'],
        })
        const handleTransitionEnd = (event: TransitionEvent) => {
            if (event.propertyName === 'grid-template-rows') measureTick()
        }
        container.addEventListener('transitionend', handleTransitionEnd)
        return () => {
            cancelAnimationFrame(frame)
            clearTimeout(throttle)
            resizeObserver?.disconnect()
            mutationObserver?.disconnect()
            container.removeEventListener('transitionend', handleTransitionEnd)
        }
    }, [selectedSessionId])

    useEffect(() => {
        const container = scrollContainerRef.current
        if (!container) return

        let pullStartY: number | null = null

        const updatePullState = (state: PullToRefreshState) => {
            if (pullStateRef.current === state) {
                return
            }
            pullStateRef.current = state
            setPullState(state)
        }

        const triggerRefresh = () => {
            if (isRefreshingRef.current) {
                return
            }
            isRefreshingRef.current = true
            setIsRefreshing(true)
            const refreshes = [Promise.resolve(onRefreshRef.current())]
            if (scratchlistFilterEnabledRef.current) {
                refreshes.push(refetchScratchlistSessionIdsRef.current())
            }
            void Promise.all(refreshes).finally(() => {
                isRefreshingRef.current = false
                setIsRefreshing(false)
            })
        }

        const handleTouchStart = (event: TouchEvent) => {
            updatePullState('idle')
            pullStartY = container.scrollTop <= 0 && !isRefreshingRef.current
                ? event.touches[0]?.clientY ?? null
                : null
        }

        const handleTouchMove = (event: TouchEvent) => {
            if (pullStartY === null) {
                return
            }
            if (container.scrollTop > 0) {
                pullStartY = null
                updatePullState('idle')
                return
            }
            const currentY = event.touches[0]?.clientY
            if (currentY !== undefined) {
                updatePullState(getPullToRefreshState(currentY - pullStartY))
            }
        }

        const handleTouchEnd = () => {
            const shouldRefresh = pullStartY !== null
                && pullStateRef.current === 'ready'
                && container.scrollTop <= 0
            pullStartY = null
            updatePullState('idle')
            if (shouldRefresh) {
                triggerRefresh()
            }
        }

        const handleTouchCancel = () => {
            pullStartY = null
            updatePullState('idle')
        }

        container.addEventListener('touchstart', handleTouchStart, { passive: true })
        container.addEventListener('touchmove', handleTouchMove, { passive: true })
        container.addEventListener('touchend', handleTouchEnd, { passive: true })
        container.addEventListener('touchcancel', handleTouchCancel, { passive: true })
        return () => {
            container.removeEventListener('touchstart', handleTouchStart)
            container.removeEventListener('touchmove', handleTouchMove)
            container.removeEventListener('touchend', handleTouchEnd)
            container.removeEventListener('touchcancel', handleTouchCancel)
        }
    }, [])

    // #1717 off-viewport travel. Because the Blocked section keeps every
    // blocked row mounted at the top of the list, "make the row reachable"
    // only ever means expanding that section and dropping narrowing filters —
    // no directory-group expansion or preview-cap raising required.
    const jumpToNextBlocked = () => {
        if (blockedSessions.length === 0) return
        const renderedIds = new Set(machineFilteredSessions.map((session) => session.id))
        if (blockedSessions.some((session) => !renderedIds.has(session.id))) {
            // The pill counts blocked work the active filters hide. Travelling
            // without clearing them would skip rows the count promised.
            setSearchQuery('')
            setCustomStart('')
            setCustomEnd('')
            setMachineFilter(null)
            setListView(DEFAULT_SESSION_LIST_VIEW)
            setShowScratchlistOnly(false)
            setShowWorkingOnly(false)
            setShowBlockedOnly(false)
            // Active-only is a persisted preference rather than a transient
            // lens, but it narrows just the same, and the pill's contract is
            // "this row exists and I will take you to it".
            if (showActiveSessionsOnly) setShowActiveSessionsOnly(false)
        }
        // A globally pinned blocked row lives in the Pinned section, not the
        // Blocked one — expand both or the jump lands on a zero-height row
        // inside a collapsed panel and appears to do nothing.
        setBlockedSectionCollapsed(false)
        setPinnedSectionCollapsed(false)
        const cursor = blockedJumpCursorRef.current % blockedSessions.length
        blockedJumpCursorRef.current = cursor + 1
        setPendingBlockedScrollId(blockedSessions[cursor]!.id)
    }

    useEffect(() => {
        if (!pendingBlockedScrollId) return
        const container = scrollContainerRef.current
        const row = container?.querySelector<HTMLElement>(
            `[data-session-id="${CSS.escape(pendingBlockedScrollId)}"]`
        )
        if (!row) {
            // Usually "not mounted yet": clearing a filter or expanding the
            // section re-renders and this effect runs again with the row in
            // place. If the session stopped being blocked meanwhile, drop the
            // request so it cannot wedge later jumps.
            if (!blockedSessions.some((session) => session.id === pendingBlockedScrollId)) {
                setPendingBlockedScrollId(null)
            }
            return
        }
        row.scrollIntoView({ block: 'center', behavior: 'smooth' })
        setFlashBlockedSessionId(pendingBlockedScrollId)
        setPendingBlockedScrollId(null)
    }, [pendingBlockedScrollId, blockedSessions, blockedSectionSessions, blockedSectionCollapsed, machineFilteredSessions])

    useEffect(() => {
        if (!flashBlockedSessionId) return
        const timer = setTimeout(() => setFlashBlockedSessionId(null), 2000)
        return () => clearTimeout(timer)
    }, [flashBlockedSessionId])

    // Direction hint for the pill: which way the operator would have to scroll
    // to reach blocked rows that are not currently on screen.
    useEffect(() => {
        const container = scrollContainerRef.current
        if (!container || blockedCount === 0) {
            // Functional + bail-out. A fresh `{above:0,below:0}` here would be a
            // new identity every run, and this effect's deps churn on each
            // render (the `machineLabelsById = {}` prop default cascades
            // through the filter memos) — so an unconditional set becomes an
            // infinite render loop.
            setBlockedOffscreen((previous) => (
                previous.above === 0 && previous.below === 0
                    ? previous
                    : { above: 0, below: 0 }
            ))
            return
        }
        let frame = 0
        const measure = () => {
            frame = 0
            const bounds = container.getBoundingClientRect()
            const rows = container.querySelectorAll<HTMLElement>('[data-session-blocked]')
            let above = 0
            let below = 0
            rows.forEach((row) => {
                const rect = row.getBoundingClientRect()
                // A collapsed section keeps its rows in the DOM (the panel
                // animates `grid-template-rows: 0fr` rather than unmounting).
                // Read the panel's open state rather than the row's height:
                // the collapse is a 250ms transition, so a height check taken
                // on the frame the operator clicks still measures full-size
                // rows and would report them as visible.
                const panel = row.closest('.collapsible-panel')
                const inClosedPanel = panel !== null && !panel.hasAttribute('data-open')
                const onScreen = !inClosedPanel
                    && rect.height > 0
                    && rect.bottom > bounds.top
                    && rect.top < bounds.bottom
                if (onScreen) return
                if (rect.bottom <= bounds.top) above += 1
                else below += 1
            })
            // Rows an active filter excluded are not in the DOM at all. They
            // are not literally below the fold, but they are off-screen and
            // the pill's click reveals them — so they count toward "there is
            // more that way" rather than being dropped from the hint.
            const unmounted = Math.max(0, blockedCount - rows.length)
            const nextBelow = below + unmounted
            // Bail when nothing moved: this runs every scroll frame, and a
            // fresh object each time would re-render every row in the list.
            setBlockedOffscreen((previous) => (
                previous.above === above && previous.below === nextBelow
                    ? previous
                    : { above, below: nextBelow }
            ))
        }
        const schedule = () => {
            if (!frame) frame = requestAnimationFrame(measure)
        }
        schedule()
        container.addEventListener('scroll', schedule, { passive: true })
        window.addEventListener('resize', schedule)
        return () => {
            if (frame) cancelAnimationFrame(frame)
            container.removeEventListener('scroll', schedule)
            window.removeEventListener('resize', schedule)
        }
    }, [blockedCount, blockedSectionSessions, blockedSectionCollapsed, pinnedSectionCollapsed, machineFilteredSessions])

    const blockedDirection: BlockedJumpDirection = blockedOffscreen.above > 0 && blockedOffscreen.below > 0
        ? 'both'
        : blockedOffscreen.above > 0
            ? 'up'
            : blockedOffscreen.below > 0
                ? 'down'
                : 'none'

    return (
        <div ref={sessionListRef} className="flex min-h-0 w-full flex-1 flex-col">
            {deleteTarget && <SidebarDeleteDialog key={deleteTarget.id} session={deleteTarget} api={api} onClose={() => setDeleteTarget(null)} />}
            <div className="session-list-scrollbar-offset mx-auto w-full max-w-content shrink-0">
            {showHeaderRow ? (
                // One toolbar row always. Never wrap — secondary chrome sheds via
                // container query instead of burning a Quest line (tiann/hapi#2039).
                <div
                    ref={headerRowRef}
                    data-testid="session-list-header-row"
                    className="@container flex min-w-0 w-full flex-nowrap items-center gap-1 px-2 py-1"
                >
                    {showSearch ? (
                        <SessionListSearch
                            searchRef={setSearchNode}
                            value={searchQuery}
                            onChange={setSearchQuery}
                            customStart={customStart}
                            customEnd={customEnd}
                            sessionActivityDates={sessionActivityDates}
                            onDateRangeChange={(start, end) => {
                                setCustomStart(start)
                                setCustomEnd(end)
                            }}
                            expanded={searchExpanded}
                            onExpandedChange={setSearchExpanded}
                            api={api}
                            searchMode={searchMode}
                            onSearchModeChange={setSearchMode}
                            showDateFilter={false}
                            searchMatchMode={searchMatchMode}
                            onSearchMatchModeChange={setSearchMatchMode}
                            chromeMinPx={searchQuery.length > 0 ? searchChromePx : 0}
                            maxWidthPx={searchQuery.length > 0 ? searchMaxPx : 0}
                        />
                    ) : null}
                    {!(showSearch && searchExpanded) ? (
                        <div
                            ref={setHeaderActionsNode}
                            data-testid="session-list-header-actions"
                            // flex-1 min-w-0: leftover after search, not the icon
                            // cluster's intrinsic width (#2040).
                            className="relative flex min-w-0 flex-1 flex-nowrap items-center gap-1"
                        >
                            {(() => {
                                // Shed one control at a time, highest keep first.
                                // Do not ml-auto a lone ⋯ across empty space, and do
                                // not fold the whole row at a single width gate (#2039).
                                // Prefer the flex allocation. It tracks the row, not the
                                // icons already on it. If they all fit, More is empty.
                                const allocated = headerActionsRef.current?.clientWidth ?? 0
                                const gutter = allocated > 0
                                    ? allocated
                                    : headerRowWidth > 0
                                        ? headerRowWidth
                                        : 0
                                const budget = gutter > 0
                                    ? gutter
                                    : toolbarActionBudget(0, searchQuery.length > 0)
                                const slotWidth = (id: string, fallback: number) => {
                                    const measured = toolbarSlotWidths[id] ?? 0
                                    return measured > 0 ? measured : fallback
                                }
                                const definedSlots: Array<ToolbarShedSlot & { node: ReactNode }> = []
                                if (blockedCount > 0) {
                                    definedSlots.push({
                                        id: 'blocked',
                                        keep: 2,
                                        widthPx: slotWidth('blocked', 72),
                                        node: (
                                            <BlockedJumpPill
                                                count={blockedCount}
                                                direction={blockedDirection}
                                                alerting={blockedAlerting}
                                                onJump={jumpToNextBlocked}
                                            />
                                        )
                                    })
                                }
                                definedSlots.push({
                                    id: 'view',
                                    keep: 5,
                                    widthPx: slotWidth('view', TOOLBAR_ICON_PX),
                                    node: (
                                        <SessionListViewMenu
                                            view={listView}
                                            onChange={setListView}
                                            onReset={() => {
                                                setListView(DEFAULT_SESSION_LIST_VIEW)
                                                setShowScratchlistOnly(false)
                                                setShowWorkingOnly(false)
                                                setShowBlockedOnly(false)
                                                setShowActiveOnly(false)
                                                setShowWorkingOnly(false)
                                                setCustomStart('')
                                                setCustomEnd('')
                                                setMachineFilter(null)
                                            }}
                                            scratchlistOnly={showScratchlistOnly}
                                            onScratchlistChange={setShowScratchlistOnly}
                                            workingOnly={showWorkingOnly}
                                            onWorkingChange={setShowWorkingOnly}
                                            blockedOnly={showBlockedOnly}
                                            onBlockedChange={setShowBlockedOnly}
                                            activeOnly={showActiveOnly}
                                            onActiveChange={setShowActiveOnly}
                                            customStart={customStart}
                                            customEnd={customEnd}
                                            sessionActivityDates={sessionActivityDates}
                                            onDateRangeChange={(start, end) => {
                                                setCustomStart(start)
                                                setCustomEnd(end)
                                            }}
                                            datePickerCenterRef={sessionListRef}
                                            machines={showMachineFilterBar ? machineFilterItems : undefined}
                                            machineFilter={activeMachineFilter}
                                            onMachineChange={setMachineFilter}
                                            totalCount={allSessions.length}
                                        />
                                    )
                                })
                                if (renderHeader) {
                                    definedSlots.push({
                                        id: 'new',
                                        keep: 4,
                                        widthPx: slotWidth('new', TOOLBAR_ICON_PX),
                                        node: (
                                            <button
                                                type="button"
                                                onClick={props.onNewSession}
                                                className="session-list-new-button flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-link)] transition-colors"
                                                title={t('sessions.new')}
                                            >
                                                <PlusIcon className="h-5 w-5" />
                                            </button>
                                        )
                                    })
                                }
                                for (const extra of props.toolbarExtras ?? []) {
                                    definedSlots.push({
                                        id: extra.id,
                                        keep: extra.keep,
                                        widthPx: slotWidth(extra.id, extra.widthPx ?? TOOLBAR_ICON_PX),
                                        node: extra.node
                                    })
                                }
                                if (props.headerActions) {
                                    definedSlots.push({
                                        id: 'header-actions',
                                        keep: 6,
                                        widthPx: slotWidth('header-actions', TOOLBAR_ICON_PX),
                                        node: props.headerActions
                                    })
                                }
                                // Mark-all-read is pushed LAST, after header-actions.
                                // The merge had it second (the fork's position) while this
                                // tree already carried upstream's rename of the first slot
                                // from 'filter' to 'view' — half of one upstream change.
                                // Upstream's test in SessionList.unread-visibility.test.tsx
                                // pins the full order: view, new, header-actions, mark-all.
                                if (unreadSessionCount > 0) {
                                    definedSlots.push({
                                        id: 'mark-all',
                                        keep: 7,
                                        widthPx: slotWidth('mark-all', TOOLBAR_ICON_PX),
                                        node: (
                                            <button
                                                type="button"
                                                onClick={() => setMarkAllReadOpen(true)}
                                                title={t('sessions.markAllRead.button', { count: unreadSessionCount })}
                                                aria-label={t('sessions.markAllRead.button', { count: unreadSessionCount })}
                                                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                                            >
                                                <MarkAllReadIcon className="h-5 w-5" />
                                            </button>
                                        )
                                    })
                                }
                                const { visibleIds, overflowIds } = shedToolbarSlots(definedSlots, budget)
                                const byId = new Map(definedSlots.map((slot) => [slot.id, slot]))
                                const visible = visibleIds.map((id) => byId.get(id)).filter((slot) => slot != null)
                                const overflow = overflowIds.map((id) => byId.get(id)).filter((slot) => slot != null)
                                const blockedSlot = visible.find((slot) => slot.id === 'blocked')
                                const otherVisible = visible.filter((slot) => slot.id !== 'blocked')
                                return (
                                    <>
                                        <div
                                            ref={toolbarMeasureRef}
                                            data-testid="session-toolbar-measure"
                                            aria-hidden
                                            inert
                                            className="pointer-events-none absolute left-0 top-0 -z-10 flex h-0 w-max gap-1 overflow-hidden opacity-0"
                                        >
                                            {definedSlots.map((slot) => (
                                                <span key={slot.id} data-measure-id={slot.id} className="inline-flex shrink-0">
                                                    {stripTestIds(slot.node)}
                                                </span>
                                            ))}
                                            <span data-measure-id="__more" className="inline-flex h-9 w-9 shrink-0" />
                                        </div>
                                        {blockedSlot ? (
                                            <span data-testid={`session-toolbar-slot-${blockedSlot.id}`} className="contents">
                                                {blockedSlot.node}
                                            </span>
                                        ) : null}
                                        <KitchenStatusChip api={api} />
                                        {otherVisible.map((slot) => (
                                            <span key={slot.id} data-testid={`session-toolbar-slot-${slot.id}`} className="contents">
                                                {slot.node}
                                            </span>
                                        ))}
                                        {overflow.length > 0 ? (
                                            <SessionListHeaderOverflow>
                                                {overflow.map((slot) => (
                                                    <span key={slot.id} data-testid={`session-toolbar-slot-${slot.id}`} className="contents">
                                                        {slot.node}
                                                    </span>
                                                ))}
                                            </SessionListHeaderOverflow>
                                        ) : null}
                                    </>
                                )
                            })()}
                        </div>
                    ) : null}
                </div>
            ) : null}

            {showMachineFilterBar ? (
                <MachineFilterBar
                    machines={machineFilterItems}
                    totalCount={allSessions.length}
                    value={activeMachineFilter}
                    onChange={setMachineFilter}
                />
            ) : singleMachineItem ? (
                <MachineSummaryRow machine={singleMachineItem} />
            ) : null}
            </div>

            <div className="relative flex min-h-0 flex-1 flex-col">
            {isRefreshing || pullState !== 'idle' || props.isLoading ? (
                <div
                    role="status"
                    aria-live="polite"
                    className="pointer-events-none absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--app-border)] bg-[var(--app-bg)]/90 px-2.5 py-1 text-xs text-[var(--app-hint)] shadow-sm backdrop-blur"
                >
                    {isRefreshing || props.isLoading
                        ? <Spinner size="sm" label={null} className="text-current" />
                        : <PullRefreshIcon rotation={getPullRefreshIndicatorRotation(pullState)} />}
                    <span>
                        {isRefreshing
                            ? t('sessions.refresh.refreshing')
                            : props.isLoading
                                ? t('misc.loading')
                                : pullState === 'ready'
                                    ? t('sessions.refresh.release')
                                    : t('sessions.refresh.pull')}
                    </span>
                </div>
            ) : null}
            <div ref={scrollContainerRef} className="app-scroll-y session-list-scrollbar-left scrollbar-auto-hide min-h-0 flex-1">
            <QuickUnpinFocusContext.Provider value={quickUnpinFocusRef}>
            <SessionListScrollAnchor sessions={props.sessions} className="mx-auto flex w-full max-w-content flex-col gap-1 pl-1.5 pr-2 pb-2">
                {props.sessions.length === 0 && !props.isLoading ? (
                    <SessionsEmptyState
                        onNewSession={props.onNewSession}
                        onBrowse={props.onBrowse}
                    />
                ) : null}

                {props.sessions.length > 0 && isScratchlistStatusLoading && showScratchlistOnly ? (
                    <div role="status" className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.filter.loading')}
                    </div>
                ) : null}

                {props.sessions.length > 0 && scratchlistStatusError && showScratchlistOnly ? (
                    <div role="alert" className="flex flex-col items-center gap-2 px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.filter.error')}
                        <button
                            type="button"
                            onClick={() => { void refetchScratchlistSessionIds() }}
                            className="rounded-md px-2 py-1 text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                        >
                            {t('sessions.filter.retry')}
                        </button>
                    </div>
                ) : null}

                {props.sessions.length > 0 && contentSearchLoading ? (
                    <div className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.search.content.loading')}
                    </div>
                ) : null}

                {props.sessions.length > 0 && contentSearchError ? (
                    <div className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.search.content.error')}
                    </div>
                ) : null}

                {props.sessions.length > 0 && contentSearchHasIncompleteResults ? (
                    <div
                        role="status"
                        aria-live="polite"
                        className="mx-2 my-1 flex items-start gap-1.5 rounded-md border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2.5 py-2 text-xs text-[var(--app-hint)]"
                    >
                        <InfoIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            {contentSearchResponse?.results.length
                                ? t('sessions.search.content.incomplete')
                                : t('sessions.search.content.noResultsIncomplete')}
                        </span>
                    </div>
                ) : null}

                {/* `activeSessionTotal` is deliberately NOT in this gate. It counts
                    runningSessions.active + .idle, which are machine-filtered but
                    NOT lens-filtered, and which no section renders — they only
                    feed a count label. Including it meant that with a machine
                    selected and the unread lens on, a session the lens had hidden
                    still suppressed "No sessions match your filters", leaving the
                    list blank with no explanation. The other terms here
                    (runningSessionTotal, pinnedSessions, blockedSectionSessions)
                    all correspond to sections that really do render. */}
                {props.sessions.length > 0 && !contentSearchLoading && !contentSearchError && !contentSearchHasIncompleteResults && !isScratchlistStatusLoading && !scratchlistStatusError && (isFiltering || activeMachineFilter !== null || listView.status !== 'all' || listView.unreadOnly) && groups.length === 0 && runningSessionTotal === 0 && pinnedSessions.length === 0 && blockedSectionSessions.length === 0 ? (
                    <div className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {contentSearchActive
                            ? contentSearchReady
                                ? t('sessions.search.content.noResults')
                                : t('sessions.search.content.minQuery')
                            : t('sessions.search.noResults')}
                    </div>
                ) : null}

                {pinnedSessions.length > 0 ? (
                    <div key="pinned-section">
                        <div
                            className="group/pinned flex min-w-0 w-full select-none cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-2 pr-2 transition-colors hover:bg-[var(--app-secondary-bg)]"
                            role="button"
                            tabIndex={0}
                            aria-expanded={!pinnedSectionCollapsed || isFiltering}
                            onClick={() => setPinnedSectionCollapsed((value) => !value)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    setPinnedSectionCollapsed((value) => !value)
                                }
                            }}
                            title={t('sessions.pinnedSection')}
                        >
                            <ChevronIcon className="h-3.5 w-3.5 text-[var(--app-hint)] shrink-0" collapsed={pinnedSectionCollapsed && !isFiltering} />
                            <span className="min-w-0 flex-1 truncate text-sm font-medium">
                                {t('sessions.pinnedSection')}
                            </span>
                            <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]">
                                ({pinnedSessions.length})
                            </span>
                        </div>
                        <CollapsiblePanel open={!pinnedSectionCollapsed || isFiltering}>
                                <div className="flex flex-col gap-0.5 ml-3 pl-1 py-1">
                                    {pinnedSessions.map((s) => (
                                        <SessionItem
                                            key={s.id}
                                            session={s}
                                            onSelect={props.onSelect}
                                            onRequestDelete={setDeleteTarget}
                                            showPath={false}
                                            api={api}
                                            features={features}
                                            prNowMs={prNowMs}
                                            titleSuggestionAvailable={titleSuggestionAvailable}
                                            selected={s.id === selectedSessionId}
                                            showDetailedStatus={showDetailedStatus}
                                            inRunningSection
                                            projectLabel={getPathDisplayName(resolveSessionGroupDirectory(s.metadata ?? {}))}
                                            machineLabel={showMachineFilterBar && activeMachineFilter === null
                                                ? resolveMachineLabel(s.metadata?.machineId ?? null)
                                                : undefined}
                                            lastSeenVersion={lastSeenVersion}
                                            flashHighlight={s.id === flashBlockedSessionId}
                                            getBoardMatchForIssue={props.getBoardMatchForIssue}
                                            onOpenBoardItem={props.onOpenBoardItem}
                                        />
                                    ))}
                                </div>
                        </CollapsiblePanel>
                    </div>
                ) : null}

                {blockedSectionSessions.length > 0 ? (
                    <div key="blocked-section" data-testid="blocked-section">
                        <div
                            className="group/blocked flex min-w-0 w-full select-none cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-2 pr-2 transition-colors hover:bg-[var(--app-secondary-bg)]"
                            role="button"
                            tabIndex={0}
                            aria-expanded={!blockedSectionCollapsed || isFiltering}
                            onClick={() => setBlockedSectionCollapsed((value) => !value)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    setBlockedSectionCollapsed((value) => !value)
                                }
                            }}
                            title={t('sessions.blockedSection')}
                        >
                            <ChevronIcon className="h-3.5 w-3.5 text-[var(--app-hint)] shrink-0" collapsed={blockedSectionCollapsed && !isFiltering} />
                            <span className="inline-flex min-w-0 items-center gap-1 text-[var(--app-badge-warning-text)]">
                                <BlockedFlagIcon className="h-3.5 w-3.5 shrink-0" />
                                <span className="min-w-0 truncate text-sm font-medium">
                                    {t('sessions.blockedSection')}
                                </span>
                            </span>
                            <span className="min-w-0 flex-1" aria-hidden="true" />
                            <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]">
                                ({blockedSectionSessions.length})
                            </span>
                        </div>
                        <CollapsiblePanel open={!blockedSectionCollapsed || isFiltering}>
                                <div className="flex flex-col gap-0.5 ml-3 pl-1 py-1">
                                    {blockedSectionSessions.map((s) => (
                                        <SessionItem
                                            onRequestDelete={setDeleteTarget}
                                            key={s.id}
                                            session={s}
                                            onSelect={props.onSelect}
                                            showPath={false}
                                            api={api}
                                            features={features}
                                            prNowMs={prNowMs}
                                            titleSuggestionAvailable={titleSuggestionAvailable}
                                            selected={s.id === selectedSessionId}
                                            showDetailedStatus={showDetailedStatus}
                                            inRunningSection
                                            projectLabel={getSessionProjectLabel(getSessionProjectPath(s.metadata) ?? 'Other')}
                                            machineLabel={showMachineFilterBar && activeMachineFilter === null
                                                ? resolveMachineLabel(s.metadata?.machineId ?? null)
                                                : undefined}
                                            contentSnippet={contentSnippetBySessionId.get(s.id)}
                                            targetMessageId={contentTargetMessageIdBySessionId.get(s.id)}
                                            targetMessageQuery={contentSearchActive ? normalizedQuery : undefined}
                                            lastSeenVersion={lastSeenVersion}
                                            flashHighlight={s.id === flashBlockedSessionId}
                                            getBoardMatchForIssue={props.getBoardMatchForIssue}
                                            onOpenBoardItem={props.onOpenBoardItem}
                                            showStoppedTime={stoppedTimeShown}
                                        />
                                    ))}
                                </div>
                        </CollapsiblePanel>
                    </div>
                ) : null}

                {renderPinnedSection({
                    sectionKey: 'running-section',
                    titleKey: 'sessions.runningSection',
                    collapsed: runningSectionCollapsed,
                    onToggle: () => setRunningSectionCollapsed((value) => !value),
                    pulse: true,
                    count: runningSessionTotal,
                    bucketKeys: ['jobs', 'working', 'pending'],
                })}
                {renderPinnedSection({
                    sectionKey: 'active-section',
                    titleKey: 'sessions.activeSection',
                    collapsed: activeSectionCollapsed,
                    onToggle: () => setActiveSectionCollapsed((value) => !value),
                    pulse: false,
                    count: activeSessionTotal,
                    bucketKeys: ['active', 'idle'],
                })}
                {groups.map(renderDirectoryGroup)}
                {actionOnlyGroups.map(renderActionOnlyGroupHeader)}
            </SessionListScrollAnchor>
            </QuickUnpinFocusContext.Provider>
            </div>
            {openSessionTickRatio != null ? (
                <span
                    className="session-list-open-tick"
                    style={{ top: `${openSessionTickRatio * 100}%` }}
                    title={t('sessions.openTick.tooltip')}
                    aria-hidden="true"
                />
            ) : null}
            </div>
            <ConfirmDialog
                isOpen={markAllReadOpen}
                onClose={() => setMarkAllReadOpen(false)}
                title={t('sessions.markAllRead.title')}
                description={t('sessions.markAllRead.description', { count: unreadSessionCount })}
                confirmLabel={t('sessions.markAllRead.confirm')}
                confirmingLabel={t('sessions.markAllRead.confirming')}
                onConfirm={async () => {
                    markAllSessionsSeen(readableSessions)
                }}
                isPending={false}
                centerTitle
                destructive
            />
        </div>
    )
}
