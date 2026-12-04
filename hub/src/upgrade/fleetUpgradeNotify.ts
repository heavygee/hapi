/**
 * Pluggable external notification for fleet-upgrade events.
 *
 * FORK-ONLY soup. Generic on purpose: Teams / Mattermost / email / custom
 * scripts are **consumers** of this hook, not shapes baked into the hub.
 * Ian's ansible `hapi_update.py` Teams path should post through a consumer of
 * this hook instead of reimplementing seal poll + idle-gate from scratch
 * (heavygee/hapi#358 / #359).
 *
 * Built-in consumer: `HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL` POSTs the event JSON
 * as `application/json`. Not Teams Adaptive Card shaped — wrap externally if
 * the sink needs a card.
 *
 * `kind` is forward-compatible: consumers must ignore unknown kinds.
 */

import type { FleetUpgradePolicy } from '@hapi/protocol/upgradeChannel'

export type FleetUpgradeAlertKind =
    | 'upstream-seal-new'
    | 'upgrade-scheduled'
    | 'upgrade-cancelled'
    | 'upgrade-aborted'
    | 'upgrade-forced'
    | 'upgrade-applied'
    | 'upgrade-rollback'

export type FleetUpgradeAlertEvent = {
    kind: FleetUpgradeAlertKind
    tag?: string
    machineId?: string
    remoteSha256?: string
    manifestUrl?: string
    reason: string
    policy: FleetUpgradePolicy
    at: string
    forceAt?: string
    phase?: string
    cancelHint?: string
}

export type FleetUpgradeAlertNotifier = (
    event: FleetUpgradeAlertEvent,
) => void | Promise<void>

const notifiers: FleetUpgradeAlertNotifier[] = []

/** Register a notifier; returns disposer. */
export function registerFleetUpgradeAlertNotifier(
    notifier: FleetUpgradeAlertNotifier,
): () => void {
    notifiers.push(notifier)
    return () => {
        const i = notifiers.indexOf(notifier)
        if (i >= 0) {
            notifiers.splice(i, 1)
        }
    }
}

/** Test-only: drop every registered notifier. */
export function clearFleetUpgradeAlertNotifiersForTests(): void {
    notifiers.length = 0
}

/** Bound so a stalled Teams/webhook sink cannot hold up A6.5 apply (#360 P2). */
export const FLEET_UPGRADE_NOTIFY_TIMEOUT_MS = 5_000

export async function emitFleetUpgradeAlert(
    event: FleetUpgradeAlertEvent,
): Promise<void> {
    const snapshot = notifiers.slice()
    await Promise.allSettled(
        snapshot.map(async (notify) => {
            try {
                await Promise.race([
                    Promise.resolve(notify(event)),
                    new Promise<never>((_, reject) => {
                        setTimeout(
                            () => reject(new Error(
                                `fleet upgrade notify timed out after ${FLEET_UPGRADE_NOTIFY_TIMEOUT_MS}ms`,
                            )),
                            FLEET_UPGRADE_NOTIFY_TIMEOUT_MS,
                        )
                    }),
                ])
            } catch (err) {
                console.warn(
                    '[fleet-upgrade-notify] notifier failed:',
                    err instanceof Error ? err.message : err,
                )
            }
        }),
    )
}

/**
 * Generic JSON webhook POST. Failures throw so callers/tests can assert;
 * `emitFleetUpgradeAlert` already isolates per-notifier errors.
 * Fetch is hard-bounded so a hung sink cannot stall the hub forever.
 */
export function createWebhookFleetUpgradeAlertNotifier(
    url: string,
    fetchImpl: typeof fetch = fetch,
    timeoutMs: number = FLEET_UPGRADE_NOTIFY_TIMEOUT_MS,
): FleetUpgradeAlertNotifier {
    const trimmed = url.trim()
    if (!trimmed) {
        throw new Error('webhook URL required')
    }
    return async (event) => {
        const res = await fetchImpl(trimmed, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json',
            },
            body: JSON.stringify(event),
            signal: AbortSignal.timeout(timeoutMs),
        })
        if (!res.ok) {
            throw new Error(
                `fleet upgrade alert webhook HTTP ${res.status} ${res.statusText}`,
            )
        }
    }
}

/** Wire the built-in webhook consumer from env when URL is set. */
export function registerEnvFleetUpgradeAlertWebhook(
    env: NodeJS.ProcessEnv = process.env,
): (() => void) | null {
    const url = env.HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL?.trim()
    if (!url) {
        return null
    }
    return registerFleetUpgradeAlertNotifier(createWebhookFleetUpgradeAlertNotifier(url))
}
