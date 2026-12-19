/**
 * Fleet upgrade alert notify hook.
 * Run: cd hub && bun run test src/upgrade/fleetUpgradeNotify.test.ts
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import {
    clearFleetUpgradeAlertNotifiersForTests,
    createWebhookFleetUpgradeAlertNotifier,
    emitFleetUpgradeAlert,
    registerEnvFleetUpgradeAlertWebhook,
    registerFleetUpgradeAlertNotifier,
    type FleetUpgradeAlertEvent,
} from './fleetUpgradeNotify'

const sampleEvent: FleetUpgradeAlertEvent = {
    kind: 'upstream-seal-new',
    tag: 'hapi-soup-v2026.12.02-deadbeef',
    remoteSha256: 'a'.repeat(64),
    manifestUrl: 'https://example.test/fleet-latest/manifest.json',
    reason: 'digest differs',
    policy: 'alert',
    at: '2026-12-02T00:00:00.000Z',
}

describe('fleetUpgradeNotify', () => {
    afterEach(() => {
        clearFleetUpgradeAlertNotifiersForTests()
    })

    it('fan-outs to registered notifiers and isolates failures', async () => {
        const seen: FleetUpgradeAlertEvent[] = []
        const ok = mock(async (event: FleetUpgradeAlertEvent) => {
            seen.push(event)
        })
        const bad = mock(async () => {
            throw new Error('boom')
        })
        registerFleetUpgradeAlertNotifier(bad)
        registerFleetUpgradeAlertNotifier(ok)
        await emitFleetUpgradeAlert(sampleEvent)
        expect(bad).toHaveBeenCalledTimes(1)
        expect(ok).toHaveBeenCalledTimes(1)
        expect(seen).toEqual([sampleEvent])
    })

    it('POSTs JSON to webhook URL', async () => {
        const fetchImpl = mock(async (_url: string, init?: RequestInit) => {
            expect(_url).toBe('https://hooks.example/generic')
            expect(init?.method).toBe('POST')
            expect(init?.headers).toMatchObject({ 'content-type': 'application/json' })
            expect(JSON.parse(String(init?.body))).toEqual(sampleEvent)
            return new Response('ok', { status: 200 })
        }) as unknown as typeof fetch
        const notify = createWebhookFleetUpgradeAlertNotifier(
            'https://hooks.example/generic',
            fetchImpl,
        )
        await notify(sampleEvent)
        expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    it('registerEnvFleetUpgradeAlertWebhook no-ops when unset', () => {
        expect(registerEnvFleetUpgradeAlertWebhook({})).toBeNull()
    })

    it('registerEnvFleetUpgradeAlertWebhook wires webhook when set', async () => {
        const fetchImpl = mock(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
        // Replace global fetch for the env-registered notifier path.
        const prev = globalThis.fetch
        globalThis.fetch = fetchImpl
        try {
            const dispose = registerEnvFleetUpgradeAlertWebhook({
                HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL: 'https://hooks.example/env',
            })
            expect(dispose).not.toBeNull()
            await emitFleetUpgradeAlert(sampleEvent)
            expect(fetchImpl).toHaveBeenCalledTimes(1)
            dispose?.()
        } finally {
            globalThis.fetch = prev
        }
    })

    it('NEGATIVE: hung webhook cannot block emitFleetUpgradeAlert past timeout', async () => {
        const start = Date.now()
        registerFleetUpgradeAlertNotifier(async () => {
            await new Promise(() => { /* never resolves */ })
        })
        await emitFleetUpgradeAlert(sampleEvent)
        const elapsed = Date.now() - start
        expect(elapsed).toBeGreaterThanOrEqual(4_500)
        expect(elapsed).toBeLessThan(8_000)
    }, 15_000)
})
