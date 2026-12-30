/*
 * Visual proof for tiann/hapi#3224 "voice interaction polish": the mic
 * glyph differs by default mode (no hover needed to tell dictation from
 * assistant), and long-press (touch) / right-click (desktop, keyboard via
 * Shift+F10) start the OTHER mode once without changing the stored
 * default. Exercises UnifiedButton directly via a standalone fixture —
 * no hub/session needed, the behavior under test is self-contained.
 */

import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { test, expect, type Locator, type Page } from '@playwright/test'
import { startAnnotatedScreencast, stopAnnotatedScreencast } from '../scripts/dev/playwright-annotated-video.mjs'

const ARTIFACT_DIR = resolve(process.cwd(), 'localdocs/playwright-runs')

async function gotoFixture(page: Page, mode: 'dictation' | 'assistant'): Promise<void> {
    await page.addInitScript(() => localStorage.setItem('hapi-appearance', 'dark'))
    await page.goto(`/e2e-fixtures/voice-mode-fixture.html?mode=${mode}`)
    await expect(page.getByTestId('voice-event-log')).toBeVisible()
}

// touch-only-native-click mode (useLongPress) makes mouse-hold a no-op; a
// genuine TouchEvent is required, same technique as
// e2e/peer/1594-session-search-longpress-dictation.spec.ts.
//
// The annotated screencast's pointer/click overlay only instruments
// Playwright's own action API (click/tap/hover) — a raw DOM-dispatched
// TouchEvent never fires it, so this beat would otherwise be a silent
// smash-cut in the recording. Draw a visible press ring by hand, timed to
// the hold, so a human watching the clip can see the gesture happen.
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

test.describe('voice mode indicator', () => {
    test.use({ viewport: { width: 480, height: 360 } })

    test('the idle mic glyph differs between dictation and assistant defaults', async ({ page }) => {
        mkdirSync(ARTIFACT_DIR, { recursive: true })

        await gotoFixture(page, 'assistant')
        const assistantButton = page.getByRole('button', { name: /^Voice assistant/ })
        await expect(assistantButton).toBeVisible()
        const assistantIcon = await assistantButton.innerHTML()
        await page.screenshot({ path: resolve(ARTIFACT_DIR, '3224-voice-mode-assistant-default.png') })

        await gotoFixture(page, 'dictation')
        const dictateButton = page.getByRole('button', { name: /^Dictate/ })
        await expect(dictateButton).toBeVisible()
        const dictationIcon = await dictateButton.innerHTML()
        await page.screenshot({ path: resolve(ARTIFACT_DIR, '3224-voice-mode-dictation-default.png') })

        // Same claim as ComposerButtons.test.tsx's jsdom check, confirmed
        // against a real rendered SVG in Chromium.
        expect(dictationIcon).not.toBe(assistantIcon)
    })
})

test.describe('voice mode alternate-mode gesture', () => {
    test.use({ viewport: { width: 480, height: 360 }, hasTouch: true })

    test('long-press (touch) and right-click (desktop) start the other mode once; a plain tap starts the default', async ({ page }) => {
        mkdirSync(ARTIFACT_DIR, { recursive: true })
        await gotoFixture(page, 'dictation')

        const mic = page.getByRole('button', { name: /^Dictate/ })
        const log = page.getByTestId('voice-event-log')

        await startAnnotatedScreencast(page, { path: resolve(ARTIFACT_DIR, '3224-voice-mode-gesture.webm'), size: { width: 480, height: 360 } })

        // Plain tap: starts the default (dictation).
        await mic.click()
        await expect(log).toHaveText(/started Dictate \(default, plain tap\)/)
        await page.waitForTimeout(1000)

        // Touch long-press: starts the alternate (assistant), one-shot.
        await longPress(page, mic)
        await expect(log).toHaveText(/started Voice assistant \(alternate/)
        await page.waitForTimeout(1000)

        // Desktop right-click: the non-gesture equivalent of long-press.
        await mic.click({ button: 'right' })
        await expect(log).toHaveText(/started Voice assistant \(alternate/)
        await page.waitForTimeout(1000)

        await stopAnnotatedScreencast(page)

        const counts = await page.evaluate(() => (window as unknown as {
            __voiceModeE2E: { defaultCalls: number; alternateCalls: number }
        }).__voiceModeE2E)
        expect(counts).toEqual({ defaultCalls: 1, alternateCalls: 2 })
    })
})
