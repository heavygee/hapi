/**
 * Parser for upstream Codex PR review verdicts.
 *
 * Contract source: `tiann/hapi:.github/workflows/../.github/scripts/pr-review.cjs` (VERSION = 2).
 * The bot validates a structured object and then renders it to markdown, so every field's
 * markdown shape is known exactly. Full inventory + rationale:
 * `docs/tooling/codex-review-verdict-signals.md`.
 *
 * WHY THIS EXISTS (do not "simplify" back to prose matching):
 * the previous verdict read matched ENGLISH PROSE in the body
 * (`'^\*\*[^*]*Needs changes'` + a "no findings" allowlist). `result.language` may be `zh`,
 * in which case the headline is `⚠️ 需要调整` and never matches "Needs changes" — so a zh
 * Approach rejection carrying no Blocker/Major findings fell through to findings parsing and
 * scored CLEAN. That is the tiann/hapi#2147 round-9 false-green reopened along the language
 * axis. Read the verdict, in both languages, and FAIL CLOSED.
 */

const VERSION = 2
const SEVERITIES = ['Blocker', 'Major', 'Minor', 'Nit']
const BLOCKING_SEVERITIES = ['Blocker', 'Major']

/**
 * Mirrors LABELS in pr-review.cjs. Parity is ENFORCED by the language-table test
 * in codex-verdict-parse.test.mjs, which reads upstream's own validation list —
 * add the language here and that test goes green. This is deliberately not a
 * manual-sync obligation any more: the previous wording asked a human to keep two
 * files aligned and gave a reader no hint that a guard existed, which invites
 * deleting the test as redundant with the comment.
 */
const LABELS = {
    en: {
        mode: 'Review mode',
        modes: { initial: 'initial', follow_up_context: 'follow-up after context changes', follow_up_commits: 'follow-up after new commits' },
        requirement: 'Requirement', approach: 'Approach', code: 'Code', questions: 'Questions',
        status: { pass: 'Pass', needs_changes: 'Needs changes', needs_clarification: 'Needs clarification', not_reviewed: 'Not reviewed', reviewed: 'Reviewed' },
        headline: { pass: '✅ All stages passed', needs_changes: '⚠️ Needs changes', needs_clarification: '❓ Needs clarification' },
    },
    zh: {
        mode: '评审模式',
        modes: { initial: '首次评审', follow_up_context: '说明更新后的复评', follow_up_commits: '新提交后的复评' },
        requirement: '需求合理性', approach: '实现方向', code: '代码实现', questions: '待澄清问题',
        status: { pass: '通过', needs_changes: '需要调整', needs_clarification: '需要澄清', not_reviewed: '未评审', reviewed: '已评审' },
        headline: { pass: '✅ 全部通过', needs_changes: '⚠️ 需要调整', needs_clarification: '❓ 需要澄清' },
    },
}

/**
 * Languages this parser can actually read. Exported so a test can compare it
 * against upstream's own list rather than trusting the "keep in sync" comment
 * above — that comment is an instruction to a human, and instructions rot.
 *
 * Why it matters (2026-12-09): pec_bot_body_findings_clean now vetoes on this
 * parser's verdict, which closed the zh false-green. But detectLanguage returns
 * null for a language absent from LABELS, so no verdict is derived, the veto
 * does not fire, and the body falls through to the ENGLISH checks — the same
 * false-green, on a new axis, silently. The instance is closed; the class is not.
 * A red test the day upstream adds a third language is the whole point.
 */
export const SUPPORTED_LANGUAGES = Object.keys(LABELS)

/** Longest-match first so 'Needs clarification' is not shadowed by 'Needs changes'. */
function statusFromLabel(labels, text) {
    const entries = Object.entries(labels.status).sort((a, b) => b[1].length - a[1].length)
    for (const [key, label] of entries) {
        if (text === label) return key
    }
    return null
}

function detectLanguage(body) {
    for (const [lang, labels] of Object.entries(LABELS)) {
        for (const headline of Object.values(labels.headline)) {
            if (body.includes(headline)) return lang
        }
    }
    // Fall back on a stage label so a body with a mangled headline is still classifiable.
    for (const [lang, labels] of Object.entries(LABELS)) {
        if (body.includes(`**${labels.requirement} —`)) return lang
    }
    return null
}

function headlineVerdict(body, labels) {
    // Longest first: '⚠️ Needs changes' vs '❓ Needs clarification' share no prefix, but the
    // status map does, and future labels might.
    const entries = Object.entries(labels.headline).sort((a, b) => b[1].length - a[1].length)
    for (const [key, text] of entries) {
        if (body.includes(text)) return key
    }
    return null
}

/** Headline suffix: en ` (2 Minor, 1 Major)`, zh `（2 Minor，1 Major）`. Severities stay English. */
function parseSeverityCounts(body) {
    const counts = {}
    for (const severity of SEVERITIES) {
        const m = body.match(new RegExp(`(\\d+)\\s+${severity}\\b`))
        if (m) counts[severity] = Number(m[1])
    }
    return counts
}

function parseStage(body, stageLabel, labels) {
    // `**<StageLabel> — <StatusLabel>**` — em dash per the renderer; tolerate hyphen/en dash.
    const re = new RegExp(`\\*\\*${stageLabel}\\s*[—–-]\\s*([^*]+)\\*\\*`)
    const m = body.match(re)
    if (!m) return { status: null, label: null }
    const label = m[1].trim()
    return { status: statusFromLabel(labels, label), label }
}

/** `- [Severity] Title — \`path:line\`` */
function parseFindings(body) {
    const out = []
    const re = new RegExp(`^-\\s*\\[(${SEVERITIES.join('|')})\\]\\s*(.+?)\\s*[—–-]\\s*\`([^:\`]+):(\\d+)\`\\s*$`, 'gm')
    let m
    while ((m = re.exec(body)) !== null) {
        out.push({ severity: m[1], title: m[2].trim(), path: m[3], line: Number(m[4]) })
    }
    return out
}

function parseListSection(body, heading) {
    const re = new RegExp(`\\*\\*${heading}\\*\\*\\s*\\n([\\s\\S]*?)(?=\\n\\*\\*|$)`)
    const m = body.match(re)
    if (!m) return []
    return m[1].split('\n').map(l => l.trim()).filter(l => l.startsWith('- ')).map(l => l.slice(2).trim())
}

function parseReviewMode(body, labels) {
    const m = body.match(new RegExp(`${labels.mode}\\s*[:：]\\s*(.+)`))
    if (!m) return null
    const text = m[1].trim()
    for (const [key, label] of Object.entries(labels.modes)) {
        if (text === label) return key
    }
    return null
}

function parseInputId(body) {
    const m = body.match(new RegExp(`<!--\\s*hapi-pr-review:v(\\d+):([0-9a-f]+)\\s*-->`))
    return m ? { version: Number(m[1]), inputId: m[2] } : { version: null, inputId: null }
}

/**
 * Recompute the verdict from stages + findings exactly as pr-review.cjs `verdict()` does.
 * Exposed so callers can cross-check it against the rendered headline: a disagreement means
 * our parse is wrong or the body was edited, and must be treated as unclean.
 */
function computeVerdict({ requirement, approach, findings }) {
    const stages = [requirement.status, approach.status]
    if (stages.includes('needs_changes')) return 'needs_changes'
    if (stages.includes('needs_clarification')) return 'needs_clarification'
    if (findings.some(f => BLOCKING_SEVERITIES.includes(f.severity))) return 'needs_changes'
    if (stages.includes(null)) return null
    return 'pass'
}

/**
 * Parse a rendered review body.
 * Returns `{ parseOk, clean, ... }`. `clean` is true ONLY for an unambiguous pass —
 * any parse failure, language we do not know, or headline/computed disagreement yields false.
 */
export function parseCodexVerdict(body) {
    const empty = {
        parseOk: false, clean: false, language: null, verdict: null, verdictFromHeadline: null,
        verdictComputed: null, verdictAgrees: false, requirement: { status: null, label: null },
        approach: { status: null, label: null }, code: { status: null, label: null },
        findings: [], severityCounts: {}, blockingFindings: [], questions: [], reviewMode: null,
        version: null, inputId: null, stageOfFailure: null,
    }
    if (typeof body !== 'string' || !body.trim()) return empty

    const language = detectLanguage(body)
    if (!language) return { ...empty, parseOk: false }
    const labels = LABELS[language]

    const requirement = parseStage(body, labels.requirement, labels)
    const approach = parseStage(body, labels.approach, labels)
    const code = parseStage(body, labels.code, labels)
    const findings = parseFindings(body)
    const verdictFromHeadline = headlineVerdict(body, labels)
    const verdictComputed = computeVerdict({ requirement, approach, findings })
    const verdictAgrees = verdictFromHeadline !== null && verdictFromHeadline === verdictComputed
    // Prefer the headline (it is what the bot asserted); never let a missing headline pass.
    const verdict = verdictFromHeadline ?? verdictComputed

    const stageOfFailure = requirement.status && requirement.status !== 'pass' ? 'requirement'
        : approach.status && approach.status !== 'pass' && approach.status !== 'not_reviewed' ? 'approach'
            : findings.some(f => BLOCKING_SEVERITIES.includes(f.severity)) ? 'code' : null

    const parseOk = verdictFromHeadline !== null && requirement.status !== null && code.status !== null

    return {
        parseOk,
        clean: parseOk && verdict === 'pass' && verdictAgrees,
        language, verdict, verdictFromHeadline, verdictComputed, verdictAgrees,
        requirement, approach, code,
        findings,
        severityCounts: parseSeverityCounts(body),
        blockingFindings: findings.filter(f => BLOCKING_SEVERITIES.includes(f.severity)),
        questions: parseListSection(body, labels.questions),
        reviewMode: parseReviewMode(body, labels),
        ...parseInputId(body),
        stageOfFailure,
    }
}

/**
 * Derived round-control signals. `bodies` must be ordered OLDEST → NEWEST.
 * This is the signal the 23-round archive_peer loop lacked: a 1st and a 14th Approach
 * rejection render identically, so nothing on any surface could express "this is the 14th".
 */
export function deriveVerdictSignals(bodies) {
    const parsed = (Array.isArray(bodies) ? bodies : []).map(parseCodexVerdict)
    let approachRejectionsConsecutive = 0
    let codeNeverReviewedConsecutive = 0
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
        if (parsed[i].approach.status === 'needs_changes') approachRejectionsConsecutive += 1
        else break
    }
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
        if (parsed[i].code.status === 'not_reviewed') codeNeverReviewedConsecutive += 1
        else break
    }
    const latest = parsed[parsed.length - 1] ?? null

    // A path:line seen in more than one round is a restatement; a path new in the latest round
    // is a genuinely new finding. Distinguishing these took manual work three times in one day.
    const seenBefore = new Set()
    for (const p of parsed.slice(0, -1)) for (const f of p.findings) seenBefore.add(`${f.path}:${f.line}`)
    const latestFindings = latest ? latest.findings : []
    const restatedPaths = latestFindings.filter(f => seenBefore.has(`${f.path}:${f.line}`)).map(f => `${f.path}:${f.line}`)
    const newPaths = latestFindings.filter(f => !seenBefore.has(`${f.path}:${f.line}`)).map(f => `${f.path}:${f.line}`)

    const worst = Math.max(approachRejectionsConsecutive, codeNeverReviewedConsecutive)
    return {
        rounds: parsed.length,
        approachRejectionsConsecutive,
        codeNeverReviewedConsecutive,
        stageOfLastFailure: latest ? latest.stageOfFailure : null,
        latestVerdict: latest ? latest.verdict : null,
        restatedPaths, newPaths,
        // ≥2 warn, ≥3 escalate to a human rather than another tip (postmortem rule 9).
        escalation: worst >= 3 ? 'escalate' : worst >= 2 ? 'warn' : 'none',
        /** Approach-stage rejection ⇒ auto-fix loops churn. needs_clarification ⇒ answer questions. */
        remedy: !latest ? null
            : latest.verdict === 'needs_clarification' ? 'answer-questions'
                : latest.stageOfFailure === 'code' ? 'auto-fix'
                    : latest.stageOfFailure ? 're-scope-or-redesign-once'
                        : 'none',
    }
}

export const __internals = { LABELS, SEVERITIES, BLOCKING_SEVERITIES, VERSION, computeVerdict }
