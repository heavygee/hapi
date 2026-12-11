/**
 * Session-row width budget (#384).
 *
 * The title is the identifier; ornaments compete for the remainder.
 * Constants also reserve the restored grouping row (member indent from
 * origin/main) and a future flat-mode parent affordance (tiann/hapi#2832).
 */

/** Title keeps at least this share of the header before ornaments compete. */
export const SESSION_ROW_TITLE_MIN_SHARE = 0.55

/** Title floor in rem — readable on a Quest-width list. */
export const SESSION_ROW_TITLE_MIN_REM = 12

/** Restored grouping member indent (`pl-[2.125rem]` on origin/main). */
export const SESSION_ROW_MEMBER_INDENT_REM = 2.125

/**
 * Compact parent chip for a later flat list mode (tiann/hapi#2832).
 * Recorded budget only. Do not apply this as width, padding, or an empty
 * slot until that chip exists: unused reservation takes space from the title.
 * A flat mode replaces the member indent and puts the chip on `.session-row-meta`.
 */
export const SESSION_ROW_PARENT_AFFORDANCE_REM = 1.75

export function shouldStackIssueAndPr(hasIssue: boolean, hasPr: boolean): boolean {
    return hasIssue && hasPr
}

/** Which reference chips the metadata line must leave room for. */
export function sessionRowRefChips(hasIssue: boolean, hasPr: boolean): 'both' | 'issue' | 'pr' | undefined {
    if (hasIssue && hasPr) return 'both'
    if (hasIssue) return 'issue'
    if (hasPr) return 'pr'
    return undefined
}

export type SessionRowTimeReferent = 'lastActivity' | 'stoppedAt' | 'importedFromCodex'

export function sessionRowTimeReferent(opts: {
    imported: boolean
    showStoppedTime: boolean
    active: boolean
}): SessionRowTimeReferent {
    if (opts.imported) return 'importedFromCodex'
    if (opts.showStoppedTime && !opts.active) return 'stoppedAt'
    return 'lastActivity'
}

/**
 * Relative age is last activity (or stop/import time). While a turn is
 * running the spinner already says "now"; unread still needs the age cue.
 */
export function shouldShowSessionRowAge(opts: {
    thinking: boolean
    unread: boolean
}): boolean {
    if (opts.thinking && !opts.unread) return false
    return true
}

/**
 * Visible age text names its referent when that referent is not last activity.
 * Last activity stays bare (`23h`). Blocked-since stays on the title tooltip.
 */
export function sessionRowVisibleAge(opts: {
    referent: SessionRowTimeReferent
    relativeLabel: string
    importAgeAlreadyNamed: boolean
    blockedAge?: string | null
    t: (key: string, params?: Record<string, string | number>) => string
}): string {
    if (opts.referent === 'stoppedAt') {
        return opts.t('session.time.visible.stopped', { time: opts.relativeLabel })
    }
    if (opts.referent === 'importedFromCodex' && !opts.importAgeAlreadyNamed) {
        return opts.t('session.time.visible.imported', { time: opts.relativeLabel })
    }
    return opts.relativeLabel
}

export function sessionRowTimeTitle(
    referent: SessionRowTimeReferent,
    absolute: string | null,
    blockedSinceAbsolute: string | null,
    t: (key: string, params?: Record<string, string | number>) => string
): string | undefined {
    if (!absolute) return undefined
    const label = referent === 'stoppedAt'
        ? t('session.time.referent.stopped', { time: absolute })
        : referent === 'importedFromCodex'
            ? t('session.time.referent.imported', { time: absolute })
            : t('session.time.referent.lastActivity', { time: absolute })
    if (blockedSinceAbsolute) {
        return `${label} · ${t('session.time.referent.blockedSince', { time: blockedSinceAbsolute })}`
    }
    return label
}
