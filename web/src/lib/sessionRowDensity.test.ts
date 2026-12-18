import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
    SESSION_ROW_MEMBER_INDENT_REM,
    SESSION_ROW_PARENT_AFFORDANCE_REM,
    SESSION_ROW_TITLE_MIN_REM,
    SESSION_ROW_TITLE_MIN_SHARE,
    sessionRowRefChips,
    sessionRowTimeReferent,
    sessionRowVisibleAge,
    shouldShowSessionRowAge,
    shouldStackIssueAndPr,
} from './sessionRowDensity'

describe('sessionRowDensity width budget', () => {
    it('gives the title a guaranteed minimum share and floor', () => {
        expect(SESSION_ROW_TITLE_MIN_SHARE).toBe(0.55)
        expect(SESSION_ROW_TITLE_MIN_REM).toBe(12)
    })

    it('keeps the title line from wrapping when archive actions appear', () => {
        const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8')
        expect(css).not.toMatch(/\.session-row-header\s*\{[^}]*flex-wrap:\s*wrap/)
    })

    it('lets the title take the first line on sidebar and Quest widths', () => {
        const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8')
        expect(css).toContain('container-name: session-row')
        expect(css).toContain('@container session-row (max-width: 32rem)')
        expect(css).toContain('flex-basis: 55%')
        expect(css).toMatch(/@container session-row \(max-width: 32rem\)[\s\S]*\.session-row-title/)
    })

    it('reserves restored grouping indent and a future flat-mode parent affordance', () => {
        expect(SESSION_ROW_MEMBER_INDENT_REM).toBe(2.125)
        expect(SESSION_ROW_PARENT_AFFORDANCE_REM).toBeGreaterThan(0)
    })

    it('stacks issue and PR chips only when both are present', () => {
        expect(shouldStackIssueAndPr(true, true)).toBe(true)
        expect(shouldStackIssueAndPr(true, false)).toBe(false)
        expect(shouldStackIssueAndPr(false, true)).toBe(false)
        expect(shouldStackIssueAndPr(false, false)).toBe(false)
    })

    it('names which reference chips a row must reserve space for', () => {
        expect(sessionRowRefChips(true, true)).toBe('both')
        expect(sessionRowRefChips(true, false)).toBe('issue')
        expect(sessionRowRefChips(false, true)).toBe('pr')
        expect(sessionRowRefChips(false, false)).toBeUndefined()
    })

    it('keeps reference chips on the metadata line instead of a new row', () => {
        const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8')
        expect(css).toContain('.session-row-meta')
        expect(css).toContain('--session-row-parent-affordance: 1.75rem')
        expect(css).not.toContain('var(--session-row-parent-affordance')
        expect(css).toContain('.session-row-refs')
        expect(css).toMatch(/\.session-row-refs[\s\S]*flex-direction:\s*row/)
        // Grid-pin contract (freeze tip): refs sit on the metadata line via
        // top:2.25rem, not the old @container absolute-only-under-32rem rule.
        expect(css).toMatch(/\.session-list-row\s*>\s*\.session-row-refs[\s\S]*top:\s*2\.25rem/)
        expect(css).toContain('display: grid')
        expect(css).toContain('--session-row-ref-reserve')
    })
})

describe('sessionRowDensity relative time', () => {
    it('names last activity as the default referent', () => {
        expect(sessionRowTimeReferent({
            imported: false,
            showStoppedTime: false,
            active: true,
        })).toBe('lastActivity')
    })

    it('names stop time when Active-first orders a stopped row by it', () => {
        expect(sessionRowTimeReferent({
            imported: false,
            showStoppedTime: true,
            active: false,
        })).toBe('stoppedAt')
        expect(sessionRowTimeReferent({
            imported: false,
            showStoppedTime: true,
            active: true,
        })).toBe('lastActivity')
    })

    it('names Codex import age while the import marker is set', () => {
        expect(sessionRowTimeReferent({
            imported: true,
            showStoppedTime: false,
            active: true,
        })).toBe('importedFromCodex')
    })

    it('keeps last-activity ages bare and names stop and import ages in the visible text', () => {
        const t = (key: string, params?: Record<string, string | number>) => {
            if (key === 'session.time.visible.stopped') return `stopped ${params?.time}`
            if (key === 'session.time.visible.imported') return `imported ${params?.time}`
            if (key === 'session.time.visible.blocked') return `blocked ${params?.time}`
            return key
        }
        expect(sessionRowVisibleAge({
            referent: 'lastActivity',
            relativeLabel: '23h',
            importAgeAlreadyNamed: false,
            blockedAge: null,
            t,
        })).toBe('23h')
        expect(sessionRowVisibleAge({
            referent: 'stoppedAt',
            relativeLabel: '23h',
            importAgeAlreadyNamed: false,
            blockedAge: null,
            t,
        })).toBe('stopped 23h')
        expect(sessionRowVisibleAge({
            referent: 'importedFromCodex',
            relativeLabel: 'imported from Codex 3h',
            importAgeAlreadyNamed: true,
            blockedAge: null,
            t,
        })).toBe('imported from Codex 3h')
        expect(sessionRowVisibleAge({
            referent: 'importedFromCodex',
            relativeLabel: '2w',
            importAgeAlreadyNamed: false,
            blockedAge: null,
            t,
        })).toBe('imported 2w')
    })

    it('keeps blocked-since off the visible age', () => {
        const t = (key: string, params?: Record<string, string | number>) => {
            if (key === 'session.time.visible.blocked') return `blocked ${params?.time}`
            return key
        }
        expect(sessionRowVisibleAge({
            referent: 'lastActivity',
            relativeLabel: '12m',
            importAgeAlreadyNamed: false,
            blockedAge: '11m',
            t,
        })).toBe('12m')
    })

    it('hides the age while a turn is running unless the row is unread', () => {
        expect(shouldShowSessionRowAge({ thinking: true, unread: false })).toBe(false)
        expect(shouldShowSessionRowAge({ thinking: true, unread: true })).toBe(true)
        expect(shouldShowSessionRowAge({ thinking: false, unread: false })).toBe(true)
    })
})
