import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { parseCodexVerdict, deriveVerdictSignals, SUPPORTED_LANGUAGES } from './codex-verdict-parse.mjs'

/**
 * Fixtures mirror the exact output of `renderReview()` in
 * `tiann/hapi:.github/scripts/pr-review.cjs` (VERSION = 2).
 *
 * The zh fixtures are the point of this suite, not decoration: a parser that is correct in
 * English and blind in Chinese passes any English-only test suite — which is how the
 * tiann/hapi#2147 false-green got reintroduced along the language axis.
 */

const EN_PASS_WITH_MINORS = [
    '**✅ All stages passed** (2 Minor)',
    'Review mode: follow-up after new commits',
    '**Requirement — Pass**',
    'Agents need a supported way to recover an older peer session id.',
    '**Evidence**\n\n- Issue #2010 documents the manual workflow.',
    '**Approach — Pass**',
    'Reusing the search endpoint fits the requirement.',
    '**Evidence**\n\n- The CLI registers the command at registry.ts:46',
    '**Code — Reviewed**',
    'Reviewed the full merge-base diff.',
    '- [Minor] Advertise the MCP query limit — `cli/src/pi/hapiExtension.ts:282`\n'
    + '- [Minor] Sanitize the no-match query — `cli/src/commands/searchPeers.ts:133`',
    '**Testing**',
    'Not run (automation; PR code execution is prohibited).',
    '<!-- hapi-pr-review:v2:6b3c1918eabc -->\n*HAPI Bot*',
].join('\n\n')

/** THE REGRESSION CASE: zh Approach rejection carrying NO Blocker/Major findings. */
const ZH_APPROACH_REJECTION_NO_MAJORS = [
    '**⚠️ 需要调整**',
    '评审模式: 新提交后的复评',
    '**需求合理性 — 通过**',
    '编排方需要一种受支持的方式来停止已完成的对等会话。',
    '**依据**\n\n- Issue #2020 记录了手动流程。',
    '**实现方向 — 需要调整**',
    '复用归档端点符合需求，但静默终端回退仍允许在未确认退出的情况下归档。',
    '**依据**\n\n- Hub 在 syncEngine.ts:4090 将任何探测错误转为回退。',
    '**建议**\n\n- 对已记录 hostPid 的终端会话要求确定的退出证据。',
    '**代码实现 — 未评审**',
    '代码评审在实现方向阶段停止。',
    '**验证情况**',
    '未运行测试（自动评审禁止执行 PR 代码）。',
    '<!-- hapi-pr-review:v2:dfef68b40fff -->\n*HAPI Bot*',
].join('\n\n')

const ZH_NEEDS_CLARIFICATION = [
    '**❓ 需要澄清**',
    '评审模式: 首次评审',
    '**需求合理性 — 需要澄清**',
    '无法确定目标行为。',
    '**代码实现 — 未评审**',
    '未评审。',
    '**待澄清问题**\n\n- 归档是否应终止运行中的子进程？\n- 操作员能否覆盖？',
    '**验证情况**',
    '未运行测试（自动评审禁止执行 PR 代码）。',
    '<!-- hapi-pr-review:v2:aaa111 -->\n*HAPI Bot*',
].join('\n\n')

const EN_MAJOR_IN_CODE = [
    '**⚠️ Needs changes** (1 Major, 2 Minor)',
    'Review mode: follow-up after new commits',
    '**Requirement — Pass**',
    'Fine.',
    '**Evidence**\n\n- ok',
    '**Approach — Pass**',
    'Fine.',
    '**Evidence**\n\n- ok',
    '**Code — Reviewed**',
    'Reviewed.',
    '- [Major] Use the wrapped session hub for auth — `scripts/tooling/hapi-display-links.mjs:20`\n'
    + '- [Minor] Retry credential setup — `cli/src/claude/utils/startHappyServer.ts:1149`\n'
    + '- [Minor] Keep links clickable — `web/src/lib/sessionExport/markdown.ts:98`',
    '**Testing**',
    'Not run (automation; PR code execution is prohibited).',
    '<!-- hapi-pr-review:v2:c21adbcdd -->\n*HAPI Bot*',
].join('\n\n')

describe('parseCodexVerdict — en', () => {
    test('a pass carrying only Minors is a genuine pass', () => {
        const v = parseCodexVerdict(EN_PASS_WITH_MINORS)
        expect(v.parseOk).toBe(true)
        expect(v.language).toBe('en')
        expect(v.verdict).toBe('pass')
        expect(v.clean).toBe(true)
        expect(v.verdictAgrees).toBe(true)
        expect(v.code.status).toBe('reviewed')
        expect(v.severityCounts).toEqual({ Minor: 2 })
        expect(v.findings).toHaveLength(2)
        expect(v.findings[0]).toEqual({
            severity: 'Minor',
            title: 'Advertise the MCP query limit',
            path: 'cli/src/pi/hapiExtension.ts',
            line: 282,
        })
        expect(v.blockingFindings).toHaveLength(0)
        expect(v.reviewMode).toBe('follow_up_commits')
        expect(v.inputId).toBe('6b3c1918eabc')
        expect(v.stageOfFailure).toBeNull()
    })

    test('a Major code finding is not clean and reports stage code', () => {
        const v = parseCodexVerdict(EN_MAJOR_IN_CODE)
        expect(v.verdict).toBe('needs_changes')
        expect(v.clean).toBe(false)
        expect(v.code.status).toBe('reviewed')
        expect(v.blockingFindings.map(f => f.severity)).toEqual(['Major'])
        expect(v.stageOfFailure).toBe('code')
        expect(v.severityCounts).toEqual({ Major: 1, Minor: 2 })
    })
})

describe('parseCodexVerdict — zh (false-green regression, tiann/hapi#2147 class)', () => {
    test('a zh Approach rejection with NO Major findings is NOT clean', () => {
        const v = parseCodexVerdict(ZH_APPROACH_REJECTION_NO_MAJORS)
        expect(v.language).toBe('zh')
        expect(v.parseOk).toBe(true)
        expect(v.verdict).toBe('needs_changes')
        // The whole point: no blocking findings, yet must not read as clean.
        expect(v.blockingFindings).toHaveLength(0)
        expect(v.clean).toBe(false)
        expect(v.approach.status).toBe('needs_changes')
        expect(v.code.status).toBe('not_reviewed')
        expect(v.stageOfFailure).toBe('approach')
        expect(v.reviewMode).toBe('follow_up_commits')
    })

    test('english-prose matching would have scored it clean (documents the old hole)', () => {
        // The retired check: /^\*\*[^*]*Needs changes/ plus a "no findings" allowlist.
        expect(/Needs changes/.test(ZH_APPROACH_REJECTION_NO_MAJORS)).toBe(false)
        expect(/\[Major\]|\[Blocker\]/.test(ZH_APPROACH_REJECTION_NO_MAJORS)).toBe(false)
        // ...i.e. no English signal of trouble anywhere. Hence fail-closed parsing.
        expect(parseCodexVerdict(ZH_APPROACH_REJECTION_NO_MAJORS).clean).toBe(false)
    })

    test('needs_clarification is a third decision and carries questions', () => {
        const v = parseCodexVerdict(ZH_NEEDS_CLARIFICATION)
        expect(v.verdict).toBe('needs_clarification')
        expect(v.clean).toBe(false)
        expect(v.questions).toHaveLength(2)
        expect(v.questions[0]).toContain('归档是否应终止')
        expect(v.stageOfFailure).toBe('requirement')
    })
})

describe('parseCodexVerdict — fail closed', () => {
    test.each([
        ['empty', ''],
        ['null', null],
        ['unrelated prose', 'Looks good to me, shipping it.'],
        ['headline only, no stages', '**✅ All stages passed**'],
        ['unknown language', '**🎉 全部OK** \n\n**要件 — 合格**'],
    ])('%s is never clean', (_label, body) => {
        const v = parseCodexVerdict(body)
        expect(v.clean).toBe(false)
    })

    test('a body whose headline disagrees with its stages is not clean', () => {
        const tampered = EN_PASS_WITH_MINORS.replace('**Approach — Pass**', '**Approach — Needs changes**')
        const v = parseCodexVerdict(tampered)
        expect(v.verdictFromHeadline).toBe('pass')
        expect(v.verdictComputed).toBe('needs_changes')
        expect(v.verdictAgrees).toBe(false)
        expect(v.clean).toBe(false)
    })
})

describe('deriveVerdictSignals — the signal the 23-round loop lacked', () => {
    test('counts consecutive Approach rejections and unreviewed code', () => {
        const s = deriveVerdictSignals([
            ZH_APPROACH_REJECTION_NO_MAJORS,
            ZH_APPROACH_REJECTION_NO_MAJORS,
            ZH_APPROACH_REJECTION_NO_MAJORS,
        ])
        expect(s.rounds).toBe(3)
        expect(s.approachRejectionsConsecutive).toBe(3)
        expect(s.codeNeverReviewedConsecutive).toBe(3)
        expect(s.escalation).toBe('escalate')
        expect(s.remedy).toBe('re-scope-or-redesign-once')
    })

    test('two in a row warns, one does not', () => {
        expect(deriveVerdictSignals([ZH_APPROACH_REJECTION_NO_MAJORS]).escalation).toBe('none')
        expect(deriveVerdictSignals([
            ZH_APPROACH_REJECTION_NO_MAJORS, ZH_APPROACH_REJECTION_NO_MAJORS,
        ]).escalation).toBe('warn')
    })

    test('a Code-stage failure prescribes auto-fix, not re-scope', () => {
        const s = deriveVerdictSignals([EN_PASS_WITH_MINORS, EN_MAJOR_IN_CODE])
        expect(s.stageOfLastFailure).toBe('code')
        expect(s.remedy).toBe('auto-fix')
        expect(s.approachRejectionsConsecutive).toBe(0)
    })

    test('a run of rejections resets when the stage finally passes', () => {
        const s = deriveVerdictSignals([
            ZH_APPROACH_REJECTION_NO_MAJORS, ZH_APPROACH_REJECTION_NO_MAJORS, EN_PASS_WITH_MINORS,
        ])
        expect(s.approachRejectionsConsecutive).toBe(0)
        expect(s.codeNeverReviewedConsecutive).toBe(0)
        expect(s.escalation).toBe('none')
        expect(s.latestVerdict).toBe('pass')
    })

    test('separates restated findings from genuinely new ones', () => {
        const s = deriveVerdictSignals([EN_MAJOR_IN_CODE, EN_MAJOR_IN_CODE])
        expect(s.restatedPaths).toContain('scripts/tooling/hapi-display-links.mjs:20')
        expect(s.newPaths).toHaveLength(0)

        const s2 = deriveVerdictSignals([EN_PASS_WITH_MINORS, EN_MAJOR_IN_CODE])
        expect(s2.newPaths).toContain('scripts/tooling/hapi-display-links.mjs:20')
    })

    test('needs_clarification prescribes answering questions, never a code loop', () => {
        const s = deriveVerdictSignals([ZH_NEEDS_CLARIFICATION])
        expect(s.remedy).toBe('answer-questions')
    })

    test('empty history is inert', () => {
        const s = deriveVerdictSignals([])
        expect(s.rounds).toBe(0)
        expect(s.escalation).toBe('none')
        expect(s.remedy).toBeNull()
    })
})

/**
 * CANARY: our language table must not drift behind upstream's.
 *
 * The zh false-green is closed because zh is in LABELS. If upstream adds a third
 * language to pr-review.cjs, detectLanguage returns null for it, no verdict is
 * derived, pec_bot_body_findings_clean's veto does not fire, and the body falls
 * through to the English-only checks — the same false-green on a new axis, with
 * nothing to notice it. This turns that silent recurrence into a red test.
 *
 * Reads upstream directly rather than hardcoding ['en','zh'], because a
 * hardcoded expectation here would drift in exactly the same way as the
 * "keep in sync" comment it exists to replace. Skips rather than fails when the
 * upstream ref is unavailable (fresh clone, no remote) so it cannot flake in CI
 * — a canary that cries wolf gets deleted.
 */
describe('language table parity with upstream pr-review.cjs', () => {
    test('SUPPORTED_LANGUAGES covers every language upstream emits', () => {
        let src = null
        try {
            src = execFileSync('git', ['show', 'upstream/main:.github/scripts/pr-review.cjs'], {
                encoding: 'utf8', cwd: new URL('../../../', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'ignore'],
            })
        } catch {
            src = null
        }
        if (!src) {
            console.warn('  [skip] upstream/main:.github/scripts/pr-review.cjs unavailable — fetch upstream to run this canary')
            return
        }
        // Upstream pins its languages in two places; the validation list is the
        // explicit one: if (!['en', 'zh'].includes(result.language)) throw ...
        const m = src.match(/\[([^\]]*)\]\s*\.includes\(\s*result\.language\s*\)/)
        expect(m, 'upstream language validation list not found — pr-review.cjs shape changed, re-point this canary').toBeTruthy()
        const upstreamLangs = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean).sort()
        expect(upstreamLangs.length).toBeGreaterThan(0)
        const missing = upstreamLangs.filter((l) => !SUPPORTED_LANGUAGES.includes(l))
        expect(
            missing,
            `upstream emits ${JSON.stringify(upstreamLangs)} but this parser reads ${JSON.stringify(SUPPORTED_LANGUAGES)}. `
                + 'Add the missing language to LABELS in codex-verdict-parse.mjs, or a verdict in that language scores CLEAN.',
        ).toEqual([])
    })
})
