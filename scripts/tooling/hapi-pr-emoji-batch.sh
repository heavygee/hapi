#!/usr/bin/env bash
# hapi-pr-emoji-batch — classify PRs for session emoji (bash, parallel, small gh calls).
#
# No bun. No mega-graphql. Same bot/CI logic as hapi-pr-status, parallelized.
#
# Usage:
#   hapi-pr-emoji-batch.sh [--table] [--repo owner/name] PR [PR...]
#   hapi-pr-emoji-batch.sh --table 941 923 902
#
# Env: HAPI_PR_REPO, HAPI_GH_TIMEOUT_SECS (default 15), HAPI_PR_EMOJI_PARALLEL (default 4)
# Non-TTY / agent shells: serial gh + wall-clock cap (Cursor agent hung 40m+ without this).
#
# Lives on fork main under scripts/tooling/ — commit changes here; do NOT hand-edit hapi-driver.
set -euo pipefail

REPO="${HAPI_PR_REPO:-tiann/hapi}"
TIMEOUT="${HAPI_GH_TIMEOUT_SECS:-15}"
TIMEOUT_EXPLICIT=0
[[ -n "${HAPI_GH_TIMEOUT_SECS:-}" ]] && TIMEOUT_EXPLICIT=1
PARALLEL="${HAPI_PR_EMOJI_PARALLEL:-4}"
TABLE=0
PRS=()

# NO_COLOR: under systemd, `timeout --foreground` (historically) allocated a pty
# so `gh … --json` emitted ANSI. First-char `[` checks then failed and every PR
# became fake 🔁 "no CI checks visible". Never colorize machine-readable output.
export NO_COLOR=1 CLICOLOR=0
export GH_FORCE_TTY=0 GIT_TERMINAL_PROMPT=0 GH_PAGER=cat PAGER=cat

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
CORE_LIB="$SCRIPT_DIR/lib/pr-emoji-core.sh"
# shellcheck source=lib/pr-emoji-core.sh
source "$CORE_LIB"
# shellcheck source=lib/pr-merge-policy.sh
source "$SCRIPT_DIR/lib/pr-merge-policy.sh"
# shellcheck source=lib/dogfood-countdown.sh
source "$SCRIPT_DIR/lib/dogfood-countdown.sh"
# shellcheck source=lib/hapi-manifest-path.sh
source "$SCRIPT_DIR/lib/hapi-manifest-path.sh"
# shellcheck source=lib/meta-wave.sh
source "$SCRIPT_DIR/lib/meta-wave.sh"
MERGE_POLICY_JSON="$(pmp_load_policy)"
# shellcheck source=lib/require-gh-version.sh
source "$SCRIPT_DIR/lib/require-gh-version.sh"
require_gh_version

# Wave overlay for MERGED rows (watch-only → 🧹). Cite provenance = repo recipe
# (never HAPI_META_MANIFEST / stale ~/.config mirror). Composition override is
# optional for Gate A layer checks only (#2376 inverse under the dance, 2026-11-20).
HAPI_PRIMARY="${HAPI_PRIMARY:-$HOME/coding/hapi}"
PROVENANCE_PATH="$(hapi_manifest_provenance_path "$HAPI_PRIMARY")"
COMPOSITION_PATH="${HAPI_META_MANIFEST:-$(hapi_manifest_path "$HAPI_PRIMARY")}"
PROVENANCE_TEXT=""
COMPOSITION_TEXT=""
[[ -f "$PROVENANCE_PATH" ]] && PROVENANCE_TEXT="$(cat "$PROVENANCE_PATH")"
[[ -f "$COMPOSITION_PATH" ]] && COMPOSITION_TEXT="$(cat "$COMPOSITION_PATH")"
[[ -n "$COMPOSITION_TEXT" ]] || COMPOSITION_TEXT="$PROVENANCE_TEXT"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --repo) REPO="$2"; shift 2 ;;
        --timeout) TIMEOUT="$2"; TIMEOUT_EXPLICIT=1; shift 2 ;;
        --table) TABLE=1; shift ;;
        --help|-h) sed -n '2,14p' "$0"; exit 0 ;;
        [0-9]*) PRS+=("$1"); shift ;;
        *) echo "hapi-pr-emoji-batch: unknown arg: $1" >&2; exit 2 ;;
    esac
done

[[ ${#PRS[@]} -gt 0 ]] || { echo "usage: hapi-pr-emoji-batch.sh [--table] PR..." >&2; exit 2; }

# Agent/non-TTY shells: serialize gh (anti-hang). Only shorten the timeout when
# the caller did NOT set one explicitly — an explicit --timeout must survive.
if [[ "${HAPI_AGENT_CONTEXT:-}" == 1 || ! -t 1 ]]; then
    PARALLEL=1
    [[ "$TIMEOUT_EXPLICIT" -eq 1 ]] || TIMEOUT=10
fi
WALL_LIMIT=$(( $(date +%s) + ${#PRS[@]} * TIMEOUT * 6 + 20 ))

OWNER="${REPO%%/*}"
NAME="${REPO#*/}"
TMPDIR="${TMPDIR:-/tmp}/hapi-pr-emoji-$$"
mkdir -p "$TMPDIR"
trap 'rm -rf "$TMPDIR"' EXIT

gh_t() {
    (( $(date +%s) < WALL_LIMIT )) || { echo "hapi-pr-emoji-batch: wall-clock limit exceeded" >&2; return 124; }
    # Do not use timeout --foreground: it can attach a pty; gh then ANSI-colors
    # --json and breaks _gh_check_signals (see NO_COLOR note above).
    timeout -k 3 "${TIMEOUT}s" gh "$@"
}

# Prints the bot verdict as: "<commit_id-or-'-'>\n<body…>"
# Upstream: commit_id is the review's OWN field — no body scraping. A verdict
# for a different commit is not a verdict for this tip (staleness gate in
# classify_one): tiann/hapi#945 chipped ✅ off a review 984 behind the tip.
# Fork: connector issue-comments have no commit_id field; we extract Reviewed
# commit / codex-review-state commit_sha via pec_codex_fork_verdict_from_comments
# (explicit receipt over created_at — #389 rewrite hazard). Optional HEAD_SHA
# (arg 2) enables tip-match selection.
fetch_latest_bot_review() {
    local n="$1" head_sha="${2:-}" label
    label="$(gh_t pr view "$n" --repo "$REPO" --json labels \
        --jq '[.labels[].name]|contains(["cold-review-clean"])' 2>/dev/null || echo false)"
    if [[ "$label" == "true" ]]; then
        # An attestation names the head it was given to — see
        # pec_attestation_is_stale. If the branch was pushed after the label
        # landed, the label attests a tip that no longer exists, so fall through
        # to the real bot verdict (and its own staleness gate) instead of
        # short-circuiting to clean.
        local crc_at head_at
        crc_at="$(gh_t api "repos/${REPO}/issues/${n}/timeline" --paginate --slurp 2>/dev/null \
            | jq -r 'add | [.[] | select(.event == "labeled" and .label.name == "cold-review-clean")]
                     | last | .created_at // empty' 2>/dev/null || echo "")"
        head_at="$(gh_t api "repos/${REPO}/pulls/${n}/commits" --paginate --slurp 2>/dev/null \
            | jq -r 'add | last | .commit.committer.date // empty' 2>/dev/null || echo "")"
        if pec_attestation_is_stale "$crc_at" "$head_at"; then
            echo "hapi-pr-emoji-batch: #${n} cold-review-clean is STALE (labelled ${crc_at}, head ${head_at}) — not scoring it clean" >&2
        else
            printf '%s\n%s\n' "__LABEL__" "__CLEAN_LABEL__"
            return 0
        fi
    fi
    # IMPORTANT: never use `gh api --paginate --jq '…|last|…'`.
    # With --jq, gh filters EACH page and concatenates string outputs. On long
    # PRs (#1108 had 2+ review pages) that glues an older page's tip body onto
    # the real tip — body-grep then false-[Major] (⚠️) while tip is Findings:None.
    # --slurp cannot combine with --jq (gh 2.96); pipe pages through jq `add`.
    if [[ "$OWNER" == "heavygee" ]]; then
        local comments_json
        comments_json="$(gh_t api "repos/${REPO}/issues/${n}/comments" --paginate --slurp 2>/dev/null \
            | jq -c 'add // []' 2>/dev/null || echo '[]')"
        pec_codex_fork_verdict_from_comments "$comments_json" "$head_sha"
    else
        gh_t api "repos/${REPO}/pulls/${n}/reviews" --paginate --slurp 2>/dev/null \
            | jq -r 'add
                | map(select(.user.login=="github-actions[bot]"))
                | sort_by(.submitted_at)
                | last
                | ((.commit_id // "-") + "\n" + (.body // ""))' \
            2>/dev/null || printf '%s\n' "-"
    fi
}

# Emit the per-PR JSON blob. All signal bits are 0/1 strings; jq converts.
# Optional mergeLane (maintainer|self_merge) for ✅ PRs — chip stays health-only.
# blockedUpstream (18) forces stickyPing:false while emoji stays ⚠️ (#128).
_emit_pr_json() {
    local out="$1" emoji="$2" action="$3" exists="$4" merged="$5" closed="$6" \
        prepr="$7" data_unavail="$8" threads="$9" checks_ok="${10}" \
        checks_pending="${11}" checks_seen="${12}" bot_clean="${13}" \
        bot_major="${14}" merge_state="${15}" merge_lane="${16:-}" \
        head_ref="${17:-}" blocked_up="${18:-0}" \
        related_refs="${19:-}" branch_hints="${20:-}" \
        dogfood_state="${21:-}" false_merged="${22:-0}"
    local in_queue=true sticky
    [[ "$exists" == "1" && "$merged" == "0" && "$closed" == "0" && "$data_unavail" == "0" ]] || in_queue=false
    b() { [[ "$1" == "1" ]] && echo true || echo false; }
    sticky="$(pec_default_sticky_ping "$emoji" "$blocked_up")"
    jq -n \
        --arg emoji "$emoji" --arg action "$action" --arg merge "$merge_state" \
        --arg mergeLane "$merge_lane" --arg headRef "$head_ref" \
        --arg dogfoodState "$dogfood_state" \
        --arg relatedRefs "$related_refs" --arg branchHints "$branch_hints" \
        --argjson exists "$(b "$exists")" --argjson merged "$(b "$merged")" \
        --argjson closed "$(b "$closed")" --argjson prePr "$(b "$prepr")" \
        --argjson dataUnavailable "$(b "$data_unavail")" \
        --argjson inQueue "$in_queue" --argjson open "$in_queue" \
        --argjson threads "$threads" \
        --argjson checksOk "$(b "$checks_ok")" --argjson checksPending "$(b "$checks_pending")" \
        --argjson checksSeen "$(b "$checks_seen")" \
        --argjson botClean "$(b "$bot_clean")" --argjson botMajor "$(b "$bot_major")" \
        --argjson blockedUpstream "$(b "$blocked_up")" \
        --argjson stickyPing "$sticky" \
        --argjson falseMerged "$(b "$false_merged")" \
        '{emoji:$emoji,exists:$exists,inQueue:$inQueue,open:$inQueue,prePr:$prePr,merged:$merged,closed:$closed,dataUnavailable:$dataUnavailable,threads:$threads,checksOk:$checksOk,checksPending:$checksPending,checksSeen:$checksSeen,botClean:$botClean,botMajor:$botMajor,mergeState:$merge,action:$action,blockedUpstream:$blockedUpstream,stickyPing:$stickyPing,falseMerged:$falseMerged}
         + (if ($mergeLane|length)>0 then {mergeLane:$mergeLane} else {} end)
         + (if ($dogfoodState|length)>0 then {dogfoodState:$dogfoodState} else {} end)
         + (if ($headRef|length)>0 then {headRef:$headRef} else {} end)
         + (if ($relatedRefs|length)>0 then {relatedRefs:$relatedRefs} else {} end)
         + (if ($branchHints|length)>0 then {branchHints:$branchHints} else {} end)' \
        >"$out"
}

# Gate A helpers: closing-issue / title "(#N)" refs + soup branch tokens from body.
# Used on the MERGED early-return path so wave-clear can attribute issue-cited layers.
_gate_a_related_refs() {
    local n="$1" title="$2"
    local closing title_refs
    closing="$(gh_t pr view "$n" --repo "$REPO" --json closingIssuesReferences \
        --jq '[.closingIssuesReferences[].number] | map(tostring) | join(" ")' 2>/dev/null || echo "")"
    title_refs="$(printf '%s' "$title" | grep -oE '\(#[0-9]+\)' | tr -d '(#)' | tr '\n' ' ')"
    # shellcheck disable=SC2086
    printf '%s\n' $closing $title_refs | sed '/^$/d' | sort -nu | tr '\n' ' ' | sed 's/[[:space:]]*$//'
}

_gate_a_branch_hints() {
    local head_ref="$1" body="$2"
    local from_body
    from_body="$(printf '%s' "$body" | grep -oE '(driver|feat|fix|chore|soup)/[A-Za-z0-9._-]+' | sort -u | tr '\n' ' ')"
    # shellcheck disable=SC2086
    printf '%s\n' $head_ref $from_body | sed '/^$/d' | sort -u | tr '\n' ' ' | sed 's/[[:space:]]*$//'
}

# When health is ✅, overlay estate merge-lane policy onto statusAction.
# Chip emoji stays ✅; action string becomes wait-on-tiann vs self-merge eligible.
_apply_merge_lane() {
    local n="$1" action_inout="$2"
    local meta files labs additions deletions prod_add prod_del class lane reason
    # Per-file add/del so auto-B size caps can ignore *.test.* / *.spec.* paths.
    meta="$(gh_t pr view "$n" --repo "$REPO" --json files,labels,additions,deletions \
        --jq '{files:[.files[]|{path,additions,deletions}],labels:[.labels[].name],additions,deletions}' 2>/dev/null || echo "")"
    if [[ -z "$meta" ]] || ! printf '%s' "$meta" | jq -e . >/dev/null 2>&1; then
        printf '%s\t%s\t%s' "maintainer" "$(pmp_action_for_lane maintainer "$REPO")" ""
        return
    fi
    files="$(printf '%s' "$meta" | jq -r '.files[].path?' )"
    labs="$(printf '%s' "$meta" | jq -r '.labels|join(",")')"
    additions="$(printf '%s' "$meta" | jq -r '.additions // 0')"
    deletions="$(printf '%s' "$meta" | jq -r '.deletions // 0')"
    # Product-only delta: drop unit/spec test paths (same rules as pmp_is_test_path).
    prod_add="$(printf '%s' "$meta" | jq '[.files[] | select(.path|test("\\.(test|spec)\\.(ts|tsx|js|jsx|mjs|cjs)$")|not) | select(.path|test("/(__tests__|__mocks__)/")|not) | .additions] | add // 0')"
    prod_del="$(printf '%s' "$meta" | jq '[.files[] | select(.path|test("\\.(test|spec)\\.(ts|tsx|js|jsx|mjs|cjs)$")|not) | select(.path|test("/(__tests__|__mocks__)/")|not) | .deletions] | add // 0')"
    class="$(pmp_classify "${MERGE_POLICY_JSON}" "$n" "$files" "$additions" "$deletions" "$labs" "$prod_add" "$prod_del")"
    lane="${class%%$'\t'*}"
    reason="${class#*$'\t'}"
    local action
    action="$(pmp_action_for_lane "$lane" "$REPO") (${reason})"
    # dogfooded: surface the 48h opt-out countdown on the chip action, AND emit
    # the state as its own field. hapi-meta-daily.sh used to split its queue by
    # grepping the rendered phrase — a control decision keyed on text written
    # for a human to read, which is the same class as the drain detector that
    # matched a --wake-prompt (see docs/plans/2026-12-11-text-vs-target-guard-sweep.md).
    # Keyed on the field, the wording is free to change without silently
    # dropping PRs out of a queue.
    local df_state=""
    if dogfood_has_label "$labs"; then
        local df_status df_secs df_human
        IFS=$'\t' read -r df_status df_secs df_human <<<"$(dogfood_status_for_pr "$REPO" "$n" "$labs")"
        # Action text comes from the lib — it is the only statement of what an
        # elapsed window authorises. Do not inline a reworded copy here.
        case "$df_status" in
            waiting|ready|unknown)
                lane="self_merge"
                action="$(dogfood_chip_action "$df_status" "$df_human")"
                df_state="$df_status"
                ;;
        esac
    fi
    printf '%s\t%s\t%s' "$lane" "$action" "$df_state"
}

# Derive CI signals. Requires gh >= HAPI_GH_MIN_VERSION (see require-gh-version.sh).
#   Prints: "<checks_ok> <checks_pending> <checks_seen> <pr_review_ok>"
# Uses `gh pr checks --json name,bucket` only — no human-table fallback (that
# path lied when --json was unsupported).
_gh_check_signals() {
    local n="$1" json
    local checks_ok=1 checks_pending=0 checks_seen=0 pr_review_ok=0
    json="$(gh_t pr checks "$n" --repo "$REPO" --json name,bucket 2>/dev/null || true)"
    # Strip ANSI color (belt-and-suspenders if a pty sneaks back in).
    json="$(printf '%s' "$json" | sed $'s/\033\\[[0-9;]*[a-zA-Z]//g')"
    if printf '%s' "$json" | jq -e 'type == "array"' >/dev/null 2>&1; then
        local row cname cbase bucket
        while IFS= read -r row; do
            cname="$(echo "$row" | jq -r '.name')"
            bucket="$(echo "$row" | jq -r '.bucket')"
            # 2026-12-24: match the TRAILING SEGMENT, not the whole name.
            #
            # GitHub commit statuses are namespaced `<context>/<job>`, and the
            # fork's only CI signal is `oos-linux/test` — fork Actions have been
            # dead since 2026-10-08 (#301/#243), so check-runs is legitimately
            # empty and the commit status is all there is. The old `== "test"`
            # equality rejected `oos-linux/test`, leaving checks_seen=0, which
            # sent pec_decide_emoji down its "no CI evidence yet" branch and
            # emitted 🔁 "push/retry then re-sweep".
            #
            # That advice was actively harmful, not merely wrong: pushing a PR
            # that holds a tip-matched clean review verdict DISCARDS that verdict
            # for a red that was never the branch's. Measured on heavygee/hapi#386
            # @a7a17717 — `gh pr checks` returned exactly one row,
            # name='oos-linux/test' bucket='fail', a day old, so not a race.
            #
            # No extra API call: `gh pr checks` already includes commit statuses.
            # The data was always in hand and the filter threw it away.
            cbase="${cname##*/}"
            [[ "$cbase" == "test" || "$cbase" == "pr-review" ]] || continue
            checks_seen=1
            case "$bucket" in
                pass|skipping) [[ "$cbase" == "pr-review" ]] && pr_review_ok=1 ;;
                pending|queued|in_progress) checks_ok=0; checks_pending=1 ;;
                *) checks_ok=0 ;;
            esac
        done < <(printf '%s' "$json" | jq -c '.[]' 2>/dev/null || true)
        echo "$checks_ok $checks_pending $checks_seen $pr_review_ok"
        return
    fi
    # No JSON → treat as data unavailable (caller maps to ? / 🔁), never invent green.
    # Legacy human-table fallback removed 2026-07-25 (Debian 2.23 false PASS).
    echo "0 0 0 0"
}

# Count actionable unresolved review threads (paginate; first:50 used to miss
# threads on long-lived PRs like #1108 with 66+ threads). Also return reviewDecision.
# Chip count EXCLUDES outdated threads (#847: Findings:None + green CI + leftover
# outdated unresolved bot Major must not force ⚠️).
# Prints: "<unresolved_count>\t<review_decision_or_dash>\t<head_oid_or_dash>"
# unresolved_count is -1 on transport/parse failure.
# head_oid rides along so the caller can tell a tip-matched bot verdict from a
# stale one without a second round trip (see the staleness gate in classify_one).
# EMPTY FIELDS ARE EMITTED AS "-", never as nothing. Tab is an IFS *whitespace*
# character, so bash `read` collapses runs of tabs and strips leading ones: with
# a null reviewDecision, "0\t\t<oid>" splits into TWO fields and the oid lands
# in review_decision. Caller normalizes "-" back to empty.
# Is the `test` gate already red on the PR's OWN base tip? Then a red head is
# inherited and the branch cannot fix it — see pec_decide_emoji's note on #945.
# Prints 1/0, and 0 on any uncertainty: claiming "inherited" without evidence
# would excuse a genuinely broken PR, which is the costlier direction to be
# wrong in. Only called when the head is actually failing, so the extra API
# call is paid on red PRs rather than on every sweep.
_base_checks_failing() {
    local n="$1" base_oid json
    base_oid="$(gh_t pr view "$n" --repo "$REPO" --json baseRefOid -q .baseRefOid 2>/dev/null || true)"
    [[ "$base_oid" =~ ^[0-9a-f]{40}$ ]] || { echo 0; return; }
    json="$(gh_t api "repos/${REPO}/commits/${base_oid}/check-runs" --paginate 2>/dev/null || true)"
    # External jq -s: `--paginate -q` filters per page, and this gh rejects
    # --slurp alongside --jq (both traps cost a retracted verdict this week).
    if printf '%s' "$json" | jq -s -e '
            [.[].check_runs[]?] | map(select(.name == "test"))
            | length > 0
              and all(.[]; .status == "completed"
                        and .conclusion != "success"
                        and .conclusion != "skipped"
                        and .conclusion != "neutral")
        ' >/dev/null 2>&1; then
        echo 1
    else
        echo 0
    fi
}

_fetch_review_signals() {
    local n="$1"
    local cursor="" page unresolved=0 decision="" head_oid="" has_next=true resp page_n
    while [[ "$has_next" == "true" ]]; do
        if [[ -n "$cursor" ]]; then
            resp="$(gh_t api graphql -f query="
query(\$cursor: String) {
  repository(owner:\"${OWNER}\", name:\"${NAME}\") {
    pullRequest(number: ${n}) {
      reviewDecision
      headRefOid
      reviewThreads(first: 100, after: \$cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved isOutdated }
      }
    }
  }
}" -f cursor="$cursor" 2>/dev/null || true)"
        else
            resp="$(gh_t api graphql -f query="
query {
  repository(owner:\"${OWNER}\", name:\"${NAME}\") {
    pullRequest(number: ${n}) {
      reviewDecision
      headRefOid
      reviewThreads(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved isOutdated }
      }
    }
  }
}" 2>/dev/null || true)"
        fi
        if ! printf '%s' "$resp" | jq -e '.data.repository.pullRequest' >/dev/null 2>&1; then
            printf '%s\t%s\t%s\n' "-1" "-" "-"
            return
        fi
        decision="$(printf '%s' "$resp" | jq -r '.data.repository.pullRequest.reviewDecision // empty')"
        head_oid="$(printf '%s' "$resp" | jq -r '.data.repository.pullRequest.headRefOid // empty')"
        page_n="$(printf '%s' "$resp" | jq -c '.data.repository.pullRequest.reviewThreads.nodes // []' \
            | pec_count_chip_unresolved_threads)"
        if [[ ! "$page_n" =~ ^[0-9]+$ ]]; then
            printf '%s\t%s\t%s\n' "-1" "-" "-"
            return
        fi
        unresolved=$(( unresolved + page_n ))
        has_next="$(printf '%s' "$resp" | jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.hasNextPage')"
        cursor="$(printf '%s' "$resp" | jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.endCursor // empty')"
        [[ "$has_next" == "true" && -n "$cursor" ]] || has_next=false
    done
    printf '%s\t%s\t%s\n' "$unresolved" "${decision:--}" "${head_oid:--}"
}

# Wrapper kept for export -f / classify_one; logic lives in pr-emoji-core.
_bot_body_findings_clean() {
    pec_bot_body_findings_clean "$@"
}

classify_one() {
    local n="$1"
    local out="$TMPDIR/$n.json"
    local merge_state pr_state pr_json bot_body
    local checks_ok=1 checks_pending=0 checks_seen=0 pr_review_ok=0 threads_n bot_clean=0 bot_major=0 bot_has_body=0 merge_bad=0
    local head_oid="" bot_review="" bot_commit="" bot_stale=0
    local review_changes=0 review_decision=""
    local exists=0 merged=0 closed=0 data_unavail=0
    local decided emoji action

    # Single authoritative PR fetch. Include draft + labels so Meta cannot
    # paint intentional drafts / status:blocked-upstream as full green (#127).
    # Distinguish a real 404 (pre-PR) from a transport failure (timeout /
    # network) — the latter must NOT masquerade as pre-PR. Guard the command
    # substitution in an `if` so `set -e` does not kill us on the 404 exit.
    local err_out rc=0
    # Optional TSV fields (labels, body, title, head.ref) MUST emit "-" when
    # empty. bash `IFS=$'\t' read` collapses consecutive tabs, so an unlabeled
    # PR shifted body→labels and title→body and left title empty — then
    # pec_is_cold_review_stage got '' '' and fell through to "rebase (merge
    # state dirty)" on a stage PR (heavygee/hapi#393 vs labeled #389).
    # Same sentinel rule as _fetch_review_signals (see comment there).
    if err_out="$(gh_t api "repos/${REPO}/pulls/${n}" \
        --jq '
          [
            .state,
            (.merged|tostring),
            (.mergeable_state // "unknown"),
            (if ((.head.ref // "")|length) == 0 then "-" else .head.ref end),
            (.draft|tostring),
            (if ([.labels[].name]|length) == 0 then "-" else ([.labels[].name]|join("|")) end),
            (if ((.body // "")|length) == 0 then "-" else ((.body // "")|gsub("[\t\n\r]";" ")) end),
            (if ((.title // "")|length) == 0 then "-" else ((.title // "")|gsub("[\t\n\r]";" ")) end)
          ] | @tsv
        ' 2>&1)"; then
        rc=0
    else
        rc=$?
    fi
    if [[ "$rc" -ne 0 ]]; then
        if [[ "$rc" -eq 124 ]]; then
            data_unavail=1
        elif echo "$err_out" | grep -qiE 'not found|http 404'; then
            exists=0   # genuine pre-PR
        else
            data_unavail=1  # connection/resolve/rate-limit → unknown, be conservative
        fi
        if [[ "$data_unavail" -eq 1 ]]; then
            decided="$(pec_decide_emoji 0 0 0 0 0 0 0 0 0 0 0 1)"
            _emit_pr_json "$out" "${decided%%$'\t'*}" "${decided#*$'\t'}" 0 0 0 0 1 -1 0 0 0 0 0 "UNAVAILABLE"
            return
        fi
        decided="$(pec_decide_emoji 0 0 0 0 0 0 0 0 0 0 0 0)"
        _emit_pr_json "$out" "${decided%%$'\t'*}" "${decided#*$'\t'}" 0 0 0 1 0 -1 0 0 0 0 0 "UNKNOWN"
        return
    fi

    exists=1
    local head_ref="" draft_flag="" labels_csv="" pr_body="" pr_title=""
    # Pure parse (undashes "-"); keeps title/body aligned for stage detection.
    {
        IFS= read -r pr_state
        IFS= read -r pr_json
        IFS= read -r merge_state
        IFS= read -r head_ref
        IFS= read -r draft_flag
        IFS= read -r labels_csv
        IFS= read -r pr_body
        IFS= read -r pr_title
    } < <(pec_pr_classify_row_parse "$err_out")
    [[ "$pr_json" == "true" ]] && merged=1
    [[ "$pr_state" == "closed" && "$merged" -eq 0 ]] && closed=1
    # GitHub's mergeable_state is a CACHED computation and lags pushes — on
    # 2026-11-09 #238 reported CONFLICTING for 4+ minutes after the push that
    # fixed it, with GitHub's own refs/pull/238/merge still built on the
    # PREVIOUS head. Painting "rebase (merge state dirty)" on that sends a
    # session to rebase a branch that merges fine. Verify with a real local
    # trial merge against a current base before believing it.
    #
    # Fail-closed: only an explicit "merges clean" (exit 0) clears the flag.
    # A real conflict (1) or an undeterminable result (2) keeps it set.
    # `unknown` must be treated as suspect, not as fine. GitHub returns it while
    # recomputing mergeability — which is exactly what happens right after main
    # moves, i.e. the moment a PR is most likely to have just gone dirty. Letting
    # it fall through made this classifier NON-DETERMINISTIC on an unchanging PR:
    # #945 sat continuously CONFLICTING and the hourly sweep alternated
    #   2026-11-16 23:07  ⚠️  #945 — same blocker
    #   2026-11-17 00:07  ✅  #945 — "full green - self-merge eligible"
    # one hour apart, with GitHub's cached mergeable_state the only varying input.
    # The ✅ branch then overlays merge-lane text, so an unmergeable PR was
    # announced as eligible to merge. The fail-closed handling below was already
    # correct — it was simply unreachable for the undeterminable case.
    if [[ "$merge_state" == "dirty" || "$merge_state" == "behind" \
       || "$merge_state" == "unknown" || -z "$merge_state" ]]; then
        merge_bad=1
        local _verdict="$SCRIPT_DIR/hapi-pr-merge-verdict.sh"
        # The rescue MUST trial-merge against the PR's own base repo. The verdict
        # tool defaults to BASE="origin/main" — the FORK's main, which diverges
        # from upstream/main by ~1,674 commits. So for an upstream PR the rescue
        # was conflicting against the wrong base every time, never clearing
        # merge_bad, and the chip then asserted "merge state dirty" on a PR that
        # merges clean (tiann/hapi#2147, 2026-11-21: GitHub cold → UNKNOWN,
        # rescue failed on the wrong base, chip said dirty, three independent
        # sources said clean). Same footgun as passing bare `main` by hand.
        local _vbase="origin/main"
        if [[ "$OWNER" != "heavygee" ]]; then
            # Only use upstream/main if the ref actually exists here; otherwise
            # skip the rescue rather than silently scoring against the wrong base.
            # Fully-qualified: a local branch named `upstream/main` shadows the
            # remote-tracking ref (git prefers refs/heads), and one existed in
            # the shared repo on 2026-11-23 two commits stale. Bare would also
            # now be REFUSED by the verdict tool's ambiguity guard, silently
            # skipping the rescue — so name the ref we actually mean.
            if git -C "$HAPI_PRIMARY" rev-parse --verify --quiet \
                    refs/remotes/upstream/main >/dev/null 2>&1; then
                _vbase="refs/remotes/upstream/main"
            else
                _vbase=""
            fi
        fi
        if [[ -n "$_vbase" && -x "$_verdict" ]] \
           && "$_verdict" --repo "$REPO" --base "$_vbase" --quiet "$n" >/dev/null 2>&1; then
            merge_bad=0
            merge_state="stale-${merge_state}"
        fi
    fi

    if [[ "$merged" -eq 1 ]]; then
        # FALSE-MERGED input (wired 2026-12-10). pec_decide_emoji has carried a
        # guard for "GitHub says merged but the merge commit is not on the PR's
        # base" since the #362 incident, and it had NEVER FIRED: it read
        # positional 19 while this call site passes 12, so nothing could supply
        # it. #362 was still being chipped 🔧 — the destructive cleanup brief —
        # and its owning session had to refuse the instruction in writing.
        #
        # Strict tri-state, and the strictness is the point: export 0 ONLY when
        # the ancestry test actually ran and came back negative; export 1 when it
        # ran and was positive; leave it UNSET on any failure (no gh data, no
        # merge commit, base not resolvable locally). Unset means "nobody
        # checked" and preserves the historical 🔧 default. A guard that guesses
        # on missing data would mislabel real merges as false ones, which is the
        # opposite error and just as expensive.
        # WHY NOT ANCESTRY-VS-BASE, which is what the guard's own comment
        # suggested and what I implemented first: it is VACUOUS. Merging a PR into
        # its base makes the merge commit an ancestor of that base by
        # construction, so the test returns "fine" for every genuinely merged PR
        # — including #362, measured: f4f2f6bb9 IS an ancestor of
        # origin/driver/359-fleet-a65-scheduler. It could only ever fire if the
        # base were later force-pushed, which makes it unreproducible as well as
        # useless (ancestry over a moving ref is not a stable predicate).
        #
        # WHY NOT ANCESTRY-VS-MAIN ALONE: it flags three of forty merged PRs, two
        # legitimately — a stacked PR merged into its driver base whose content
        # reached main via the land vehicle, and a squash whose content is on main
        # under a different commit. Ancestry cannot see content that arrived by
        # another route.
        #
        # SO: two stages, and the second is a CONTENT test, which is what the PR
        # watcher used by hand to establish #362.
        #   1. merge commit is an ancestor of origin/main  -> 1, genuine
        #   2. otherwise, does any file this PR touched exist on the SOUP TIP but
        #      NOT on origin/main?  -> 0, the layer is the only carrier
        #      If every touched file is present on main, the content landed by
        #      another route -> 1.
        # Anything we cannot establish leaves it UNSET (historical 🔧).
        # NOT ARMED BY DEFAULT — opt in with HAPI_PEC_FALSE_MERGED_PROBE=1.
        #
        # Measured 2026-12-10 over 14 recent merged fork PRs: this test flags 3
        # (#362, #285, #282), each with a real carrier file absent from
        # origin/main under ANY path and present on the soup tip — so none of the
        # three is a rename artefact. But whether that is a DEFECT or the normal
        # state for a fork PR is unsettled: a land-vehicle PR merged into a driver
        # base legitimately leaves its content on layers until it goes upstream.
        # An earlier note of mine recorded two of these three as legitimate, and
        # the PR watcher separately reported #285 as closed with no data loss.
        #
        # So the detector works and its MEANING does not. Arming it would flip
        # 3-in-14 merged PRs from "clean up" to "this is a defect, do not clean
        # up" — and if that is wrong it is the opposite destructive error, told
        # with the same confidence. A guard that fires wrongly trains people to
        # ignore it, which is how we lose the one case that mattered.
        # Prevalence and detection are not enough; the predicate needs a meaning.
        # Decide the workflow question first: is merged-content-only-on-a-layer
        # expected for land-vehicle PRs, or always a defect?
        local _fm_json _fm_commit _fm_files _fm_only_on_soup
        unset PEC_MERGED_ON_BASE
        # DEFAULT ON since 2026-12-17. This probe was gated opt-in pending the
        # workflow question in the comment above — "is merged-content-only-on-a-
        # layer expected for land-vehicle PRs, or always a defect?" — and while it
        # sat unanswered the guard could not fire, so #362 was chipped 🔧 with the
        # destructive cleanup brief every hour for days. Its owning session had to
        # refuse in writing, repeatedly, with no sanctioned way to push back.
        # The specimen answers the question. #362: GitHub reports MERGED, but the
        # merge commit f4f2f6bb9 merged into driver/integration-WIP, is NOT an
        # ancestor of origin/main, and hub/src/upgrade/preMigrateDbSnapshot.ts is
        # ABSENT from origin/main (and upstream) while PRESENT on
        # driver/integration. The layer, worktree and remote branch were the only
        # carriers of that work, and the brief said to drop all three.
        # The gating concern — "a guard that fires wrongly trains people to ignore
        # it" — is about false POSITIVES. Here the false NEGATIVE is destructive,
        # and the predicate is narrow: it needs ancestry to fail AND at least one
        # PR file to be absent from base yet present on the soup. Ancestry alone
        # would be wrong (a squash merge makes it answer NO on a genuinely merged
        # PR); the content test is what discriminates in both directions.
        # HAPI_PEC_FALSE_MERGED_PROBE=0 remains as an escape hatch.
        # FORK-ONLY, and that restriction is the whole reason this stayed gated.
        # The probe compares against refs/remotes/origin/main and
        # refs/heads/driver/integration — BOTH fork refs. For a tiann/hapi PR the
        # base is upstream/main, so ancestry fails for every upstream PR and the
        # content test then asks fork refs about upstream files. Measured when I
        # first enabled it unconditionally: genuinely-merged upstream #2735 and
        # #2741 were both flagged FALSE-MERGED. That is the false-positive class
        # the gating comment warned about, and it would have trained everyone to
        # ignore the one signal that matters.
        if [[ "${HAPI_PEC_FALSE_MERGED_PROBE:-1}" == "0" || "$REPO" != "heavygee/hapi" ]]; then
            _fm_json=""
        else
        _fm_json="$(gh_t pr view "$n" --repo "$REPO" --json mergeCommit,files 2>/dev/null || true)"
        fi
        if [[ -n "$_fm_json" ]]; then
            _fm_commit="$(jq -r '.mergeCommit.oid // empty' <<<"$_fm_json" 2>/dev/null || true)"
            if [[ -n "$_fm_commit" ]] \
               && git -C "$HAPI_PRIMARY" rev-parse --verify --quiet refs/remotes/origin/main >/dev/null 2>&1 \
               && git -C "$HAPI_PRIMARY" cat-file -e "${_fm_commit}^{commit}" 2>/dev/null; then
                if git -C "$HAPI_PRIMARY" merge-base --is-ancestor "$_fm_commit" refs/remotes/origin/main 2>/dev/null; then
                    export PEC_MERGED_ON_BASE=1
                elif git -C "$HAPI_PRIMARY" rev-parse --verify --quiet refs/heads/driver/integration >/dev/null 2>&1; then
                    _fm_files="$(jq -r '.files[]?.path // empty' <<<"$_fm_json" 2>/dev/null || true)"
                    if [[ -n "$_fm_files" ]]; then
                        _fm_only_on_soup=0
                        while IFS= read -r _p; do
                            [[ -n "$_p" ]] || continue
                            if ! git -C "$HAPI_PRIMARY" cat-file -e "origin/main:$_p" 2>/dev/null \
                               && git -C "$HAPI_PRIMARY" cat-file -e "refs/heads/driver/integration:$_p" 2>/dev/null; then
                                _fm_only_on_soup=1; break
                            fi
                        done <<<"$_fm_files"
                        if [[ "$_fm_only_on_soup" -eq 1 ]]; then
                            export PEC_MERGED_ON_BASE=0
                        else
                            export PEC_MERGED_ON_BASE=1
                        fi
                    fi
                fi
            fi
        fi
        # Capture probe result before decide consumes/clears it. Machine field
        # falseMerged (not action-text scrape) drives Meta park-recommended.
        local _fm_on_base="${PEC_MERGED_ON_BASE:-}" _fm_flag=0
        [[ "$_fm_on_base" == "0" ]] && _fm_flag=1
        decided="$(pec_decide_emoji 1 1 0 1 0 1 0 1 0 0 0 0)"
        unset PEC_MERGED_ON_BASE
        local related_refs branch_hints
        related_refs="$(_gate_a_related_refs "$n" "$pr_title")"
        branch_hints="$(_gate_a_branch_hints "$head_ref" "$pr_body")"
        # Watch-only overlay applied post-parallel (see _apply_merged_watch_overlays)
        # so classify_one does not need to export the whole meta-wave graph.
        # Positional 21 dogfood unused on merged path; 22 = falseMerged.
        _emit_pr_json "$out" "${decided%%$'\t'*}" "${decided#*$'\t'}" 1 1 0 0 0 0 1 0 1 1 0 "MERGED" "" "$head_ref" 0 \
            "$related_refs" "$branch_hints" "" "$_fm_flag"
        return
    fi
    if [[ "$closed" -eq 1 ]]; then
        # Empty-vs-main → superseded exit (#958→#1405): suggest chip retarget, not rebase.
        local superseded=0 ahead_by=""
        if ahead_by="$(gh api "repos/${REPO}/compare/main...pull/${n}/head" \
            --jq '.ahead_by // empty' 2>/dev/null)" \
            && [[ "$ahead_by" == "0" ]]; then
            superseded=1
        fi
        decided="$(pec_decide_emoji 1 0 1 0 0 0 0 0 0 0 0 0 0 "$superseded")"
        _emit_pr_json "$out" "${decided%%$'\t'*}" "${decided#*$'\t'}" 1 0 1 0 0 -1 0 0 0 0 0 "$merge_state" "" "$head_ref"
        return
    fi

    # Draft / blocked-upstream before CI/bot can invent ✅ (heavygee/hapi#127).
    # blockedUpstream bit is structured for Meta stickyPing=false (#128).
    local gate gate_emoji gate_action gate_prepr gate_blocked
    gate="$(pec_gate_draft_blocked "$draft_flag" "$labels_csv" "$pr_body")"
    if [[ -n "$gate" ]]; then
        IFS=$'\t' read -r gate_emoji gate_action gate_prepr gate_blocked <<<"$gate"
        _emit_pr_json "$out" "$gate_emoji" "$gate_action" 1 0 0 "$gate_prepr" 0 -1 0 0 0 0 0 "$merge_state" "" "$head_ref" "${gate_blocked:-0}"
        return
    fi

    local has_crc=0
    if pec_labels_csv_has "$labels_csv" "cold-review-clean"; then
        has_crc=1
    fi

    read -r checks_ok checks_pending checks_seen pr_review_ok < <(_gh_check_signals "$n")
    # Invalid-json / 503 path returns 0 0 0 0 — with CRC, treat as rollup-unavailable not failing CI.
    if [[ "$has_crc" -eq 1 && "$checks_seen" -eq 0 && "$checks_ok" -eq 0 ]]; then
        checks_ok=1
    fi

    IFS=$'\t' read -r threads_n review_decision head_oid < <(_fetch_review_signals "$n")
    [[ "$review_decision" == "-" ]] && review_decision=""
    [[ "$head_oid" == "-" ]] && head_oid=""
    if [[ -z "$threads_n" || ! "$threads_n" =~ ^-?[0-9]+$ ]]; then
        threads_n=-1
    fi
    [[ "$review_decision" == "CHANGES_REQUESTED" ]] && review_changes=1

    # Pass tip HEAD so fork Codex selection tip-matches Reviewed commit /
    # commit_sha (not created_at) — see pec_codex_fork_verdict_from_comments.
    bot_review="$(fetch_latest_bot_review "$n" "$head_oid")"
    bot_commit="${bot_review%%$'\n'*}"
    if [[ "$bot_review" == *$'\n'* ]]; then
        bot_body="${bot_review#*$'\n'}"
    else
        bot_body=""
    fi
    if [[ "$bot_body" == "__CLEAN_LABEL__" ]]; then
        bot_clean=1
        has_crc=1
        bot_body=""
    fi
    [[ -n "$bot_body" ]] && bot_has_body=1

    # Majors first — never let Questions "- None." or pr-review check SUCCESS
    # invent bot_clean / clear bot_major (attach-time false ✅ on #1108).
    if echo "$bot_body" | grep -qiE '\[Major\]|\[MAJOR\]'; then
        bot_major=1
        bot_clean=0
    elif [[ -n "$bot_body" ]] && _bot_body_findings_clean "$bot_body"; then
        bot_clean=1
    elif [[ "$pr_review_ok" -eq 1 && "$bot_has_body" -eq 0 ]]; then
        # A green pr-review CHECK with no retrievable body is INDETERMINATE, not
        # clean (heavygee/hapi#338, the originally filed shape). The check only
        # says the review job completed; it carries no verdict. And this branch
        # fires for two different reasons that are indistinguishable here — the
        # bot genuinely hasn't reviewed yet, OR fetch_latest_bot_review returned
        # empty on a timeout/503. Scoring the second as clean is absence-of-data
        # read as a passing answer, which is the defect this whole file keeps
        # getting caught by.
        #
        # hapi-pr-merge-gate.sh already fails closed here ("no bot review found
        # — absence is not a clean verdict"), so scoring it clean also left the
        # chip and the gate disagreeing about the same PR. They now agree.
        #
        # Blast radius checked before changing: every PR in the watched set has
        # at least one bot review (2147:86, 2520:30, 2530:12, 945:17, 2544:5,
        # 2526:1, 2529:2), so no live chip moves on this. The explicit operator
        # attestation path (cold-review-clean, tip-fresh) is unaffected.
        :
    fi

    # Staleness gate: a clean verdict for a DIFFERENT commit says nothing about
    # this tip. Prefix-aware (pec_sha_tip_match) — fork receipts emit 10-char
    # Reviewed commit SHAs while headRefOid is 40; exact != falsely stale'd
    # tip-matched #389 (2026-12-18). Upstream review commit_id is still full
    # length and matches either way. Operators can still attest with
    # cold-review-clean (__LABEL__), which short-circuits above.
    if [[ "$bot_clean" -eq 1 && "$bot_has_body" -eq 1 \
          && -n "$head_oid" && -n "$bot_commit" \
          && "$bot_commit" != "-" && "$bot_commit" != "__LABEL__" ]] \
       && ! pec_sha_tip_match "$head_oid" "$bot_commit"; then
        bot_clean=0
        bot_stale=1
    fi

    # Resolved threads + in-flight CI/pr-review: body-grep Majors from the
    # previous review head are sticky noise — do not emit botMajor in the
    # classify JSON (decide also ignores them for emoji). Keep Majors when
    # GitHub formally requested changes.
    if [[ "$checks_pending" -eq 1 && "$threads_n" -eq 0 && "$bot_major" -eq 1 && "$review_changes" -eq 0 ]]; then
        bot_major=0
    fi

    # Only ask about the base when the head is genuinely red and settled —
    # a pending head is "CI running", not anyone's failure to fix.
    local checks_inherited=0
    if [[ "$checks_ok" -eq 0 && "$checks_pending" -eq 0 && "$checks_seen" -eq 1 ]]; then
        checks_inherited="$(_base_checks_failing "$n")"
    fi

    # Cold-review stage: title/body seam (not positional 20). Env read by
    # pec_decide_emoji so merge_bad names fork main instead of saying "rebase".
    unset PEC_COLD_REVIEW_STAGE
    if pec_is_cold_review_stage "$pr_title" "$pr_body"; then
        export PEC_COLD_REVIEW_STAGE=1
    fi
    decided="$(pec_decide_emoji 1 0 0 "$checks_ok" "$checks_pending" "$checks_seen" \
        "$threads_n" "$bot_clean" "$bot_major" "$bot_has_body" "$merge_bad" 0 "$review_changes" 0 "$has_crc" "$bot_stale" "$merge_state" "$checks_inherited")"
    unset PEC_COLD_REVIEW_STAGE
    emoji="${decided%%$'\t'*}"
    action="${decided#*$'\t'}"
    local merge_lane="" dogfood_state=""
    if [[ "$emoji" == "✅" ]]; then
        local lane_out
        lane_out="$(_apply_merge_lane "$n" "$action")"
        # Three fields now — read, not %%/##, or the action absorbs the state.
        IFS=$'\t' read -r merge_lane action dogfood_state <<<"$lane_out"
    fi

    # Inherited red as the ONLY complaint: keep ⚠️ visible for the operator but
    # stop the peer nag, reusing the blockedUpstream contract (#128) rather than
    # inventing a second suppression path. Exact match against the core lib's
    # own string means a single part and nothing else actionable — if other
    # parts were appended the action carries "; " and this will not fire.
    # #945 (2026-11-23): its peer was nagged to fix upstream's regression and
    # had to refuse; a nag nobody can action is noise that trains peers to
    # discount the chip.
    local blocked_up=0
    if [[ "$emoji" == "⚠️" && "$action" == "$(pec_checks_inherited_action)" ]]; then
        blocked_up=1
    fi

    _emit_pr_json "$out" "$emoji" "$action" 1 0 0 0 0 "$threads_n" \
        "$checks_ok" "$checks_pending" "$checks_seen" "$bot_clean" "$bot_major" "$merge_state" \
        "$merge_lane" "" "$blocked_up" "" "" "$dogfood_state"
}

export REPO OWNER NAME TIMEOUT TMPDIR WALL_LIMIT MERGE_POLICY_JSON
# Path-kind helpers (pmp_path_is_*) removed with product_paths lane reject (5d23292bb);
# do not export -f names that are no longer functions — that aborts the whole batch.
export -f classify_one gh_t fetch_latest_bot_review pec_attestation_is_stale _emit_pr_json _apply_merge_lane \
    _gate_a_related_refs _gate_a_branch_hints \
    pec_decide_emoji pec_gate_draft_blocked pec_labels_csv_has \
    pec_blocked_upstream_action pec_blocked_upstream_dep_from_body \
    pec_default_sticky_ping pec_checks_inherited_action pec_is_cold_review_stage \
    pec_trim_ws pec_tsv_undash pec_pr_classify_row_parse pec_codex_fork_verdict_from_comments \
    pec_sha_tip_match \
    pmp_classify pmp_action_for_lane pmp_load_policy \
    dogfood_has_label dogfood_labeled_at dogfood_secs_remaining dogfood_humanize_secs dogfood_status_for_pr \
    pmp_default_policy_json \
    _gh_check_signals _base_checks_failing _fetch_review_signals _bot_body_findings_clean \
    pec_count_chip_unresolved_threads

# After parallel classify: rewrite watch-only MERGED rows to 🧹 so --table matches
# hapi-meta-daily (pec_decide_emoji alone always emits the owned-cleanup brief).
_apply_merged_watch_overlays() {
    [[ -n "$PROVENANCE_TEXT" ]] || return 0
    local n f decided emoji action related hints sticky
    for n in "${PRS[@]}"; do
        f="$TMPDIR/$n.json"
        [[ -f "$f" ]] || continue
        jq -e '.merged == true and .emoji == "🔧"' "$f" >/dev/null 2>&1 || continue
        emoji="$(jq -r '.emoji' "$f")"
        action="$(jq -r '.action' "$f")"
        related="$(jq -r '.relatedRefs // empty' "$f")"
        hints="$(jq -r '.branchHints // empty' "$f")"
        decided="$(mw_overlay_merged_watch_only \
            "$PROVENANCE_TEXT" "" "$n" "$emoji" "$action" "$related" "$hints" \
            "$COMPOSITION_TEXT")"
        emoji="${decided%%$'\t'*}"
        action="${decided#*$'\t'}"
        [[ "$emoji" == "🧹" ]] || continue
        sticky="$(pec_default_sticky_ping "$emoji" "false")"
        jq -c --arg e "$emoji" --arg a "$action" --argjson s "$sticky" \
            '.emoji=$e | .action=$a | .stickyPing=$s' "$f" >"$f.tmp" \
            && mv "$f.tmp" "$f"
    done
}

echo "hapi-pr-emoji-batch: ${#PRS[@]} PR(s), parallel=${PARALLEL}, timeout=${TIMEOUT}s, wall=$(( WALL_LIMIT - $(date +%s) ))s" >&2
t0=$(date +%s)

running=0
for n in "${PRS[@]}"; do
    while (( running >= PARALLEL )); do
        (( $(date +%s) < WALL_LIMIT )) || { echo "hapi-pr-emoji-batch: wall-clock limit during wait" >&2; running=0; break 2; }
        if wait -n 2>/dev/null; then
            running=$((running - 1))
        else
            wait || true
            running=0
        fi
    done
    classify_one "$n" &
    running=$((running + 1))
done
while (( running > 0 )); do
    (( $(date +%s) < WALL_LIMIT )) || { echo "hapi-pr-emoji-batch: wall-clock limit during final wait" >&2; break; }
    if wait -n 2>/dev/null; then
        running=$((running - 1))
    else
        wait || true
        running=0
    fi
done

echo "hapi-pr-emoji-batch: fetched in $(( $(date +%s) - t0 ))s" >&2

_apply_merged_watch_overlays

json="{"
first=1
for n in "${PRS[@]}"; do
    [[ -f "$TMPDIR/$n.json" ]] || continue
    [[ "$first" -eq 1 ]] || json+=","
    first=0
    json+="\"$n\":$(cat "$TMPDIR/$n.json")"
done
json+="}"

if [[ "$TABLE" -eq 1 ]]; then
    for n in "${PRS[@]}"; do
        [[ -f "$TMPDIR/$n.json" ]] || continue
        jq -r --arg n "$n" '"\(.emoji)  #\($n)  threads=\(.threads)  botClean=\(.botClean)  \(.action)"' "$TMPDIR/$n.json"
    done
else
    echo "$json" | jq -c .
fi
