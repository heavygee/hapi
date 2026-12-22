import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The open-session mark on the session-list scroll rail is TWO halves in two
 * files: a `<span class="session-list-open-tick">` rendered by SessionList.tsx,
 * and the rule in index.css that gives it size, colour and position. Either
 * half alone is useless, and — this is the point of the guard — losing the CSS
 * half is SILENT.
 *
 * What happened (2026-11-19 .. 2026-12-22):
 *   ac54c76a7  upstream merged the feature as tiann/hapi#1733 (jsx + css +
 *              locale + a 215-line test)
 *   a6f8639ad  nine days later upstream REMOVED it (#2643), replacing it with
 *              a highlight on the open session's row
 *   absorb     only the index.css half of that removal landed in the fork's
 *              composed tree. The JSX, the locale key and the whole test file
 *              survived.
 *
 * Result: an unstyled <span> rendered into the DOM on every session list.
 * Present, findable by `document.querySelector`, and invisible on screen for
 * roughly three weeks.
 *
 * SessionList.open-tick.test.tsx did not catch it and could not: it asserts the
 * element is in the DOM, and the element WAS in the DOM. A DOM-presence test is
 * blind to whether a rule exists to render it. That is the gap this file
 * closes, and the reason it reads the stylesheet as text rather than mounting
 * anything — jsdom does not load index.css, so no component test can see this.
 *
 * Upstream's row highlight (`.session-list-row:has(> .session-list-item
 * [aria-current="page"])`) is deliberately NOT asserted against: it is
 * complementary, not a substitute. The highlight says which VISIBLE row is
 * open; this mark says where the open session IS when it is off screen.
 */

const TICK_CLASS = 'session-list-open-tick'
const WEB_SRC = resolve(__dirname, '..')

function read(relativePath: string): string {
    return readFileSync(resolve(WEB_SRC, relativePath), 'utf8')
}

describe('session-list open-tick: markup and stylesheet must not drift apart', () => {
    it('renders the tick span in SessionList.tsx', () => {
        expect(read('components/SessionList.tsx')).toContain(`className="${TICK_CLASS}"`)
    })

    it('styles the tick in index.css — the half that went missing silently', () => {
        const css = read('index.css')
        expect(css).toContain(`.${TICK_CLASS}`)
        // Not merely a mention: the rule must actually place and size the mark,
        // or the span is still invisible while this guard reads as green.
        const rule = css.slice(css.indexOf(`.${TICK_CLASS}`))
        const body = rule.slice(0, rule.indexOf('}'))
        expect(body).toMatch(/position:\s*absolute/)
        expect(body).toMatch(/width:\s*\d/)
        expect(body).toMatch(/height:\s*\d/)
        expect(body).toMatch(/background:/)
    })

    it('keeps the tooltip locale key the span references', () => {
        expect(read('components/SessionList.tsx')).toContain("t('sessions.openTick.tooltip')")
        expect(read('lib/locales/en.ts')).toContain('sessions.openTick.tooltip')
    })
})
