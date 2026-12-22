#!/usr/bin/env bash
# pr-merge-policy.sh — estate overlay: chip stays health; lane is local policy.
#
# Chip status (clean/pending/…) stays generic/upstreamable.
# This lib answers: given a *clean* PR, is it lane A (wait maintainer) or
# lane B (collaborator self-merge eligible)?
#
# Auto-B is size-capped only (files + delta). Path kind (product vs tests)
# is NOT a hard reject — "because product" was retired 2026-08-09. Oversized
# or judgment-call PRs still need human promote via GitHub label or allowlist.
#
# Size caps ignore unit/spec test paths (*.test.*, *.spec.*, __tests__/) and
# lockfiles (bun.lock, etc.): tests inflate "how thoroughly we tested," not
# blast radius; lockfiles are mechanical dependency churn. Pure test-only PRs
# (#1268 class) remain auto-B. Docs still count.
#
# File cap fringe: one product file over max_changed_files still passes the
# file axis (9 when max is 8). Beyond fringe → maintainer lane on file count.
#
# Config: ~/.hapi/pr-merge-policy.json (see pr-merge-policy.example.json)
# Sourced by hapi-meta-daily.sh. Unit tests: pr-merge-policy.test.sh

pmp_default_policy_json() {
    cat <<'EOF'
{
  "schema": 1,
  "default_lane": "maintainer",
  "self_merge": {
    "github_labels": ["low-impact", "dogfooded"],
    "allow_pr_numbers": [],
    "auto": {
      "max_changed_files": 8,
      "max_delta_lines": 120
    }
  }
}
EOF
}

# pmp_load_policy [path] → JSON on stdout
pmp_load_policy() {
    local path="${1:-${HAPI_PR_MERGE_POLICY:-$HOME/.hapi/pr-merge-policy.json}}"
    if [[ -f "$path" ]]; then
        jq -c '.' "$path" 2>/dev/null || pmp_default_policy_json | jq -c .
    else
        pmp_default_policy_json | jq -c .
    fi
}

# Return 0 if PATH is a lockfile (excluded from auto-B file cap).
pmp_is_lockfile_path() {
    local p="${1:-}"
    case "$p" in
        bun.lock|package-lock.json|yarn.lock|pnpm-lock.yaml) return 0 ;;
        *) return 1 ;;
    esac
}

# Return 0 if PATH is a unit/spec test (excluded from auto-B size caps).
pmp_is_test_path() {
    local p="${1:-}"
    case "$p" in
        *.test.ts|*.test.tsx|*.test.js|*.test.jsx|*.test.mjs|*.test.cjs) return 0 ;;
        *.spec.ts|*.spec.tsx|*.spec.js|*.spec.jsx|*.spec.mjs|*.spec.cjs) return 0 ;;
        */__tests__/*|*/__mocks__/*) return 0 ;;
        *) return 1 ;;
    esac
}

# Filter newline-separated paths to non-test paths (stdout).
pmp_product_files() {
    local files="$1" line
    while IFS= read -r line; do
        [[ -z "$line" ]] && continue
        if pmp_is_test_path "$line"; then
            continue
        fi
        if pmp_is_lockfile_path "$line"; then
            continue
        fi
        printf '%s\n' "$line"
    # `printf '%s'` (no \n) leaves the LAST path unterminated, so `read` returns
    # non-zero and the loop body never runs for it — the final path was silently
    # dropped. Always exactly one, always the last, so every internal consumer
    # looked right and only a boundary case changed an outcome.
    #
    # It shifts the effective file cap by one, and the first WRONG LANE is at
    # cap+2, not cap+1: 9 product files counted as 8 would have passed anyway via
    # the max+1 fringe below, but 10 counted as 9 reads as within-fringe and
    # returns self_merge where the truth is too_many_files:10>8 → maintainer.
    #
    # The existing 10-file boundary test did not catch it because its fixture ends
    # with `a.test.ts` — the dropped last path was a test path, which
    # pmp_is_test_path filters regardless. A fixture whose last element is a
    # PRODUCT path is the one that discriminates.
    done < <(printf '%s\n' "$files")
}

# pmp_classify POLICY_JSON PR_NUMBER FILES_NL ADDITIONS DELETIONS LABELS_CSV
#   [PRODUCT_ADDITIONS PRODUCT_DELETIONS]
#
# ADDITIONS/DELETIONS are PR totals (may include tests). When PRODUCT_* are
# passed (non-empty), those are used for the delta cap instead — callers that
# have per-file stats should sum non-test files only.
#
# Prints: lane<TAB>reason
#   lane: maintainer | self_merge
#   reason: short machine token
pmp_classify() {
    local policy="$1" pr="$2" files="$3" additions="${4:-0}" deletions="${5:-0}" labels="${6:-}"
    local product_additions="${7:-}" product_deletions="${8:-}"
    local default_lane
    default_lane="$(printf '%s' "$policy" | jq -r '.default_lane // "maintainer"')"

    # Human promote: label or allowlist (covers oversized / judgment-call PRs)
    local lab allow labels_lc
    labels_lc="$(printf '%s' "$labels" | tr '[:upper:]' '[:lower:]')"
    while IFS= read -r lab; do
        [[ -z "$lab" ]] && continue
        local lab_lc
        lab_lc="$(printf '%s' "$lab" | tr '[:upper:]' '[:lower:]')"
        if printf '%s' ",${labels_lc}," | grep -Fq ",${lab_lc},"; then
            echo -e "self_merge\tpromoted_label:${lab}"
            return 0
        fi
    done < <(printf '%s' "$policy" | jq -r '.self_merge.github_labels[]?')

    while IFS= read -r allow; do
        [[ -z "$allow" || "$allow" == "null" ]] && continue
        if [[ "$pr" == "$allow" ]]; then
            echo -e "self_merge\tpromoted_allowlist:${pr}"
            return 0
        fi
    done < <(printf '%s' "$policy" | jq -r '.self_merge.allow_pr_numbers[]?')

    # Auto-B: size caps on product surface only (tests excluded)
    local nfiles_all nfiles delta max_files max_delta product_files
    nfiles_all="$(printf '%s' "$files" | grep -c . || true)"
    [[ -z "$nfiles_all" ]] && nfiles_all=0
    product_files="$(pmp_product_files "$files")"
    nfiles="$(printf '%s' "$product_files" | grep -c . || true)"
    [[ -z "$nfiles" ]] && nfiles=0

    if [[ -n "$product_additions" && -n "$product_deletions" ]]; then
        delta=$((product_additions + product_deletions))
    else
        delta=$((additions + deletions))
    fi

    max_files="$(printf '%s' "$policy" | jq -r '.self_merge.auto.max_changed_files // 8')"
    max_delta="$(printf '%s' "$policy" | jq -r '.self_merge.auto.max_delta_lines // 120')"

    # Pure test-only PR (#1268 class): no product files, but files exist → auto-B
    if [[ "$nfiles" -eq 0 && "$nfiles_all" -gt 0 ]]; then
        echo -e "self_merge\tauto_tests_only"
        return 0
    fi

    # Fringe: max+1 product files still passes the file axis (operator 2026-08-12).
    local file_cap=$((max_files + 1))
    if [[ "$nfiles" -gt "$file_cap" ]]; then
        echo -e "${default_lane}\ttoo_many_files:${nfiles}>${max_files}"
        return 0
    fi
    if [[ "$delta" -gt "$max_delta" ]]; then
        echo -e "${default_lane}\ttoo_large_delta:${delta}>${max_delta}"
        return 0
    fi
    if [[ "$nfiles" -eq 0 ]]; then
        echo -e "${default_lane}\tno_files"
        return 0
    fi
    echo -e "self_merge\tauto_size"
    return 0
}

# pmp_action_for_lane LANE [REPO]
# → statusAction fragment for clean PRs. REPO defaults to $REPO or tiann/hapi.
# Fork chips (heavygee/hapi) must NOT say "wait on tiann" — there is no
# upstream PR; Meta/operator merges the fork stack.
pmp_action_for_lane() {
    local lane="$1" repo="${2:-${REPO:-tiann/hapi}}"
    local fork=0
    [[ "$repo" != "tiann/hapi" ]] && fork=1
    case "$lane" in
        self_merge)
            if [[ "$fork" -eq 1 ]]; then
                echo "full green - Meta/operator may merge (fork)"
            else
                # This function classifies SHAPE, not AUTHORITY, and must stop
                # saying otherwise. Under the operator ruling of 2026-12-17 there
                # are exactly two authorised paths and this file checks neither: a
                # Lane B grant (hapi-laneb-authorise — "no grant, no merge"), or
                # the `dogfooded` label plus an ELAPSED 48h countdown standing in
                # lieu of it. The self_merge lane is reached by size heuristics
                # (auto_tests_only / auto_size) that establish neither of those.
                # It used to emit "self-merge eligible (low-impact/dogfooded)" for
                # every reason, and a peer read that off a Meta daily chip as
                # authorisation for tiann/hapi#2971 — a PR 96 minutes old with no
                # `dogfooded` label and no grant. Green is the precondition, not
                # the authorisation (#1096: write access is not authority).
                # Eligibility has a legitimate emitter — the dogfood countdown
                # renderer, which checks the real window — so this one names the
                # shape plus the outstanding requirement rather than duplicating a
                # claim it cannot substantiate.
                echo "full green - low-impact shape; needs lane-B grant or dogfooded+48h"
            fi
            ;;
        *)
            if [[ "$fork" -eq 1 ]]; then
                echo "full green - wait on Meta/operator (fork)"
            else
                echo "full green - wait on tiann"
            fi
            ;;
    esac
}
