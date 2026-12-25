/** ECMAScript Time Clip bound; outside this, `Date` is Invalid and Intl throws. */
const MAX_TIME_MS = 8.64e15

/** Translator callback used by relative-time helpers (and the kebab alias). */
export type TFunc = (key: string, params?: Record<string, string | number>) => string

function normalizeEpochMs(value: number): number | null {
    const ms = value < 1_000_000_000_000 ? value * 1000 : value
    if (!Number.isFinite(ms) || Math.abs(ms) > MAX_TIME_MS) return null
    return ms
}

function isValidDate(date: Date): boolean {
    return Number.isFinite(date.getTime())
}

export function formatSessionListDate(date: Date): string {
    const year = String(date.getFullYear())
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}/${month}/${day}`
}

/**
 * Compact calendar stamp for session-row ages. Same-year dates are a
 * locale-aware month/day (Intl 2-digit); prior-year dates keep a two-digit
 * year so touch users can tell years apart without the full YYYY/MM/DD
 * width. Tooltips keep the full stamp.
 *
 * Returns `null` when `date` is Invalid (finite out-of-range epoch) so a
 * single bad import stamp cannot RangeError the session list.
 */
export function formatSessionRowAbsoluteDate(
    date: Date,
    now: Date = new Date(),
    locale?: string,
): string | null {
    if (!isValidDate(date)) return null
    if (date.getFullYear() === now.getFullYear()) {
        return new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit' }).format(date)
    }
    return new Intl.DateTimeFormat(locale, {
        month: '2-digit',
        day: '2-digit',
        year: '2-digit',
    }).format(date)
}

const DAY_MS = 24 * 60 * 60_000
/** Approximates a calendar year; ignores leap days, so the cutover can land a day early in a leap year. */
const YEAR_MS = 365 * DAY_MS
/** Prefer "almost 1y ago" once roughly eleven months have passed. */
const ALMOST_YEAR_MS = 330 * DAY_MS

/**
 * Formats an epoch ms / s value as a localised relative age label.
 * Accepts both ms and seconds; values smaller than 1e12 are treated as seconds.
 *
 * Buckets:
 *   < 1 min    -> "just now"
 *   < 1 hour   -> "Nm ago"
 *   < 1 day    -> "Nh ago"
 *   < 14 days  -> "Nd ago"
 *   < 60 days  -> "Nw ago"
 *   < 330 days -> "Nmo ago"
 *   < 1 year   -> "almost 1y ago"
 *   else       -> absolute locale date (e.g. "2025/06/13")
 *
 * Returns `null` when the input is not finite or outside the Date range.
 */
export function formatRelativeTime(
    value: number,
    t: TFunc
): string | null {
    const ms = normalizeEpochMs(value)
    if (ms === null) return null
    const delta = Date.now() - ms
    if (delta < 60_000) return t('session.time.justNow')
    const minutes = Math.floor(delta / 60_000)
    if (minutes < 60) return t('session.time.minutesAgo', { n: minutes })
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return t('session.time.hoursAgo', { n: hours })
    const days = Math.floor(hours / 24)
    if (days < 14) return t('session.time.daysAgo', { n: days })
    if (delta < 60 * DAY_MS) {
        const weeks = Math.max(2, Math.floor(days / 7))
        return t('session.time.weeksAgo', { n: weeks })
    }
    if (delta < ALMOST_YEAR_MS) {
        const months = Math.max(2, Math.floor(days / 30))
        return t('session.time.monthsAgo', { n: months })
    }
    if (delta < YEAR_MS) return t('session.time.almostOneYearAgo')
    return formatSessionListDate(new Date(ms))
}

/**
 * Session-row ages are always in the past, so the visible label omits "ago".
 * Same buckets as formatRelativeTime. Tooltips keep the absolute stamp.
 *
 * Returns `null` when the input is not finite or outside the Date range so
 * Intl cannot throw during row render.
 */
export function formatSessionRowRelativeTime(
    value: number,
    t: TFunc,
    locale?: string,
): string | null {
    const ms = normalizeEpochMs(value)
    if (ms === null) return null
    const delta = Date.now() - ms
    if (delta < 60_000) return t('session.time.justNow')
    const minutes = Math.floor(delta / 60_000)
    if (minutes < 60) return t('session.time.compact.minutes', { n: minutes })
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return t('session.time.compact.hours', { n: hours })
    const days = Math.floor(hours / 24)
    if (days < 14) return t('session.time.compact.days', { n: days })
    if (delta < 60 * DAY_MS) {
        const weeks = Math.max(2, Math.floor(days / 7))
        return t('session.time.compact.weeks', { n: weeks })
    }
    if (delta < ALMOST_YEAR_MS) {
        const months = Math.max(2, Math.floor(days / 30))
        return t('session.time.compact.months', { n: months })
    }
    if (delta < YEAR_MS) return t('session.time.compact.almostOneYear')
    return formatSessionRowAbsoluteDate(new Date(ms), new Date(), locale)
}

/**
 * Absolute date+time string for tooltips that want the precise stamp
 * alongside the smart-relative label. Locale-aware.
 */
export function formatAbsoluteDateTime(value: number): string | null {
    const ms = normalizeEpochMs(value)
    if (ms === null) return null
    return new Date(ms).toLocaleString()
}
