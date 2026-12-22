# Codex PR review — complete machine-readable signal inventory

**Source of truth:** `upstream/main:.github/scripts/pr-review.cjs` (514 lines, `VERSION = 2`).
Read the **generator**, not sample verdicts — the bot validates a structured object and then
renders it to markdown, so the contract is exact and every field's markdown shape is known.

Written 2026-12-08 after the 23-round archive_peer loop
([postmortem](../plans/retros/2026-12-08-archive-peer-23-round-postmortem.md)). Our tooling
currently reduces this entire structure to one emoji, which is why a 1st and a 14th rejection
looked identical.

## The structured object the bot validates (`validateResult`)

```
result.language                 'en' | 'zh'
result.requirement  { status, summary, evidence[], suggestions[] }
result.approach     { status, summary, evidence[], suggestions[] }   status may be 'not_reviewed'
result.code         { status: 'reviewed'|'not_reviewed', summary, findings[] }
result.questions[]              ≤ 4, required when any stage is needs_clarification
result.testing[]
result.code.findings[]  { severity, title, body, path, suggestion, line, side: 'LEFT'|'RIGHT' }
```

```js
SEVERITIES          = ['Blocker', 'Major', 'Minor', 'Nit']     // Nit exists; we have never handled it
DECISIONS           = ['pass', 'needs_changes', 'needs_clarification']
BLOCKING_SEVERITIES = ['Blocker', 'Major']                     // Minor/Nit NEVER force needs_changes
```

## Verdict computation (`verdict()`) — exact

1. `requirement` or `approach` is `needs_changes` → **needs_changes**
2. else either is `needs_clarification` → **needs_clarification**
3. else any code finding is `Blocker`/`Major` → **needs_changes**
4. else → **pass**

So **`✅ All stages passed` with `(3 Minor)` is a genuine pass** — confirmed at source, not inferred.

## Labels — there are FOUR, not three

```
codex-review:pass       all stages passed, no Blocker/Major
codex-review:changes    review requests changes
codex-review:clarify    review needs clarification     ← NEVER HANDLED BY OUR TOOLING
codex-review:error      run failed; excluded from scheduled sweeps (needs workflow_dispatch)
```

## Structural invariants the bot enforces (so violations are impossible, and absences are meaningful)

- `approach` is reviewed **iff** `requirement` passes.
- `code.status === 'reviewed'` **iff** requirement **and** approach both pass.
- A `not_reviewed` stage carries **no** evidence and **no** suggestions.
- `needs_changes` **requires** ≥1 actionable suggestion.
- `needs_clarification` **requires** ≥1 concrete question (≤4 total).
- A skipped code review **cannot** contain findings.

**Therefore `Code — Not reviewed` is not an absence of information — it is a positive statement that
an earlier stage failed.** Counting it is counting unreviewed diff.

## Markdown shapes (from `renderReview`) — what is recoverable

```
**<headline>** (<n> <Severity>, <m> <Severity>)      severity counts, ordered Blocker→Nit
Review mode: initial | follow-up after context changes | follow-up after new commits
**Requirement — <Pass|Needs changes|Needs clarification>**
<summary>
**Evidence**      - item…
**Suggestions**   - item…
**Approach — <… |Not reviewed>**        (same shape)
**Code — <Reviewed|Not reviewed>**
<summary>
- [<Severity>] <title> — `<path>:<line>`      ← one line per finding, fully parseable
**Questions**     - item…       (only when needs_clarification)
**Testing**
Not run (automation; PR code execution is prohibited).
<!-- marker: <input_id> -->
*HAPI Bot*
```

Finding lines parse exactly:
```
/^- \[(Blocker|Major|Minor|Nit)\] (.+?) — `([^:`]+):(\d+)`$/
```
So **every finding is enumerable from the review body alone** — severity, title, path, line — with
no need to page review threads at all.

## Three blind spots in our current tooling

### 1. Chinese reviews are invisible to every check we have
`result.language` may be `'zh'`, and `LABELS.zh` localises **the headline and every stage/section
name**:

```
✅ 全部通过 / ⚠️ 需要调整 / ❓ 需要澄清
需求合理性 / 实现方向 / 代码实现 / 依据 / 建议 / 待澄清问题
通过 / 需要调整 / 需要澄清 / 未评审 / 已评审
```

Everything we own greps English (`'Needs changes'`, `'All stages passed'`, `**Approach — `). A `zh`
verdict would read as **"no verdict found"** → gate 4 fails closed (safe) but the chip and any
stage-branching logic go blind (not safe). **Severities stay English** (`[Major]`), because they come
from the `SEVERITIES` constant rather than `LABELS` — so severity parsing survives, stage parsing
does not. Match on the label (`codex-review:*`) or on both language variants, never on English prose.

### 2. `needs_clarification` has no handling anywhere
It is a distinct verdict with its own label and a **mandatory `questions[]` array**. The correct
response is to **answer the questions**, not to change code — and an auto-fix loop pointed at it
would churn indefinitely producing diffs nobody asked for. We have never hit it; if we had, we would
have mishandled it.

### 3. `Nit` severity is unhandled
Fourth severity, non-blocking. Our parsers look for `[Major]|[Minor]|[Blocker]` only, so Nits are
silently dropped from counts.

## Derived signals we should compute (the postmortem's circuit breaker)

Per PR, from the ordered list of bot reviews:

| Signal | Why |
|---|---|
| `approach_rejections_consecutive` | **≥2 → warn, ≥3 → escalate to a human.** The missing signal: a 1st and a 14th rejection look identical today |
| `code_never_reviewed_consecutive` | counts unreviewed diff accumulating; ≥2 → stop writing code |
| `stage_of_last_failure` | `requirement` / `approach` / `code` → decides auto-fix vs re-scope vs answer-questions |
| `findings_by_severity` | from the body, no thread paging |
| `finding_paths_repeated_across_rounds` | same `path:line` recurring ⇒ restatement; a **new** path ⇒ genuine new finding (this distinction took manual work three times today) |
| `review_mode` | `initial` vs `follow_up_*` |
| `input_id` from the marker | the bot's own dedupe key — hashes pull snapshot **and** policy digest, so it is a stricter staleness test than `commit_id` alone |
| `verdict_label_vs_tip` | label lags a push; always cross-check against a tip-matched body |

## Ask

Owner: tooling meta seat (`scripts/tooling/`). The classifier already fetches and parses the verdict
body in `hapi-pr-emoji-batch.sh` (author-filtered, `commit_id`-matched — that part is correct) and
then discards everything except pass/changes. The ask is a shared parser that returns the full
structure above plus the derived signals, consumed by the chip, the daily dance, and the PR-watcher
seat — so "14 consecutive approach rejections, code never reviewed" is **on the screen** rather than
depending on a human noticing.
