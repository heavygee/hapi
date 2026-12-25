import { createConfiguration, type ConfigSource } from './configuration'
import { clearNameOnceTitleLocks } from './config/clearNameOnceTitleLocks'
import { Store } from './store'
import { SyncEngine, type SyncEvent } from './sync/syncEngine'
import { NotificationHub } from './notifications/notificationHub'
import type { NotificationChannel } from './notifications/notificationTypes'
import { HappyBot } from './telegram/bot'
import { startWebServer } from './web/server'
import { readAgentTitlePolicy } from './config/agentTitlePolicy'
import { startGithubCredentialRecheckTimer } from './config/githubCredential'
import { getOrCreateHubId } from './config/hubId'
import { getOrCreateJwtSecret } from './config/jwtSecret'
import { getOrCreateOwnerId } from './config/ownerId'
import { createSocketServer } from './socket/server'
import { SSEManager } from './sse/sseManager'
import { getOrCreateVapidKeys } from './config/vapidKeys'
import { PushService } from './push/pushService'
import { PushNotificationChannel } from './push/pushNotificationChannel'
import { FcmService } from './fcm/fcmService'
import { FcmNotificationChannel } from './fcm/fcmNotificationChannel'
import { resolveAndroidPushConfig } from './fcm/androidPushConfig'
import { AndroidRelayService } from './fcm/androidRelayService'
import { ApnsClient } from './push-ios/apnsClient'
import { RelayClient } from './push-native/relayClient'
import { IosPushService } from './push-ios/iosPushService'
import { IosPushNotificationChannel } from './push-ios/iosPushChannel'
import { resolveIosPushConfig } from './push-ios/iosPushConfig'
import { VisibilityTracker } from './visibility/visibilityTracker'
import { TunnelManager } from './tunnel'
import { refreshRejectedRelayAuthKey, resolveRelayAuthKey } from './tunnel/relayAuth'
import { waitForTunnelTlsReady } from './tunnel/tlsGate'
import { ServerChanChannel } from './serverchan/channel'
import { findMonorepoRoot, defaultHubPackageRoot, resolveUpgradeOffer, setConfiguredUpgradeTargetVersion } from './upgrade/resolveUpgradeOffer'
import { ensureCliArtifact, isTransientArtifactBuildFailure, resolveArtifactSourceFingerprint, retainArtifactOffer } from './upgrade/cliArtifact'
import {
    attachSoupTipKnowledge,
    ensureSoupCliArtifact,
    preferPublishedSoupTip,
    readPublishedSoupTip,
    readSoupReleaseNotes,
    soupTipGeneration,
    soupTipToUpgradeOffer,
} from './upgrade/soupArtifact'
import {
    attachSoupTipKnowledgeFromFetchCache,
    refreshFetchedSoupReleaseNotes,
} from './upgrade/soupReleaseNotesFetch'
import {
    resolveUpstreamSealConfig,
    startUpstreamSealSubscriber,
    type UpstreamSealSubscriber,
} from './upgrade/upstreamSeal'
import { readSettings } from './config/settings'
import { getFleetUpgradePolicy, initFleetUpgradePolicy } from './upgrade/fleetUpgradePolicy'
import { registerEnvFleetUpgradeAlertWebhook } from './upgrade/fleetUpgradeNotify'
import { initFleetUpgradeCurrency } from './upgrade/fleetUpgradeCurrency'
import { tickHubLocalLayerBSchedule } from './upgrade/hubLayerBRuntime'
import QRCode from 'qrcode'
import type { Server as BunServer } from 'bun'
import type { WebSocketData } from '@socket.io/bun-engine'

/** Format config source for logging */
function formatSource(source: ConfigSource | 'generated'): string {
    switch (source) {
        case 'env':
            return 'environment'
        case 'file':
            return 'settings.json'
        case 'default':
            return 'default'
        case 'generated':
            return 'generated'
    }
}

type RelayFlagSource = 'default' | '--relay' | '--no-relay'

function resolveRelayFlag(args: string[]): { enabled: boolean; source: RelayFlagSource } {
    let enabled = false
    let source: RelayFlagSource = 'default'

    for (const arg of args) {
        if (arg === '--relay') {
            enabled = true
            source = '--relay'
        } else if (arg === '--no-relay') {
            enabled = false
            source = '--no-relay'
        }
    }

    return { enabled, source }
}

function normalizeOrigin(value: string): string {
    const trimmed = value.trim()
    if (!trimmed) {
        return ''
    }
    try {
        return new URL(trimmed).origin
    } catch {
        return trimmed
    }
}

function normalizeOrigins(origins: string[]): string[] {
    const normalized = origins
        .map(normalizeOrigin)
        .filter(Boolean)
    if (normalized.includes('*')) {
        return ['*']
    }
    return Array.from(new Set(normalized))
}

function mergeCorsOrigins(base: string[], extra: string[]): string[] {
    if (base.includes('*') || extra.includes('*')) {
        return ['*']
    }
    const merged = new Set<string>()
    for (const origin of base) {
        merged.add(origin)
    }
    for (const origin of extra) {
        merged.add(origin)
    }
    return Array.from(merged)
}

export interface HubInstance {
    stop(): Promise<void>
}

export interface StartHubOptions {
    args?: string[]
    /** CLI package version (e.g. from `@twsxtd/hapi` package.json) for fleet upgrade offers. */
    cliVersion?: string
}

export async function startHub(options: StartHubOptions = {}): Promise<HubInstance> {
    console.log('HAPI Hub starting...')

    let syncEngine: SyncEngine | null = null
    let happyBot: HappyBot | null = null
    let webServer: BunServer<WebSocketData> | null = null
    let sseManager: SSEManager | null = null
    let visibilityTracker: VisibilityTracker | null = null
    let notificationHub: NotificationHub | null = null
    let tunnelManager: TunnelManager | null = null
    let upstreamSealSubscriber: UpstreamSealSubscriber | null = null
    let disposeFleetUpgradeAlertWebhook: (() => void) | null = null
    let stopGithubCredentialRecheck: (() => void) | null = null

    let cachedUpgradeOffer: {
        at: number
        platform: string
        arch: string
        offer: ReturnType<typeof resolveUpgradeOffer>
    } | null = null
    const UPGRADE_OFFER_TTL_MS = 30_000
    /**
     * Resolve offer for a runner platform/arch (#284). Hub-OS default stays
     * cached; cross-platform requests never reuse the hub-OS artifact cache
     * and never poison it (win32 prep must not become the GET default).
     */
    const resolveCurrentUpgradeOffer = (
        platform: string = process.platform,
        arch: string = process.arch,
    ) => {
        const now = Date.now()
        if (
            cachedUpgradeOffer
            && now - cachedUpgradeOffer.at < UPGRADE_OFFER_TTL_MS
            && cachedUpgradeOffer.platform === platform
            && cachedUpgradeOffer.arch === arch
        ) {
            // Bust notes-less cache when tip NOTES appeared after the cache fill
            // (refill / manual drop / fleet-latest preference) — #304 follow-up.
            // Knowledge path (#335) also refreshes channel=off offers that gained
            // tip identity after cache fill.
            const cached = cachedUpgradeOffer.offer
            if (!cached.releaseNotes?.trim() || !cached.soupTag?.trim()) {
                const tipNow = readPublishedSoupTip()
                if (tipNow && (
                    tipNow.releaseNotes?.trim()
                    || (tipNow.tag && !cached.soupTag?.trim())
                )) {
                    cachedUpgradeOffer = null
                } else if (!tipNow) {
                    const filled = attachSoupTipKnowledgeFromFetchCache(cached, null)
                    if (filled.soupTag?.trim() && filled.releaseNotes?.trim()) {
                        cachedUpgradeOffer = { ...cachedUpgradeOffer, offer: filled }
                        return filled
                    }
                    return cached
                } else {
                    return cached
                }
            } else {
                return cached
            }
        }
        const offer = resolveUpgradeOffer({
            hubPackageRoot: defaultHubPackageRoot(),
            execPath: process.execPath,
            targetVersion: options.cliVersion,
        })
        // Hard kill switch beats soup preference — runners only see the offer
        // channel, so overlaying hub-artifact here would re-arm auto installs
        // despite HAPI_UPGRADE_CHANNEL=off (#360 P1). Tip identity + notes are
        // knowledge-only and must still reach the banner (#335).
        if (offer.channel === 'off') {
            const tip = readPublishedSoupTip()
            let withKnowledge = attachSoupTipKnowledge(offer, tip)
            if (!tip) {
                withKnowledge = attachSoupTipKnowledgeFromFetchCache(withKnowledge, null)
                void refreshFetchedSoupReleaseNotes().then((fetched) => {
                    if (fetched) {
                        cachedUpgradeOffer = null
                    }
                })
            }
            cachedUpgradeOffer = { at: now, platform, arch, offer: withKnowledge }
            return withKnowledge
        }
        // Estate soup tip wins over live-tree fingerprint: policy=auto must
        // not stomp a just-published hapi-soup-v* with hapi-0.<semver>-<fp>.
        // Layer A single-exe pets often detect as npm; still overlay the sealed
        // tip so offer.releaseNotes / soupTag reach the applied banner (#304).
        if (preferPublishedSoupTip()) {
            const tip = readPublishedSoupTip()
            if (tip) {
                const soupOffer = soupTipToUpgradeOffer(tip, platform, arch, offer)
                if (soupOffer?.artifact) {
                    cachedUpgradeOffer = { at: now, platform, arch, offer: soupOffer }
                    return soupOffer
                }
                if (soupOffer && !soupOffer.artifact) {
                    // Tip identity without bytes for this platform — never hand
                    // back the hub-OS linux artifact as a substitute.
                    console.warn(
                        `[fleet-upgrade] soup tip ${tip.tag} has no binary for `
                        + `${platform}/${arch}`,
                    )
                    cachedUpgradeOffer = { at: now, platform, arch, offer: soupOffer }
                    return soupOffer
                }
                if (platform === process.platform && arch === process.arch) {
                    console.warn(
                        `[fleet-upgrade] soup tip ${tip.tag} present but no binary for `
                        + `${platform}/${arch}; falling back to source fingerprint`,
                    )
                }
            }
        }
        // Cross-platform request with no soup tip binary: do not compile a
        // fingerprint offer that still lacks a matching artifact.
        if (platform !== process.platform || arch !== process.arch) {
            const cross: ReturnType<typeof resolveUpgradeOffer> = {
                ...offer,
                artifact: undefined,
            }
            cachedUpgradeOffer = { at: now, platform, arch, offer: cross }
            return cross
        }
        if (offer.channel === 'hub-artifact' && !offer.targetGeneration) {
            const monorepoRoot = findMonorepoRoot(defaultHubPackageRoot())
            if (monorepoRoot) {
                try {
                    offer.targetGeneration = resolveArtifactSourceFingerprint(monorepoRoot)
                } catch (error) {
                    if (!isTransientArtifactBuildFailure(error)) {
                        throw error
                    }
                    console.warn('[fleet-upgrade] source is changing; deferring generation fingerprint')
                }
            }
        }
        cachedUpgradeOffer = { at: now, platform, arch, offer }
        return offer
    }
    const rememberUpgradeOffer = (
        offer: ReturnType<typeof resolveUpgradeOffer>,
        platform: string = process.platform,
        arch: string = process.arch,
    ): void => {
        cachedUpgradeOffer = { at: Date.now(), platform, arch, offer }
    }
    setConfiguredUpgradeTargetVersion(options.cliVersion)
    // Load configuration (async - loads from env/file with persistence)
    const relayApiDomain = process.env.HAPI_RELAY_API || 'relay.hapi.run'
    const relayFlag = resolveRelayFlag(options.args ?? process.argv)
    const officialWebUrl = process.env.HAPI_OFFICIAL_WEB_URL || 'https://app.hapi.run'
    const config = await createConfiguration()
    const persistedSettings = await readSettings(config.settingsFile)
    initFleetUpgradePolicy({
        dataDir: config.dataDir,
        persisted: persistedSettings?.fleetUpgradePolicy,
        persistedMachinePolicies: persistedSettings?.fleetUpgradeMachinePolicies,
    })
    initFleetUpgradeCurrency({ dataDir: config.dataDir })
    const baseCorsOrigins = normalizeOrigins(config.corsOrigins)
    const relayCorsOrigin = normalizeOrigin(officialWebUrl)
    const corsOrigins = relayFlag.enabled
        ? mergeCorsOrigins(baseCorsOrigins, relayCorsOrigin ? [relayCorsOrigin] : [])
        : baseCorsOrigins

    // Display CLI API token information
    if (config.cliApiTokenIsNew) {
        console.log('')
        console.log('='.repeat(70))
        console.log('  NEW CLI_API_TOKEN GENERATED')
        console.log('='.repeat(70))
        console.log('')
        console.log(`  Token: ${config.cliApiToken}`)
        console.log('')
        console.log(`  Saved to: ${config.settingsFile}`)
        console.log('')
        console.log('='.repeat(70))
        console.log('')
    } else {
        console.log(`[Hub] CLI_API_TOKEN: loaded from ${formatSource(config.sources.cliApiToken)}`)
    }

    // Display other configuration sources
    console.log(`[Hub] HAPI_LISTEN_HOST: ${config.listenHost} (${formatSource(config.sources.listenHost)})`)
    console.log(`[Hub] HAPI_LISTEN_PORT: ${config.listenPort} (${formatSource(config.sources.listenPort)})`)
    console.log(`[Hub] HAPI_PUBLIC_URL: ${config.publicUrl} (${formatSource(config.sources.publicUrl)})`)
    console.log(`[Hub] Fleet upgrade policy: ${getFleetUpgradePolicy()}`)

    if (!config.telegramEnabled) {
        console.log('[Hub] Telegram: disabled (no TELEGRAM_BOT_TOKEN)')
    } else {
        const tokenSource = formatSource(config.sources.telegramBotToken)
        console.log(`[Hub] Telegram: enabled (${tokenSource})`)
        const notificationSource = formatSource(config.sources.telegramNotification)
        console.log(`[Hub] Telegram notifications: ${config.telegramNotification ? 'enabled' : 'disabled'} (${notificationSource})`)
    }
    if (config.serverChanSendKey) {
        const source = formatSource(config.sources.serverChanSendKey)
        const notificationSource = formatSource(config.sources.serverChanNotification)
        const backgroundOnlySource = formatSource(config.sources.serverChanBackgroundOnly)
        console.log(`[Hub] ServerChan: enabled (${source})`)
        console.log(`[Hub] ServerChan notifications: ${config.serverChanNotification ? 'enabled' : 'disabled'} (${notificationSource})`)
        console.log(`[Hub] ServerChan background-only: ${config.serverChanBackgroundOnly ? 'enabled' : 'disabled'} (${backgroundOnlySource})`)
    } else {
        console.log('[Hub] ServerChan: disabled (no SERVERCHAN_SENDKEY)')
    }

    // Display tunnel status
    if (relayFlag.enabled) {
        console.log(`[Hub] Tunnel: enabled (${relayFlag.source}), API: ${relayApiDomain}`)
    } else {
        console.log(`[Hub] Tunnel: disabled (${relayFlag.source})`)
    }

    // name_once enforcement is process-wide; load it before any metadata writes
    // (CLI reconnect uses Socket.IO + GET /cli/sessions/:id, which never hit hub-settings).
    const agentTitlePolicy = await readAgentTitlePolicy(config.dataDir)
    console.log(`[Hub] agentTitlePolicy: ${agentTitlePolicy}`)

    // Re-validate a saved GitHub credential periodically so expiry/scope
    // drift surfaces on its own rather than only at the next settings visit.
    stopGithubCredentialRecheck = startGithubCredentialRecheckTimer(config.dataDir)

    const store = new Store(config.dbPath)
    const hubId = await getOrCreateHubId()
    const jwtSecret = await getOrCreateJwtSecret()
    const vapidKeys = await getOrCreateVapidKeys(config.dataDir)
    const vapidSubject = process.env.VAPID_SUBJECT ?? 'mailto:admin@hapi.run'
    const pushService = new PushService(vapidKeys, vapidSubject, store)

    visibilityTracker = new VisibilityTracker()
    sseManager = new SSEManager(30_000, visibilityTracker)

    const socketServer = createSocketServer({
        store,
        jwtSecret,
        corsOrigins,
        getSession: (sessionId) => {
            if (syncEngine) {
                return syncEngine.getSession(sessionId) ?? null
            }
            return store.sessions.getSession(sessionId)
        },
        onWebappEvent: (event: SyncEvent) => syncEngine?.handleRealtimeEvent(event),
        onSessionAlive: (payload) => syncEngine?.handleSessionAlive(payload),
        onSessionReady: (payload) => syncEngine?.handleSessionReady(payload),
        onSessionEnd: (payload) => syncEngine?.handleSessionEnd(payload),
        onMachineAlive: (payload) => syncEngine?.handleMachineAlive(payload),
        onSessionChildExited: (payload) => syncEngine?.handleSessionChildExited(payload),
        onBackgroundTasks: (sessionId, tasks) => syncEngine?.handleBackgroundTasks(sessionId, tasks),
        onSessionActivity: (sessionId, updatedAt) => syncEngine?.recordSessionActivity(sessionId, updatedAt),
        onAgentProgress: (sessionId, at) => syncEngine?.recordAgentProgress(sessionId, at),
        onSweepImmediateQueued: (sessionId, now) => syncEngine?.sweepImmediateQueuedOnSessionEnd(sessionId, now),
        onMessagesConsumed: (sessionId) => syncEngine?.clearQueuedThinkingGrace(sessionId),
        onPromptDelivered: (sessionId, deliveredAt, steered) =>
            syncEngine?.handlePromptDelivered(sessionId, deliveredAt, steered),
        onMaintenanceTurn: (sessionId) => syncEngine?.markMaintenanceTurn(sessionId)
    })

    syncEngine = new SyncEngine(store, socketServer.io, socketServer.rpcRegistry, sseManager, {
        getUpgradeOffer: (platform, arch) => resolveCurrentUpgradeOffer(
            platform ?? process.platform,
            arch ?? process.arch,
        ),
        prepareArtifactOffer: async (offer, platform, arch) => {
            const tip = preferPublishedSoupTip()
                && offer.targetVersion.startsWith('hapi-soup-v')
                ? readPublishedSoupTip()
                : null
            const meta = tip && tip.tag === offer.targetVersion
                ? ensureSoupCliArtifact({
                    tip,
                    platform,
                    arch,
                    dataDir: config.dataDir,
                })
                : await ensureCliArtifact({
                    version: offer.targetVersion,
                    platform,
                    arch,
                    dataDir: config.dataDir,
                    hubPackageRoot: defaultHubPackageRoot(),
                })
            retainArtifactOffer(meta.sha256)
            const tipNotes = tip
                ? (tip.releaseNotes ?? readSoupReleaseNotes(tip.root))
                : undefined
            const prepared = {
                ...offer,
                // Re-read tip NOTES at prepare time — keepalive may have cached
                // a notes-less offer before Layer A refill (#304 follow-up).
                ...(tipNotes?.trim() ? { releaseNotes: tipNotes } : {}),
                // Soup tip: keep tag:sha256 so same-tag binary refills still
                // beat an installed tag-only generation (#360 P2). Live-tree
                // compiles keep the content fingerprint from ensureCliArtifact.
                targetGeneration: tip
                    ? soupTipGeneration(tip.tag, meta.sha256)
                    : meta.sourceFingerprint,
                artifact: {
                    url: `/cli/upgrade/cli-artifact?sha256=${encodeURIComponent(meta.sha256)}`,
                    sha256: meta.sha256,
                    platform: meta.platform,
                    arch: meta.arch,
                    sizeBytes: meta.sizeBytes,
                },
            }
            // Cache under the prepared platform only — never overwrite the
            // hub-default linux offer with a win32 prep (#284).
            rememberUpgradeOffer(prepared, platform, arch)
            return prepared
        },
    })
    {
        const offer = resolveCurrentUpgradeOffer()
        console.log(`[Hub] fleet upgrade channel=${offer.channel} target=${offer.targetVersion}`)
    }
    // Accountable principal for A2A work-graph notify ingest (P3).
    syncEngine.setHubOwnerUserId(await getOrCreateOwnerId())
    // #1717: hubs upgraded mid-flight would otherwise show no blocked chrome
    // until every agent speaks again. Deferred off the startup path — it is a
    // bounded catch-up scan, not something the first request should wait on.
    setTimeout(() => {
        syncEngine?.backfillRecentNotifySignals().catch((error) => {
            console.error('[notify-backfill] failed', error)
        })
    }, 0)
    // Reconcile leftover name_once padlocks after an interrupted allow_rename switch (#2831).
    if (agentTitlePolicy === 'allow_rename') {
        const cleared = await clearNameOnceTitleLocks(
            syncEngine.getSessions(),
            async (sessionId) => {
                const live = syncEngine!.getSession(sessionId)?.metadata as {
                    titleLocked?: boolean
                    titleLockSource?: string
                } | null | undefined
                if (live?.titleLocked === true && live.titleLockSource === 'name_once') {
                    await syncEngine!.renameSession(sessionId, undefined, false)
                }
            }
        )
        if (cleared > 0) {
            console.log(`[Hub] Cleared ${cleared} stale name_once title lock(s)`)
        }
    }

    const androidPushConfig = resolveAndroidPushConfig(config)
    const notificationChannels: NotificationChannel[] = []
    if (androidPushConfig.mode === 'fcm') {
        const { fcm } = androidPushConfig
        const sender = new FcmService(fcm.projectId, fcm.serviceAccount, store)
        notificationChannels.push(new FcmNotificationChannel(sender, sseManager, visibilityTracker, store, hubId))
        console.log(`[Hub] Android push: fcm (project: ${fcm.projectId})`)
    } else if (androidPushConfig.mode === 'relay') {
        const sender = new AndroidRelayService(new RelayClient(androidPushConfig.relayUrl, 'android'), store)
        notificationChannels.push(new FcmNotificationChannel(sender, sseManager, visibilityTracker, store, hubId))
        console.log(`[Hub] Android push: relay (url: ${androidPushConfig.relayUrl})`)
    } else {
        console.log(`[Hub] Android push: off (${androidPushConfig.reason})`)
    }

    // iOS push (P1): encrypt-then-route sibling of the FCM channel. Ordering
    // matters - both native channels run before PushNotificationChannel so a
    // successful native send sets the nativeGate and suppresses web-push.
    const iosPushConfig = resolveIosPushConfig(config)
    if (iosPushConfig.mode === 'relay') {
        const iosPushService = new IosPushService(new RelayClient(iosPushConfig.relayUrl, 'ios'), store)
        notificationChannels.push(new IosPushNotificationChannel(iosPushService, store, hubId))
        console.log(`[Hub] iOS push: relay (${iosPushConfig.source}, url: ${iosPushConfig.relayUrl})`)
    } else if (iosPushConfig.mode === 'apns') {
        const iosPushService = new IosPushService(new ApnsClient(iosPushConfig), store)
        notificationChannels.push(new IosPushNotificationChannel(iosPushService, store, hubId))
        console.log(`[Hub] iOS push: apns (${iosPushConfig.env}, topic: ${iosPushConfig.bundleId})`)
    } else {
        console.log(`[Hub] iOS push: off (${iosPushConfig.reason})`)
    }

    notificationChannels.push(
        new PushNotificationChannel(
            pushService,
            sseManager,
            visibilityTracker,
            config.publicUrl
        )
    )

    if (config.serverChanSendKey && config.serverChanNotification) {
        notificationChannels.push(new ServerChanChannel(
            config.serverChanSendKey,
            config.publicUrl,
            visibilityTracker,
            config.serverChanBackgroundOnly
        ))
    }

    // Initialize Telegram bot (optional)
    if (config.telegramEnabled && config.telegramBotToken) {
        happyBot = new HappyBot({
            syncEngine,
            botToken: config.telegramBotToken,
            publicUrl: config.publicUrl,
            store
        })
        // Only add to notification channels if notifications are enabled
        if (config.telegramNotification) {
            notificationChannels.push(happyBot)
        }
    }

    notificationHub = new NotificationHub(syncEngine, notificationChannels)

    // Start HTTP service first (before tunnel, so tunnel has something to forward to)
    webServer = await startWebServer({
        getSyncEngine: () => syncEngine,
        getSseManager: () => sseManager,
        getVisibilityTracker: () => visibilityTracker,
        jwtSecret,
        store,
        vapidPublicKey: vapidKeys.publicKey,
        socketEngine: socketServer.engine,
        corsOrigins,
        relayMode: relayFlag.enabled,
        officialWebUrl,
        hubId
    })

    // Start the bot if configured
    if (happyBot) {
        await happyBot.start()
    }

    console.log('')
    console.log('[Web] Hub listening on :' + config.listenPort)
    console.log('[Web] Local:  http://localhost:' + config.listenPort)

    // Initialize tunnel AFTER web service is ready
    let tunnelUrl: string | null = null
    if (relayFlag.enabled) {
        try {
            tunnelManager = new TunnelManager({
                localPort: config.listenPort,
                enabled: true,
                apiDomain: relayApiDomain,
                authKey: await resolveRelayAuthKey(relayApiDomain, config.settingsFile),
                refreshAuthKey: rejectedKey => refreshRejectedRelayAuthKey(
                    relayApiDomain,
                    config.settingsFile,
                    rejectedKey
                ),
                useRelay: process.env.HAPI_RELAY_FORCE_TCP === 'true' || process.env.HAPI_RELAY_FORCE_TCP === '1'
            })
            tunnelUrl = await tunnelManager.start()
        } catch (error) {
            console.error('[Tunnel] Failed to start:', error instanceof Error ? error.message : error)
            console.log('[Tunnel] Hub continuing without tunnel. Restart without --relay to disable.')
        }
    }

    if (tunnelUrl && tunnelManager) {
        const manager = tunnelManager
        const announceTunnelAccess = async () => {
            const tlsReady = await waitForTunnelTlsReady(tunnelUrl, manager)
            if (!tlsReady) {
                console.log('[Tunnel] Tunnel stopped before TLS was ready.')
                return
            }

            console.log('[Web] Public: ' + tunnelUrl)

            // Generate direct access link with hub and token in #fragment so
            // credentials never travel in HTTP request logs or Referer headers.
            const params = new URLSearchParams({
                hub: tunnelUrl,
                token: config.cliApiToken
            })
            const directAccessUrl = `${officialWebUrl}/#${params.toString()}`

            console.log('')
            console.log('Open in browser:')
            console.log(`  ${directAccessUrl}`)
            console.log('')
            console.log('or scan the QR code to open:')

            // Display QR code for easy mobile access
            try {
                const qrString = await QRCode.toString(directAccessUrl, {
                    type: 'terminal',
                    small: true,
                    margin: 1,
                    errorCorrectionLevel: 'L'
                })
                console.log('')
                console.log(qrString)
            } catch {
                // QR code generation failure should not affect main flow
            }

            // Companion app pairing QR (deeplink scheme; PWA users ignore, native app picks up).
            const companionParams = new URLSearchParams({
                hub: tunnelUrl,
                code: config.cliApiToken
            })
            const companionDeeplink = `hapicompanion://bind?${companionParams.toString()}`
            console.log('')
            console.log('Or pair the HAPI companion app (iOS / Android / Wear OS):')
            console.log(`  ${companionDeeplink}`)
            try {
                const companionQrString = await QRCode.toString(companionDeeplink, {
                    type: 'terminal',
                    small: true,
                    margin: 1,
                    errorCorrectionLevel: 'L'
                })
                console.log('')
                console.log(companionQrString)
            } catch {
                // Non-fatal; deeplink text above is sufficient if QR rendering fails.
            }
        }

        void announceTunnelAccess()
    }
    console.log('')
    console.log('HAPI Hub is ready!')
    // Deliberate fleet push only — no keepalive/startup auto-upgrade sweep.

    // Layer A: optional upstream seal subscriber (standalone hubs). When
    // HAPI_UPSTREAM_SEAL_URL / HAPI_UPSTREAM_SEAL_TAG is set, poll remote
    // fleet-latest manifest, digest-compare, materialize into local
    // soup-artifacts when hub policy is auto or alert (#358/#388: alert stages
    // for offered-tip notes; keepalive auto-apply remains auto-only). After
    // materialize under auto, fork #383 forceAlert push-upgrades THIS hub's
    // runners (seal-adoption lane; kitchen tip thrash is remat-only). Soft
    // keepalive is reconnect backup. alert also fires the pluggable external
    // notify hook — staging must not suppress it (#388). Foundry (oos) leaves
    // UPSTREAM_SEAL unset. No companion process.
    disposeFleetUpgradeAlertWebhook = registerEnvFleetUpgradeAlertWebhook(process.env)
    if (disposeFleetUpgradeAlertWebhook) {
        console.log('[Hub] fleet upgrade alert webhook: HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL set')
    }
    const upstreamSealConfig = resolveUpstreamSealConfig(process.env, {
        execPath: process.execPath,
        policy: getFleetUpgradePolicy(),
    })
    if (upstreamSealConfig) {
        console.log(
            `[Hub] upstream seal: ${upstreamSealConfig.manifestUrl} `
            + `(poll ${Math.round(upstreamSealConfig.pollIntervalMs / 1000)}s; `
            + `${upstreamSealConfig.applyReason})`,
        )
        upstreamSealSubscriber = startUpstreamSealSubscriber({
            config: upstreamSealConfig,
            // Re-read Settings each poll — startup snapshot must not freeze apply (#360 P1).
            getPolicy: () => getFleetUpgradePolicy(),
            invalidateOfferCache: () => {
                cachedUpgradeOffer = null
            },
            onResult: (result) => {
                if (result.materialized) {
                    const hubPolicy = getFleetUpgradePolicy()
                    console.log(
                        `[Hub] upstream seal materialized ${result.tag} `
                        + `(sha256 ${result.remoteSha256?.slice(0, 12)}…; policy=${hubPolicy})`,
                    )
                    // Fork #383: forceAlert push only when hub policy is auto.
                    // Under alert (#388), materialize stages tip+NOTES for the
                    // offer decision surface — do NOT push-apply runners.
                    // Kitchen tip thrash is a separate remat lane. Soft keepalive
                    // remains reconnect backup.
                    if (
                        hubPolicy === 'auto'
                        && process.env.HAPI_SKIP_FLEET_PUSH_ON_SEAL_MATERIALIZE !== '1'
                    ) {
                        const engine = syncEngine
                        if (engine) {
                            const machineIds = engine
                                .getOnlineMachinesByNamespace('default')
                                .map((m) => m.id)
                            if (machineIds.length > 0) {
                                void engine
                                    .pushFleetUpgrade({
                                        namespace: 'default',
                                        machineIds,
                                        forceAlert: true,
                                    })
                                    .then(({ results }) => {
                                        const upgraded = results.filter((r) => r.action === 'upgraded').length
                                        const already = results.filter((r) => r.action === 'already-current').length
                                        const errors = results.filter((r) => r.action === 'error').length
                                        console.log(
                                            `[Hub] upstream seal push-upgrade: `
                                            + `upgraded=${upgraded} already=${already} errors=${errors} `
                                            + `(tag ${result.tag})`,
                                        )
                                    })
                                    .catch((err) => {
                                        console.warn(
                                            '[Hub] upstream seal push-upgrade failed:',
                                            err instanceof Error ? err.message : err,
                                        )
                                    })
                            }
                        }
                    }
                } else if (result.action === 'new') {
                    console.log(
                        `[Hub] upstream seal newer (${result.tag}) but apply skipped: `
                        + result.reason,
                    )
                }
                // Hub-local Layer B schedule is independent of runner trailing (#360 P1).
                void tickHubLocalLayerBSchedule(Date.now(), {
                    isWorking: syncEngine?.hasAnyWorkingSessions() ?? false,
                }).catch((err) => {
                    console.warn(
                        '[Hub] hub-local Layer B schedule failed:',
                        err instanceof Error ? err.message : err,
                    )
                })
            },
            onError: (error) => {
                console.warn(
                    '[Hub] upstream seal check failed:',
                    error instanceof Error ? error.message : error,
                )
            },
        })
    }

    // Periodic hub-local A6.5 tick even when seal poll is unset but soup tip exists
    // (pets that materialize via other paths / already-current runners).
    const hubLayerBIntervalMs = Number(process.env.HAPI_LAYER_B_TICK_MS) || 60_000
    const hubLayerBTimer = setInterval(() => {
        void tickHubLocalLayerBSchedule(Date.now(), {
            isWorking: syncEngine?.hasAnyWorkingSessions() ?? false,
        }).catch((err) => {
            console.warn(
                '[Hub] hub-local Layer B tick failed:',
                err instanceof Error ? err.message : err,
            )
        })
    }, Math.max(15_000, hubLayerBIntervalMs))
    // Don't keep the process alive solely for this timer.
    hubLayerBTimer.unref?.()

    return {
        stop: async () => {
            clearInterval(hubLayerBTimer)
            upstreamSealSubscriber?.stop()
            upstreamSealSubscriber = null
            disposeFleetUpgradeAlertWebhook?.()
            disposeFleetUpgradeAlertWebhook = null
            stopGithubCredentialRecheck?.()
            await tunnelManager?.stop()
            await happyBot?.stop()
            notificationHub?.stop()
            syncEngine?.stop()
            sseManager?.stop()
            webServer?.stop()
        }
    }
}
