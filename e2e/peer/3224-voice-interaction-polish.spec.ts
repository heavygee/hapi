/*
 * Peer-stack e2e for tiann/hapi#3224 "voice interaction polish" — dogfood
 * proof against the real composer (SessionChat/HappyComposer/UnifiedButton)
 * in a real seeded session, not the standalone fixture used by
 * e2e/voice-mode-affordance.spec.ts (that spec stays as regression
 * coverage; it cannot reach the real voice-mode wiring by construction).
 *
 * Fork main only — run via scripts/dev/run-e2e-on-peer-stack.mjs
 * --worktree <product worktree>.
 *
 * What's real in both tests: the seeded session, SessionChat /
 * HappyComposer / UnifiedButton, the actual useDictation hook, the actual
 * gesture handlers (tap / long-press / the alternate-mode routing), and the
 * active-state tracking this issue's cold review found a bug in.
 *
 * What's stubbed, and why — labeled per test, not left implicit:
 * - Test 1 (dictation): browser getUserMedia/MediaRecorder + the hub's
 *   transcription-provider list, same technique as
 *   e2e/peer/1594-session-search-longpress-dictation.spec.ts. No real
 *   speech recognition vendor is involved; dictation itself is 100% real.
 * - Test 2 (alternate/assistant): additionally mocks ONLY the backend-
 *   *detection* endpoint (GET /api/voice/backend) so the real
 *   `onVoiceToggle` gets wired (SessionChat withholds it entirely when no
 *   backend is configured). The stub stops at that boundary on purpose —
 *   the conversation itself is never reached or faked. This peer hub has
 *   no ElevenLabs credential, so the real POST /api/voice/token rejects
 *   locally ("API key not configured") without any request leaving this
 *   machine. A deliberately-fake credential (which WOULD reach ElevenLabs'
 *   real servers) was considered and rejected — see PR discussion.
 *   No working voice conversation is demonstrated or claimed; what's
 *   proven is that the gesture reaches the real handler and the
 *   composer's active-state slot correctly follows whichever channel
 *   actually went live, not just the stored default.
 */

import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test, expect, type Locator, type Page } from '@playwright/test'
import {
    startAnnotatedScreencast,
    stopAnnotatedScreencast,
    clickForHuman,
    dwellForHuman,
} from '../../scripts/dev/playwright-annotated-video.mjs'

const hubUrl = (process.env.HAPI_PEER_WEB_URL ?? process.env.HAPI_PEER_HUB_URL ?? '').replace(/\/$/, '')
const sessionId = process.env.HAPI_PEER_SESSION_ID ?? ''
const accessToken = process.env.HAPI_PEER_CLI_TOKEN ?? process.env.HAPI_PEER_ACCESS_TOKEN ?? ''
const artifactRoot = process.env.HAPI_PEER_WORKTREE ?? process.cwd()

const DICTATION_IDLE_PNG = resolve(artifactRoot, 'localdocs/playwright-runs/3224-dogfood-dictation-default.png')
const RECORDING_PNG = resolve(artifactRoot, 'localdocs/playwright-runs/3224-dogfood-recording.png')
const VIDEO_PATH = resolve(artifactRoot, 'localdocs/playwright-runs/3224-dogfood-gesture.webm')
const ALTERNATE_IDLE_PNG = resolve(artifactRoot, 'localdocs/playwright-runs/3224-dogfood-alternate-idle.png')
const ALTERNATE_ACTIVE_PNG = resolve(artifactRoot, 'localdocs/playwright-runs/3224-dogfood-alternate-active.png')
const ALTERNATE_VIDEO_PATH = resolve(artifactRoot, 'localdocs/playwright-runs/3224-dogfood-alternate-gesture.webm')

const TRANSCRIPT = 'ship the voice polish'

function requirePeerEnv(): void {
    if (!hubUrl || !sessionId || !accessToken) {
        throw new Error(
            'Missing peer stack env. Run: node scripts/dev/run-e2e-on-peer-stack.mjs '
            + '--worktree … or export HAPI_PEER_WEB_URL, HAPI_PEER_SESSION_ID, HAPI_PEER_CLI_TOKEN'
        )
    }
}

async function gotoRealSession(page: Page): Promise<void> {
    const storageKey = `hapi_access_token::${hubUrl}`
    await page.addInitScript(({ key, token }) => {
        localStorage.setItem(key, token)
        // Dark mode is mandatory for proof (docs/tooling/peer-stack.md) —
        // light-mode proof does not match what the operator sees.
        localStorage.setItem('hapi-appearance', 'dark')
        // Default mode under test for this spec: dictation (fully real —
        // no backend credentials needed). See spec header for why the
        // assistant/alternate side isn't exercised here.
        localStorage.setItem('hapi-voice-mode', 'dictation')
    }, { key: storageKey, token: accessToken })

    await page.goto(`/sessions/${sessionId}`, { waitUntil: 'domcontentloaded', timeout: 60_000 })

    const login = page.getByPlaceholder('Access token')
    if (await login.isVisible({ timeout: 3000 }).catch(() => false)) {
        await login.fill(accessToken)
        await page.getByRole('button', { name: /sign in|login|connect/i }).click()
        await page.waitForLoadState('domcontentloaded', { timeout: 60_000 })
    }
}

// Stubs the browser mic pipeline (getUserMedia + MediaRecorder) so the
// standard dictation path runs end to end without real hardware or
// provider credentials — same technique as the #1594 peer spec.
async function stubMicrophone(page: Page): Promise<void> {
    await page.addInitScript(() => {
        class FakeTrack {
            stop() {}
        }
        class FakeStream {
            getTracks() { return [new FakeTrack()] }
            getAudioTracks() { return [new FakeTrack()] }
        }
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: async () => new FakeStream() },
        })

        class FakeMediaRecorder {
            static isTypeSupported() { return true }
            mimeType: string
            state = 'inactive'
            ondataavailable: ((event: { data: Blob }) => void) | null = null
            onstop: (() => void) | null = null
            onerror: (() => void) | null = null
            constructor(_stream: unknown, opts?: { mimeType?: string }) {
                this.mimeType = opts?.mimeType ?? 'audio/webm'
            }
            start() { this.state = 'recording' }
            stop() {
                this.state = 'inactive'
                this.ondataavailable?.({ data: new Blob(['audio'], { type: this.mimeType }) })
                this.onstop?.()
            }
        }
        // @ts-expect-error test stub replaces the real browser constructor
        window.MediaRecorder = FakeMediaRecorder
    })
}

// Mocks ONLY the backend-*detection* endpoint (GET /api/voice/backend),
// so SessionChat wires a real onVoiceToggle — the stub boundary stops here
// by design. The conversation itself is never reached: this peer hub has
// no ElevenLabs credential, so the real (unmocked) POST /api/voice/token
// rejects locally with "ElevenLabs API key not configured" — no request
// ever leaves this machine. See spec header for why going further (faking
// a credential to reach a real outbound call) was explicitly rejected.
async function mockVoiceBackendDetection(page: Page): Promise<void> {
    await page.route('**/api/voice/backend', (route) => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ backend: 'elevenlabs', backends: ['elevenlabs'] }),
    }))
}

async function mockTranscriptionApi(page: Page): Promise<void> {
    await page.route('**/api/voice/transcription/providers', (route) => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ providers: [{ id: 'openai', label: 'OpenAI', modes: ['standard'] }] }),
    }))
    await page.route('**/api/voice/transcription', (route) => {
        if (route.request().method() !== 'POST') return route.fallback()
        return route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({ text: TRANSCRIPT }),
        })
    })
}

// touch-only-native-click mode (useLongPress) makes mouse-hold a no-op; a
// genuine TouchEvent is required. Draws a visible press ring, timed to the
// hold, since the annotated screencast's pointer overlay only instruments
// Playwright's own action API and never sees a raw dispatched TouchEvent.
async function longPress(page: Page, locator: Locator, holdMs = 600): Promise<void> {
    const handle = await locator.elementHandle()
    if (!handle) throw new Error('longPress: element handle not found')
    const point = await handle.evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })
    await page.evaluate(({ x, y }) => {
        const ring = document.createElement('div')
        ring.id = 'e2e-long-press-ring'
        ring.style.cssText = `position: fixed; left: ${x - 24}px; top: ${y - 24}px; width: 48px; height: 48px;
            border-radius: 9999px; border: 4px solid #22d3ee; background: rgba(34,211,238,0.25);
            pointer-events: none; z-index: 2147483647; transition: transform 600ms linear; transform: scale(0.3);`
        document.body.appendChild(ring)
        requestAnimationFrame(() => { ring.style.transform = 'scale(1)' })
    }, point)
    await handle.evaluate((el, { x, y }) => {
        const touch = new Touch({ identifier: 1, target: el, clientX: x, clientY: y })
        el.dispatchEvent(new TouchEvent('touchstart', { touches: [touch], targetTouches: [touch], changedTouches: [touch], bubbles: true, cancelable: true }))
    }, point)
    await page.waitForTimeout(holdMs)
    await handle.evaluate((el, { x, y }) => {
        const touch = new Touch({ identifier: 1, target: el, clientX: x, clientY: y })
        el.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [touch], bubbles: true, cancelable: true }))
    }, point)
    await page.evaluate(() => document.getElementById('e2e-long-press-ring')?.remove())
}

test.describe('voice interaction polish — real composer dogfood (#3224)', () => {
    test.use({ viewport: { width: 430, height: 900 }, isMobile: true, hasTouch: true })

    test.beforeAll(() => {
        requirePeerEnv()
    })

    test('dictation default: real mic stub records and the composer shows the recording state', async ({ page }) => {
        mkdirSync(dirname(DICTATION_IDLE_PNG), { recursive: true })
        await mockTranscriptionApi(page)
        await stubMicrophone(page)

        const providersResponse = page.waitForResponse((res) => res.url().includes('/api/voice/transcription/providers'))
        await gotoRealSession(page)
        await providersResponse

        const mentionFue = page.getByRole('button', { name: 'Got it' })
        if (await mentionFue.isVisible({ timeout: 3000 }).catch(() => false)) {
            await mentionFue.click()
        }

        const mic = page.getByRole('button', { name: /^Dictate/ })
        await expect(mic).toBeVisible({ timeout: 60_000 })
        await page.screenshot({ path: DICTATION_IDLE_PNG })

        await startAnnotatedScreencast(page, { path: VIDEO_PATH, size: { width: 430, height: 900 } })

        // Plain tap starts the default (dictation) for real — the actual
        // useDictation hook, actual getUserMedia/MediaRecorder stub, actual
        // production composer, not a fixture.
        const stop = page.getByTestId('composer-unified-button')
        await clickForHuman(mic, { waitFor: () => expect(stop).toHaveAttribute('aria-label', 'Stop', { timeout: 15_000 }) })
        await page.screenshot({ path: RECORDING_PNG })

        await clickForHuman(stop)
        await dwellForHuman(page)

        await stopAnnotatedScreencast(page)
    })

    test('long-press starts the alternate mode and the active-state slot follows it, not the stored default', async ({ page }) => {
        mkdirSync(dirname(ALTERNATE_IDLE_PNG), { recursive: true })
        await mockTranscriptionApi(page)
        await mockVoiceBackendDetection(page)
        await stubMicrophone(page)

        const providersResponse = page.waitForResponse((res) => res.url().includes('/api/voice/transcription/providers'))
        await gotoRealSession(page)
        await providersResponse

        const mentionFue = page.getByRole('button', { name: 'Got it' })
        if (await mentionFue.isVisible({ timeout: 3000 }).catch(() => false)) {
            await mentionFue.click()
        }

        // Stored default is still dictation (real local dictation stub,
        // proven working in the test above). The mic button idles on the
        // dictation glyph — a plain tap would start dictation.
        const mic = page.getByRole('button', { name: /^Dictate/ })
        await expect(mic).toBeVisible({ timeout: 60_000 })
        await page.screenshot({ path: ALTERNATE_IDLE_PNG })

        await startAnnotatedScreencast(page, { path: ALTERNATE_VIDEO_PATH, size: { width: 430, height: 900 } })

        // Real long-press on the real button — reaches the real
        // onVoiceAlternateToggle, which calls the real onVoiceToggle
        // (assistant), one-shot, without changing the stored default.
        await longPress(page, mic)

        // This is the regression the cold review caught: before the fix,
        // effectiveVoiceStatus tracked only dictation.status (the stored
        // default), so the button would still read "Dictate" here even
        // though an assistant connection attempt is now in flight — a
        // following tap would have started a SECOND capture (dictation)
        // on top of the live one instead of stopping it. Post-fix, the
        // active-state slot follows whichever channel is actually live.
        const stop = page.getByTestId('composer-unified-button')
        await expect(stop).not.toHaveAttribute('aria-label', /^Dictate/, { timeout: 5_000 })
        await page.screenshot({ path: ALTERNATE_ACTIVE_PNG })
        await dwellForHuman(page)

        await stopAnnotatedScreencast(page)
    })
})
