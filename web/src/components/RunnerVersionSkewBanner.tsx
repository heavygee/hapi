import { useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { cliBinaryUpdatedOnDisk, MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import {
    compareHapiVersions,
    DEFAULT_FLEET_UPGRADE_POLICY,
    machineTrailsUpgradeOffer,
    type FleetUpgradePolicy,
    type HubUpgradeOffer,
} from '@hapi/protocol/upgradeChannel'
import type { Machine } from '@/types/api'
import { useMachines } from '@/hooks/queries/useMachines'
import { useUpgradeInfo } from '@/hooks/queries/useUpgradeInfo'
import { useTranslation } from '@/lib/use-translation'
import { useAppContext } from '@/lib/app-context'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { usePlatform } from '@/hooks/usePlatform'
import { useToast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import {
    acknowledgeFleetOfferId,
    clearRunnerSkewTempDismiss,
    fleetOfferNoticeId,
    getAcknowledgedFleetOfferId,
    getRunnerSkewDismissUntil,
    isRunnerSkewMinimized,
    isRunnerSkewTempDismissed,
    runnerSkewBannerScope,
    setRunnerSkewMinimized,
    tempDismissRunnerSkew,
} from '@/lib/runnerSkewBannerState'
import { getTokenNamespace } from '@/lib/tokenNamespace'
import { ApiError, apiErrorMessage } from '@/api/client'

type RunnerSelfUpgradeStatus = 'started' | 'already-current' | 'unsupported' | 'failed'

/** Transient hub/runner gap — not a sticky red error (operator asked for silent retry). */
function isTransientUpgradeError(error: unknown): boolean {
    if (!(error instanceof ApiError)) {
        return typeof error === 'object'
            && error !== null
            && 'message' in error
            && typeof (error as { message: unknown }).message === 'string'
            && /upgrade_unavailable|upgrade_deferred|RPC is not registered/i.test((error as { message: string }).message)
    }
    if (error.code === 'upgrade_unavailable' || error.code === 'upgrade_deferred') {
        return true
    }
    return /upgrade_unavailable|upgrade_deferred|RPC is not registered/i.test(error.message)
}

function upgradeResponseStatus(response: unknown): RunnerSelfUpgradeStatus | null {
    if (!response || typeof response !== 'object') {
        return null
    }
    const status = (response as { status?: unknown }).status
    if (
        status === 'started'
        || status === 'already-current'
        || status === 'unsupported'
        || status === 'failed'
    ) {
        return status
    }
    return null
}

export function machineDisplayHost(machine: Machine): string {
    return machine.metadata?.displayName
        ?? machine.metadata?.host
        ?? machine.id
}

/** Shorten a soup tag / generation for the skew row label (#370). */
export function shortenSkewGeneration(raw: string | null | undefined): string | null {
    if (!raw) return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    // hapi-soup-v2026.12.07-4b6ed17 → 4b6ed17; tag:sha256 → tag…sha prefix
    const soup = /^hapi-soup-v[\d.]+-(.+)$/i.exec(trimmed)
    if (soup?.[1]) return soup[1].slice(0, 12)
    if (trimmed.includes(':')) {
        const [tag, digest] = trimmed.split(':', 2)
        const shortTag = shortenSkewGeneration(tag) ?? tag.slice(-7)
        return `${shortTag}:${(digest ?? '').slice(0, 8)}`
    }
    return trimmed.length > 16 ? trimmed.slice(0, 16) : trimmed
}

/**
 * Label + hint for a skewed machine row. Soup-tag offers make
 * compareHapiVersions null (non-semver); do not blame "CLI behind hub" (#370).
 * Does not change listSkewedMachines / machineTrailsUpgradeOffer.
 */
export function skewMachineVersionHint(
    machine: Machine,
    offer: HubUpgradeOffer | null,
): { versionLabel: string | null; driftHintKey: 'runner.skew.banner.upgradeCliFirst' | 'runner.skew.banner.generationBehind' } {
    const version = machine.metadata?.happyCliVersion ?? null
    const target = offer?.targetVersion ?? ''
    const generationOnly = Boolean(
        offer
        && target
        && compareHapiVersions(version ?? '0.0.0', target) === null,
    )
    if (generationOnly) {
        const installed = shortenSkewGeneration(machine.metadata?.cliArtifactGeneration)
        const wanted = shortenSkewGeneration(offer?.targetGeneration ?? offer?.soupTag ?? target)
        const versionLabel = installed && wanted
            ? ` · tip ${installed} → ${wanted}`
            : wanted
                ? ` · tip → ${wanted}`
                : null
        return { versionLabel, driftHintKey: 'runner.skew.banner.generationBehind' }
    }
    return {
        versionLabel: version ? ` · CLI ${version}` : null,
        driftHintKey: 'runner.skew.banner.upgradeCliFirst',
    }
}

/** True when the hub can auto-RPC self-upgrade for this machine. */
export function machineCanAutoUpgrade(machine: Machine): boolean {
    if (machine.metadata?.versionHandoffDisabled === true) {
        return false
    }
    return (machine.metadata?.capabilities ?? []).includes(MACHINE_CAPABILITIES.RunnerSelfUpgrade)
}

/**
 * Tip inventory from GET /api/upgrade/offer `availablePlatforms`.
 * When the hub reports platforms, Upgrade must not claim it can pull a missing OS.
 * Empty/unknown inventory → do not block (legacy hubs / non-soup channels).
 */
export function machineHasTipArtifact(
    machine: Machine,
    availablePlatforms?: ReadonlyArray<{ platform: string; arch: string }> | null,
): boolean {
    if (!availablePlatforms || availablePlatforms.length === 0) {
        return true
    }
    const platform = machine.metadata?.platform
    if (!platform) {
        return false
    }
    const arch = machine.metadata?.arch ?? 'x64'
    return availablePlatforms.some((entry) => entry.platform === platform && entry.arch === arch)
}

export function listSkewedMachines(machines: Machine[], offer: HubUpgradeOffer | null): Machine[] {
    if (!offer) {
        return []
    }
    // Include versionHandoffDisabled (soup/rebuild-only) hosts when they trail on
    // version/capability or have a newer binary on disk so Restart stays visible.
    // Ignore generation drift for those hosts — they never write a marker.
    return machines.filter((machine) => {
        if (!machine.active) {
            return false
        }
        const handoffDisabled = machine.metadata?.versionHandoffDisabled === true
        if (machineTrailsUpgradeOffer(
            offer,
            machine.metadata?.happyCliVersion,
            machine.metadata?.capabilities,
            machine.metadata?.cliArtifactGeneration,
            {
                ignoreGenerationDrift: handoffDisabled,
                // Banner offer is browser/hub OS; compare digests only same-platform (#2857).
                machinePlatform: machine.metadata?.platform,
            },
        )) {
            return true
        }
        return handoffDisabled && cliBinaryUpdatedOnDisk(machine.metadata)
    })
}

/**
 * Machines the banner should list for the current fleet policy.
 * Under `auto`, still list every skewed host: the hub only toasts
 * `upgrade_failed` and does not expose per-machine in-flight/failed state, so
 * hiding self-upgrade-capable hosts would leave permanent failures with no
 * recovery UI. `silent` still suppresses the banner entirely.
 */
export function listBannerSkewMachines(
    machines: Machine[],
    offer: HubUpgradeOffer | null,
    policy: FleetUpgradePolicy,
): Machine[] {
    if (policy === 'silent') {
        return []
    }
    return listSkewedMachines(machines, offer)
}

/**
 * Confirm a previously auto-skewed host has actually caught up before toasting.
 * Going offline (or disappearing) is not success — keep those IDs pending.
 */
export function collectConfirmedAutoUpgradeToasts(options: {
    previousAutoSkewIds: ReadonlySet<string>
    machines: Machine[]
    offer: HubUpgradeOffer
}): { toastHosts: string[]; nextAutoSkewIds: Set<string> } {
    const nextAutoSkewIds = new Set(
        listSkewedMachines(options.machines, options.offer)
            .filter((machine) => machineCanAutoUpgrade(machine))
            .map((machine) => machine.id),
    )
    const toastHosts: string[] = []
    for (const id of options.previousAutoSkewIds) {
        if (nextAutoSkewIds.has(id)) {
            continue
        }
        const machine = options.machines.find((entry) => entry.id === id)
        if (!machine) {
            // /api/machines is online-only — absence is a disconnect, not success.
            nextAutoSkewIds.add(id)
            continue
        }
        if (!machine.active) {
            // Temporary disconnect — do not claim upgrade success.
            nextAutoSkewIds.add(id)
            continue
        }
        if (listSkewedMachines([machine], options.offer).length > 0) {
            continue
        }
        if (!machineCanAutoUpgrade(machine)) {
            // Lost self-upgrade capability without catching up — not success.
            continue
        }
        toastHosts.push(machineDisplayHost(machine))
    }
    return { toastHosts, nextAutoSkewIds }
}

/**
 * Compact, minimizable skew banner (#1084).
 * Primary action: fleet Upgrade (npm or hub-artifact). Restart is escape hatch.
 */
export function RunnerVersionSkewBanner({
    topClassName,
    stacked = false,
    inStatusStack = false,
}: {
    topClassName?: string
    /** Fork: TopFleetBanners owns fixed positioning and shares a vertical stack. */
    stacked?: boolean
    /** Upstream: rendered inside the status stack, which spaces its own children. */
    inStatusStack?: boolean
} = {}) {
    const { api, token, baseUrl } = useAppContext()
    const queryClient = useQueryClient()
    const { machines } = useMachines(api, true)
    const { info } = useUpgradeInfo(api, true)
    const { t } = useTranslation()
    const { addToast } = useToast()
    const isOnline = useOnlineStatus()
    const { haptic } = usePlatform()
    const policy = info?.policy ?? DEFAULT_FLEET_UPGRADE_POLICY
    const offer = info?.offer ?? null
    const availablePlatforms = info?.availablePlatforms ?? null
    const skewed = listBannerSkewMachines(machines, offer, policy)
    const bannerScope = runnerSkewBannerScope(baseUrl, getTokenNamespace(token))
    const offerNoticeId = offer ? fleetOfferNoticeId(offer) : null
    const [minimized, setMinimized] = useState(() => isRunnerSkewMinimized(bannerScope))
    const [dismissed, setDismissed] = useState(() => isRunnerSkewTempDismissed(bannerScope))
    const [ackedOfferId, setAckedOfferId] = useState<string | null>(() => getAcknowledgedFleetOfferId(bannerScope))
    const [appliedMinimized, setAppliedMinimized] = useState(false)
    const [busyId, setBusyId] = useState<string | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)
    const [actionInfo, setActionInfo] = useState<string | null>(null)
    const autoSkewPrimedRef = useRef(false)
    const prevAutoSkewIdsRef = useRef<Set<string>>(new Set())

    // Under auto: toast only when a previously skewed auto-eligible host is
    // still online and confirmed caught up (not merely offline / missing).
    useEffect(() => {
        if (policy !== 'auto' || !offer) {
            autoSkewPrimedRef.current = false
            prevAutoSkewIdsRef.current = new Set()
            return
        }
        if (!autoSkewPrimedRef.current) {
            autoSkewPrimedRef.current = true
            prevAutoSkewIdsRef.current = new Set(
                listSkewedMachines(machines, offer)
                    .filter((machine) => machineCanAutoUpgrade(machine))
                    .map((machine) => machine.id),
            )
            return
        }
        const { toastHosts, nextAutoSkewIds } = collectConfirmedAutoUpgradeToasts({
            previousAutoSkewIds: prevAutoSkewIdsRef.current,
            machines,
            offer,
        })
        for (const host of toastHosts) {
            addToast({
                title: t('toast.runnerUpgrade.success.title'),
                body: t('toast.runnerUpgrade.success.body', { host }),
                sessionId: '',
                url: '/',
            })
        }
        prevAutoSkewIdsRef.current = nextAutoSkewIds
    }, [policy, offer, machines, addToast, t])

    useEffect(() => {
        setMinimized(isRunnerSkewMinimized(bannerScope))
        setDismissed(isRunnerSkewTempDismissed(bannerScope))
        setAckedOfferId(getAcknowledgedFleetOfferId(bannerScope))
        setAppliedMinimized(false)
    }, [bannerScope])

    // First sighting of a tip is a baseline, not news. A later tip with no
    // remaining skew is the post-apply changelog (#296) — auto clears the
    // pending banner before anyone can read NOTES.
    useEffect(() => {
        if (!offerNoticeId) {
            return
        }
        if (getAcknowledgedFleetOfferId(bannerScope)) {
            return
        }
        acknowledgeFleetOfferId(bannerScope, offerNoticeId)
        setAckedOfferId(offerNoticeId)
    }, [offerNoticeId, bannerScope])

    useEffect(() => {
        if (!dismissed) {
            return
        }
        const remaining = Math.max(0, getRunnerSkewDismissUntil(bannerScope) - Date.now())
        if (remaining === 0) {
            clearRunnerSkewTempDismiss(bannerScope)
            setDismissed(false)
            return
        }
        const timer = window.setTimeout(() => {
            clearRunnerSkewTempDismiss(bannerScope)
            setDismissed(false)
        }, remaining)
        return () => window.clearTimeout(timer)
    }, [dismissed, bannerScope])

    const onMinimize = useCallback(() => {
        haptic.impact('light')
        setMinimized(true)
        setRunnerSkewMinimized(bannerScope, true)
    }, [haptic, bannerScope])

    const onExpand = useCallback(() => {
        haptic.impact('light')
        setMinimized(false)
        setRunnerSkewMinimized(bannerScope, false)
    }, [haptic, bannerScope])

    const onTempDismiss = useCallback(() => {
        haptic.impact('light')
        setDismissed(true)
        tempDismissRunnerSkew(bannerScope)
    }, [haptic, bannerScope])

    const onDismissApplied = useCallback(() => {
        if (!offerNoticeId) {
            return
        }
        haptic.impact('light')
        acknowledgeFleetOfferId(bannerScope, offerNoticeId)
        setAckedOfferId(offerNoticeId)
        setAppliedMinimized(false)
    }, [haptic, bannerScope, offerNoticeId])

    const refreshFleetQueries = useCallback(async () => {
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: queryKeys.machines }),
            queryClient.invalidateQueries({ queryKey: queryKeys.upgradeInfo }),
        ])
    }, [queryClient])

    const onUpgrade = useCallback(async (machine: Machine) => {
        if (!api) {
            return
        }
        haptic.impact('medium')
        setActionError(null)
        setActionInfo(null)
        setBusyId(machine.id)
        try {
            const result = await api.upgradeMachineRunner(machine.id)
            const status = upgradeResponseStatus(result.response)
            // already-current is a successful RPC that installs nothing — surface it
            // so "Upgrading…" → idle does not look like a silent failure (Teemo #1108).
            if (status === 'already-current') {
                setActionInfo(result.message || t('runner.skew.alreadyCurrent'))
            } else if (status === 'started') {
                setActionInfo(result.message || t('runner.skew.upgradeStarted'))
            } else if (result.message) {
                setActionInfo(result.message)
            }
            await refreshFleetQueries()
        } catch (error) {
            if (isTransientUpgradeError(error)) {
                // Soft info — auto machines retry on keepalive; no red sticky 503.
                setActionInfo(t('runner.skew.upgradeWaitingRpc'))
            } else {
                setActionError(apiErrorMessage(error, t('runner.skew.upgradeFailed')))
            }
        } finally {
            setBusyId(null)
        }
    }, [api, haptic, refreshFleetQueries, t])

    const onRestart = useCallback(async (machine: Machine) => {
        if (!api) {
            return
        }
        haptic.impact('medium')
        setActionError(null)
        setActionInfo(null)
        setBusyId(machine.id)
        try {
            const result = await api.restartMachineRunner(machine.id)
            if (result.message) {
                setActionInfo(result.message)
            }
            await refreshFleetQueries()
        } catch (error) {
            setActionError(apiErrorMessage(error, t('runner.skew.restartFailed')))
        } finally {
            setBusyId(null)
        }
    }, [api, haptic, refreshFleetQueries, t])

    const showAppliedNotice = skewed.length === 0
        && policy !== 'silent'
        && offerNoticeId !== null
        && ackedOfferId !== null
        && ackedOfferId !== offerNoticeId

    const topClass = topClassName ?? (isOnline ? 'top-2' : 'top-10')
    const positionClass = stacked
        ? 'relative w-full'
        : `fixed left-4 right-4 z-40 ${topClass}`

    if (showAppliedNotice && offer) {
        const appliedTag = offer.soupTag || offer.targetVersion
        if (appliedMinimized) {
            return (
                <div
                    data-testid="runner-version-applied-banner"
                    data-state="minimized"
                    className={positionClass}
                >
                    <button
                        type="button"
                        data-testid="runner-version-applied-expand"
                        onClick={() => {
                            haptic.impact('light')
                            setAppliedMinimized(false)
                        }}
                        className="w-full rounded-md border-2 border-amber-500 bg-zinc-50 px-3 py-1.5 text-left text-xs font-medium text-zinc-900 shadow dark:bg-zinc-900 dark:text-zinc-50"
                    >
                        {t('runner.skew.banner.appliedMinimized', { tag: appliedTag })}
                    </button>
                </div>
            )
        }
        return (
            <div
                data-testid="runner-version-applied-banner"
                data-state="expanded"
                role="status"
                className={`${positionClass} max-h-[40vh] overflow-y-auto rounded-lg border-2 border-amber-500 bg-zinc-50 p-3 shadow-lg dark:bg-zinc-900`}
            >
                <div className="flex items-start justify-between gap-2">
                    <p className="min-w-0 flex-1 text-sm font-semibold text-zinc-900 dark:text-zinc-50">
                        {t('runner.skew.banner.appliedTitle')}
                    </p>
                    <div className="flex shrink-0 gap-1">
                        <button
                            type="button"
                            data-testid="runner-version-applied-minimize"
                            onClick={() => {
                                haptic.impact('light')
                                setAppliedMinimized(true)
                            }}
                            className="rounded px-2 py-1 text-xs font-medium text-zinc-800 hover:bg-zinc-200/80 dark:text-zinc-100 dark:hover:bg-zinc-700"
                        >
                            {t('runner.skew.banner.minimize')}
                        </button>
                        <button
                            type="button"
                            data-testid="runner-version-applied-dismiss"
                            onClick={onDismissApplied}
                            className="rounded px-2 py-1 text-xs font-medium text-zinc-800 hover:bg-zinc-200/80 dark:text-zinc-100 dark:hover:bg-zinc-700"
                        >
                            {t('runner.skew.banner.appliedDismiss')}
                        </button>
                    </div>
                </div>
                <p
                    className="mt-1 w-full min-w-0 text-xs leading-relaxed text-zinc-700 dark:text-zinc-200"
                    data-testid="runner-version-applied-banner-body"
                >
                    {t('runner.skew.banner.appliedBody')}
                </p>
                <details
                    open
                    className="mt-2 w-full min-w-0 rounded border border-zinc-300 bg-zinc-900 open:bg-zinc-900 dark:border-zinc-600"
                    data-testid="runner-version-applied-release-notes"
                >
                    <summary className="block w-full cursor-pointer px-2 py-1 text-xs font-medium text-zinc-100">
                        {offer.soupTag
                            ? t('runner.skew.banner.whatsNewTag', { tag: offer.soupTag })
                            : t('runner.skew.banner.whatsNew')}
                    </summary>
                    <pre className="max-h-40 w-full min-w-0 overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words border-t border-zinc-700 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-zinc-100">
                        {offer.releaseNotes?.trim()
                            ? offer.releaseNotes
                            : offer.soupTag
                                ? t('runner.skew.banner.whatsNewEmpty')
                                : t('runner.skew.banner.whatsNewUnavailable')}
                    </pre>
                </details>
            </div>
        )
    }

    if (skewed.length === 0 || dismissed) {
        return null
    }

    // Three placements, because the two stacked callers have different
    // containers: TopFleetBanners lays out full-width rows, upstream's status
    // stack spaces its own children, and standalone is fixed-positioned.
    const placement = stacked
        ? 'relative w-full'
        : inStatusStack
            ? 'mx-4 mt-2 shrink-0'
            : topClassName ?? `fixed left-4 right-4 z-40 ${isOnline ? 'top-2' : 'top-10'}`
    const hosts = skewed.map(machineDisplayHost).join(', ')

    if (minimized) {
        return (
            <div
                data-testid="runner-version-skew-banner"
                data-state="minimized"
                className={placement}
            >
                <button
                    type="button"
                    data-testid="runner-version-skew-expand"
                    onClick={onExpand}
                    className="w-full rounded-md border-2 border-amber-500 bg-zinc-50 px-3 py-1.5 text-left text-xs font-medium text-zinc-900 shadow dark:bg-zinc-900 dark:text-zinc-50"
                >
                    {t('runner.skew.banner.minimized', { count: skewed.length, hosts })}
                </button>
            </div>
        )
    }

    // Amber border = attention signal only. Surfaces/text are zinc so NOTES
    // stay readable — amber-50/amber-900 was unreadable taupe-on-tan.
    return (
        <div
            data-testid="runner-version-skew-banner"
            data-state="expanded"
            role="alert"
            className={`${placement} max-h-[40vh] overflow-y-auto rounded-lg border-2 border-amber-500 bg-amber-50 p-3 shadow-lg dark:bg-amber-950/90`}
        >
            <div className="flex items-start justify-between gap-2">
                <p className="min-w-0 flex-1 text-sm font-semibold text-zinc-900 dark:text-zinc-50">
                    {policy === 'auto'
                        ? t('runner.skew.banner.autoProblemTitle', { count: skewed.length })
                        : t('runner.skew.banner.summaryTitle', { count: skewed.length })}
                </p>
                <div className="flex shrink-0 gap-1">
                    <button
                        type="button"
                        data-testid="runner-version-skew-minimize"
                        onClick={onMinimize}
                        className="rounded px-2 py-1 text-xs font-medium text-zinc-800 hover:bg-zinc-200/80 dark:text-zinc-100 dark:hover:bg-zinc-700"
                    >
                        {t('runner.skew.banner.minimize')}
                    </button>
                    <button
                        type="button"
                        data-testid="runner-version-skew-dismiss"
                        onClick={onTempDismiss}
                        className="rounded px-2 py-1 text-xs font-medium text-zinc-800 hover:bg-zinc-200/80 dark:text-zinc-100 dark:hover:bg-zinc-700"
                    >
                        {t('runner.skew.banner.dismissTemp')}
                    </button>
                </div>
            </div>

            {/* Full banner width — body must not share the title row with Minimize/Snooze
                or mobile leaves a dead column beside the prose (same class of bug as NOTES). */}
            <p
                className="mt-1 w-full min-w-0 text-xs leading-relaxed text-zinc-700 dark:text-zinc-200"
                data-testid="runner-version-skew-banner-body"
            >
                {policy === 'auto'
                    ? t('runner.skew.banner.autoProblemBody')
                    : t('runner.skew.banner.summaryBody')}
            </p>

            {/* Full banner width — must sit outside the title/actions flex row or mobile
                shrink-wraps NOTES beside Minimize/Snooze (~half width).
                Dark code-block surface: never amber-on-amber for long NOTES. */}
            <details
                className="mt-2 w-full min-w-0 rounded border border-zinc-300 bg-zinc-900 open:bg-zinc-900 dark:border-zinc-600"
                data-testid="runner-version-skew-release-notes"
            >
                <summary className="block w-full cursor-pointer px-2 py-1 text-xs font-medium text-zinc-100">
                    {offer?.soupTag
                        ? t('runner.skew.banner.whatsNewTag', { tag: offer.soupTag })
                        : t('runner.skew.banner.whatsNew')}
                </summary>
                <pre className="max-h-40 w-full min-w-0 overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words border-t border-zinc-700 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-zinc-100">
                    {offer?.releaseNotes?.trim()
                        ? offer.releaseNotes
                        : offer?.soupTag
                            ? t('runner.skew.banner.whatsNewEmpty')
                            : t('runner.skew.banner.whatsNewUnavailable')}
                </pre>
            </details>

            <ul className="mt-2 space-y-2">
                {skewed.map((machine) => {
                    const host = machineDisplayHost(machine)
                    const { versionLabel, driftHintKey } = skewMachineVersionHint(machine, offer ?? null)
                    const newerOnDisk = cliBinaryUpdatedOnDisk(machine.metadata)
                    const handoffDisabled = machine.metadata?.versionHandoffDisabled === true
                    const supervisedRestart = machine.metadata?.supervisedRestart === true
                    const supportsSelfUpgrade = (machine.metadata?.capabilities ?? [])
                        .includes(MACHINE_CAPABILITIES.RunnerSelfUpgrade)
                    const tipHasArtifact = machineHasTipArtifact(machine, availablePlatforms)
                    const busy = busyId === machine.id
                    // Upgrade owns package+handoff relaunch. Restart is stop-only and is
                    // only safe when an external supervisor (HAPI_RUNNER_SUPERVISED=1) will relaunch.
                    // Legacy runners without RunnerSelfUpgrade cannot receive the RPC.
                    // Tip inventory: do not enable Upgrade when soup tip lacks this OS (#284).
                    const canUpgrade = !handoffDisabled && supportsSelfUpgrade && tipHasArtifact
                    const canRestart = supervisedRestart && newerOnDisk
                    const upgradeDisabledTitle = handoffDisabled
                        ? t('runner.skew.banner.upgradeNeedsHandoff')
                        : !supportsSelfUpgrade
                            ? t('runner.skew.banner.upgradeNeedsManual')
                            : !tipHasArtifact
                                ? t('runner.skew.banner.upgradeNeedsPlatform')
                                : undefined
                    const restartDisabledTitle = !supervisedRestart
                        ? t('runner.skew.banner.restartNeedsSupervisor')
                        : !newerOnDisk
                            ? t('runner.skew.banner.restartNeedsNewerBinary')
                            : undefined
                    return (
                        <li
                            key={machine.id}
                            className="rounded border border-zinc-300 bg-white p-2 dark:border-zinc-600 dark:bg-zinc-800"
                            data-testid={`runner-version-skew-banner-${machine.id}`}
                        >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="min-w-0 text-xs text-zinc-900 dark:text-zinc-50">
                                    <span className="font-medium">{host}</span>
                                    {versionLabel}
                                    <span className="ml-1 text-zinc-600 dark:text-zinc-300">
                                        {handoffDisabled
                                            ? t('runner.skew.banner.handoffDisabledHint')
                                            : !supportsSelfUpgrade
                                                ? t('runner.skew.banner.legacyRunnerHint')
                                                : !tipHasArtifact
                                                    ? t('runner.skew.banner.platformMissingHint')
                                                    : newerOnDisk
                                                        ? t('runner.skew.banner.binaryUpdatedHint')
                                                        : t(driftHintKey)}
                                    </span>
                                </div>
                                <div className="flex shrink-0 gap-1">
                                    <button
                                        type="button"
                                        data-testid={`runner-version-skew-upgrade-${machine.id}`}
                                        disabled={!canUpgrade || busy}
                                        title={canUpgrade ? undefined : upgradeDisabledTitle}
                                        onClick={() => void onUpgrade(machine)}
                                        className="rounded bg-zinc-900 px-2 py-1 text-xs font-medium text-zinc-50 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                                    >
                                        {busy && canUpgrade ? t('runner.skew.banner.upgrading') : t('runner.skew.banner.upgrade')}
                                    </button>
                                    <button
                                        type="button"
                                        data-testid={`runner-version-skew-restart-${machine.id}`}
                                        disabled={!canRestart || busy}
                                        title={canRestart ? undefined : restartDisabledTitle}
                                        onClick={() => void onRestart(machine)}
                                        className="rounded border border-zinc-400 px-2 py-1 text-xs font-medium text-zinc-900 disabled:opacity-50 dark:border-zinc-500 dark:text-zinc-50"
                                    >
                                        {t('runner.skew.banner.restart')}
                                    </button>
                                </div>
                            </div>
                        </li>
                    )
                })}
            </ul>

            {actionError ? (
                <p className="mt-2 text-xs text-red-700 dark:text-red-300" data-testid="runner-version-skew-action-error">
                    {actionError}
                </p>
            ) : null}
            {actionInfo && !actionError ? (
                <p className="mt-2 text-xs text-zinc-700 dark:text-zinc-200" data-testid="runner-version-skew-action-info">
                    {actionInfo}
                </p>
            ) : null}

            <p className="mt-2 text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                {t('runner.skew.banner.handoffHint')}
            </p>
        </div>
    )
}
