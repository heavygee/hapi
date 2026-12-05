import { describe, expect, it } from 'vitest'
import {
    formatReasoningLabel,
    formatCompactReasoningLabel,
    getReasoningEffortForFlavor,
    shouldShowReasoningStatusLabel
} from './codexStatusLabels'

describe('codexStatusLabels', () => {
    it('formats unset and default effort as reasoning default', () => {
        expect(formatReasoningLabel(null)).toBe('reasoning default')
        expect(formatReasoningLabel(undefined)).toBe('reasoning default')
        expect(formatReasoningLabel('default')).toBe('reasoning default')
        expect(formatReasoningLabel('  DEFAULT  ')).toBe('reasoning default')
    })

    it('formats selected efforts', () => {
        expect(formatReasoningLabel('xhigh')).toBe('reasoning xhigh')
        expect(formatReasoningLabel('Ultra')).toBe('reasoning ultra')
    })

    it('can omit the reasoning field label', () => {
        expect(formatReasoningLabel('xhigh', false)).toBe('xhigh')
        expect(formatReasoningLabel(null, false)).toBe('default')
    })

    it('formats compact effort-only labels', () => {
        expect(formatCompactReasoningLabel(null)).toBe('default')
        expect(formatCompactReasoningLabel('default')).toBe('default')
        expect(formatCompactReasoningLabel('xhigh')).toBe('xhigh')
        expect(formatCompactReasoningLabel(' Ultra ')).toBe('ultra')
    })

    it('only shows the label for codex and opencode', () => {
        expect(shouldShowReasoningStatusLabel('codex')).toBe(true)
        expect(shouldShowReasoningStatusLabel('opencode')).toBe(true)
        expect(shouldShowReasoningStatusLabel('claude')).toBe(false)
        expect(shouldShowReasoningStatusLabel(null)).toBe(false)
    })
})

describe('reasoning status metadata', () => {
    it('formats Pi reasoning labels with the shared formatter', () => {
        expect(formatReasoningLabel('MAX')).toBe('reasoning max')
        expect(formatCompactReasoningLabel(' MAX ')).toBe('max')
    })

    it('uses model reasoning effort for Codex/OpenCode and ordinary effort only for Pi', () => {
        expect(getReasoningEffortForFlavor('codex', 'xhigh', 'max')).toBe('xhigh')
        expect(getReasoningEffortForFlavor('opencode', 'high', 'max')).toBe('high')
        expect(getReasoningEffortForFlavor('pi', 'xhigh', 'max')).toBe('max')
        expect(getReasoningEffortForFlavor('claude', 'xhigh', 'max')).toBeNull()
        expect(getReasoningEffortForFlavor('grok', 'xhigh', 'max')).toBeNull()
        expect(getReasoningEffortForFlavor(null, 'xhigh', 'max')).toBeNull()
    })

    it('keeps unset defaults for Codex/OpenCode and requires a real Pi effort', () => {
        expect(shouldShowReasoningStatusLabel('codex', null)).toBe(true)
        expect(shouldShowReasoningStatusLabel('opencode', null)).toBe(true)
        expect(shouldShowReasoningStatusLabel('pi', 'max')).toBe(true)
        expect(shouldShowReasoningStatusLabel('pi', null)).toBe(false)
        expect(shouldShowReasoningStatusLabel('pi', '   ')).toBe(false)
        expect(shouldShowReasoningStatusLabel('claude', 'max')).toBe(false)
        expect(shouldShowReasoningStatusLabel('grok', 'max')).toBe(false)
        expect(shouldShowReasoningStatusLabel(null, 'max')).toBe(false)
    })
})
