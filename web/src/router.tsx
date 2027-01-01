import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { NativeAppPromoButton, NativeAppPromoSheet } from '@/components/NativeAppPromo'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import {
    Navigate,
    Outlet,
    createRootRoute,
    createRoute,
    createRouter,
    redirect,
    useLocation,
    useMatchRoute,
    useNavigate,
    useParams,
    useRouter,
    useSearch
} from '@tanstack/react-router'
import { getScrollRestorationKey } from '@/lib/scrollRestorationKey'
import {
    getSessionListSelectionNavigation,
    isSessionSidebarHidden,
    PRESERVE_SESSION_SIDEBAR_SCROLL,
    shouldShowSessionSidebar,
} from '@/lib/sessionNavigation'
import { normalizeMessageSearchTarget } from '@/lib/messageSearchTarget'
import { App } from '@/App'
import { SessionChat } from '@/components/SessionChat'
import { AgentSessionImportDialog } from '@/components/AgentSessionImportDialog'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { SessionsModeSwitch, type SessionsMode } from '@/components/SessionsModeSwitch'
import { BoardList } from '@/components/BoardList'
import { BoardItemDetail } from '@/components/BoardItemDetail'
import { resolveBoardItemDirectory } from '@/lib/resolveBoardItemDirectory'
import { buildBoardItemSpawnMessage } from '@/lib/boardItemSpawnMessage'
import { clearBoardSpawnBriefing, peekBoardSpawnBriefing, stashBoardSpawnBriefing } from '@/lib/boardSpawnBriefing'
import { deliverWithActivationRetry } from '@/lib/deliverWithActivationRetry'
import { isBoardItemDetailNavigation, isHistoryPopNavigation, shouldExitBoardsModeForNavigation } from '@/lib/sessionsBoardsModeSync'
import { consumeExplicitSessionNavigationIntent } from '@/lib/explicitSessionNavigationIntent'
import { isAbandoningSpawnFlow } from '@/lib/spawnFlowAbandonment'
import { parseIssueUrl } from '@hapi/protocol/schemas'
import { findBoardItemForIssue, findSessionLinkedToIssue, getLinkedGithubIssue, type BoardItemMatch } from '@/lib/externalRefs'
import { useLinkedIssueBoardItems } from '@/hooks/queries/useLinkedIssueBoardItems'
import { IssueBoardLinkContext, useIssueBoardLink } from '@/lib/issueBoardLinkContext'
import type { ExternalRef } from '@hapi/protocol/types'
import { type BoardItem, type CodexDuplicateSessionGroup, type CodexLocalSessionSummary, type ClaudeLocalSessionSummary, type AgentImportFlavor, type CursorImportableSessionSummary, type CursorImportRowOutcome, type Session } from '@/types/api'
import { prepareSidebarSessions, ReopenStatus, SessionList, shouldShowSessionInSidebar } from '@/components/SessionList'
import { SidebarShowButton } from '@/components/SidebarToggle'
import { NewSession } from '@/components/NewSession'
import { WorkspaceBrowser } from '@/components/WorkspaceBrowser'
import { LoadingState } from '@/components/LoadingState'
import { useAppContext } from '@/lib/app-context'
import { isOwnerNamespace } from '@/lib/namespace'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { isTelegramApp } from '@/hooks/useTelegram'
import { useSidebarResize } from '@/hooks/useSidebarResize'
import { useSplitViewport } from '@/hooks/useSplitViewport'
import { useChatShortcuts } from '@/hooks/useChatShortcuts'
import { useSessionListView } from '@/hooks/useSessionListView'
import { isChatShortcutEvent, isGlobalChatShortcutInScope, matchesChatShortcut, matchesSessionSearchShortcut } from '@/lib/chatShortcuts'
import { getSessionShortcutTarget, type SessionShortcutTarget } from '@/lib/sessionShortcutNavigation'
import { createSessionComparator } from '@/lib/sessionListOrder'
import {
    SESSION_FILES_PANEL_QUERY,
    SESSION_FILES_PANEL_RESIZE,
    SessionFilesPanelProvider,
    useSessionFilesPanelAvailable,
} from '@/components/SessionFilesPanel'
import { useMessages } from '@/hooks/queries/useMessages'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { useBoards } from '@/hooks/queries/useBoards'
import { useBoardItems } from '@/hooks/queries/useBoardItems'
import { useBoardAssignableUsers } from '@/hooks/queries/useBoardAssignableUsers'
import { useBoardItemComments } from '@/hooks/queries/useBoardItemComments'
import { useIssueTemplates } from '@/hooks/queries/useIssueTemplates'
import { useBoardSelection } from '@/hooks/useBoardSelection'
import { useBoardActions } from '@/hooks/mutations/useBoardActions'
import { useBoardItemActions } from '@/hooks/mutations/useBoardItemActions'
import { getApiErrorMessage, getApiErrorNativeStatusName } from '@/lib/apiErrorMessage'
import { useMentionInactiveCollapsed } from '@/hooks/useMentionInactiveCollapsed'
import { useSession } from '@/hooks/queries/useSession'
import { useCursorChatStoreStatus } from '@/hooks/queries/useCursorChatStoreStatus'
import { useSessions } from '@/hooks/queries/useSessions'
import { useOnboardingTour, type ShellTourStepId } from '@/lib/use-onboarding-tour'
import { FueCallout, FueDot } from '@/components/Fue'
import { useSlashCommands } from '@/hooks/queries/useSlashCommands'
import { useSkills } from '@/hooks/queries/useSkills'
import { getSessionTitle } from '@/lib/sessionTitle'
import { buildSessionReferenceText, matchSessionsForMention } from '@/lib/sessionReference'
import { type Suggestion, type SuggestionRequestContext } from '@/hooks/useActiveSuggestions'
import { buildSessionMentionSuggestions } from '@/lib/sessionMentionSuggestions'
import { createDeferredSuggestions } from '@/lib/deferredSuggestions'
import { sessionReopenMutationKey, useSessionActions } from '@/hooks/mutations/useSessionActions'
import { useSendMessage, type SendErrorInfo } from '@/hooks/mutations/useSendMessage'
import type { ComposerSendError } from '@/components/AssistantChat/HappyComposer'
import { ApiError } from '@/api/client'
import type { MessageDeliveryMode } from '@hapi/protocol'
import { queryKeys } from '@/lib/query-keys'
import { useAddToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'
import { seedMessageWindowFromSession, syncTailMessages } from '@/lib/message-window-store'
import { clearDraftsAfterSend } from '@/lib/clearDraftsAfterSend'
import { transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { getDraftAttachments } from '@/lib/composer-attachment-drafts'
import { refreshSessionDetailPreservingActive } from '@/lib/session-detail-optimistic'
import { inactiveSessionCanResume, resolveCursorReopenGate } from '@/lib/sessionResume'
import { configureSessionReadState, observeSessionReadStates } from '@/lib/sessionLastSeen'
import { useSessionBrowserTitle } from '@/hooks/useSessionBrowserTitle'
import { clearCodexImportedSession, markCodexSessionsImported } from '@/lib/codexImportedSessions'
import { clearClaudeImportedSession, markClaudeSessionsImported } from '@/lib/claudeImportedSessions'
import { getMergedSessionRedirectId, getSupersedingSessionId, prepareFollowSupersedingSession, shouldFollowSupersedingSession } from '@/routes/sessions/followSupersedingSession'
import { migrateSuppressedSendError } from '@/lib/suppressed-send-error'
import { useConsumedMessageTarget } from '@/lib/useConsumedMessageTarget'
import FilesPage from '@/routes/sessions/files'
import FilePage from '@/routes/sessions/file'
import TerminalPage from '@/routes/sessions/terminal'
import SettingsLayout from '@/routes/settings/layout'
import SettingsHubPage from '@/routes/settings'
import SettingsGeneralPage from '@/routes/settings/general'
import SettingsRunnerManagementPage from '@/routes/settings/runner-management'
import SettingsDisplayPage from '@/routes/settings/display'
import SettingsChatPage from '@/routes/settings/chat'
import SettingsVoicePage from '@/routes/settings/voice'
import SettingsVoiceVoicesPage from '@/routes/settings/voice-voices'
import SettingsVoiceAdvancedPage from '@/routes/settings/voice-advanced'
import SettingsGithubPage from '@/routes/settings/github'
import SettingsMachinesPage from '@/routes/settings/machines'
import SettingsAboutPage from '@/routes/settings/about'
import SettingsStoragePage from '@/routes/settings/storage'
import SettingsUsagePage from '@/routes/settings/usage'
import SharePage from '@/routes/share'
import OverseerConsolePage from '@/routes/overseer'
import { retargetSharePendingTransfer, setSharePendingTransfer } from '@/lib/sharePendingState'
import { deleteShareTransfer, parseShareSearch } from '@/lib/shareTransfer'
import { GardenXrEntryChip } from '@/garden/components/GardenXrEntryChip'


function BackIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <polyline points="15 18 9 12 15 6" />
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

function CodexImportIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
    )
}
function FolderOpenIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
    )
}


function OverseerIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
            <circle cx="12" cy="12" r="3" />
        </svg>
    )
}

function SettingsIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
    )
}

type SessionSearchDialog = {
    element: HTMLElement | null
    released?: boolean
    afterClose?: () => void
}

function SessionsPage() {
    const { api, baseUrl, token, titleSuggestionAvailable = false } = useAppContext()
    const queryClient = useQueryClient()
    const navigate = useNavigate()
    const router = useRouter()
    const pathname = useLocation({ select: location => location.pathname })
    const matchRoute = useMatchRoute()
    const { t } = useTranslation()
    const addToast = useAddToast()
    const { sessions, isLoading, error, refetch } = useSessions(api)
    const [initializedHub, setInitializedHub] = useState<string | null>(null)
    const [isSyncingCodexSession, setIsSyncingCodexSession] = useState(false)
    const [codexSessions, setCodexSessions] = useState<CodexLocalSessionSummary[]>([])
    const [codexImportMachineId, setCodexImportMachineId] = useState<string | null>(null)
    const [isLoadingCodexSessions, setIsLoadingCodexSessions] = useState(false)
    const [isSyncConfirmOpen, setIsSyncConfirmOpen] = useState(false)
    const [isRestartingCodexDesktop, setIsRestartingCodexDesktop] = useState(false)
    const [pendingDuplicateSessionIds, setPendingDuplicateSessionIds] = useState<string[]>([])
    const [pendingDuplicateHapiSessionIds, setPendingDuplicateHapiSessionIds] = useState<string[]>([])
    const [duplicateSessionGroups, setDuplicateSessionGroups] = useState<CodexDuplicateSessionGroup[]>([])
    const [isDuplicateMergeConfirmOpen, setIsDuplicateMergeConfirmOpen] = useState(false)
    const [isMergingDuplicateSessions, setIsMergingDuplicateSessions] = useState(false)
    const [codexImportWorkDirectoryOverride, setCodexImportWorkDirectoryOverride] = useState<string | null>(null)
    const [isSyncingClaudeSession, setIsSyncingClaudeSession] = useState(false)
    const [claudeSessions, setClaudeSessions] = useState<ClaudeLocalSessionSummary[]>([])
    const [claudeImportMachineId, setClaudeImportMachineId] = useState<string | null>(null)
    const [isLoadingClaudeSessions, setIsLoadingClaudeSessions] = useState(false)
    const [importFlavor, setImportFlavor] = useState<AgentImportFlavor>('codex')
    const [cursorSessions, setCursorSessions] = useState<CursorImportableSessionSummary[]>([])
    const [cursorImportMachineId, setCursorImportMachineId] = useState<string | null>(null)
    const [isLoadingCursorSessions, setIsLoadingCursorSessions] = useState(false)
    const [isImportingCursorSessions, setIsImportingCursorSessions] = useState(false)
    const [cursorLastOutcomes, setCursorLastOutcomes] = useState<CursorImportRowOutcome[] | null>(null)

    const { machines, listState: machineListState, refetch: refetchMachines } = useMachines(api, true)
    const handleRefresh = useCallback(() => {
        return (async () => {
            try {
                await refetch()
            } catch (error) {
                addToast({
                    title: t('sessions.refresh.failed.title'),
                    body: error instanceof Error ? error.message : t('dialog.error.default'),
                    sessionId: '',
                    url: ''
                })
            }
        })()
    }, [addToast, refetch, t])

    const projectCount = useMemo(() => new Set(sessions.map(s =>
        s.metadata?.worktree?.basePath ?? s.metadata?.path ?? 'Other'
    )).size, [sessions])
    const machineLabelsById = useMachineLabels(machines)
    const machinesById = useMemo(() => {
        const byId: Record<string, typeof machines[number]> = {}
        for (const machine of machines) {
            byId[machine.id] = machine
        }
        return byId
    }, [machines])
    // Workspace browsing is opt-in per runner (`--workspace-root`); only show
    // browse affordances when at least one machine reported roots.
    const canBrowse = useMemo(
        () => machines.some(m => (m.metadata?.workspaceRoots?.length ?? 0) > 0),
        [machines]
    )
    const sessionMatch = matchRoute({ to: '/sessions/$sessionId', fuzzy: true })
    const selectedSessionId = sessionMatch && sessionMatch.sessionId !== 'new' ? sessionMatch.sessionId : null
    const selectedSession = useMemo(
        () => selectedSessionId ? sessions.find(s => s.id === selectedSessionId) ?? null : null,
        [sessions, selectedSessionId]
    )
    const readStateScope = api?.getReadStateScope()
    useEffect(() => {
        const scope = readStateScope
        if (!api || !scope) return
        return configureSessionReadState(scope, (id, request) => {
            if (api.getReadStateScope() !== scope) return Promise.reject(new Error('Read-state identity changed'))
            return api.updateSessionReadState(id, request)
        })
    }, [api, readStateScope])
    useEffect(() => {
        if (isLoading || error) {
            return
        }
        observeSessionReadStates(sessions)
        setInitializedHub(baseUrl)
    }, [baseUrl, error, isLoading, sessions])
    const currentCodexSessionId = selectedSession?.metadata?.flavor === 'codex'
        ? (selectedSession.metadata.agentSessionId ?? null)
        : null
    const currentWorkDirectory = codexImportWorkDirectoryOverride
        ?? selectedSession?.metadata?.worktree?.basePath
        ?? selectedSession?.metadata?.path
        ?? null
    const currentClaudeSessionId = selectedSession?.metadata?.flavor === 'claude'
        ? (selectedSession.metadata.claudeSessionId ?? null)
        : null
    const isSessionsIndex = pathname === '/sessions' || pathname === '/sessions/'
    const sidebarSearch = useLocation({ select: location => location.search })
    const [isSidebarVisible, setIsSidebarVisible] = useState(
        () => shouldShowSessionSidebar(pathname, sidebarSearch)
    )
    useEffect(() => {
        if (isSessionsIndex) {
            setIsSidebarVisible(true)
        } else if (!shouldShowSessionSidebar(pathname, sidebarSearch)) {
            setIsSidebarVisible(false)
        }
    }, [isSessionsIndex, pathname, sidebarSearch])
    const [searchDialogTrigger, setSearchDialogTrigger] = useState<SessionSearchDialog | null>(null)
    const closeSearchDialog = useCallback((dialog: SessionSearchDialog) => {
        setSearchDialogTrigger(current => current === dialog ? null : current)
    }, [])
    const sessionShortcutTarget = useRef<SessionShortcutTarget | null>(null)
    const heldTerminalQuestionKey = useRef<string | null>(null)
    const { sessionSearch: sessionSearchShortcut, nextUnreadSession: nextUnreadSessionShortcut } = useChatShortcuts()
    const { view: sessionListView } = useSessionListView()
    const sidebarHidden = !isSidebarVisible
    const shouldShowSidebar = isSessionsIndex || isSidebarVisible
    useEffect(() => {
        // Child routes and in-session actions can navigate without carrying
        // the parent session search state. Keep the chat-focused URL explicit
        // while this layout remains hidden so reloads do not restore the rail.
        if (isSessionsIndex || !sidebarHidden) return
        const { pathname: currentPathname, search, hash, state } = router.history.location
        const searchParams = new URLSearchParams(search)
        if (searchParams.get('sidebar') === 'hidden') return
        searchParams.set('sidebar', 'hidden')
        router.history.replace(
            `${currentPathname}?${searchParams.toString()}${hash}`,
            state,
        )
    }, [isSessionsIndex, pathname, router, sidebarHidden, sidebarSearch])
    const sidebar = useSidebarResize()
    // Shell onboarding tour — spotlights new-session/browse/settings for a
    // brand-new install. See use-onboarding-tour.ts for why this is scoped
    // to /sessions only (mobile single-pane vs desktop split-pane).
    const tour = useOnboardingTour({ sessionCount: sessions.length, sessionsLoaded: !isLoading })
    const tourNewSessionRef = useRef<HTMLButtonElement>(null)
    const tourBrowseRef = useRef<HTMLButtonElement>(null)
    const tourSettingsRef = useRef<HTMLButtonElement>(null)
    const tourStepRef: Record<ShellTourStepId, React.RefObject<HTMLButtonElement | null>> = {
        'new-session': tourNewSessionRef,
        browse: tourBrowseRef,
        settings: tourSettingsRef,
    }
    const tourStepCopy: Record<ShellTourStepId, { title: string; body: string }> = {
        'new-session': { title: t('onboarding.tour.newSession.title'), body: t('onboarding.tour.newSession.body') },
        browse: { title: t('onboarding.tour.browse.title'), body: t('onboarding.tour.browse.body') },
        settings: { title: t('onboarding.tour.settings.title'), body: t('onboarding.tour.settings.body') },
    }
    // Desktop keeps the sidebar mounted even off /sessions (split-pane), so
    // gate the dot the same way as the callout below — otherwise clicking
    // the very button the tour is spotlighting (e.g. "New Session", which
    // navigates to /sessions/new) leaves an unexplained dot pulsing with no
    // callout in sight, since the callout alone was gated on isSessionsIndex.
    const visibleTourStep = isSessionsIndex ? tour.activeStepId : null
    const isSplitViewport = useSplitViewport()
    const [sessionsMode, setSessionsMode] = useState<SessionsMode>('sessions')
    // Every /api/todo-boards route 403s outside the owner namespace — hide
    // the switch itself rather than let a non-owner select it and land on a
    // permanent error (same pattern as the owner-only Settings categories).
    const isOwner = isOwnerNamespace(token)
    // Defensive: hiding the switch (below) only stops a non-owner from
    // ever *entering* To-Do mode. If the effective namespace changes away
    // from owner while already in it (a token refresh mid-session, say),
    // there would otherwise be no way back — every /api/todo-boards call
    // 403s and the switch that could flip back to Sessions mode is gone.
    useEffect(() => {
        if (!isOwner && sessionsMode === 'boards') {
            setSessionsMode('sessions')
        }
    }, [isOwner, sessionsMode])
    const {
        boards,
        isLoading: boardsLoading,
        isRefetching: boardsRefetching,
        error: boardsError,
        refetch: refetchBoards,
    } = useBoards(api, sessionsMode === 'boards')
    const { selectedBoardId, setSelectedBoardId } = useBoardSelection()
    const effectiveBoardId = useMemo(() => {
        if (selectedBoardId && boards.some(board => board.id === selectedBoardId)) {
            return selectedBoardId
        }
        return boards[0]?.id ?? null
    }, [selectedBoardId, boards])
    const {
        items: boardItems,
        statusOrder: boardStatusOrder,
        isLoading: boardItemsLoading,
        isRefetching: boardItemsRefetching,
        error: boardItemsError,
        refetch: refetchBoardItems,
    } = useBoardItems(api, sessionsMode === 'boards' ? effectiveBoardId : null)
    const { addBoard, removeBoard, createBoardItem } = useBoardActions(api)
    const {
        closeItem: closeBoardItem,
        reopenItem: reopenBoardItem,
        commentOnItem: commentOnBoardItem,
        editItem: editBoardItem,
        setItemStatus: setBoardItemStatus,
        setItemAssignees: setBoardItemAssignees,
        closingUrls: closingBoardItemUrls,
        reopeningUrls: reopeningBoardItemUrls,
        commentingUrls: commentingOnBoardItemUrls,
        editingUrls: editingBoardItemUrls,
        settingStatusUrls: settingBoardItemStatusUrls,
        settingAssigneesUrls: settingBoardItemAssigneesUrls,
    } = useBoardItemActions(api, effectiveBoardId)
    // `boardItem` is real router search-param state, not plain component
    // state (operator decision, Codex review, hapi#238) — selecting a board
    // item pushes a genuine, poppable history entry, so device/browser Back
    // returns to the board list instead of leaving Boards mode or the app
    // entirely. Masked to null outside Boards mode or against a board that
    // doesn't currently have that item (same self-correcting pattern
    // `selectedBoardItem` below already uses) rather than explicitly
    // resetting the URL on every mode/board switch — a stale `boardItem`
    // left over from a previous mode/board is simply never looked at again,
    // and any *real* navigation elsewhere (spawn, toast click, browser
    // back/forward) naturally lands on a URL that never included it in the
    // first place, so there's nothing to explicitly clean up either.
    const { boardItem: boardItemIdFromUrl } = useSearch({ from: '/sessions' })
    const selectedBoardItemId = sessionsMode === 'boards' ? (boardItemIdFromUrl ?? null) : null
    // Tags the onBeforeNavigate subscriber's very next event as "mine" so it
    // can unconditionally skip the exit-Boards check below, regardless of
    // push-vs-pop (Codex review, hapi#238): selecting/switching an item is
    // always a fresh push, but the detail pane's own Back button also routes
    // through here and must stay exempt without relying on history-index
    // comparisons at all — it's explicitly this component's own action, not
    // a browser/device Back and not an external "go to this session" link.
    const isOwnBoardItemNavigationRef = useRef(false)
    // Tracks the highest `__TSR_index` seen by the onBeforeNavigate
    // subscriber below, so it can tell a genuine Back/Forward (replaying an
    // already-stamped index) from a fresh push (always a new, higher index)
    // — see isHistoryPopNavigation's doc comment for why that distinction
    // matters here. Seeded from the router's *current* location at mount
    // (Codex review, hapi#238), not a hardcoded 0: a page loaded or reloaded
    // mid-session already has a real, possibly nonzero index, and a
    // subsequent genuine Back landing below that index must still be
    // recognized as a pop — a 0 baseline would misread any such Back as a
    // fresh push (0 is never "<=" a nonzero destination index) and exit
    // Boards mode instead of returning to the board list.
    const maxHistoryIndexRef = useRef(router.state.location.state.__TSR_index)
    const setSelectedBoardItemId = useCallback((id: string | null) => {
        isOwnBoardItemNavigationRef.current = true
        navigate({
            to: '.',
            search: (prev: Record<string, unknown>) => {
                if (!id) {
                    const { boardItem: _unused, ...rest } = prev
                    return rest
                }
                return { ...prev, boardItem: id }
            },
        })
    }, [navigate])
    const selectedBoardItem = useMemo(
        () => (selectedBoardItemId ? boardItems.find(item => item.id === selectedBoardItemId) ?? null : null),
        [selectedBoardItemId, boardItems]
    )
    // Gates the assignable-users fetch (design-consult review, hapi#238) —
    // only runs while the picker popover is actually open, not eagerly on
    // every render. Reset on item switch since BoardItemDetail remounts
    // (key={selectedBoardItem.id}) with its own popover starting closed —
    // without this, a picker left open on item A would keep this true while
    // viewing item B, firing a fetch for B nobody asked to see yet.
    const [assigneePickerOpen, setAssigneePickerOpen] = useState(false)
    const [assignableUsersSearch, setAssignableUsersSearch] = useState('')
    useEffect(() => {
        setAssigneePickerOpen(false)
        setAssignableUsersSearch('')
    }, [selectedBoardItemId])
    const {
        users: boardItemAssignableUsers,
        isLoading: boardItemAssignableUsersLoading,
        error: boardItemAssignableUsersError,
    } = useBoardAssignableUsers(api, effectiveBoardId, selectedBoardItem?.url ?? null, assigneePickerOpen, assignableUsersSearch)
    const {
        comments: boardItemComments,
        isLoading: boardItemCommentsLoading,
        isRefetching: boardItemCommentsRefetching,
        error: boardItemCommentsError,
        refetch: refetchBoardItemComments,
    } = useBoardItemComments(api, effectiveBoardId, selectedBoardItem?.url ?? null)
    // "New card" dialog state — same boundary as the assignee picker above:
    // BoardList stays presentational, this component owns the live
    // useIssueTemplates query keyed by dialog-open + repo-selection state it
    // tracks itself (hapi#238).
    const [newCardDialogOpen, setNewCardDialogOpen] = useState(false)
    const [newCardRepo, setNewCardRepo] = useState<string | null>(null)
    // Captured once when the dialog opens, not read live off `effectiveBoardId`
    // for the rest of the dialog's lifetime (review finding, hapi#238):
    // `effectiveBoardId` tracks cross-tab board-selection sync
    // (useBoardSelection's storage listener), so without this capture,
    // switching boards in another tab while this dialog is open silently
    // retargets template lookup and, worse, submission — filing the card
    // against whatever board happened to be selected by the time the user
    // clicked Create, not the board the dialog was opened on.
    const [newCardBoardId, setNewCardBoardId] = useState<string | null>(null)
    const openNewCardDialog = useCallback(() => {
        setNewCardBoardId(effectiveBoardId)
        setNewCardDialogOpen(true)
    }, [effectiveBoardId])
    useEffect(() => {
        if (!newCardDialogOpen) {
            setNewCardRepo(null)
            setNewCardBoardId(null)
        }
    }, [newCardDialogOpen])
    // True once the captured board disappears from the live list (removed,
    // or — in the brief window before the first boards fetch resolves —
    // simply not loaded yet) while the dialog is still open. Submission is
    // refused rather than silently falling back to `effectiveBoardId`, which
    // would resurrect exactly the misfile-to-the-wrong-board bug this
    // capture exists to prevent.
    const newCardBoardMissing = newCardDialogOpen && newCardBoardId !== null && !boards.some(b => b.id === newCardBoardId)
    const {
        templates: newCardTemplates,
        blankAllowed: newCardBlankAllowed,
        githubNewIssueUrl: newCardGithubNewIssueUrl,
        isLoading: newCardTemplatesLoading,
        error: newCardTemplatesError,
        refetch: refetchNewCardTemplates,
    } = useIssueTemplates(api, newCardBoardId, newCardRepo, newCardDialogOpen)
    // Seen-tracking used to live here, gated on sessionsMode/selection
    // (hapi#238 Codex review, two rounds) — upstream reworked
    // useSelectedSessionSeen to be driven by the rendered transcript's own
    // viewport/scroll visibility instead of selection state ("Called by the
    // rendered transcript, never by list selection or SSE metadata"), and
    // HappyThread calls it directly with real DOM refs. That supersedes the
    // mode-based heuristic this used to need: HappyThread stays mounted
    // underneath Boards mode exactly when this fork's old comment described
    // (desktop split with no item selected), so its own visibility check
    // already covers that case, correctly, without a router-level call.
    const linkedBoardSession = useMemo(
        () => findSessionLinkedToIssue(sessions, selectedBoardItem?.url ?? null),
        [sessions, selectedBoardItem]
    )
    const handleOpenLinkedBoardSession = useCallback((sessionId: string) => {
        // Explicit, not left to the onBeforeNavigate subscriber's
        // isBoardItemDetailNavigation exemption (Codex review, hapi#238):
        // if the linked session IS the one Boards is already overlaying,
        // this navigate() call is same-pathname with boardItem only on the
        // origin — structurally identical to closing the item detail via
        // Back, which that exemption deliberately keeps in Boards mode. But
        // "Open session" is a genuinely different, explicit action that must
        // always surface the chat, so it sets sessionsMode itself rather
        // than relying on navigation-shape inference to get it right.
        setSessionsMode('sessions')
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, setSessionsMode])
    // Reverse of linkedBoardSession/handleOpenLinkedBoardSession above — a
    // session's own linked-issue chip had no way to say "this issue is
    // tracked on a board," let alone jump there (operator follow-up to
    // hapi#238, via Fekko). Enabled only when at least one visible session
    // actually has a linked issue to resolve — most installs never link an
    // issue to a session at all, so this avoids fetching every configured
    // board's items on every Sessions-mode page load for nothing.
    const hasAnyLinkedIssueSession = useMemo(
        () => sessions.some(session => getLinkedGithubIssue(session.metadata) !== null),
        [sessions]
    )
    const linkedIssueBoardItems = useLinkedIssueBoardItems(api, hasAnyLinkedIssueSession)
    const getBoardMatchForIssue = useCallback(
        (ref: ExternalRef): BoardItemMatch | null => findBoardItemForIssue(linkedIssueBoardItems, ref.url),
        [linkedIssueBoardItems]
    )
    const handleOpenIssueBoardItem = useCallback((match: BoardItemMatch) => {
        // Explicit setSessionsMode + navigate, same reasoning as
        // handleOpenLinkedBoardSession's own comment above — this must
        // always surface Boards mode regardless of what the
        // onBeforeNavigate subscriber would otherwise infer.
        setSessionsMode('boards')
        setSelectedBoardId(match.boardId)
        isOwnBoardItemNavigationRef.current = true
        navigate({ to: '/sessions', search: { boardItem: match.itemId } })
    }, [navigate, setSessionsMode, setSelectedBoardId])
    // Handed down via IssueBoardLinkContext to whatever `<Outlet/>` renders
    // below (SessionPage -> SessionChat -> SessionHeader) — see that
    // module's doc comment for why this is a Context and not props.
    const issueBoardLinkContextValue = useMemo(
        () => ({ getBoardMatchForIssue, onOpenBoardItem: handleOpenIssueBoardItem }),
        [getBoardMatchForIssue, handleOpenIssueBoardItem]
    )
    // Item detail reuses the session-detail right-pane slot, so it needs the
    // same mobile show/hide signal `isSessionsIndex` drives for sessions —
    // but it's local state, not a route, so it has to opt in explicitly here
    // rather than coming from `pathname` for free. Branching on `sessionsMode`
    // (not `!isSessionsIndex || selectedBoardItem !== null`) matters: mode
    // switching never touches the URL, so a session route can still be live
    // underneath while the operator is in To-Do mode — without this branch,
    // switching to To-Do mode with no item selected yet would leave the
    // previous session's chat showing in the right pane on mobile instead of
    // the to-do list, since `isSessionsIndex` alone has no idea a mode
    // switch happened.
    const hasRightPaneContent = sessionsMode === 'boards' ? selectedBoardItem !== null : !isSessionsIndex
    // See shouldExitBoardsModeForNavigation's doc comment for why this reacts
    // to the navigation event itself rather than comparing selected-session
    // ids before/after. Flipping sessionsMode alone is enough here —
    // selectedBoardItemId is derived as null outside Boards mode regardless
    // of whatever boardItem value is still sitting in the URL, and the
    // navigation already in flight either carries no boardItem search param
    // forward at all (dropping it for free) or, for a genuine browser
    // back/forward, lands on exactly the history entry that didn't have it.
    // isBoardItemDetailNavigation exempts the remaining case: selecting,
    // switching, or closing (via the detail pane's own Back button, or
    // genuine browser/device Back) a board item's detail view while Boards
    // overlays an existing session route calls navigate() to a pathname
    // that's unchanged — exactly what this hook otherwise treats as
    // session-targeting (Codex review, hapi#238, second finding on this
    // path: the first pass only fixed one-segment routes, this one covers
    // the boardItem-search case the router-search fix itself introduced).
    //
    // That exemption alone is too broad (Codex review, hapi#238, third
    // finding): a toast or in-chat session link (ToastContainer,
    // SessionPathAnchor in markdown-text.tsx) targeting the *same* session
    // Boards is already overlaying with an item selected is event-shape-
    // identical to closing that item via Back — same pathname, `boardItem`
    // only on the origin — but it's a fresh push with a genuinely different
    // intent ("show me this session") and must still exit Boards mode. Two
    // extra signals narrow this down to exactly the cases that should stay
    // exempt: `isOwnBoardItemNavigationRef` tags this component's own
    // open/switch/close calls unconditionally (set in setSelectedBoardItemId
    // just before it navigates), and `isHistoryPopNavigation` recognizes a
    // genuine browser/device Back or Forward by its history index replaying
    // one already seen, rather than pushing a fresh one — which a toast or
    // markdown link's plain navigate() call never does.
    useEffect(() => {
        return router.subscribe('onBeforeNavigate', (event) => {
            const toIndex = event.toLocation.state.__TSR_index
            const isPop = isHistoryPopNavigation(toIndex, maxHistoryIndexRef.current)
            maxHistoryIndexRef.current = Math.max(maxHistoryIndexRef.current, toIndex)

            const isOwnBoardItemNavigation = isOwnBoardItemNavigationRef.current
            isOwnBoardItemNavigationRef.current = false
            if (isOwnBoardItemNavigation) return

            // Explicit signal wins over the pop/boardItem-search heuristic —
            // see explicitSessionNavigationIntent.ts's doc comment for why
            // the heuristic alone is unsound here (TanStack Router reuses
            // history indices after a Back + fresh push).
            const hasExplicitSessionIntent = consumeExplicitSessionNavigationIntent()
            if (!hasExplicitSessionIntent
                && isPop
                && isBoardItemDetailNavigation(event.pathChanged, event.fromLocation?.search ?? {}, event.toLocation.search)) {
                return
            }
            if (shouldExitBoardsModeForNavigation(event.toLocation.pathname, sessionsMode)) {
                setSessionsMode('sessions')
            }
        })
    }, [router, sessionsMode])
    const onlineMachineIds = useMemo(() => new Set(machines.map(m => m.id)), [machines])
    const handleSpawnFromBoardItem = useCallback((item: BoardItem) => {
        const resolved = resolveBoardItemDirectory(item.repo, sessions, onlineMachineIds)
        // Only attempt the auto-link for a real GitHub issue URL — board
        // items can also be pull requests or draft issues, and parseIssueUrl
        // only recognizes `/issues/<n>`. Linking a PR URL always 400s on the
        // hub, so skip it rather than spawn with a guaranteed failure toast
        // (hapi#238 Codex review; PR-kind refs are out of scope for now, see
        // ExternalRefSchema's doc comment in shared/src/schemas.ts).
        const linkIssueUrl = item.url && parseIssueUrl(item.url) ? item.url : undefined
        const briefingId = stashBoardSpawnBriefing({
            message: buildBoardItemSpawnMessage(item),
            linkIssueUrl,
            title: item.title
        }, api?.getReadStateScope() ?? null)
        // `/sessions/new` is a sibling route under the same `/sessions`
        // parent, so SessionsPage never remounts — without switching back to
        // Sessions mode, `hasRightPaneContent` would keep gating on
        // `selectedBoardItem` and the right pane would keep rendering the
        // stale BoardItemDetail instead of <Outlet/> picking up the
        // new-session form; the URL would change but the screen wouldn't.
        // The navigate() call below already omits `boardItem` from its own
        // search object, so the item selection is dropped for free — no
        // separate clear needed.
        setSessionsMode('sessions')
        navigate({
            to: '/sessions/new',
            search: {
                ...(resolved ? { directory: resolved.directory } : {}),
                ...(resolved ? { machineId: resolved.machineId } : {}),
                briefingId,
            },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, sessions, onlineMachineIds, setSessionsMode, api])
    const handleSelectSession = useCallback((
        sessionId: string,
        targetMessageId?: string,
        targetMessageQuery?: string,
        pendingRequestId?: string,
        focusQuestion?: boolean
    ) => {
        if (pendingRequestId) {
            const chatPath = `/sessions/${sessionId}`
            const queryKey = queryKeys.session(sessionId)
            const cachedSession = queryClient.getQueryData<{ session: Session }>(queryKey)?.session
            if (focusQuestion && cachedSession && !cachedSession.agentState?.requests?.[pendingRequestId]) {
                void queryClient.invalidateQueries({ queryKey, exact: true })
            }
            navigate({
                to: '/sessions/$sessionId',
                params: { sessionId },
                search: {
                    ...(isSessionSidebarHidden(sidebarSearch) ? { sidebar: 'hidden' as const } : {}),
                    pendingRequestId,
                    ...(focusQuestion ? { focusQuestion: true } : {}),
                },
                replace: focusQuestion && (pathname === chatPath || pathname === `${chatPath}/`),
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }

        // A content-search hit carries the message it matched, so the session
        // opens on that message rather than the tail.
        if (targetMessageId) {
            navigate({
                to: '/sessions/$sessionId',
                params: { sessionId },
                search: {
                    messageId: targetMessageId,
                    ...(targetMessageQuery ? { messageQuery: targetMessageQuery } : {})
                },
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }
        navigate(getSessionListSelectionNavigation(sessionId))
        navigate(getSessionListSelectionNavigation(
            sessionId,
            isSessionSidebarHidden(sidebarSearch) ? { sidebar: 'hidden' } : undefined,
        ))
    }, [navigate, pathname, queryClient, sidebarSearch])
    const runAfterSearchDialogCloses = useCallback((dialog: SessionSearchDialog, action: () => void) => {
        if (dialog.released) {
            action()
            return
        }
        // Let the dialog release its focus trap before the destination chat mounts.
        dialog.afterClose = action
        closeSearchDialog(dialog)
    }, [closeSearchDialog])
    const handleNewSession = useCallback(() => {
        void navigate({ to: '/sessions/new', ...PRESERVE_SESSION_SIDEBAR_SCROLL })
    }, [navigate])
    const handleNewSessionInDirectory = useCallback((args: { machineId: string | null; directory: string }) => {
        navigate({
            to: '/sessions/new',
            search: args.machineId
                ? { directory: args.directory, machineId: args.machineId }
                : { directory: args.directory }
        })
    }, [navigate])

    const isCodexScriptTimeout = useCallback((message: string | null | undefined): boolean => {
        const raw = (message ?? '').trim()
        return /执行超时|timed\s*out|timeout/i.test(raw)
    }, [])

    const normalizeCodexScriptError = useCallback((message: string | null | undefined, fallback: string): string => {
        const raw = (message ?? '').trim()
        if (!raw) return fallback
        if (isCodexScriptTimeout(raw)) {
            return t('codexSync.error.timeout')
        }
        if (/当前会话仍处于活跃状态，请等待会话结束后重试|Active Hapi process already has this Codex thread/i.test(raw)) {
            return t('codexSync.error.active')
        }
        if (/未安装\/找不到codex客户端|unable to find codex launcher|找不到.*codex/i.test(raw)) {
            return t('codexSync.restart.failed.notFound')
        }
        return raw
    }, [isCodexScriptTimeout, t])

    const formatCodexSyncFailureBody = useCallback((reason: string): string => {
        if (
            reason === t('codexSync.error.timeout') ||
            reason === t('codexSync.error.active') ||
            reason === t('codexSync.restart.failed.notFound')
        ) {
            return reason
        }
        return t('codexSync.failed.bodyWithReason', { reason })
    }, [t])

    const closeDuplicateMergeDialog = useCallback(() => {
        // 中文注释：重复会话确认框关闭时一并清空“本次选中导入”的上下文，确保后续检测不会误用上一轮的 codexSessionId。
        setIsDuplicateMergeConfirmOpen(false)
        setPendingDuplicateSessionIds([])
        setPendingDuplicateHapiSessionIds([])
        setDuplicateSessionGroups([])
    }, [])

    const handleRestartCodexDesktop = useCallback(async () => {
        setIsRestartingCodexDesktop(true)
        try {
            const status = await api.getCodexDesktopStatus()
            if (!status.codexClientAvailable) {
                throw new Error(t('codexSync.restart.failed.notFound'))
            }

            const result = await api.restartCodexDesktop()
            if (!result.success) {
                throw new Error(normalizeCodexScriptError(result.error, t('codexSync.restart.failed.body')))
            }
            addToast({
                title: t('codexSync.restart.started.title'),
                body: t('codexSync.restart.started.body'),
                sessionId: '',
                url: ''
            })
        } catch (error) {
            addToast({
                title: t('codexSync.restart.failed.title'),
                body: normalizeCodexScriptError(
                    error instanceof Error ? error.message : null,
                    t('codexSync.restart.failed.body')
                ),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsRestartingCodexDesktop(false)
        }
    }, [addToast, api, normalizeCodexScriptError, t])

    const handleMergeDuplicateSessions = useCallback(async () => {
        if (isMergingDuplicateSessions || pendingDuplicateSessionIds.length === 0) return

        setIsMergingDuplicateSessions(true)
        try {
            const result = await api.mergeCodexDuplicateSessions({ sessionIds: pendingDuplicateSessionIds })
            if (!result.success) {
                throw new Error(normalizeCodexScriptError(result.error, t('codexSync.duplicates.merge.failed.body')))
            }

            addToast({
                title: t('codexSync.duplicates.merge.success.title'),
                body: t('codexSync.duplicates.merge.success.body'),
                sessionId: '',
                url: ''
            })

            const redirectTarget = selectedSessionId
                ? result.merged.find((group) => group.removedSessionIds?.includes(selectedSessionId))
                    ?? result.merged.find((group) => Boolean(group.canonicalSessionId))
                : result.merged.find((group) => Boolean(group.canonicalSessionId))
            const redirectSessionId = redirectTarget?.canonicalSessionId ?? pendingDuplicateHapiSessionIds[0]

            closeDuplicateMergeDialog()
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.sessions }),
                selectedSessionId
                    ? queryClient.invalidateQueries({ queryKey: queryKeys.session(selectedSessionId) })
                    : Promise.resolve(),
                selectedSessionId
                    ? queryClient.invalidateQueries({ queryKey: queryKeys.messages(selectedSessionId) })
                    : Promise.resolve()
            ])
            await refetch()

            if (redirectSessionId) {
                navigate({
                    to: '/sessions/$sessionId',
                    params: { sessionId: redirectSessionId }
                })
            }
        } catch (error) {
            addToast({
                title: t('codexSync.duplicates.merge.failed.title'),
                body: normalizeCodexScriptError(
                    error instanceof Error ? error.message : null,
                    t('codexSync.duplicates.merge.failed.body')
                ),
                sessionId: '',
                url: ''
            })
            throw error
        } finally {
            setIsMergingDuplicateSessions(false)
        }
    }, [
        addToast,
        api,
        closeDuplicateMergeDialog,
        isMergingDuplicateSessions,
        navigate,
        normalizeCodexScriptError,
        pendingDuplicateHapiSessionIds,
        pendingDuplicateSessionIds,
        queryClient,
        refetch,
        selectedSessionId,
        t
    ])

    const loadCursorImportableSessions = useCallback(async (machineId?: string | null) => {
        setIsLoadingCursorSessions(true)
        try {
            const result = await api.getCursorImportableSessions(machineId)
            if (!result.success) {
                throw new Error(result.error || t('cursorSync.failed.body'))
            }
            setCursorSessions(result.sessions)
            setCursorImportMachineId(machineId ?? null)
        } catch (error) {
            setCursorSessions([])
            setCursorImportMachineId(null)
            addToast({
                title: t('cursorSync.failed.title'),
                body: error instanceof Error ? error.message : t('cursorSync.failed.body'),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsLoadingCursorSessions(false)
        }
    }, [addToast, api, t])

    const loadClaudeImportableSessions = useCallback(async (workDirectory?: string | null, machineId?: string | null) => {
        setIsLoadingClaudeSessions(true)
        try {
            const result = await api.getClaudeSessions(workDirectory, machineId)
            if (!result.success) {
                throw new Error(result.error || t('claudeSync.failed.body'))
            }
            setClaudeSessions(result.sessions)
            setClaudeImportMachineId(machineId ?? null)
        } catch (error) {
            setClaudeSessions([])
            setClaudeImportMachineId(null)
            addToast({
                title: t('claudeSync.failed.title'),
                body: t('claudeSync.failed.bodyWithReason', {
                    reason: error instanceof Error ? error.message : t('dialog.error.default')
                }),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsLoadingClaudeSessions(false)
        }
    }, [addToast, api, t])

    const openCodexImportDialog = useCallback(async (workDirectory?: string | null) => {
        setCodexImportWorkDirectoryOverride(workDirectory?.trim() || null)
        if (isLoadingCodexSessions) return

        setIsSyncConfirmOpen(true)
        setCursorLastOutcomes(null)
        void loadCursorImportableSessions()
        void loadClaudeImportableSessions(workDirectory)
        setIsLoadingCodexSessions(true)
        try {
            const result = await api.getCodexSessions(workDirectory)
            setCodexSessions(result.sessions)
            setCodexImportMachineId(result.machineId ?? null)
        } catch (error) {
            setCodexSessions([])
            setCodexImportMachineId(null)
            const reason = normalizeCodexScriptError(
                error instanceof Error ? error.message : null,
                t('dialog.error.default')
            )
            addToast({
                title: t('codexSync.failed.title'),
                body: formatCodexSyncFailureBody(reason),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsLoadingCodexSessions(false)
        }
    }, [addToast, api, formatCodexSyncFailureBody, isLoadingCodexSessions, loadClaudeImportableSessions, loadCursorImportableSessions, normalizeCodexScriptError, t])

    const handleImportCursorSessions = useCallback(async (uuids: string[]) => {
        if (isImportingCursorSessions || isLoadingCursorSessions) return
        setIsImportingCursorSessions(true)
        try {
            const selections = uuids.map((uuid) => {
                const session = cursorSessions.find((entry) => entry.id === uuid)
                return {
                    uuid,
                    workspacePath: session?.workspacePath ?? null,
                    machineId: session?.machineId ?? cursorImportMachineId
                }
            })
            const result = await api.importCursorSelections({
                selections
            })
            if (!result.success) {
                throw new Error(result.error || t('cursorSync.failed.body'))
            }
            setCursorLastOutcomes(result.results)
            const okCount = result.importedCount
            const total = result.results.length
            if (okCount === total) {
                addToast({
                    title: t('cursorSync.success.title'),
                    body: t('cursorSync.success.body', { n: okCount }),
                    sessionId: '',
                    url: ''
                })
                setIsSyncConfirmOpen(false)
            } else {
                addToast({
                    title: t('cursorSync.partial.title'),
                    body: t('cursorSync.partial.body', { ok: okCount, total }),
                    sessionId: '',
                    url: ''
                })
            }
            await refetch()
            void loadCursorImportableSessions(cursorImportMachineId)
        } catch (error) {
            addToast({
                title: t('cursorSync.failed.title'),
                body: error instanceof Error ? error.message : t('cursorSync.failed.body'),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsImportingCursorSessions(false)
        }
    }, [
        addToast,
        api,
        cursorImportMachineId,
        cursorSessions,
        isImportingCursorSessions,
        isLoadingCursorSessions,
        loadCursorImportableSessions,
        refetch,
        t
    ])

    const handleArchiveCodexSession = useCallback(async (codexSession: import('@/types/api').CodexLocalSessionSummary) => {
        if (!api) return
        const result = await api.archiveCodexSession(
            codexSession.id,
            codexSession.machineId ?? codexImportMachineId
        )
        if (!result.success) {
            throw new Error(result.error)
        }
        setCodexSessions((current) => current.filter((session) => session.id !== codexSession.id))
    }, [api, codexImportMachineId])

    const handleImportCodexSessions = useCallback(async (sessionIds: string[]) => {
        if (isSyncingCodexSession || isLoadingCodexSessions) return

        setIsSyncingCodexSession(true)
        try {
            // Estate-wide: omit machineId so hub fans out using per-row owners.
            const result = await api.syncCodexSession({ sessionIds, cwd: currentWorkDirectory })
            if (!result.success) {
                throw new Error(normalizeCodexScriptError(result.error, t('codexSync.failed.body')))
            }

            addToast({
                title: t('codexSync.success.title'),
                body: t('codexSync.success.body', { n: result.syncedCount ?? sessionIds.length }),
                sessionId: '',
                url: ''
            })
            // 中文注释：导入成功后先在浏览器侧记住这些 Codex thread 的导入时间，供左侧会话列表显示特殊时间文案。
            markCodexSessionsImported(sessionIds)
            setIsSyncConfirmOpen(false)
            await refetch()

            setPendingDuplicateSessionIds([])
            setPendingDuplicateHapiSessionIds(result.hapiSessionIds ?? [])
            setDuplicateSessionGroups([])
            setIsDuplicateMergeConfirmOpen(false)
            try {
                // 中文注释：重复会话检测严格限定在这次用户勾选导入的 codexSessionId 范围内；未勾选的其它会话不参与检测，也不弹合并提示。
                const duplicateResult = await api.getCodexDuplicateSessions({ sessionIds })
                if (!duplicateResult.success) {
                    throw new Error(normalizeCodexScriptError(
                        duplicateResult.error,
                        t('codexSync.duplicates.detect.failed.body')
                    ))
                }

                if (duplicateResult.duplicates.length > 0) {
                    setPendingDuplicateSessionIds(sessionIds)
                    setPendingDuplicateHapiSessionIds(result.hapiSessionIds ?? [])
                    setDuplicateSessionGroups(duplicateResult.duplicates)
                    setIsDuplicateMergeConfirmOpen(true)
                }
            } catch (duplicateError) {
                addToast({
                    title: t('codexSync.duplicates.detect.failed.title'),
                    body: normalizeCodexScriptError(
                        duplicateError instanceof Error ? duplicateError.message : null,
                        t('codexSync.duplicates.detect.failed.body')
                    ),
                    sessionId: '',
                    url: ''
                })
            }
        } catch (syncError) {
            const reason = normalizeCodexScriptError(
                syncError instanceof Error ? syncError.message : null,
                t('dialog.error.default')
            )
            addToast({
                title: t('codexSync.failed.title'),
                body: formatCodexSyncFailureBody(reason),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsSyncingCodexSession(false)
        }
    }, [
        addToast,
        api,
        formatCodexSyncFailureBody,
        codexImportMachineId,
        currentWorkDirectory,
        isLoadingCodexSessions,
        isSyncingCodexSession,
        normalizeCodexScriptError,
        refetch,
        setDuplicateSessionGroups,
        setIsDuplicateMergeConfirmOpen,
        setPendingDuplicateHapiSessionIds,
        setPendingDuplicateSessionIds,
        t
    ])

    const handleImportClaudeSessions = useCallback(async (sessionIds: string[]) => {
        if (isSyncingClaudeSession || isLoadingClaudeSessions) return

        setIsSyncingClaudeSession(true)
        try {
            const result = await api.syncClaudeSession({
                sessionIds,
                cwd: currentWorkDirectory
            })
            if (!result.success) {
                throw new Error(result.error || t('claudeSync.failed.body'))
            }

            addToast({
                title: t('claudeSync.success.title'),
                body: t('claudeSync.success.body', { n: result.syncedCount ?? sessionIds.length }),
                sessionId: '',
                url: ''
            })
            markClaudeSessionsImported(sessionIds)
            setIsSyncConfirmOpen(false)
            await refetch()
        } catch (syncError) {
            addToast({
                title: t('claudeSync.failed.title'),
                body: t('claudeSync.failed.bodyWithReason', {
                    reason: syncError instanceof Error ? syncError.message : t('dialog.error.default')
                }),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsSyncingClaudeSession(false)
        }
    }, [
        addToast,
        api,
        currentWorkDirectory,
        isLoadingClaudeSessions,
        isSyncingClaudeSession,
        refetch,
        t
    ])

    useEffect(() => {
        if ((!sessionSearchShortcut && !nextUnreadSessionShortcut) || sessions.length === 0) return
        const handleKeyDown = (event: globalThis.KeyboardEvent, fromAgentTerminal: boolean) => {
            if (!isChatShortcutEvent(event) || !isGlobalChatShortcutInScope(event)) return
            const dialog = event.target instanceof Element ? event.target.closest('[role="dialog"]') : null
            if (dialog && !dialog.hasAttribute('data-session-search-dialog')) return

            if (matchesChatShortcut(event, nextUnreadSessionShortcut)) {
                const compareSessions = createSessionComparator(sessionListView)
                const orderedSessions = prepareSidebarSessions(sessions, selectedSessionId)
                    .sort(compareSessions)
                const readableSessions = sessions.filter(session => shouldShowSessionInSidebar(session, selectedSessionId))
                    .sort(compareSessions)
                const focusedQuestionId = event.target instanceof Element
                    ? event.target.closest<HTMLElement>('[data-question-request-id]')?.dataset.questionRequestId
                    : undefined
                const currentSession = selectedSessionId
                    ? queryClient.getQueryData<{ session: Session }>(queryKeys.session(selectedSessionId))?.session
                    : undefined
                const target = getSessionShortcutTarget(
                    orderedSessions, selectedSessionId, sessionShortcutTarget.current, focusedQuestionId, currentSession, readableSessions
                )
                if (fromAgentTerminal && !target?.questionId) return
                event.preventDefault()
                if (!target) return
                if (fromAgentTerminal) {
                    heldTerminalQuestionKey.current = event.code || event.key.toLowerCase()
                    event.stopPropagation()
                }
                sessionShortcutTarget.current = target
                const select = () => handleSelectSession(target.sessionId, undefined, undefined, target.questionId, true)
                if (searchDialogTrigger) runAfterSearchDialogCloses(searchDialogTrigger, select)
                else select()
                return
            }

            if (fromAgentTerminal || dialog || !matchesSessionSearchShortcut(event, sessionSearchShortcut)) return

            event.preventDefault()
            const focused = document.activeElement
            setSearchDialogTrigger({ element: focused instanceof HTMLElement ? focused : null })
        }
        const onKeyDown = (event: globalThis.KeyboardEvent) => {
            if (event.target instanceof Element && event.target.closest('[data-agent-terminal]')) return
            handleKeyDown(event, false)
        }
        const onTerminalKeyDown = (event: globalThis.KeyboardEvent) => {
            if (event.repeat && heldTerminalQuestionKey.current === (event.code || event.key.toLowerCase())) {
                event.preventDefault()
                event.stopPropagation()
                return
            }
            if (event.target instanceof Element && event.target.closest('[data-agent-terminal]')) handleKeyDown(event, true)
        }
        const releaseTerminalKey = (event: globalThis.KeyboardEvent) => {
            if (heldTerminalQuestionKey.current === (event.code || event.key.toLowerCase())) heldTerminalQuestionKey.current = null
        }
        const clearTerminalKey = () => { heldTerminalQuestionKey.current = null }
        window.addEventListener('keydown', onKeyDown)
        window.addEventListener('keydown', onTerminalKeyDown, true)
        window.addEventListener('keyup', releaseTerminalKey, true)
        window.addEventListener('blur', clearTerminalKey)
        return () => {
            window.removeEventListener('keydown', onKeyDown)
            window.removeEventListener('keydown', onTerminalKeyDown, true)
            window.removeEventListener('keyup', releaseTerminalKey, true)
            window.removeEventListener('blur', clearTerminalKey)
        }
    }, [handleSelectSession, nextUnreadSessionShortcut, queryClient, runAfterSearchDialogCloses, searchDialogTrigger,
        selectedSessionId, sessionListView, sessionSearchShortcut, sessions])

    return (
        <IssueBoardLinkContext.Provider value={issueBoardLinkContextValue}>
            <div className="flex h-full min-h-0">
            <div
                // min-w-0: without it, shrink-0 toolbar icons inflate the flex
                // item's min-content past --sidebar-w and the shed never sees a
                // tight budget (#2039 desktop overflow past the split).
                className={`${hasRightPaneContent ? 'hidden split:flex' : 'flex'} min-w-0 w-full shrink-0 flex-col bg-[var(--app-bg)]`}
                style={{ '--sidebar-w': `${sidebar.width}px` } as React.CSSProperties}
            >
                <div className="flex min-h-0 flex-1 flex-col pt-[var(--route-safe-area-top,env(safe-area-inset-top))]">
                    {isOwner ? (
                        <div className="mx-auto w-full max-w-content shrink-0">
                            <SessionsModeSwitch mode={sessionsMode} onChange={setSessionsMode} />
                        </div>
                    ) : null}
                    {error && sessionsMode === 'sessions' ? (
                        <div className="mx-auto w-full max-w-content px-3 py-2">
                            <div className="text-sm text-red-600">{error}</div>
                        </div>
                    ) : null}
                    {sessionsMode === 'boards' ? (
                        <BoardList
                            boards={boards}
                            selectedBoardId={effectiveBoardId}
                            onSelectBoard={setSelectedBoardId}
                            onAddBoard={addBoard}
                            onRemoveBoard={removeBoard}
                            items={boardItems}
                            statusOrder={boardStatusOrder}
                            isLoading={boardsLoading || boardItemsLoading}
                            error={boardsError ?? boardItemsError}
                            selectedItemId={selectedBoardItemId}
                            onSelectItem={(item) => setSelectedBoardItemId(item.id)}
                            onRefresh={() => {
                                // The boards list must also be refetched, not
                                // just items — otherwise this button does
                                // nothing when an initial /todo-boards
                                // failure left no board loaded (Codex
                                // review). But `enabled: false` only gates
                                // *automatic* fetching, not a manually called
                                // `refetch()` — TanStack Query still runs the
                                // queryFn on a disabled query's refetch(),
                                // which throws "API unavailable" with no
                                // board id, replacing a valid empty-boards
                                // state with a false failure (Codex review,
                                // second pass). Only refetch items when a
                                // board actually exists to refetch.
                                void refetchBoards()
                                if (effectiveBoardId) {
                                    void refetchBoardItems()
                                }
                            }}
                            isRefreshing={boardsRefetching || boardItemsRefetching}
                            sessions={sessions}
                            onOpenSession={handleOpenLinkedBoardSession}
                            newCardDialogOpen={newCardDialogOpen}
                            onOpenNewCard={openNewCardDialog}
                            onCloseNewCard={() => setNewCardDialogOpen(false)}
                            issueTemplates={newCardTemplates}
                            issueTemplatesBlankAllowed={newCardBlankAllowed}
                            issueTemplatesGithubNewIssueUrl={newCardGithubNewIssueUrl}
                            isLoadingIssueTemplates={newCardTemplatesLoading}
                            issueTemplatesError={newCardTemplatesError}
                            onIssueTemplatesRefetch={refetchNewCardTemplates}
                            onNewCardRepoChange={setNewCardRepo}
                            onCreateCard={async (payload) => {
                                if (newCardBoardMissing || !newCardBoardId) {
                                    return Promise.reject(new Error(t('boards.newCard.boardRemoved')))
                                }
                                const result = await createBoardItem(newCardBoardId, payload)
                                // Non-fatal: the issue is already on the board by
                                // the time this fires (review finding,
                                // tiann/hapi#2147, follow-up) — a toast, not an
                                // error state, since NewCardDialog has already
                                // closed on this same success.
                                if (result.warning) {
                                    addToast({
                                        title: t('boards.newCard.assigneesWarningTitle'),
                                        body: t('boards.newCard.assigneesWarningBody', { message: result.warning }),
                                        sessionId: '',
                                        url: result.url
                                    })
                                }
                                return result.url
                            }}
                        />
                    ) : (
                    <SessionList
                        key={initializedHub === baseUrl ? 'last-seen-ready' : 'last-seen-pending'}
                        sessions={sessions}
                        selectedSessionId={selectedSessionId}
                        keepSearchExpanded={searchDialogTrigger !== null}
                        onSelect={handleSelectSession}
                        onNewSession={handleNewSession}
                        onNewSessionInDirectory={handleNewSessionInDirectory}
                        onBrowse={canBrowse ? () => navigate({ to: '/browse' }) : undefined}
                        onRefresh={handleRefresh}
                        isLoading={isLoading}
                        // Keep ranks (higher sheds first): blocked 2, kitchen
                        // pinned, new 4, session filter 5, settings 6, mark-all 7,
                        // browse 8, overseer 9, import 10 (#2039).
                        renderHeader={false}
                        toolbarExtras={[
                            {
                                // Garden/XR entry (fork). It used to sit inline beside
                                // the session count in this file; upstream moved that
                                // header into <SessionList renderHeader>, so the chip
                                // belongs in the toolbar rather than in a header this
                                // file no longer renders. Without this entry the
                                // component is imported here and rendered NOWHERE —
                                // the entry point is simply unreachable, which is the
                                // state the composed tip was in.
                                id: 'garden-xr',
                                keep: 4,
                                node: <GardenXrEntryChip />
                            },
                            {
                                id: 'settings',
                                keep: 6,
                                node: (
                                    <button
                                        ref={tourSettingsRef}
                                        type="button"
                                        onClick={() => navigate({ to: '/settings' })}
                                        className="relative p-1.5 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
                                        title={t('settings.title')}
                                    >
                                        <SettingsIcon className="h-5 w-5" />
                                        {visibleTourStep === 'settings' ? (
                                            <FueDot pulsing ariaLabel={t('fue.newFeatureDot')} />
                                        ) : null}
                                    </button>
                                )
                            },
                            ...(canBrowse ? [{
                                id: 'browse',
                                keep: 8,
                                node: (
                                    <button
                                        ref={tourBrowseRef}
                                        type="button"
                                        onClick={() => navigate({ to: '/browse' })}
                                        className="relative p-1.5 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
                                        title={t('browse.nav')}
                                    >
                                        <FolderOpenIcon className="h-5 w-5" />
                                        {visibleTourStep === 'browse' ? (
                                            <FueDot pulsing ariaLabel={t('fue.newFeatureDot')} />
                                        ) : null}
                                    </button>
                                )
                            }] : []),
                            {
                                id: 'overseer',
                                keep: 9,
                                node: (
                                    <button
                                        type="button"
                                        onClick={() => navigate({ to: '/overseer' })}
                                        className="p-1.5 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
                                        title="Overseer"
                                    >
                                        <OverseerIcon className="h-5 w-5" />
                                    </button>
                                )
                            },
                            {
                                id: 'import',
                                keep: 10,
                                node: (
                                    <button
                                        type="button"
                                        onClick={() => void openCodexImportDialog()}
                                        disabled={isSyncingCodexSession || isLoadingCodexSessions || isImportingCursorSessions || isSyncingClaudeSession || isLoadingClaudeSessions}
                                        aria-label={t('agentImport.tooltip')}
                                        aria-busy={isSyncingCodexSession || isLoadingCodexSessions || isImportingCursorSessions || isSyncingClaudeSession || isLoadingClaudeSessions}
                                        className="p-1.5 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors disabled:opacity-60 disabled:cursor-wait"
                                        title={t('agentImport.tooltip')}
                                    >
                                        <CodexImportIcon className={`h-5 w-5 ${isLoadingCodexSessions || isLoadingCursorSessions || isLoadingClaudeSessions ? 'animate-spin' : ''}`} />
                                    </button>
                                )
                            },
                            {
                                id: 'new',
                                keep: 4,
                                node: (
                                    <button
                                        ref={tourNewSessionRef}
                                        type="button"
                                        onClick={() => navigate({
                                            to: '/sessions/new',
                                            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                                        })}
                                        className="session-list-new-button relative flex h-9 w-9 items-center justify-center rounded-full text-[var(--app-link)] transition-colors"
                                        title={t('sessions.new')}
                                    >
                                        <PlusIcon className="h-5 w-5" />
                                        {visibleTourStep === 'new-session' ? (
                                            <FueDot pulsing ariaLabel={t('fue.newFeatureDot')} />
                                        ) : null}
                                    </button>
                                )
                            }
                        ]}
                        api={api}
                        machineLabelsById={machineLabelsById}
                        machinesById={machinesById}
                        getBoardMatchForIssue={getBoardMatchForIssue}
                        onOpenBoardItem={handleOpenIssueBoardItem}
                        machineListState={machineListState}
                        onRetryMachines={refetchMachines}
                    />
                    )}
                    {visibleTourStep && sessionsMode === 'sessions' ? (
                        <FueCallout
                            title={tourStepCopy[visibleTourStep].title}
                            body={tourStepCopy[visibleTourStep].body}
                            anchorRef={tourStepRef[visibleTourStep]}
                            onDismiss={tour.next}
                            dismissLabel={tour.isLastStep ? t('onboarding.tour.finish') : t('onboarding.tour.next')}
                            closeAriaLabel={t('fue.closeAriaLabel')}
                            onSecondaryAction={tour.skipAll}
                            secondaryActionLabel={t('onboarding.tour.skip')}
                        />
                    ) : null}
                </div>
            </div>

            {/* Resize handle - desktop only */}
            <div
                className="sidebar-resize-handle hidden split:block shrink-0"
                data-dragging={sidebar.isDragging || undefined}
                onPointerDown={sidebar.onPointerDown}
            />

            <div className={`${hasRightPaneContent ? 'flex' : 'hidden split:flex'} relative min-w-0 flex-1 flex-col bg-[var(--app-bg)]`}>
                {isSessionsIndex ? (
                    <div className="absolute right-3 top-[calc(var(--route-safe-area-top,env(safe-area-inset-top))+0.75rem)] z-10 hidden split:block">
                        <NativeAppPromoButton />
                    </div>
                ) : null}
                {/* Upstream's collapsible-sidebar show button is deliberately NOT
                    wired here. isSessionSidebarHidden itself is NOT absent from
                    this tree — it's exported from lib/sessionNavigation.ts with
                    its own unit tests and used internally by
                    getSessionListSelectionNavigation. What's actually absent is
                    this file's own half of the state machine: no local
                    `sidebarSearch`, no call site wiring isSidebarVisible,
                    sidebarHidden, the `sidebar=hidden` search param, or the
                    showSidebar callback into THIS component — only this block
                    arrived with the tip-forward. Porting a URL-driven sidebar
                    state machine into this fork-diverged layout is a
                    feature-sized change, not a merge resolution;
                    SidebarToggle.tsx is present and ready.
                    See docs/operator/absorb-decision-ledger.md. */}
                <div className="flex-1 min-h-0">
                    {selectedBoardItem ? (
                        <BoardItemDetail
                            // Remount on item switch — local state (comment draft, the
                            // close-confirm dialog's open flag) must not bleed from the
                            // previously-selected item onto the newly-selected one.
                            key={selectedBoardItem.id}
                            item={selectedBoardItem}
                            statusOrder={boardStatusOrder}
                            onBack={() => setSelectedBoardItemId(null)}
                            onSpawn={() => handleSpawnFromBoardItem(selectedBoardItem)}
                            linkedSessionId={linkedBoardSession?.id ?? null}
                            onOpenLinkedSession={handleOpenLinkedBoardSession}
                            onRefresh={() => {
                                void refetchBoardItems()
                                refetchBoardItemComments()
                            }}
                            isRefreshing={boardItemsRefetching || boardItemCommentsRefetching}
                            onClose={() => closeBoardItem(selectedBoardItem)}
                            onReopen={() => {
                                reopenBoardItem(selectedBoardItem).catch((err) => addToast({
                                    title: t('boards.detail.reopenFailed'),
                                    body: getApiErrorMessage(err, t('dialog.error.default')),
                                    sessionId: '',
                                    url: ''
                                }))
                            }}
                            onComment={(body) => {
                                return commentOnBoardItem(selectedBoardItem, body).catch((err) => {
                                    addToast({
                                        title: t('boards.detail.commentFailed'),
                                        body: getApiErrorMessage(err, t('dialog.error.default')),
                                        sessionId: '',
                                        url: ''
                                    })
                                    throw err
                                })
                            }}
                            onEditItem={(fields) => {
                                return editBoardItem(selectedBoardItem, fields).catch((err) => {
                                    addToast({
                                        title: t('boards.detail.editFailed'),
                                        body: getApiErrorMessage(err, t('dialog.error.default')),
                                        sessionId: '',
                                        url: ''
                                    })
                                    throw err
                                })
                            }}
                            comments={boardItemComments}
                            isLoadingComments={boardItemCommentsLoading}
                            commentsError={boardItemCommentsError}
                            onSetStatus={async (status, confirmCloses) => {
                                try {
                                    await setBoardItemStatus(selectedBoardItem, status, confirmCloses)
                                } catch (err) {
                                    // A 409 naming a native status the write would
                                    // also close isn't a failure to report — it's
                                    // BoardItemDetail's own cue to show a
                                    // confirmation and retry with confirmCloses:
                                    // true, so it's rethrown rather than toasted.
                                    if (getApiErrorNativeStatusName(err)) {
                                        throw err
                                    }
                                    addToast({
                                        title: t('boards.detail.statusChangeFailed'),
                                        body: getApiErrorMessage(err, t('dialog.error.default')),
                                        sessionId: '',
                                        url: ''
                                    })
                                }
                            }}
                            assignableUsers={boardItemAssignableUsers}
                            isLoadingAssignableUsers={boardItemAssignableUsersLoading}
                            assignableUsersError={boardItemAssignableUsersError}
                            onAssigneePickerOpenChange={setAssigneePickerOpen}
                            onAssignableUsersSearchChange={setAssignableUsersSearch}
                            onSetAssignees={(addLogins, removeLogins) => {
                                setBoardItemAssignees(selectedBoardItem, addLogins, removeLogins).catch((err) => addToast({
                                    title: t('boards.detail.assigneesChangeFailed'),
                                    body: getApiErrorMessage(err, t('dialog.error.default')),
                                    sessionId: '',
                                    url: ''
                                }))
                            }}
                            isClosing={selectedBoardItem.url !== null && closingBoardItemUrls.has(selectedBoardItem.url)}
                            isReopening={selectedBoardItem.url !== null && reopeningBoardItemUrls.has(selectedBoardItem.url)}
                            isCommenting={selectedBoardItem.url !== null && commentingOnBoardItemUrls.has(selectedBoardItem.url)}
                            isEditingItem={selectedBoardItem.url !== null && editingBoardItemUrls.has(selectedBoardItem.url)}
                            isSettingStatus={selectedBoardItem.url !== null && settingBoardItemStatusUrls.has(selectedBoardItem.url)}
                            isSettingAssignees={selectedBoardItem.url !== null && settingBoardItemAssigneesUrls.has(selectedBoardItem.url)}
                        />
                    ) : (
                        <Outlet />
                    )}
                </div>
                {!isSessionsIndex && (
                    <ReopenStatus className={`pb-[calc(env(safe-area-inset-bottom)+0.25rem)] ${shouldShowSidebar ? 'split:hidden' : ''}`} />
                )}
            </div>
            </div>
            {/* Upstream addition (f288d8511 / origin/main render it at router.tsx:392);
                the fork parent had no render site, so the merge took our side for
                this region and kept only the import. Without it the component that
                calls markPromoFirstSeen() never mounts — and shouldShowPromoModal
                requires firstSeenAt — so the modal could never appear even once
                mounted. The sheet self-gates on isPhone / Telegram / dismissal. */}
            {searchDialogTrigger ? (
                <SessionList
                    sessions={sessions}
                    selectedSessionId={selectedSessionId}
                    searchDialog={{
                        shortcut: sessionSearchShortcut,
                        onClose: () => closeSearchDialog(searchDialogTrigger),
                        onCloseAutoFocus: () => {
                            const action = searchDialogTrigger.afterClose
                            searchDialogTrigger.afterClose = undefined
                            searchDialogTrigger.released = true
                            if (searchDialogTrigger.element?.isConnected) {
                                searchDialogTrigger.element.focus({ preventScroll: true })
                            }
                            action?.()
                        },
                    }}
                    onSelect={(...args) => runAfterSearchDialogCloses(searchDialogTrigger, () => handleSelectSession(...args))}
                    onNewSession={() => runAfterSearchDialogCloses(searchDialogTrigger, handleNewSession)}
                    onNewSessionInDirectory={args => runAfterSearchDialogCloses(searchDialogTrigger, () => handleNewSessionInDirectory(args))}
                    onRefresh={handleRefresh}
                    renderHeader={false}
                    isLoading={isLoading}
                    api={api}
                    machineLabelsById={machineLabelsById}
                    machinesById={machinesById}
                    machineListState={machineListState}
                    onRetryMachines={refetchMachines}
                />
            ) : null}
            <NativeAppPromoSheet enabled={isSessionsIndex} />
            {/* Multi-agent session import: Codex + Cursor + Claude tabs. */}
            <AgentSessionImportDialog
                isOpen={isSyncConfirmOpen}
                onClose={() => {
                    setIsSyncConfirmOpen(false)
                    setCodexImportWorkDirectoryOverride(null)
                    setCodexImportMachineId(null)
                }}
                flavor={importFlavor}
                onChangeFlavor={setImportFlavor}
                codexSessions={codexSessions}
                currentCodexSessionId={currentCodexSessionId}
                isLoadingCodex={isLoadingCodexSessions}
                isPendingCodex={isSyncingCodexSession}
                isRestartingCodexDesktop={isRestartingCodexDesktop}
                onConfirmCodex={handleImportCodexSessions}
                onRestartCodexDesktop={handleRestartCodexDesktop}
                onArchiveCodexSession={handleArchiveCodexSession}
                cursorSessions={cursorSessions}
                isLoadingCursor={isLoadingCursorSessions}
                isPendingCursor={isImportingCursorSessions}
                cursorLastOutcomes={cursorLastOutcomes}
                onConfirmCursor={handleImportCursorSessions}
                claudeSessions={claudeSessions}
                currentClaudeSessionId={currentClaudeSessionId}
                isLoadingClaude={isLoadingClaudeSessions}
                isPendingClaude={isSyncingClaudeSession}
                onConfirmClaude={handleImportClaudeSessions}
            />
            <ConfirmDialog
                isOpen={isDuplicateMergeConfirmOpen && duplicateSessionGroups.length > 0}
                onClose={closeDuplicateMergeDialog}
                title={t('codexSync.duplicates.confirm.title')}
                description={t('codexSync.duplicates.confirm.description')}
                confirmLabel={t('codexSync.duplicates.confirm.confirm')}
                confirmingLabel={t('codexSync.duplicates.confirm.confirming')}
                onConfirm={handleMergeDuplicateSessions}
                isPending={isMergingDuplicateSessions}
            />
        </IssueBoardLinkContext.Provider>
    )
}

function SessionsIndexPage() {
    return null
}

/**
 * Classify a thrown send error into a {message, code} pair the composer can
 * render.  `code` lets the consumer attach a recovery affordance (Reopen on
 * `session_inactive`) without re-inspecting the raw error.
 *
 * `request<T>` in the api client throws `ApiError` for !res.ok with `status`
 * and `code` parsed from the JSON body.  Older / non-JSON failures arrive as
 * plain `Error`; we surface those by their message verbatim, falling back to
 * a localized default when nothing usable is present (e.g. an aborted fetch
 * that resolved with no message).
 */
function classifySendError(
    error: unknown,
    t: (key: string) => string,
): { message: string; code: string | null } {
    if (error instanceof ApiError && error.status === 409 && error.code === 'session_inactive') {
        return { message: t('chat.sendError.sessionInactive'), code: 'session_inactive' }
    }
    if (error instanceof Error && error.message) {
        return { message: error.message, code: null }
    }
    return { message: t('chat.sendError.fallback'), code: null }
}

function SessionPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const issueBoardLink = useIssueBoardLink()
    const goBack = useAppGoBack()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const addToast = useAddToast()
    const { sessionId } = useParams({ from: '/sessions/$sessionId' })
    const { outline, log, messageId, messageQuery, pendingRequestId, focusQuestion } = useSearch({ from: '/sessions/$sessionId' })
    const {
        effectiveMessageId: effectiveInitialMessageId,
        effectiveMessageQuery: effectiveInitialMessageQuery,
        // Increments whenever the (session, message, query) target changes, so
        // re-opening the SAME search result is a NEW request rather than a
        // no-op. The hook computed it and nothing here destructured or passed
        // it on, which is why a consumed target could not be re-opened and the
        // match-navigation arrows stayed disabled for a single result.
        searchRequestId,
        consume: consumeMessageTarget,
        clear: clearConsumedMessageTarget,
    } = useConsumedMessageTarget(sessionId, messageId, messageQuery)
    const questionJumpActive = Boolean(pendingRequestId && focusQuestion)
    useEffect(() => {
        if (questionJumpActive) clearConsumedMessageTarget()
    }, [questionJumpActive, clearConsumedMessageTarget])
    const hasCompleteInitialMessageTarget = !questionJumpActive && Boolean(
        effectiveInitialMessageId?.trim() && effectiveInitialMessageQuery?.trim()
    )
    const {
        session,
        error: sessionError,
        isFetching: checkingSession,
        refetch: refetchSession,
    } = useSession(api, sessionId)
    const {
        status: cursorChatStoreStatus,
        isApplicable: cursorChatStoreApplicable,
        error: cursorChatStoreError,
        isLoading: cursorChatStoreLoading,
    } = useCursorChatStoreStatus({ api, session })
    const {
        messages,
        warning: messagesWarning,
        isSyncingTail: messagesSyncingTail,
        isCatchingUpFromCache: messagesCatchingUpFromCache,
        cachedTailFirstFrame: messagesCachedTailFirstFrame,
        isLoadingMore: messagesLoadingMore,
        hasMore: messagesHasMore,
        hasMoreNewer: messagesHasMoreNewer,
        loadMore: loadMoreMessages,
        loadNewer: loadNewerMessages,
        cancelLoadMore: cancelLoadMoreMessages,
        refetch: refetchMessages,
        loadMessageContext: loadMessageContextForSession,
        viewMode: messagesViewMode,
        messagesVersion,
        historyVersion,
        tailRevision,
        historySeekActive,
        setViewMode,
        seekToMessage,
        returnToLatest,
        jumpToTail,
        readThroughRevision,
    } = useMessages(api, sessionId, {
        skipInitialTailSync: Boolean(effectiveInitialMessageId?.trim())
    })

    // Must stay above the `if (!session)` early return below: declaring it
    // after that branch changes the hook count once session data resolves.
    const handleLoadNewerMessages = useCallback(async (
        // This absorb widened the prop to accept a plain id or null as well as
        // a resolver. useMessages.loadNewer still takes a resolver only, so
        // normalise here rather than narrowing the prop back and dropping the
        // new call shapes on the floor.
        preserveMessageId?: string | (() => string | null | undefined) | null
    ): Promise<boolean> => {
        const resolvePreserveMessageId = typeof preserveMessageId === 'function'
            ? () => preserveMessageId() ?? null
            : () => preserveMessageId ?? null
        const outcome = await loadNewerMessages(resolvePreserveMessageId)
        return outcome.kind !== 'stopped'
    }, [loadNewerMessages])

    // Tracks the most recent send the hub rejected (4xx/5xx/network), keyed
    // by the session the failed POST actually targeted (post-resolveSessionId).
    // assistant-ui clears the composer eagerly when a send is invoked, so to
    // retain the typed text on error we keep it here and hand it back to the
    // composer for restore + visual error affordance.  Keying by sessionId
    // covers the inactive-session resume race: useSendMessage can resolve
    // the target id, kick off async navigation to it, and then have the POST
    // fail before navigation completes.  Without keying, we'd restore the
    // text into the OLD session's composer and the next render would clear
    // it.  The bumped `id` still lets the composer dedupe restorations of
    // identical text.
    //
    // Store the error code so the action reflects the current shared reopen state.
    type RawSendError = {
        id: number
        text: string
        message: string
        code: string | null
        scheduledAt: number | null
        deliveryMode: MessageDeliveryMode
        mutationStarted: boolean
        restoreSuppressed: boolean
    }
    const [sendErrors, setSendErrors] = useState<Record<string, RawSendError>>({})
    const { reopenSession } = useSessionActions(api, sessionId)
    const reopening = useIsMutating({ mutationKey: sessionReopenMutationKey(sessionId), exact: true }) > 0
    const sendErrorIdRef = useRef(0)
    const clearSendError = useCallback(() => {
        setSendErrors((prev) => {
            if (!(sessionId in prev)) return prev
            const next = { ...prev }
            delete next[sessionId]
            return next
        })
    }, [sessionId])

    const suppressSendErrorRestore = useCallback((id: number) => {
        setSendErrors((prev) => {
            const current = prev[sessionId]
            if (!current || current.id !== id || current.restoreSuppressed) return prev
            return {
                ...prev,
                [sessionId]: { ...current, restoreSuppressed: true }
            }
        })
    }, [sessionId])

    // Recover the draft after a rejected send, leaving the retry to the operator (#918).
    const reopenFromErrorAffordance = async () => {
        try {
            const result = await reopenSession(async targetId => {
                await queryClient.invalidateQueries({ queryKey: queryKeys.session(targetId) })
                retargetSharePendingTransfer(sessionId, targetId)
                await transferComposerDraftThenNavigate(sessionId, targetId, () => navigate({
                    to: '/sessions/$sessionId',
                    params: { sessionId: targetId },
                    replace: true,
                    ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                }))
            })
            if (result) clearSendError()
        } catch (err) {
            addToast({
                title: t('resume.failed.title'),
                body: err instanceof Error ? err.message : t('dialog.error.default'),
                sessionId,
                url: ''
            })
        }
    }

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
    const canOfferInactiveReopen = session
        ? inactiveSessionCanResume(session, messages.length, cursorChatStoreStatus?.onDisk)
        : false
    const rawSendError = sendErrors[sessionId] ?? null
    const sendError: ComposerSendError | null = rawSendError
        ? {
            id: rawSendError.id,
            text: rawSendError.text,
            message: rawSendError.message,
            scheduledAt: rawSendError.scheduledAt,
            deliveryMode: rawSendError.deliveryMode,
            mutationStarted: rawSendError.mutationStarted,
            restoreSuppressed: rawSendError.restoreSuppressed,
            action: rawSendError.code === 'session_inactive' && canOfferInactiveReopen
                ? {
                    label: t('chat.sendError.sessionInactive.action'),
                    onClick: reopenFromErrorAffordance,
                    pending: reopening
                }
                : null
        }
        : null

    const resolvedSessionRef = useRef<{ source: string; target: Promise<string> } | null>(null)
    // Clear when the session id or active flag changes so a same-id resume
    // that later archives again cannot reuse a stale in-flight/cached resume.
    useEffect(() => {
        resolvedSessionRef.current = null
    }, [session?.id, session?.active])
    const resolveSessionId = useCallback(async (currentSessionId: string) => {
        if (!api || !session || session.active) {
            return { sessionId: currentSessionId, resumed: false }
        }
        const cached = resolvedSessionRef.current
        if (cached?.source === currentSessionId) {
            return { sessionId: await cached.target, resumed: true }
        }
        if (!inactiveSessionCanResume(session, messages.length, cursorChatStoreStatus?.onDisk)) {
            throw new ApiError(
                t('chat.sendError.sessionInactive'),
                409,
                'session_inactive',
            )
        }
        try {
            const target = api.resumeSession(currentSessionId, { permissionMode: session.permissionMode ?? undefined })
            resolvedSessionRef.current = { source: currentSessionId, target }
            return { sessionId: await target, resumed: true }
        } catch (error) {
            if (resolvedSessionRef.current?.source === currentSessionId) {
                resolvedSessionRef.current = null
            }
            const message = error instanceof Error ? error.message : t('dialog.error.default')
            addToast({
                title: t('resume.failed.title'),
                body: message,
                sessionId: currentSessionId,
                url: ''
            })
            throw new ApiError(
                t('chat.sendError.sessionInactive'),
                409,
                'session_inactive',
            )
        }
    }, [api, session, messages.length, cursorChatStoreStatus?.onDisk, t, addToast])

    const handleSessionResolved = useCallback((resolvedSessionId: string) => {
        if (session) {
            if (resolvedSessionId !== session.id) {
                retargetSharePendingTransfer(session.id, resolvedSessionId)
                seedMessageWindowFromSession(session.id, resolvedSessionId)
            }
            // A replacement session has its own state and revision sequences.
            const seed = resolvedSessionId === session.id ? session : {
                ...session,
                agentState: null,
                agentStateVersion: 0,
                contentRevision: 0,
                readState: undefined
            }
            queryClient.setQueryData(queryKeys.session(resolvedSessionId), (previous: { session?: typeof session } | undefined) => ({
                session: { ...(previous?.session ?? seed), id: resolvedSessionId, active: true }
            }))
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        }
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId: resolvedSessionId },
            replace: true
        })
        if (api) {
            void refreshSessionDetailPreservingActive(
                queryClient,
                resolvedSessionId,
                () => api.getSession(resolvedSessionId),
            )
            void syncTailMessages(api, resolvedSessionId).catch(() => {})
        }
    }, [api, navigate, queryClient, session])

    const {
        sendMessage,
        retryMessage,
        isSending,
        sendSettlement,
    } = useSendMessage(api, sessionId, {
        isSessionThinking: session?.thinking ?? false,
        onSuccess: (sentSessionId) => {
            clearDraftsAfterSend(sentSessionId, sessionId)
            // 中文注释：一旦用户已经在 Hapi 内继续这个 Codex 会话，就清除"刚从 Codex 导入"的标记。
            clearCodexImportedSession(session?.metadata?.codexSessionId)
            // 中文注释：Claude 会话同理；用户在 Hapi 内继续后清除"刚从 Claude 导入"的标记。
            clearClaudeImportedSession(session?.metadata?.claudeSessionId)
            // A successful send supersedes any previously-rendered error
            // for that session.  Other sessions' errors stay put.
            setSendErrors((prev) => {
                if (!(sentSessionId in prev)) return prev
                const next = { ...prev }
                delete next[sentSessionId]
                return next
            })
        },
        onError: (info: SendErrorInfo) => {
            sendErrorIdRef.current += 1
            const { message, code } = classifySendError(info.error, t)
            setSendErrors((prev) => ({
                ...prev,
                [info.sessionId]: {
                    id: sendErrorIdRef.current,
                    text: info.text,
                    message,
                    code,
                    scheduledAt: info.scheduledAt,
                    deliveryMode: info.deliveryMode,
                    mutationStarted: info.mutationStarted,
                    restoreSuppressed: false,
                }
            }))
        },
        resolveSessionId,
        onSessionResolved: async (resolvedSessionId, context) => {
            if (!sessionId) return undefined
            setSendErrors((prev) => migrateSuppressedSendError(prev, sessionId, resolvedSessionId))
            if (session && resolvedSessionId !== session.id) {
                retargetSharePendingTransfer(session.id, resolvedSessionId)
            }
            await transferComposerDraftThenNavigate(
                sessionId,
                resolvedSessionId,
                () => handleSessionResolved(resolvedSessionId),
                [],
                // assistant-ui clears composer text without awaiting this path;
                // keep the submitted snapshot so deferred hydration still has it.
                { textOverride: context.text },
            )
            // Cross-session resume: visible metadata may still carry source-scoped
            // upload paths, and inactive remounts hide stored files entirely.
            // Always defer so the active target can hydrate/re-upload before POST.
            const stored = await getDraftAttachments(resolvedSessionId)
            if ((context.attachments?.length ?? 0) > 0 || stored.length > 0) {
                return { deferUntilDraftHydrated: true }
            }
            return undefined
        },

        onBlocked: (reason) => {
            if (reason === 'no-api') {
                addToast({
                    title: t('send.blocked.title'),
                    body: t('send.blocked.noConnection'),
                    sessionId: sessionId ?? '',
                    url: ''
                })
            }
            // 'no-session' and 'pending' don't need toast - either invalid state or expected behavior
        }
    })

    // Get agent type from session metadata for slash commands
    const agentType = session?.metadata?.flavor ?? 'claude'
    const {
        commands: slashCommands,
        getSuggestions: getSlashSuggestions,
    } = useSlashCommands(api, sessionId, agentType)
    const {
        skills,
        getSuggestions: getSkillSuggestions,
    } = useSkills(api, sessionId)
    // Mention pool is stricter than sidebar (#1506): titled sessions only; match via sessionMatchesQuery.
    // Mentionable sessions must have conversation content (#1506).
    const { sessions: allSessions } = useSessions(api)
    const { machines: mentionMachines } = useMachines(api, true)
    const mentionMachineLabelsById = useMachineLabels(mentionMachines)
    // Same fallbacks as share picker / SessionList search.
    const resolveMentionMachineLabel = useCallback((machineId: string | null) => {
        if (machineId && mentionMachineLabelsById[machineId]) {
            return mentionMachineLabelsById[machineId]
        }
        if (machineId) {
            return machineId.slice(0, 8)
        }
        return t('machine.unknown')
    }, [mentionMachineLabelsById, t])

    const getAutocompleteSuggestions = useCallback(async (query: string) => {
        if (query.startsWith('@')) {
            const search = query.slice(1)
            // v1: plain-text expansion (same grammar as Copy reference) — #1213.
            // v2: segmented rich composer with inline session tokens — #1215.
            // Match via sessionMatchesQuery (share/sidebar); label/insert via getSessionTitle.
            const sessionHits = matchSessionsForMention(allSessions, search, {
                excludeId: sessionId,
                limit: 20,
                resolveMachineLabel: resolveMentionMachineLabel,
            }).map((s) => {
                const title = getSessionTitle(s)
                const mentionText = buildSessionReferenceText(title, s.id)
                const idPrefix = s.id.slice(0, 8)
                return {
                    key: `session:${s.id}`,
                    text: mentionText,
                    label: `@${title || idPrefix}`,
                    description: s.active
                        ? `Session · ${idPrefix} · active`
                        : `Session · ${idPrefix}`,
                    // Rich composer atom; textarea path still inserts `text` prose.
                    sessionMention: { id: s.id, title: title || idPrefix },
                }
            })

            const fileHits: Suggestion[] = []
            if ((agentType === 'codex' || agentType === 'copilot') && api && sessionId) {
                const response = await api.searchSessionFiles(sessionId, search, 50)
                if (response.success && response.files) {
                    for (const file of response.files) {
                        // Codex App Server expects @"path"; Copilot CLI uses @path (relative preferred).
                        const mentionText = agentType === 'copilot'
                            ? `@${file.fullPath}`
                            : `@"${file.fullPath.replace(/(["\\])/g, '\\$1')}"`
                        fileHits.push({
                            key: mentionText,
                            text: mentionText,
                            label: `@${file.fileName}`,
                            description: file.filePath || file.fullPath,
                        })
                    }
                }
            }

            return [...sessionHits, ...fileHits]
        }
        if (query.startsWith('$')) {
            return await getSkillSuggestions(query)
        }
        return await getSlashSuggestions(query)
    }, [
        agentType,
        api,
        sessionId,
        allSessions,
        resolveMentionMachineLabel,
        getSkillSuggestions,
        getSlashSuggestions,
    ])

    const refreshSelectedSession = useCallback(async () => {
        await Promise.all([
            refetchSession(),
            refetchMessages(),
        ])
    }, [refetchMessages, refetchSession])

    const handleInitialOutlineConsumed = useCallback(() => {
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            replace: true,
        })
    }, [navigate, sessionId])

    const handleInitialSessionLogConsumed = useCallback(() => {
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            replace: true,
        })
    }, [navigate, sessionId])

    const handleInitialPendingRequestConsumed = useCallback(() => {
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, sessionId])

    const handleInitialMessageConsumed = useCallback(() => {
        if (messageId) {
            consumeMessageTarget()
        }
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [consumeMessageTarget, messageId, navigate, sessionId])

    const handleSearchTargetDismissed = useCallback(() => {
        clearConsumedMessageTarget()
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [clearConsumedMessageTarget, navigate, sessionId])

    const handleSearchMessage = useCallback((messageId: string, messageQuery: string) => {
        clearConsumedMessageTarget()
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            search: {
                messageId,
                messageQuery,
            },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [clearConsumedMessageTarget, navigate, sessionId])

    if (!session) {
        if (sessionError) {
            return (
                <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center">
                    <div className="text-sm font-medium text-[var(--app-fg)]">Session unavailable</div>
                    <div className="max-w-md text-xs text-[var(--app-hint)]">{sessionError}</div>
                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={() => navigate({ to: '/sessions', replace: true })}
                            className="rounded-md border border-[var(--app-border)] px-3 py-1.5 text-sm text-[var(--app-fg)] hover:bg-[var(--app-secondary-bg)]"
                        >
                            Back to sessions
                        </button>
                        <button
                            type="button"
                            onClick={() => { void refetchSession() }}
                            className="rounded-md bg-[var(--app-button)] px-3 py-1.5 text-sm text-[var(--app-button-text)]"
                        >
                            Retry
                        </button>
                    </div>
                </div>
            )
        }
        return (
            <div className="flex-1 flex items-center justify-center p-4">
                <LoadingState label="Loading session…" className="text-sm" />
            </div>
        )
    }

    const linkedIssueBoardMatch = (() => {
        if (!issueBoardLink) return null
        const linkedIssue = getLinkedGithubIssue(session.metadata)
        return linkedIssue ? issueBoardLink.getBoardMatchForIssue(linkedIssue) : null
    })()

    return (
        <SessionChat
            checkingSession={checkingSession}
            readThroughRevision={readThroughRevision}
            api={api}
            session={session}
            cursorChatOnDisk={cursorChatStoreStatus?.onDisk}
            reopenDisabledReason={cursorReopenDisabledReason}
            reopenHint={cursorReopenUnverifiedHint}
            messages={messages}
            messagesWarning={messagesWarning}
            hasMoreMessages={messagesHasMore}
            hasMoreNewerMessages={messagesHasMoreNewer}
            isSyncingTail={messagesSyncingTail}
            isCatchingUpFromCache={messagesCatchingUpFromCache}
            cachedTailFirstFrame={messagesCachedTailFirstFrame}
            isLoadingMoreMessages={messagesLoadingMore}
            isSending={isSending}
            sendSettlement={sendSettlement}
            viewMode={messagesViewMode}
            messagesVersion={messagesVersion}
            historyVersion={historyVersion}
            tailRevision={tailRevision}
            historySeekActive={historySeekActive}
            onBack={goBack}
            onRefresh={refreshSelectedSession}
            onLoadMore={loadMoreMessages}
            onLoadNewer={handleLoadNewerMessages}
            onCancelLoadMore={cancelLoadMoreMessages}
            onSend={sendMessage}
            linkedIssueBoardMatch={linkedIssueBoardMatch}
            onOpenBoardItem={issueBoardLink?.onOpenBoardItem}
            resolveSessionIdForUpload={async (id) => (await resolveSessionId(id)).sessionId}
            onUploadSessionResolved={handleSessionResolved}
            onViewModeChange={setViewMode}
            onSeekToMessage={seekToMessage}
            onReturnToLatest={returnToLatest}
            onJumpToTail={jumpToTail}
            onRetryMessage={retryMessage}
            autocompleteSuggestions={getAutocompleteSuggestions}
            availableSlashCommands={slashCommands}
            sendError={sendError}
            onClearSendError={clearSendError}
            onSuppressSendErrorRestore={suppressSendErrorRestore}
            initialOutlineOpen={outline}
            onInitialOutlineConsumed={handleInitialOutlineConsumed}
            initialPendingRequestId={pendingRequestId}
            focusInitialQuestion={focusQuestion}
            onInitialPendingRequestConsumed={handleInitialPendingRequestConsumed}
            initialSessionLogOpen={log}
            onInitialSessionLogConsumed={handleInitialSessionLogConsumed}
            initialTargetMessageId={effectiveInitialMessageId}
            initialTargetMessageQuery={effectiveInitialMessageQuery}
            searchRequestId={searchRequestId}
            onLoadMessageContext={loadMessageContextForSession}
            onInitialTargetConsumed={handleInitialMessageConsumed}
            onSearchTargetDismissed={handleSearchTargetDismissed}
            onSearchMessage={handleSearchMessage}
            onAbortRestore={(text) => {
                sendErrorIdRef.current += 1
                setSendErrors((prev) => ({
                    ...prev,
                    [sessionId]: {
                        id: sendErrorIdRef.current,
                        text,
                        message: t('chat.sendError.aborted'),
                        code: 'abort',
                        scheduledAt: null,
                        deliveryMode: 'queue',
                        mutationStarted: true,
                        restoreSuppressed: false
                    }
                }))
            }}
        />
    )
}

function SessionDetailRoute() {
    const { api } = useAppContext()
    const pathname = useLocation({ select: location => location.pathname })
    const { sessionId } = useParams({ from: '/sessions/$sessionId' })
    const navigate = useNavigate()
    const { session, notFound: sessionNotFound } = useSession(api, sessionId)
    useSessionBrowserTitle(session)
    const basePath = `/sessions/${sessionId}`
    const isChat = pathname === basePath || pathname === `${basePath}/`
    const supersedingSessionId = getSupersedingSessionId(sessionId, session?.metadata)
    const observedSessionRef = useRef<{
        sessionId: string
        supersedingSessionId: string | null
    } | null>(null)

    useEffect(() => {
        if (!session) {
            return
        }
        const shouldFollow = shouldFollowSupersedingSession(
            observedSessionRef.current,
            sessionId,
            session.metadata
        )
        observedSessionRef.current = { sessionId, supersedingSessionId }
        if (!shouldFollow || !supersedingSessionId) return
        prepareFollowSupersedingSession(sessionId, supersedingSessionId)
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId: supersedingSessionId },
            replace: true
        })
    }, [navigate, session, sessionId, supersedingSessionId])

    // A merged-away id resolves to the surviving session on the hub; move the
    // URL there so SSE updates (keyed by the live id) reach this view.
    const mergedRedirectId = getMergedSessionRedirectId(sessionId, session)
    useEffect(() => {
        if (!mergedRedirectId) return
        prepareFollowSupersedingSession(sessionId, mergedRedirectId)
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId: mergedRedirectId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, mergedRedirectId, sessionId])

    useEffect(() => {
        if (!sessionNotFound) {
            return
        }
        navigate({ to: '/sessions', replace: true })
    }, [navigate, sessionNotFound, sessionId])

    if (mergedRedirectId) {
        return (
            <div className="flex-1 flex items-center justify-center p-4">
                <LoadingState label="Opening session…" className="text-sm" />
            </div>
        )
    }

    if (sessionNotFound) {
        return (
            <div className="flex-1 flex items-center justify-center p-4">
                <LoadingState label="Session not found. Returning to sessions…" className="text-sm" />
            </div>
        )
    }

    return isChat ? <SessionPage /> : <Outlet />
}

function NewSessionPage() {
    const { api } = useAppContext()
    const navigate = useNavigate()
    const goBack = useAppGoBack()
    const router = useRouter()
    const queryClient = useQueryClient()
    const { machines, isLoading: machinesLoading, error: machinesError } = useMachines(api, true)
    const { t } = useTranslation()
    const addToast = useAddToast()
    const { directory: initialDirectory, machineId: initialMachineId, shareTransferId, briefingId } = newSessionRoute.useSearch()

    // Peek, not take — `handleChooseFolder` can round-trip through /browse
    // and back to this same route with the same briefingId before the
    // session is created, remounting this component each time.
    const briefing = useMemo(
        () => briefingId ? peekBoardSpawnBriefing(briefingId, api?.getReadStateScope() ?? null) : null,
        [briefingId, api]
    )

    // Set synchronously (before the success navigate) so the generic
    // abandonment cleanup below skips the success path — `handleSuccess`
    // handles shareTransferId/briefingId itself, and differently: it marks
    // the share transfer as *completed into this session* (setSharePendingTransfer),
    // not deleted, so the receiving flow can still look it up. Deleting it
    // out from under that on the same navigate() call would break it.
    const spawnedRef = useRef(false)

    // Abandoning the spawn flow — by any means — must clean up the stash, or
    // a to-do item's briefing (private board content; the whole reason this
    // travels via sessionStorage instead of the URL) sits there indefinitely
    // and a later browser Forward can resurrect it in the composer (hapi#238
    // Codex review, two passes: the first only covered the explicit Cancel/
    // header-Back buttons, missing browser/device back-driven abandonment
    // entirely, since neither button's onClick runs for that). Subscribing
    // to the router's own navigation event covers every abandonment path
    // uniformly — explicit buttons, a toast/link click elsewhere, and
    // browser-history navigation alike — the same mechanism already proven
    // for exiting To-Do mode on any session-targeting navigation. `/browse`
    // is excluded: `handleChooseFolder`'s round-trip through it and back is
    // a deliberate continuation of this same spawn, not an abandonment.
    useEffect(() => {
        return router.subscribe('onBeforeNavigate', (event) => {
            if (spawnedRef.current) return
            const toSearch = event.toLocation.search as { briefingId?: unknown; shareTransferId?: unknown }
            if (!isAbandoningSpawnFlow('/sessions/new', event.toLocation.pathname, { briefingId, shareTransferId }, toSearch)) return
            if (shareTransferId) void deleteShareTransfer(shareTransferId)
            if (briefingId) clearBoardSpawnBriefing(briefingId)
        })
    }, [router, shareTransferId, briefingId])

    const handleCancel = useCallback(() => {
        navigate({
            to: '/sessions',
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate])

    // The header Back button calls the generic goBack (browser-history-aware,
    // not a hardcoded /sessions navigate) rather than handleCancel.
    const handleHeaderBack = useCallback(() => {
        goBack()
    }, [goBack])

    // Fires only for a genuine fresh spawn (NewSession's `onSessionCreated`,
    // its plain-create success path) — NOT the other three success paths
    // NewSession shares the same /sessions/new route with (Codex duplicate-
    // merge redirect, Codex-import resume, Pi-import reopen). Those are
    // unrelated operator actions reachable from the same page a board-spawn
    // navigated to; delivering the board's briefing to whatever session they
    // produce would send the wrong content to the wrong session, and the
    // duplicate-merge redirect target specifically can still be momentarily
    // inactive, which 400s on the messages route's requireActive guard
    // (Codex review, hapi#238).
    const handleBoardSpawnDelivery = useCallback((sessionId: string) => {
        if (briefing?.title && api) {
            // Without this the session keeps whatever default name it got at
            // creation — which for a board spawn is the generic briefing
            // instruction text, not the actual work (operator feedback,
            // 2026-10-27: "ensure that the title ... matches the purpose of
            // the work"). The agent can still rename it again later via its
            // own change_title tool; this just gives it a meaningful name
            // from the moment it's created instead of leaving that to chance.
            api.renameSession(sessionId, briefing.title).catch(() => {
                // Cosmetic only — the session is fully usable with its
                // default name, so this fails silently rather than adding a
                // third toast on top of the message/issue-link ones below.
            })
        }
        if (briefing?.message && api) {
            // Deliver as a real incoming message — same mechanism
            // spawn_peer/hapi-ping-peer use — instead of seeding the
            // composer draft for the operator to send themselves (operator
            // feedback, 2026-10-13: a left-unsent draft "defeats the point").
            // Fire-and-forget: a failed delivery shouldn't block the spawn
            // flow the operator is already mid-navigation through — the
            // session still exists and is usable, just without its briefing.
            // Retries through a brief session_inactive window (review
            // finding): the spawned CLI's socket can connect and send
            // session-alive slightly after the hub acks the spawn webhook,
            // so an immediate send can 409 even though the session is about
            // to be active within a second or two.
            deliverWithActivationRetry(() => api.sendMessage(sessionId, briefing.message)).catch(() => {
                addToast({
                    title: t('boards.detail.spawnMessageFailed'),
                    body: t('boards.detail.spawnMessageFailedBody'),
                    sessionId,
                    url: ''
                })
            })
        }
        const linkIssueUrl = briefing?.linkIssueUrl
        if (linkIssueUrl && api) {
            // Fire-and-forget: a failed link shouldn't block the spawn flow the
            // operator is already mid-navigation through. The session still
            // exists and is usable without its issue chip.
            api.linkIssue(sessionId, linkIssueUrl).catch(() => {
                addToast({
                    title: t('boards.detail.linkIssueFailed'),
                    body: t('boards.detail.linkIssueFailedBody', { url: linkIssueUrl }),
                    sessionId,
                    url: ''
                })
            })
        }
    }, [briefing, api, addToast, t])

    const handleSuccess = useCallback((sessionId: string) => {
        spawnedRef.current = true
        if (shareTransferId) {
            setSharePendingTransfer(shareTransferId, sessionId)
        }
        if (briefingId) {
            clearBoardSpawnBriefing(briefingId)
        }
        void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        // Replace current page with /sessions to clear spawn flow from history
        navigate({
            to: '/sessions',
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
        // Then navigate to new session
        requestAnimationFrame(() => {
            navigate({
                to: '/sessions/$sessionId',
                params: { sessionId },
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
        })
    }, [navigate, queryClient, shareTransferId, briefing, briefingId, api, addToast, t])

    const handleChooseFolder = useCallback((args: { machineId: string | null; directory: string }) => {
        // Forward the currently-selected machine so /browse opens scoped to
        // it rather than falling back to `hapi:lastMachineId`, which can
        // disagree if the user changed machines without yet creating a
        // session. Preserve shareTransferId/briefingId so a share-target or
        // to-do spawn that detours through /browse still seeds the composer
        // (and auto-links its issue) after success.
        const search: { machineId?: string; shareTransferId?: string; briefingId?: string } = {}
        if (args.machineId) search.machineId = args.machineId
        if (shareTransferId) search.shareTransferId = shareTransferId
        if (briefingId) search.briefingId = briefingId
        navigate({ to: '/browse', search })
    }, [navigate, shareTransferId, briefingId])

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex items-center gap-2 border-b border-[var(--app-border)] bg-[var(--app-bg)] p-3 pt-[calc(0.75rem+var(--route-safe-area-top,env(safe-area-inset-top)))]">
                {!isTelegramApp() && (
                    <button
                        type="button"
                        onClick={handleHeaderBack}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                    >
                        <BackIcon />
                    </button>
                )}
                <div className="flex-1 font-semibold">{t('newSession.title')}</div>
            </div>

            <div
                className="app-scroll-y flex-1 min-h-0"
                style={{ paddingBottom: 'calc(var(--app-floating-bottom-offset, 0px) + env(safe-area-inset-bottom))' }}
            >
                {machinesError ? (
                    <div className="p-3 text-sm text-red-600">
                        {machinesError}
                    </div>
                ) : null}

                <NewSession
                    api={api}
                    machines={machines}
                    isLoading={machinesLoading}
                    onCancel={handleCancel}
                    onSuccess={handleSuccess}
                    onSessionCreated={handleBoardSpawnDelivery}
                    onChooseFolder={handleChooseFolder}
                    initialDirectory={initialDirectory}
                    initialMachineId={initialMachineId}
                />
            </div>
        </div>
    )
}

function BrowsePage() {
    const { api } = useAppContext()
    const navigate = useNavigate()
    const goBack = useAppGoBack()
    const router = useRouter()
    const { machines, isLoading: machinesLoading } = useMachines(api, true)
    const { t } = useTranslation()
    const { machineId: initialMachineId, shareTransferId, briefingId } = browseRoute.useSearch()

    // Mirrors NewSessionPage's own cleanup — a to-do spawn's "Choose folder"
    // detour carries the same briefing/share-transfer into this route's own
    // search params, and abandoning from HERE (a toast click, browser back,
    // anything other than completing the round trip back to `/sessions/new`)
    // needs the same cleanup `/sessions/new` has, or the stash is orphaned
    // just as easily from this leg of the flow (Codex review).
    useEffect(() => {
        return router.subscribe('onBeforeNavigate', (event) => {
            const toSearch = event.toLocation.search as { briefingId?: unknown; shareTransferId?: unknown }
            if (!isAbandoningSpawnFlow('/browse', event.toLocation.pathname, { briefingId, shareTransferId }, toSearch)) return
            if (shareTransferId) void deleteShareTransfer(shareTransferId)
            if (briefingId) clearBoardSpawnBriefing(briefingId)
        })
    }, [router, shareTransferId, briefingId])

    const handleStartSession = useCallback((machineId: string, directory: string) => {
        navigate({
            to: '/sessions/new',
            search: {
                directory,
                machineId,
                ...(shareTransferId ? { shareTransferId } : {}),
                ...(briefingId ? { briefingId } : {}),
            },
        })
    }, [navigate, shareTransferId, briefingId])

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex items-center gap-2 border-b border-[var(--app-border)] bg-[var(--app-bg)] p-3 pt-[calc(0.75rem+var(--route-safe-area-top,env(safe-area-inset-top)))]">
                {!isTelegramApp() && (
                    <button
                        type="button"
                        onClick={goBack}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                    >
                        <BackIcon />
                    </button>
                )}
                <div className="flex-1 font-semibold">{t('browse.title')}</div>
            </div>

            <div className="flex-1 min-h-0">
                <WorkspaceBrowser
                    api={api}
                    machines={machines}
                    machinesLoading={machinesLoading}
                    onStartSession={handleStartSession}
                    initialMachineId={initialMachineId}
                />
            </div>
        </div>
    )
}

const rootRoute = createRootRoute({
    component: App,
})

const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    // Redirect while the route loads, not from a one-shot <Navigate> render:
    // a direct link like `/#hub=...&token=...` or `/?token=...` strips its
    // sign-in params with a history replace that can race the index redirect.
    // If the router settled on `/` after that race, the already-fired
    // <Navigate> rendered nothing and the app stayed blank under a `/sessions`
    // address bar. Keep search and hash so sign-in params survive until auth
    // has read and cleared them.
    beforeLoad: ({ search, location }) => {
        const hash = location.hash ? location.hash.replace(/^#/, '') : undefined
        throw redirect({ to: '/sessions', search, ...(hash ? { hash } : {}), replace: true })
    },
})

const sessionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sessions',
    // `boardItem` lives on this parent route (not a leaf route) so it
    // survives regardless of which `/sessions/*` child is actually matched —
    // Boards mode renders over whatever route was active before it was
    // toggled on, not a route of its own (operator decision: represent
    // board-item selection in router history, not component state, so
    // browser/device Back returns to the board list instead of leaving
    // Boards mode or the app entirely — Codex review, hapi#238).
    validateSearch: (search: Record<string, unknown>): { boardItem?: string } => {
        return typeof search.boardItem === 'string' ? { boardItem: search.boardItem } : {}
    },
    component: SessionsPage,
})

const sessionsIndexRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: '/',
    component: SessionsIndexPage,
})

const sessionDetailRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: '$sessionId',
    validateSearch: (search: Record<string, unknown>): { outline?: boolean; sidebar?: 'hidden'; log?: boolean; messageId?: string; messageQuery?: string; pendingRequestId?: string; focusQuestion?: boolean } => {
        const outline = search.outline === true || search.outline === 'true'
        const sidebar = search.sidebar === 'hidden' ? 'hidden' as const : undefined
        // Fork-only: `log` opens the session log pane; upstream has no such flag.
        const log = search.log === true || search.log === 'true'
        const messageTarget = normalizeMessageSearchTarget(search.messageId, search.messageQuery)
        const pendingRequestId = typeof search.pendingRequestId === 'string' && search.pendingRequestId.trim()
            ? search.pendingRequestId.trim()
            : undefined
        return {
            ...(outline ? { outline: true } : {}),
            ...(sidebar ? { sidebar } : {}),
            ...(log ? { log: true } : {}),
            ...messageTarget,
            ...(pendingRequestId ? { pendingRequestId, ...(search.focusQuestion === true || search.focusQuestion === 'true' ? { focusQuestion: true } : {}) } : {}),
        }
    },
    component: SessionDetailRoute,
})

const sessionFilesRoute = createRoute({
    getParentRoute: () => sessionDetailRoute,
    path: 'files',
    validateSearch: (search: Record<string, unknown>): { tab?: 'changes' | 'directories'; query?: string } => {
        const tabValue = typeof search.tab === 'string' ? search.tab : undefined
        const tab = tabValue === 'directories'
            ? 'directories'
            : tabValue === 'changes'
                ? 'changes'
                : undefined
        const query = typeof search.query === 'string' && search.query.length > 0
            ? search.query
            : undefined

        return {
            ...(tab ? { tab } : {}),
            ...(query ? { query } : {}),
        }
    },
    component: FilesPage,
})

const sessionTerminalRoute = createRoute({
    getParentRoute: () => sessionDetailRoute,
    path: 'terminal',
    component: TerminalPage,
})

type SessionFileSearch = {
    path: string
    staged?: boolean
    tab?: 'changes' | 'directories'
    query?: string
    origin?: 'chat'
}

const sessionFileRoute = createRoute({
    getParentRoute: () => sessionDetailRoute,
    path: 'file',
    validateSearch: (search: Record<string, unknown>): SessionFileSearch => {
        const path = typeof search.path === 'string' ? search.path : ''
        const staged = search.staged === true || search.staged === 'true'
            ? true
            : search.staged === false || search.staged === 'false'
                ? false
                : undefined

        const tabValue = typeof search.tab === 'string' ? search.tab : undefined
        const tab = tabValue === 'directories'
            ? 'directories'
            : tabValue === 'changes'
                ? 'changes'
                : undefined
        const query = typeof search.query === 'string' && search.query.length > 0
            ? search.query
            : undefined
        const origin = search.origin === 'chat' ? 'chat' : undefined

        const result: SessionFileSearch = { path }
        if (staged !== undefined) {
            result.staged = staged
        }
        if (tab !== undefined) {
            result.tab = tab
        }
        if (query !== undefined) {
            result.query = query
        }
        if (origin !== undefined) {
            result.origin = origin
        }
        return result
    },
    component: FilePage,
})

type NewSessionSearch = {
    directory?: string
    machineId?: string
    shareTransferId?: string
    // Opaque id into sessionStorage (see lib/boardSpawnBriefing.ts) — the
    // actual briefing text/issue URL never goes in the URL itself (hapi#238
    // Codex review: that leaked private board content into browser history
    // and access logs).
    briefingId?: string
}

const newSessionRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: 'new',
    validateSearch: (search: Record<string, unknown>): NewSessionSearch => {
        const result: NewSessionSearch = {}
        if (typeof search.directory === 'string' && search.directory) {
            result.directory = search.directory
        }
        if (typeof search.machineId === 'string' && search.machineId) {
            result.machineId = search.machineId
        }
        if (typeof search.shareTransferId === 'string' && search.shareTransferId) {
            result.shareTransferId = search.shareTransferId
        }
        if (typeof search.briefingId === 'string' && search.briefingId) {
            result.briefingId = search.briefingId
        }
        return result
    },
    component: NewSessionPage,
})

const browseRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/browse',
    validateSearch: (search: Record<string, unknown>): { machineId?: string; shareTransferId?: string; briefingId?: string } => {
        const result: { machineId?: string; shareTransferId?: string; briefingId?: string } = {}
        if (typeof search.machineId === 'string' && search.machineId) {
            result.machineId = search.machineId
        }
        if (typeof search.shareTransferId === 'string' && search.shareTransferId) {
            result.shareTransferId = search.shareTransferId
        }
        if (typeof search.briefingId === 'string' && search.briefingId) {
            result.briefingId = search.briefingId
        }
        return result
    },
    component: BrowsePage,
})


const overseerRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/overseer',
    component: OverseerConsolePage,
})

const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    component: SettingsLayout,
})

const settingsIndexRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: '/',
    component: SettingsHubPage,
})

const settingsGeneralRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'general',
    component: SettingsGeneralPage,
})

const settingsRunnerManagementRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'general/runners',
    component: SettingsRunnerManagementPage,
})

const settingsDisplayRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'display',
    component: SettingsDisplayPage,
})

const settingsChatRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'chat',
    component: SettingsChatPage,
})

const settingsVoiceRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice',
    component: SettingsVoicePage,
})

const settingsVoiceVoicesRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice/voices',
    component: SettingsVoiceVoicesPage,
})

const settingsVoiceAdvancedRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice/advanced',
    component: SettingsVoiceAdvancedPage,
})

const settingsGithubRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'github',
    component: SettingsGithubPage,
})

const settingsMachinesRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'machines',
    component: SettingsMachinesPage,
})

const settingsAboutRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'about',
    component: SettingsAboutPage,
})

const settingsStorageRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'storage',
    component: SettingsStoragePage,
})

const settingsUsageRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'usage',
    component: SettingsUsagePage,
})

// Web Share Target landing route. Service worker (`web/src/sw.ts`)
// intercepts the manifest's `POST /share` and 303-redirects here with an
// IDB transfer id. `error=ingest` is set when the SW failed to write IDB.
// Native / deep-link clients open `/share#url=&text=&title=` (fragment, not
// query) so shared content is never part of the HTTP request line.
const shareRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/share',
    validateSearch: (search: Record<string, unknown>) => parseShareSearch(search),
    component: SharePage,
})

const GardenPageLazy = lazy(() =>
    import('@/garden/GardenPage').then(m => ({ default: m.GardenPage }))
)

const gardenRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/garden',
    component: () => (
        <Suspense fallback={null}>
            <GardenPageLazy />
        </Suspense>
    ),
})

export const routeTree = rootRoute.addChildren([
    indexRoute,
    sessionsRoute.addChildren([
        sessionsIndexRoute,
        newSessionRoute,
        sessionDetailRoute.addChildren([
            sessionTerminalRoute,
            sessionFilesRoute,
            sessionFileRoute,
        ]),
    ]),
    overseerRoute,
    browseRoute,
    settingsRoute.addChildren([
        settingsIndexRoute,
        settingsGeneralRoute,
        settingsRunnerManagementRoute,
        settingsDisplayRoute,
        settingsChatRoute,
        settingsVoiceRoute,
        settingsVoiceVoicesRoute,
        settingsVoiceAdvancedRoute,
        settingsGithubRoute,
        settingsMachinesRoute,
        settingsStorageRoute,
        settingsUsageRoute,
        settingsAboutRoute,
    ]),
    shareRoute,
    gardenRoute,
])

type RouterHistory = Parameters<typeof createRouter>[0]['history']

function normalizeRouterBasepath(baseUrl: string): string {
    const normalized = baseUrl.replace(/\/+$/, '')
    return normalized || '/'
}

export function createAppRouter(history?: RouterHistory, basepath = normalizeRouterBasepath(import.meta.env.BASE_URL)) {
    return createRouter({
        routeTree,
        history,
        basepath,
        scrollRestoration: true,
        getScrollRestorationKey,
    })
}

export type AppRouter = ReturnType<typeof createAppRouter>

declare module '@tanstack/react-router' {
    interface Register {
        router: AppRouter
    }
}
