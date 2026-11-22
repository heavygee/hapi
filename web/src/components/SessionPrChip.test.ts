import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    DEFAULT_PR_CHIP_DISPLAY,
    formatGithubPrChipLabel,
    mergePrChipDisplayProfile,
    resolveGithubPrChipDisplay
} from '@hapi/protocol'
import { formatGithubPrChipTitle } from './SessionPrChip'
import type { GithubPrExternalRef } from '@/types/api'

const baseRef = (over: Partial<GithubPrExternalRef> = {}): GithubPrExternalRef => ({
    kind: 'github_pr',
    repo: 'tiann/hapi',
    number: 1163,
    url: 'https://github.com/tiann/hapi/pull/1163',
    role: 'primary',
    ...over
})

const keyedT = (key: string, params?: Record<string, string | number>) => {
    if (!params) return key
    if ('n' in params) return `${key}:${params.n}`
    if ('time' in params) return `${key}:${params.time}`
    return key
}

afterEach(() => {
    vi.useRealTimers()
})

describe('SessionPrChip helpers', () => {
    it('formats the chip label from the PR number only when snapshot is absent', () => {
        const ref = baseRef()
        const display = resolveGithubPrChipDisplay(ref, DEFAULT_PR_CHIP_DISPLAY)
        expect(formatGithubPrChipLabel(ref, display)).toBe('PR#1163')
    })

    it('uses generic forge label without Meta action prose by default', () => {
        const ref = baseRef({
            checks: 'pass',
            merge: 'clean',
            statusCheckedAt: 1_700_000_000_000
        })
        const display = resolveGithubPrChipDisplay(ref, DEFAULT_PR_CHIP_DISPLAY, 1_700_000_000_000)
        expect(display.label).toBe('ready to merge')
        expect(display.action).toBeUndefined()
        // Forge defaults have no emoji — compact glyph is PR#N.
        expect(formatGithubPrChipLabel(ref, display)).toBe('PR#1163')
    })

    it('mutes to ? when statusCheckedAt is older than staleMs', () => {
        const checkedAt = 1_700_000_000_000
        const ref = baseRef({
            checks: 'fail',
            statusCheckedAt: checkedAt
        })
        const display = resolveGithubPrChipDisplay(
            ref,
            DEFAULT_PR_CHIP_DISPLAY,
            checkedAt + DEFAULT_PR_CHIP_DISPLAY.staleMs + 1
        )
        expect(display.stale).toBe(true)
        expect(formatGithubPrChipLabel(ref, display)).toBe('?#1163')
    })

    it('applies estate display overrides for emoji and action terms', () => {
        const profile = mergePrChipDisplayProfile({
            estateCodes: {
                'babysit.needs_work': {
                    emoji: '⚠️',
                    tone: 'needs_work',
                    label: 'needs work',
                    action: 'rebase (merge state dirty)'
                }
            }
        })
        vi.useFakeTimers()
        const checkedAt = 1_700_000_000_000
        vi.setSystemTime(checkedAt + 90 * 60_000)
        const ref = baseRef({
            merge: 'conflicting',
            statusCheckedAt: checkedAt,
            estateCode: 'babysit.needs_work'
        })
        const display = resolveGithubPrChipDisplay(ref, profile, Date.now())
        const title = formatGithubPrChipTitle(ref, display, keyedT)
        expect(formatGithubPrChipLabel(ref, display)).toBe('⚠️#1163')
        expect(title).toBe(
            '⚠️#1163 tiann/hapi#1163 · needs work · session.item.prChecked:session.time.hoursAgo:1 — rebase (merge state dirty)'
        )
        expect(title).not.toMatch(/T\d{2}:\d{2}:\d{2}/)
    })

    it('maps default forge labels through i18n keys', () => {
        const ref = baseRef({
            checks: 'pass',
            merge: 'clean',
            statusCheckedAt: 1_700_000_000_000
        })
        const display = resolveGithubPrChipDisplay(ref, DEFAULT_PR_CHIP_DISPLAY, 1_700_000_000_000)
        const title = formatGithubPrChipTitle(ref, display, keyedT)
        expect(title).toContain('session.item.prStatus.readyToMerge')
        expect(title).toContain('session.item.prChecked:')
        expect(title).not.toContain('ready to merge')
        expect(title).not.toMatch(/\bchecked\b/)
    })

    it('formats a compact PR marker when status is absent', () => {
        expect(formatGithubPrChipLabel(baseRef({ number: 1160, url: 'https://github.com/tiann/hapi/pull/1160' }))).toBe('PR')
    })

    it('shows the Meta status emoji only when status is cached on the ref', () => {
        const now = 1_700_000_000_000 + 60_000
        expect(formatGithubPrChipLabel(baseRef({
            status: 'needs_work',
            statusCheckedAt: 1_700_000_000_000,
            statusAction: 'fix failing CI'
        }), now)).toBe('⚠️')
    })

    it('mutes to ❓ when statusCheckedAt is older than staleMs (3h)', () => {
        const checkedAt = 1_700_000_000_000
        const now = checkedAt + GITHUB_PR_CHIP_STALE_MS + 1
        const ref = baseRef({
            status: 'clean',
            statusCheckedAt: checkedAt
        })
        expect(resolveGithubPrChipDisplay(ref, now)).toEqual({
            status: 'unknown',
            stale: true
        })
        expect(formatGithubPrChipLabel(ref, now)).toBe('❓')
    })

    it('keeps tone when cache is fresh', () => {
        const checkedAt = 1_700_000_000_000
        const now = checkedAt + GITHUB_PR_CHIP_STALE_MS - 1
        expect(resolveGithubPrChipDisplay(baseRef({
            status: 'pending',
            statusCheckedAt: checkedAt
        }), now)).toEqual({ status: 'pending', stale: false })
    })

    it('does not treat missing statusCheckedAt as stale', () => {
        expect(resolveGithubPrChipDisplay(baseRef({ status: 'clean' }), Date.now())).toEqual({
            status: 'clean',
            stale: false
        })
    })

    it('falls back to the uncached display for a status outside this project\'s known vocabulary (operator decision, hapi#238 schema reconciliation)', () => {
        // Regression: the wire schema stopped enforcing this fork's own
        // chip-status enum, so a status value from a different project's
        // own PR-workflow vocabulary (or just a typo) can now arrive here as
        // a plain string the type system doesn't guarantee is one of the
        // known values — must degrade gracefully, not crash or render junk.
        expect(resolveGithubPrChipDisplay(baseRef({ status: 'purple' }), Date.now())).toEqual({
            status: undefined,
            stale: false
        })
        expect(formatGithubPrChipLabel(baseRef({ status: 'purple' }))).toBe('PR')
    })

    it('does not infer a PR from title-like strings (structured refs only)', () => {
        // Callers must pass metadata.externalRefs — never parse "PR #1160" titles.
        expect(getPrimaryGithubPrRef(undefined)).toBeNull()
        expect(getPrimaryGithubPrRef([])).toBeNull()
    })

    it('maps Meta emoji contract to stable status enums', () => {
        expect(githubPrStatusFromEmoji('✅')).toBe('clean')
        expect(githubPrStatusFromEmoji('⚠️')).toBe('needs_work')
        expect(githubPrStatusFromEmoji('🛑')).toBe('needs_operator')
        expect(githubPrStatusEmoji('merged')).toBe('🔧')
        expect(githubPrStatusEmoji('needs_operator')).toBe('🛑')
        expect(githubPrStatusEmoji('unknown')).toBe('❓')
        expect(githubPrStatusFromEmoji('❓')).toBe('unknown')
        expect(githubPrStatusFromEmoji('?')).toBe('unknown')
    })

    it('pulses only while hold status is fresh', () => {
        const now = 1_700_000_000_000 + 60_000
        const hold = resolveGithubPrChipDisplay(baseRef({
            status: 'needs_operator',
            statusCheckedAt: 1_700_000_000_000,
            statusAction: 'HOLD @tiann: please trim'
        }), now)
        expect(formatGithubPrChipLabel(baseRef({
            status: 'needs_operator',
            statusCheckedAt: 1_700_000_000_000
        }), now)).toBe('🛑')
        expect(isGithubPrHoldPulse(hold)).toBe(true)
        expect(isGithubPrHoldPulse(resolveGithubPrChipDisplay(baseRef({
            status: 'needs_work',
            statusCheckedAt: 1_700_000_000_000
        }), now))).toBe(false)
        expect(isGithubPrHoldPulse(resolveGithubPrChipDisplay(baseRef({
            status: 'needs_operator',
            statusCheckedAt: 1_700_000_000_000
        }), 1_700_000_000_000 + GITHUB_PR_CHIP_STALE_MS + 1))).toBe(false)
    })

    it('uses relative ago in chip title (tooltip already - no absolute nest)', () => {
        const checkedAt = Date.now() - 90 * 60_000
        const ref = baseRef({
            status: 'needs_work',
            statusCheckedAt: checkedAt,
            statusAction: 'rebase (merge state dirty)'
        })
        const display = resolveGithubPrChipDisplay(ref, Date.now())
        const title = formatGithubPrChipTitle(ref, display, keyedT)
        expect(title.startsWith('⚠️ ')).toBe(true)
        expect(title).toContain('tiann/hapi#1163')
        expect(title).toContain('needs_work')
        expect(title).toContain('rebase (merge state dirty)')
        // Prefer relative/keyed ago buckets — never nest an ISO timestamp in the title.
        expect(title).not.toMatch(/T\d{2}:\d{2}:\d{2}/)
        expect(title).toMatch(/session\.time\.(minutesAgo|hoursAgo)|ago/i)
    })
})
