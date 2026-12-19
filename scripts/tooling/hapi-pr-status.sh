#!/usr/bin/env bash
# hapi-pr-status — comprehensive PR hygiene check
#
# Usage: hapi-pr-status <PR_NUMBER> [--repo owner/repo]
#
# Checks three dimensions that must ALL pass before a PR is "clean":
#   1. CI checks    — gh pr checks (did the bot workflow pass on the latest commit?)
#   2. Threads      — zero unresolved review threads (gh pr checks does NOT cover these)
#   3. Bot verdict  — latest bot review/comment summary explicitly says no findings
#
# Background: the bot posts NEW inline threads on every push rather than updating
# old ones. gh pr checks only reflects whether the CI check workflow passed on the
# latest commit. A PR with checks=green can still have 20 unresolved bot threads
# from earlier pushes. This script is the single source of truth.
#
# Bot surface detection (auto):
#   - tiann/hapi (upstream): bot is `github-actions[bot]` posting FORMAL REVIEWS
#     via the openai/codex-action@v1 GitHub Action (.github/workflows/codex-pr-review.yml).
#     Clean signal: review body matches /No findings|…|No Blocker, Major, Minor, or Nit findings/
#     (HAPI Bot's clean Findings line — do not treat Questions "- None." as clean; #1108).
#   - heavygee/hapi (fork, cloud-Codex auto-review): bot is `chatgpt-codex-connector`
#     posting formal REVIEWS (`### 💡 Codex Review`) and/or ISSUE COMMENTS via the
#     ChatGPT subscription-side App. Clean signal: tip-matched review with no-findings
#     body / 👍, OR operator `cold-review-clean` **only after a tip-matched wave**.
#   - `cold-review-clean` does NOT skip unresolved threads, and does NOT excuse a tip
#     that has moved past the latest Codex "Reviewed commit" (agents must wait for /
#     clear the next wave). Usage-limit comments are not a clean verdict.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# shellcheck source=lib/require-gh-version.sh
source "$SCRIPT_DIR/lib/require-gh-version.sh"
require_gh_version
# pec_bot_verdict_clean — structured verdict parse, preferred over the English
# CLEAN_REGEX alternations below. The lib is pure functions (no network, no gh),
# sources with no output, and is already shared by the chip and the batch sweep.
# shellcheck source=lib/pr-emoji-core.sh
source "$SCRIPT_DIR/lib/pr-emoji-core.sh"

PR="${1:-}"
if [[ -z "$PR" ]]; then
    echo "Usage: hapi-pr-status <PR_NUMBER> [--repo owner/repo]" >&2
    exit 1
fi
shift

REPO="${HAPI_PR_REPO:-tiann/hapi}"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --repo) REPO="$2"; shift 2 ;;
        *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
done

OWNER="$(echo "$REPO" | cut -d/ -f1)"
NAME="$(echo "$REPO"  | cut -d/ -f2)"

PASS=0  # 0 = all good so far
CHECKS_OK=true
THREADS_OK=true
BOT_OK=true

# Operator override — fetch once; also softens CI when GH returns empty rollup / 503.
HAS_CLEAN_LABEL=$(gh pr view "$PR" --repo "$REPO" --json labels \
    --jq '[.labels[].name] | contains(["cold-review-clean"])' 2>/dev/null || echo "false")

# Fetched once, up here: dimension 1's Local-CI lookup needs it (fork Actions are
# dead, #243) and dimension 3's tip-match needs it. Previously only dimension 3
# fetched it, so a reference from dimension 1 silently read an unset variable.
HEAD_SHA=$(gh pr view "$PR" --repo "$REPO" --json headRefOid --jq '.headRefOid' 2>/dev/null || true)

echo ""
echo "  PR #${PR} — ${REPO}"
echo "  ══════════════════════════════════════"

# ── 1. CI checks ────────────────────────────────────────────────────────────
# Fail closed: never treat missing/empty check data as PASS (Debian gh 2.23
# rejected --json; old code swallowed that and printed a green lie).
echo ""
echo "  1. CI checks"
CHECKS_ERR="$(mktemp)"
CHECKS_JSON="$(gh pr checks "$PR" --repo "$REPO" --json name,bucket 2>"$CHECKS_ERR" || true)"
if ! printf '%s' "$CHECKS_JSON" | jq -e 'type == "array"' >/dev/null 2>&1; then
    if [[ "$HAS_CLEAN_LABEL" == "true" ]]; then
        echo "     ~ could not read checks (gh outage / transport)"
        sed 's/^/       /' "$CHECKS_ERR" >&2 || true
        rm -f "$CHECKS_ERR"
        echo "     → PASS (cold-review-clean — operator attested; no rollup)"
    else
        echo "     ✗ could not read checks (gh pr checks --json failed)"
        sed 's/^/       /' "$CHECKS_ERR" >&2 || true
        rm -f "$CHECKS_ERR"
        echo "     → FAIL (no check data — refuse to invent PASS)"
        CHECKS_OK=false
        PASS=1
    fi
else
    rm -f "$CHECKS_ERR"
    CHECK_COUNT="$(printf '%s' "$CHECKS_JSON" | jq 'length')"
    if [[ "$CHECK_COUNT" -eq 0 ]]; then
        # Zero check-runs on the fork is the NORMAL state, not an anomaly:
        # heavygee/hapi Actions have produced nothing since ~2026-10-08 (issue
        # #243, AGENTS.md:45), and the documented answer is Local CI posting an
        # `oos-linux/test` COMMIT STATUS — a different API surface that
        # `gh pr checks` does not read. Consult it before judging, otherwise the
        # CI dimension is unsatisfiable on every fork PR by construction and
        # `cold-review-clean` stops being a judgement and becomes an outage mask.
        LOCAL_CI_STATE=""
        if [[ -n "$HEAD_SHA" ]]; then
            LOCAL_CI_STATE=$(gh api "repos/${REPO}/commits/${HEAD_SHA}/statuses" \
                --jq 'map(select(.context == "oos-linux/test")) | sort_by(.created_at) | last | .state // empty' \
                2>/dev/null || true)
        fi
        if [[ "$LOCAL_CI_STATE" == "success" ]]; then
            echo "     ✓ no Actions check-runs, but Local CI status oos-linux/test = success"
            echo "     → PASS (local CI; fork Actions dead since #243)"
        elif [[ -n "$LOCAL_CI_STATE" ]]; then
            echo "     ✗ Local CI status oos-linux/test = ${LOCAL_CI_STATE}"
            echo "     → FAIL (local CI ran and did not succeed)"
            CHECKS_OK=false
            PASS=1
        elif [[ "$HAS_CLEAN_LABEL" == "true" ]]; then
            # Distinguish "CI failed" from "CI NEVER RAN" — only the first is a
            # statement about the change. The label can attest a reviewed change;
            # it cannot manufacture evidence that never existed, so say which.
            echo "     ~ no Actions check-runs AND no oos-linux/test status — CI NEVER RAN"
            echo "     → PASS (cold-review-clean — operator attested; NOTE: masking absent CI, not failing CI)"
        else
            echo "     ✗ no Actions check-runs AND no oos-linux/test status — CI NEVER RAN"
            echo "     → FAIL (absent CI is not failing CI; run hapi-local-ci.sh or dispatch Actions)"
            CHECKS_OK=false
            PASS=1
        fi
    else
        while IFS= read -r row; do
            cname=$(echo "$row" | jq -r '.name')
            bucket=$(echo "$row" | jq -r '.bucket')
            case "$bucket" in
                pass)                   echo "     ✓ $cname" ;;
                skipping)               echo "     - $cname (skipped, not a failure)" ;;
                pending|queued|in_progress)
                                        echo "     … $cname (running)"
                                        CHECKS_OK=false ;;
                *)                      echo "     ✗ $cname ($bucket)"
                                        CHECKS_OK=false ;;
            esac
        done < <(echo "$CHECKS_JSON" | jq -c '.[]')
        if $CHECKS_OK; then echo "     → PASS"; else echo "     → FAIL / PENDING"; PASS=1; fi
    fi
fi

# ── 2. Unresolved review threads ────────────────────────────────────────────
echo ""
echo "  2. Unresolved review threads"
# Paginate: #1108 had 120 threads; first-100-only missed tip-bot Majors on page 2
# and Meta chip said ⚠️ while this script reported CLEAN.
COUNT=0
THREAD_SNIPS=()
cursor=""
has_next=true
while [[ "$has_next" == "true" ]]; do
    if [[ -n "$cursor" ]]; then
        PAGE_JSON=$(gh api graphql -f query="
query(\$cursor: String!) {
  repository(owner: \"${OWNER}\", name: \"${NAME}\") {
    pullRequest(number: ${PR}) {
      reviewThreads(first: 100, after: \$cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first: 1) { nodes { body } }
        }
      }
    }
  }
}" -f cursor="$cursor")
    else
        PAGE_JSON=$(gh api graphql -f query="
{
  repository(owner: \"${OWNER}\", name: \"${NAME}\") {
    pullRequest(number: ${PR}) {
      reviewThreads(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first: 1) { nodes { body } }
        }
      }
    }
  }
}")
    fi
    # COUNT comes from jq, NOT from counting the display lines. Until 2026-12-19
    # it was incremented once per line read, which made a merge-blocking gate's
    # headline number a function of comment FORMATTING: `jq -r` emits the body
    # with its embedded newlines, and `.[0:90]` can slice 90 characters that
    # contain a `\n`, so one thread became several lines. On tiann/hapi#2967
    # that turned 11 unresolved threads into "22" — 33 emitted lines, 11 of them
    # blank and dropped by the `-n` guard below, 22 counted. It read as a
    # doubling, which sent two seats looking for a duplicated fetch; it is not a
    # pagination bug and the pagination is correct.
    # It also did not fire on an empty set (0 lines -> 0), so the tool looked
    # right whenever there was nothing to get wrong.
    COUNT=$((COUNT + $(echo "$PAGE_JSON" | jq '
      [.data.repository.pullRequest.reviewThreads.nodes[]
       | select(.isResolved == false)] | length')))
    # Snippets are for display only. gsub flattens the body FIRST so one thread
    # is always exactly one line, then slices — otherwise the 90-char budget is
    # spent on a line break and the remainder prints as an orphan line.
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        THREAD_SNIPS+=("$line")
    done < <(echo "$PAGE_JSON" | jq -r '
      .data.repository.pullRequest.reviewThreads.nodes[]
      | select(.isResolved == false)
      | "· [" + .id + "]  " + ((.comments.nodes[0].body // "") | gsub("[\r\n]+"; " ") | .[0:90])
    ')
    has_next=$(echo "$PAGE_JSON" | jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.hasNextPage')
    cursor=$(echo "$PAGE_JSON" | jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.endCursor // empty')
    [[ "$has_next" == "true" && -n "$cursor" ]] || has_next=false
done

if [[ "$COUNT" -eq 0 ]]; then
    echo "     ✓ 0 unresolved threads"
    echo "     → PASS"
else
    echo "     ✗ ${COUNT} unresolved thread(s):"
    for snip in "${THREAD_SNIPS[@]}"; do
        echo "       $snip"
    done
    echo "     → FAIL"
    THREADS_OK=false
    PASS=1
fi

# ── 3. Latest bot verdict ───────────────────────────────────────────────────
# Surface-aware: upstream uses formal reviews by github-actions[bot]; fork uses
# chatgpt-codex-connector reviews (+ issue comments). Operator label
# `cold-review-clean` may override FINDINGS on a tip-matched wave only — never
# unresolved threads (section 2) and never a tip that has moved past Codex.
echo ""
echo "  3. Latest bot verdict"

# HEAD_SHA hoisted above dimension 1 — do not re-fetch here.

# IMPORTANT: never `gh api --paginate --jq '…|.[0]'` — --jq runs per page and
# concatenates JSON values, so jq streaming can mix tip + prior-page tip
# (false CLEAN when an older page ended Findings:None, or false FINDINGS when
# an older page still had [Major]). --slurp + jq `add` merges pages first.
if [[ "$OWNER" == "heavygee" ]]; then
    # Fork Codex posts THREE shapes:
    #   - findings waves → formal PR reviews (### 💡 Codex Review + Reviewed commit)
    #   - zero-findings (legacy) → plain issue comment ("Didn't find any major issues"
    #     + Reviewed commit) with NO review object
    #   - zero-findings (2026-11+) → edits a single tracker issue-comment in place with
    #     `<!-- codex-review-state:v1 {...commit_sha...,has_any_findings:false...} -->`
    #     and often NO "Reviewed commit" prose + NO new formal review. Must merge all
    #     three by time (use comment *updated_at* — the tracker is edited in place) or
    #     tip-match falsely sticks on an older findings review (#238 2026-10-14;
    #     #337 2026-11-19 zero-findings after rebase).
    BOT_DESC="chatgpt-codex-connector[bot]"
    CLEAN_REGEX="Codex Review:.*Didn.t find any|Codex Review:.*No.*issues|Didn.t find any major|No reportable (code )?issues found|No findings|Codex Review Summary.*Completed|has_any_findings.:false"
    # Temp files — PR review payloads are too large for jq --argjson argv limits.
    REVIEWS_TMP=$(mktemp)
    COMMENTS_TMP=$(mktemp)
    # shellcheck disable=SC2064
    trap 'rm -f "$REVIEWS_TMP" "$COMMENTS_TMP"' RETURN
    gh api "repos/${REPO}/pulls/${PR}/reviews" --paginate --slurp >"$REVIEWS_TMP" 2>/dev/null || echo '[]' >"$REVIEWS_TMP"
    gh api "repos/${REPO}/issues/${PR}/comments" --paginate --slurp >"$COMMENTS_TMP" 2>/dev/null || echo '[]' >"$COMMENTS_TMP"
    LATEST_EVENT=$(jq -n --slurpfile reviews "$REVIEWS_TMP" --slurpfile comments "$COMMENTS_TMP" '
        def is_codex: (.user.login == "chatgpt-codex-connector[bot]"
            or .user.login == "chatgpt-codex-connector");
        def has_reviewed_commit: ((.body // "") | test("Reviewed commit"));
        def has_state_v1: ((.body // "") | test("codex-review-state:v1"));
        def is_codex_verdict: (has_reviewed_commit or has_state_v1);
        def pages: if type == "array" and length > 0 and (.[0]|type) == "array" then add else . end;
        ($reviews[0] | pages // []) as $r
        | ($comments[0] | pages // []) as $c
        | ([ $r[]? | select(is_codex and is_codex_verdict)
             | {kind:"review", at:.submitted_at, body:(.body // "")} ]
           + [ $c[]? | select(is_codex and is_codex_verdict)
             | {kind:"comment", at:(.updated_at // .created_at), body:(.body // "")} ])
        | sort_by(.at) | reverse | .[0] // null
        ' 2>/dev/null || echo "null")
    # Quota notices can arrive as either a plain issue comment OR a formal
    # review body — claude-codex-fallback-review.yml's own trigger handles
    # both for exactly this reason, but this detection only checked comments.
    # Merge both timelines by time (same pattern as LATEST_EVENT above) so a
    # quota notice posted as a review isn't invisible here.
    LATEST_ANY_COMMENT=$(jq -n --slurpfile reviews "$REVIEWS_TMP" --slurpfile comments "$COMMENTS_TMP" '
        def pages: if type == "array" and length > 0 and (.[0]|type) == "array" then add else . end;
        def is_codex: (.user.login == "chatgpt-codex-connector[bot]"
            or .user.login == "chatgpt-codex-connector");
        ($reviews[0] | pages // []) as $r
        | ($comments[0] | pages // []) as $c
        | ([ $r[]? | select(is_codex) | {at:.submitted_at, body:(.body // "")} ]
           + [ $c[]? | select(is_codex) | {at:.created_at, body:(.body // "")} ])
        | sort_by(.at) | reverse | .[0] // null
        ' 2>/dev/null || echo "null")
    USAGE_LIMIT=false
    if [[ "$LATEST_ANY_COMMENT" != "null" && -n "$LATEST_ANY_COMMENT" ]]; then
        CMT_BODY=$(echo "$LATEST_ANY_COMMENT" | jq -r '.body // empty')
        if printf '%s' "$CMT_BODY" | grep -qiE 'usage limits for code reviews|Codex usage limits'; then
            USAGE_LIMIT=true
        fi
    fi
    REVIEWED_SHA=""
    SUBMITTED=""
    BODY=""
    KIND=""
    if [[ "$LATEST_EVENT" != "null" && -n "$LATEST_EVENT" ]]; then
        KIND=$(echo "$LATEST_EVENT" | jq -r '.kind')
        SUBMITTED=$(echo "$LATEST_EVENT" | jq -r '.at')
        BODY=$(echo "$LATEST_EVENT" | jq -r '.body // empty')
        # pipefail + set -e: greps that miss must not abort the script (zero-findings
        # tracker comments have commit_sha JSON, not "Reviewed commit" prose).
        REVIEWED_SHA=$(printf '%s' "$BODY" | grep -oE 'Reviewed commit:\*\* `[0-9a-f]{7,40}`|Reviewed commit: `[0-9a-f]{7,40}`' \
            | head -1 | grep -oE '[0-9a-f]{7,40}' | head -1 || true)
        # Tracker comment shape: <!-- codex-review-state:v1 {"code_review":{"commit_sha":"...","has_any_findings":false,...}} -->
        if [[ -z "$REVIEWED_SHA" ]] && printf '%s' "$BODY" | grep -q 'codex-review-state:v1'; then
            REVIEWED_SHA=$(printf '%s' "$BODY" | grep -oE '"commit_sha":"[0-9a-f]{40}"' \
                | head -1 | grep -oE '[0-9a-f]{40}' || true)
        fi
        echo "     Source: ${BOT_DESC} ${KIND}"
        echo "     Last run: ${SUBMITTED}"
        [[ -n "$REVIEWED_SHA" ]] && echo "     Reviewed commit: ${REVIEWED_SHA}"
        echo "$BODY" | head -c 300 | sed 's/^/     /'
        echo ""
    else
        echo "     ? No ${BOT_DESC} review/comment with Reviewed commit / codex-review-state found"
        BODY=""
    fi

    TIP_MATCHED=false
    TIP_AHEAD=false
    if [[ -n "$HEAD_SHA" && -n "$REVIEWED_SHA" ]]; then
        if [[ "$HEAD_SHA" == "$REVIEWED_SHA"* || "$REVIEWED_SHA" == "$HEAD_SHA"* ]]; then
            TIP_MATCHED=true
        else
            TIP_AHEAD=true
        fi
        echo "     Tip HEAD: ${HEAD_SHA:0:12}  tip-matched=$TIP_MATCHED tip-ahead=$TIP_AHEAD"
    elif [[ -n "$HEAD_SHA" && -z "$REVIEWED_SHA" && -n "$BODY" ]]; then
        echo "     Tip HEAD: ${HEAD_SHA:0:12}  (could not parse Reviewed commit from body)"
    fi

    # Codex quota fallback (.github/workflows/claude-codex-fallback-review.yml):
    # a github-actions[bot] review containing "Claude Fallback Review" + the
    # tip-matched HEAD_SHA is this dimension's alternate verdict when Codex
    # itself is quota-exhausted — the whole point of that workflow is to not
    # sit on quota, so this script (the thing agents actually check) must be
    # able to see its result, not just the formal GitHub review UI.
    FALLBACK_STATE=""
    if $USAGE_LIMIT && ! $TIP_MATCHED && [[ -n "$HEAD_SHA" ]]; then
        FALLBACK_STATE=$(jq -n --slurpfile reviews "$REVIEWS_TMP" --arg sha "${HEAD_SHA:0:12}" '
            def pages: if type == "array" and length > 0 and (.[0]|type) == "array" then add else . end;
            ($reviews[0] | pages // [])
            | [.[]? | select(.user.login == "github-actions[bot]"
                and ((.body // "") | test("Claude Fallback Review"; "i"))
                and ((.body // "") | contains($sha)))]
            | sort_by(.submitted_at) | reverse | .[0].state // empty
            ' 2>/dev/null || true)
    fi

    # Fallback checks come FIRST, ahead of TIP_AHEAD: the realistic path to
    # needing the fallback at all is push -> Codex's prior review on the OLD
    # tip goes stale (TIP_AHEAD=true relative to that old review) -> Codex
    # hits quota on the NEW tip and posts a notice instead of reviewing it
    # (USAGE_LIMIT=true) -> the fallback reviews the new tip instead. Both
    # conditions are true simultaneously in that (common, not edge-case) path
    # — putting TIP_AHEAD first meant it always won, so a clean fallback
    # review could never actually satisfy this dimension (cold review,
    # 2026-10-15, second wave).
    if $USAGE_LIMIT && ! $TIP_MATCHED && [[ "$FALLBACK_STATE" == "COMMENTED" ]]; then
        echo "     ~ Codex usage-limited, but a tip-matched Claude Fallback Review exists (COMMENTED, no blocking findings)"
        echo "     → PASS (Codex quota fallback — docs/tooling/claude-codex-fallback-review.md)"
    elif $USAGE_LIMIT && ! $TIP_MATCHED && [[ "$FALLBACK_STATE" == "CHANGES_REQUESTED" ]]; then
        echo "     ✗ Codex usage-limited; tip-matched Claude Fallback Review requested changes"
        echo "     → FAIL (address the fallback review's findings)"
        BOT_OK=false
        PASS=1
    elif $TIP_AHEAD; then
        echo "     ✗ Tip moved past latest Codex Reviewed commit (${REVIEWED_SHA:0:12})"
        if $USAGE_LIMIT; then
            echo "     ~ also: latest Codex comment is a usage-limit notice"
        fi
        echo "     → FAIL (wait for tip-matched Codex wave or @codex review — cold-review-clean does not skip tip-ahead)"
        BOT_OK=false
        PASS=1
    elif $USAGE_LIMIT && ! $TIP_MATCHED; then
        echo "     ✗ Codex usage-limited (latest comment) and no tip-matched review"
        echo "     → FAIL (wait for quota / tip-matched Codex wave, or a Claude Fallback Review once CLAUDE_REVIEW_ENABLED is on — cold-review-clean does not skip this)"
        BOT_OK=false
        PASS=1
    elif [[ -z "$BODY" ]]; then
        # Never treat parse failure / missing Reviewed-commit events as clean via label.
        echo "     → UNKNOWN (no Reviewed-commit Codex event; cold-review-clean does not invent tip-match)"
        BOT_OK=false
        PASS=1
    elif printf '%s' "$BODY" | sed 's/\\n/ /g' | tr '\n' ' ' | grep -qE "$CLEAN_REGEX"; then
        if $TIP_MATCHED; then
            echo "     → PASS (tip-matched clean body)"
        else
            echo "     → FAIL (clean body but not tip-matched — unexpected)"
            BOT_OK=false
            PASS=1
        fi
    elif [[ "$HAS_CLEAN_LABEL" == "true" ]] && $TIP_MATCHED; then
        echo "     ✓ cold-review-clean label present (operator override on tip-matched/accepted wave)"
        echo "     → PASS"
    else
        echo "     → FINDINGS PRESENT (clear threads + tip-matched clean, or apply cold-review-clean after addressing)"
        BOT_OK=false
        PASS=1
    fi
else
    # Upstream: openai/codex-action GHA posts formal reviews as github-actions[bot]
    LATEST_BOT=$(gh api "repos/${REPO}/pulls/${PR}/reviews" --paginate --slurp 2>/dev/null \
        | jq '[add[]
            | select(.user.login == "github-actions[bot]")]
            | sort_by(.submitted_at) | reverse | .[0] // null' \
        2>/dev/null || echo "null")
    # Do NOT match bare "- None." — Codex puts that under **Questions** even
    # when Findings still has Majors (#1108). Include HAPI Bot's clean line
    # ("No Blocker, Major, Minor, or Nit findings…") which lacks "No findings".
    # Allow blank line(s) between **Findings** and "- None." (HAPI Bot often
    # emits that shape; a strict \\n- None false-positived #1274 as dirty).
    # "No reportable code issues found" (#1163 Codex v2 Code section) — not
    # contiguous with older "No reportable issues found".
    CLEAN_REGEX="No findings|No high-confidence|No issues found|No reportable (code )?issues found|No additional actionable|No actionable|No Blocker, Major, Minor, or Nit findings|No Blocker[[:space:]].*findings|\*\*Findings\*\*[[:space:]]*- None"
    BOT_DESC="github-actions[bot] review"

    # Tip-match for the UPSTREAM surface. The fork path above already gates the
    # label on $TIP_MATCHED; this path did not compute a tip-match at all, so the
    # label short-circuited every other check — including "no bot review found" —
    # and any PR carrying a stale `cold-review-clean` read CLEAN no matter what
    # had landed on the tip since. That is one predicate standing in for two
    # facts ("the label exists" vs "the label applies to THIS tip"), failing
    # silently toward PASS, which is the dangerous direction for a merge gate.
    # This file's own header has said "tip-matched wave only" since it was
    # written (lines 24-25, 192); only the fork branch implemented it.
    # commit_id is the authoritative association for a formal review — do not
    # infer it from "Reviewed commit" prose, which upstream reviews need not carry.
    UP_REVIEWED_SHA=$(printf '%s' "$LATEST_BOT" | jq -r '.commit_id // empty' 2>/dev/null || true)
    UP_TIP_MATCHED=false
    if [[ -n "$HEAD_SHA" && -n "$UP_REVIEWED_SHA" ]]; then
        if [[ "$HEAD_SHA" == "$UP_REVIEWED_SHA"* || "$UP_REVIEWED_SHA" == "$HEAD_SHA"* ]]; then
            UP_TIP_MATCHED=true
        fi
    fi

    if [[ "$HAS_CLEAN_LABEL" == "true" ]] && $UP_TIP_MATCHED; then
        echo "     ✓ cold-review-clean label present (operator override on tip-matched review)"
        echo "     → PASS"
    elif [[ "$HAS_CLEAN_LABEL" == "true" ]]; then
        # Name the actionable fact, not a bare FAIL: the reader needs to know the
        # label is stale and against WHAT, so they can re-request a wave.
        echo "     ✗ cold-review-clean label present but STALE — it does not apply to this tip"
        if [[ -n "$UP_REVIEWED_SHA" ]]; then
            echo "       reviewed ${UP_REVIEWED_SHA:0:12}, tip ${HEAD_SHA:0:12}"
        else
            echo "       no ${BOT_DESC} with a commit_id found; tip ${HEAD_SHA:0:12}"
        fi
        echo "     → FAIL (label does not excuse a tip that moved past the bot)"
        BOT_OK=false
        PASS=1
    elif [[ "$LATEST_BOT" == "null" || -z "$LATEST_BOT" ]]; then
        echo "     ? No ${BOT_DESC} found"
        echo "     → UNKNOWN"
        BOT_OK=false
        PASS=1
    else
        SUBMITTED=$(echo "$LATEST_BOT" | jq -r '.submitted_at')
        BODY=$(echo "$LATEST_BOT" | jq -r '.body // empty')
        SNIPPET=$(echo "$LATEST_BOT" | jq -r '.body[0:300]')
        echo "     Source: ${BOT_DESC}"
        echo "     Last run: ${SUBMITTED}"
        echo "$SNIPPET" | sed 's/^/     /'
        # Match full body — clean verdict often sits after Requirement/Approach
        # (#1163 false FINDINGS when only body[0:300] was searched).
        # grep is line-oriented; HAPI Bot puts "**Findings**" and "- None." on
        # separate lines, so flatten before matching (otherwise false dirty).
        # Some tip-bot payloads also embed literal backslash-n sequences
        # (not real newlines) — flatten those too (#1108 2026-08-04).
        # Ask the STRUCTURED parser first. The regex below keys on findings-count
        # phrases, so a verdict whose own headline is "✅ All stages passed" was
        # reported FINDINGS PRESENT — and the PR ❌ — because it carried deferred
        # Minors. On tiann/hapi#2967 the parser says parseOk=true, clean=true,
        # verdict="pass", blockingFindings=[], severityCounts={Minor:9,Nit:1},
        # requirement/approach=pass, stageOfFailure=null. Nine accepted Minors do
        # not unpass a verdict the reviewer passed, and the tool was stricter than
        # the bot it reports on, on the PR an operator reads for promote decisions.
        #
        # pec_bot_verdict_clean is fail-CLOSED (requires parseOk), so an
        # unreadable body falls through to the regex rather than scoring clean —
        # this is additive, not a replacement. The regex stays as the fallback for
        # payload shapes the parser does not yet know.
        #
        # Also note what the regex cannot do at all: it is an English-phrase
        # alternation, so a zh verdict scores zero against it regardless of what
        # it says. Verified against the parser's own zh fixtures.
        if pec_bot_verdict_clean "$BODY"; then
            echo "     → PASS (structured verdict: parsed, clean — deferred Minor/Nit findings do not unpass it)"
        elif printf '%s' "$BODY" | sed 's/\\n/ /g' | tr '\n' ' ' | grep -qE "$CLEAN_REGEX"; then
            echo "     → PASS"
        else
            # This branch is the UPSTREAM path (github-actions[bot] formal reviews).
            # `cold-review-clean` is a FORK-PR mechanism by definition — per
            # docs/tooling/pr-review-loop.md it is "the operator's explicit signal
            # that the fork-side bot pass is satisfactory" — so suggesting it on a
            # tiann/hapi PR is advice that cannot work. Worse than confusing: the
            # label CAN be applied upstream (#2968 carries one), so the suggestion
            # looks plausible and a seat will chase a label that does nothing.
            if [[ "$REPO" == "tiann/hapi" ]]; then
                echo "     → FINDINGS PRESENT (address them, then wait for a tip-matched review — 'cold-review-clean' is a fork-PR mechanism and does not apply here)"
            else
                echo "     → FINDINGS PRESENT (apply 'cold-review-clean' label to override after addressing)"
            fi
            BOT_OK=false
            PASS=1
        fi
    fi
fi

# ── Verdict ──────────────────────────────────────────────────────────────────
echo ""
echo "  ══════════════════════════════════════"
if [[ "$PASS" -eq 0 ]]; then
    echo "  ✅  PR #${PR} is CLEAN — all three dimensions pass"
else
    echo "  ❌  PR #${PR} is NOT clean:"
    $CHECKS_OK  || echo "     • CI checks failing or pending"
    $THREADS_OK || echo "     • ${COUNT} unresolved review thread(s) — resolve with GraphQL resolveReviewThread mutation"
    $BOT_OK     || echo "     • Bot review has findings or is absent"
fi
echo "  ══════════════════════════════════════"
echo ""

exit "$PASS"
