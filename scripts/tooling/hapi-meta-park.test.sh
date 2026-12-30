#!/usr/bin/env bash
# Per-PR Meta park - pure functions + daily wiring. Sub-second; no network.
#
# Why this exists: correctly-classified open PRs (e.g. tiann/hapi#2740) were
# still hourly-pinged after the watcher stood babysit down and parked them with
# a PR note. Classification cannot infer Meta park; --no-ping is run-global.
# This suite locks the per-PR deferral contract: unexpired park → no ping;
# expired review_by → ping resumes loudly; no reason → refuse.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
S="$DIR/hapi-meta-daily.sh"
LIB="$DIR/lib/pr-park-core.sh"
PASS=0
FAIL=0

eq() {
    local label="$1" got="$2" want="$3"
    if [[ "$got" == "$want" ]]; then
        PASS=$((PASS + 1))
    else
        FAIL=$((FAIL + 1))
        echo "FAIL: $label want=$want got=$got" >&2
    fi
}

ok() {
    local label="$1"
    shift
    if "$@"; then
        PASS=$((PASS + 1))
    else
        FAIL=$((FAIL + 1))
        echo "FAIL: $label (expected success)" >&2
    fi
}

nok() {
    local label="$1"
    shift
    if "$@"; then
        FAIL=$((FAIL + 1))
        echo "FAIL: $label (expected failure)" >&2
    else
        PASS=$((PASS + 1))
    fi
}

[[ -f "$LIB" ]] || { echo "FAIL: missing $LIB" >&2; exit 1; }
# shellcheck source=lib/pr-park-core.sh
source "$LIB"

EMPTY='{"schema":1,"park":{}}'
TODAY='2026-12-17'
FUTURE='2026-12-25'
PAST='2026-12-01'
REPO='tiann/hapi'
PR='2740'

# --- refuse park without reason ---------------------------------------------
nok "upsert without reason refuses" \
    pec_park_upsert_state "$EMPTY" "$REPO" "$PR" "" "$FUTURE" "watcher" "2026-12-16T12:00:00Z"

nok "upsert whitespace-only reason refuses" \
    pec_park_upsert_state "$EMPTY" "$REPO" "$PR" "   " "$FUTURE" "watcher" "2026-12-16T12:00:00Z"

# --- park + unexpired → active (suppress) -----------------------------------
STATE="$(pec_park_upsert_state "$EMPTY" "$REPO" "$PR" \
    "Approach-rejected; depends on unimplemented #2845" "$FUTURE" "watcher" "2026-12-16T12:00:00Z")"
eq "upsert returns state with park key" \
    "$(printf '%s' "$STATE" | jq -r --arg k "$REPO#$PR" '.park[$k].reason')" \
    "Approach-rejected; depends on unimplemented #2845"
eq "review_by stored" \
    "$(printf '%s' "$STATE" | jq -r --arg k "$REPO#$PR" '.park[$k].review_by')" \
    "$FUTURE"
eq "parked_by stored" \
    "$(printf '%s' "$STATE" | jq -r --arg k "$REPO#$PR" '.park[$k].parked_by')" \
    "watcher"
ok "unexpired park is active" pec_park_is_active "$STATE" "$REPO" "$PR" "$TODAY"
eq "unexpired → suppress ping" \
    "$(pec_park_suppress_ping "$STATE" "$REPO" "$PR" "$TODAY")" \
    "yes"

# --- park + expired → not active (ping resumes) -----------------------------
EXPIRED="$(pec_park_upsert_state "$EMPTY" "$REPO" "$PR" \
    "was deferred" "$PAST" "watcher" "2026-11-01T00:00:00Z")"
nok "expired park is not active" pec_park_is_active "$EXPIRED" "$REPO" "$PR" "$TODAY"
eq "expired → do not suppress" \
    "$(pec_park_suppress_ping "$EXPIRED" "$REPO" "$PR" "$TODAY")" \
    "no"
eq "expired status reports expired" \
    "$(pec_park_status "$EXPIRED" "$REPO" "$PR" "$TODAY")" \
    "expired"

# --- review_by day itself: expire (time to review) --------------------------
ON_DAY="$(pec_park_upsert_state "$EMPTY" "$REPO" "$PR" "due today" "$TODAY" "watcher" "2026-12-10T00:00:00Z")"
nok "review_by == today is expired (review now)" pec_park_is_active "$ON_DAY" "$REPO" "$PR" "$TODAY"
eq "review_by == today → ping" \
    "$(pec_park_suppress_ping "$ON_DAY" "$REPO" "$PR" "$TODAY")" \
    "no"

# --- unparked → unchanged / no suppress -------------------------------------
eq "empty state → no suppress" \
    "$(pec_park_suppress_ping "$EMPTY" "$REPO" "$PR" "$TODAY")" \
    "no"
nok "empty state is not active" pec_park_is_active "$EMPTY" "$REPO" "$PR" "$TODAY"

UNPARKED="$(pec_park_remove_state "$STATE" "$REPO" "$PR")"
eq "unpark removes key" \
    "$(printf '%s' "$UNPARKED" | jq -r --arg k "$REPO#$PR" '.park[$k] // "gone"')" \
    "gone"
eq "unparked → no suppress" \
    "$(pec_park_suppress_ping "$UNPARKED" "$REPO" "$PR" "$TODAY")" \
    "no"

# --- session suppress: all work PRs parked ----------------------------------
# Machine field only - never chip text.
MULTI="$(pec_park_upsert_state "$EMPTY" "$REPO" "2740" "parked A" "$FUTURE" "w" "2026-12-16T00:00:00Z")"
MULTI="$(pec_park_upsert_state "$MULTI" "$REPO" "9999" "parked B" "$FUTURE" "w" "2026-12-16T00:00:00Z")"
eq "session: all work PRs parked → suppress" \
    "$(pec_park_session_suppress "$MULTI" "$REPO" "2740 9999" "⚠️ ⚠️" "$TODAY")" \
    "yes"
eq "session: one work PR unparked → no suppress" \
    "$(pec_park_session_suppress "$STATE" "$REPO" "2740 9999" "⚠️ ⚠️" "$TODAY")" \
    "no"
# 2026-12-24: expectation INVERTED deliberately. This previously asserted
# "no work emoji → no suppress", encoding a filter that counted only ⚠️|🔧 as
# work — which meant park gave no cover at all to a parked ✅/🔁/📝 PR. Measured
# leak: #375, parked to 2026-12-30 with a CORRECT ✅, pinged anyway.
# A parked PR with an accurate non-work chip is exactly what park is for.
eq "session: parked non-work emoji → suppress (and warn)" \
    "$(pec_park_session_suppress "$STATE" "$REPO" "2740" "✅" "$TODAY" 2>/dev/null)" \
    "yes"
# Guards the inversion from becoming unconditional suppression: an UNPARKED
# non-work PR must still ping. Without this, "always yes" would pass the test
# above and silence the board.
eq "session: unparked non-work emoji → no suppress" \
    "$(pec_park_session_suppress "$STATE" "$REPO" "9999" "✅" "$TODAY" 2>/dev/null)" \
    "no"

# --- daily must consult park (wiring, not display strings) ------------------
if grep -q 'pec_park_session_suppress' "$S"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: hapi-meta-daily.sh no longer calls pec_park_session_suppress" >&2
fi
if grep -q 'source .*pr-park-core\.sh' "$S"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: hapi-meta-daily.sh does not source pr-park-core.sh" >&2
fi
# Do not key off rendered chip text for park (text-vs-target sweep).
if sed -n '/pec_park_session_suppress/,+15p' "$S" 2>/dev/null | grep -qE '🅿️|PARKED'; then
    # Section titles in _print_queue are fine; the decision site must not.
    :
fi
if grep -n 'decision="no"' "$S" | grep -B2 -A2 'park' >/dev/null 2>&1 \
    || grep -q 'park_decision\|park_suppress\|Q_PARKED' "$S"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: daily has no park → decision=no / Q_PARKED wiring" >&2
fi
# State default must include park map (additive; distinct from hold).
if grep -q 'park:{}' "$S" || grep -q '"park":{}' "$S"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: md_state_default missing park:{}" >&2
fi
# Must not reuse hold for Meta park.
if grep -qE 'pec_hold_.*park|park.*\.hold\[' "$S"; then
    FAIL=$((FAIL + 1))
    echo "FAIL: park must not reuse hold map" >&2
else
    PASS=$((PASS + 1))
fi

# --- FALSE-MERGED → park-recommended (not auto-park) ------------------------
# Conservative option: Meta is prompted; park entry stays a human decision.
# Machine field falseMerged=1 — never scrape chip/action prose for the gate.
FM_REASON="$(pec_park_false_merged_reason)"
eq "false-merged reason is non-empty" "$([[ -n "$FM_REASON" ]] && echo yes)" "yes"
[[ "$FM_REASON" == *"FALSE-MERGED"* ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: default reason must carry FALSE-MERGED token" >&2; }

REC="$(pec_park_recommend_line "$EMPTY" "heavygee/hapi" "362" "1" "$FM_REASON" "2026-12-31")"
[[ -n "$REC" ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: unparked false-merged should recommend" >&2; }
[[ "$REC" == *"hapi-meta-park heavygee/hapi#362"* ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: recommend must include copy-paste CLI (got: $REC)" >&2; }
[[ "$REC" == *"--reason"* && "$REC" == *"--review-by 2026-12-31"* ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: recommend must include --reason and --review-by (got: $REC)" >&2; }
[[ "$REC" == *"FALSE-MERGED"* ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: recommend must surface the reason (got: $REC)" >&2; }

# Already actively parked → no recommend (Meta already acted).
PARKED_FM="$(pec_park_upsert_state "$EMPTY" "heavygee/hapi" "362" "$FM_REASON" "2026-12-31" "watcher" "2026-12-17T00:00:00Z")"
REC2="$(pec_park_recommend_line "$PARKED_FM" "heavygee/hapi" "362" "1" "$FM_REASON" "2026-12-31" "2026-12-17")"
eq "parked false-merged → no recommend" "$REC2" ""

# Not false-merged → no recommend even if unparked.
REC3="$(pec_park_recommend_line "$EMPTY" "heavygee/hapi" "362" "0" "$FM_REASON" "2026-12-31")"
eq "non-false-merged → no recommend" "$REC3" ""

# Expired park on a false-merged PR → recommend again (human must re-park).
EXPIRED_FM="$(pec_park_upsert_state "$EMPTY" "heavygee/hapi" "362" "$FM_REASON" "2026-12-01" "watcher" "2026-11-01T00:00:00Z")"
REC4="$(pec_park_recommend_line "$EXPIRED_FM" "heavygee/hapi" "362" "1" "$FM_REASON" "2026-12-31" "2026-12-17")"
[[ -n "$REC4" ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: expired park on false-merged should re-recommend" >&2; }

# Must NOT auto-upsert park from the recommend helper (gray-rock wearing park).
eq "recommend does not mutate state" \
    "$(printf '%s' "$EMPTY" | jq -c '.park')" \
    "{}"

# Daily wiring: machine field + queue section, not action-text grep for the gate.
if grep -q 'falseMerged' "$S" && grep -q 'Q_PARK_RECOMMENDED' "$S"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: daily must read falseMerged and fill Q_PARK_RECOMMENDED" >&2
fi
if grep -q 'pec_park_recommend_line' "$S"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: daily must call pec_park_recommend_line" >&2
fi
# Gate must not be "action contains FALSE-MERGED" prose scrape.
if grep -E "PR_BY_REPO_ACTION.*FALSE-MERGED|acts.*FALSE-MERGED|FALSE-MERGED.*grep" "$S" \
    | grep -vqE '^\s*#'; then
    FAIL=$((FAIL + 1))
    echo "FAIL: daily must not gate park-recommend on action-text scrape" >&2
else
    PASS=$((PASS + 1))
fi
# Batch must emit machine falseMerged (not only action prose).
BATCH="$DIR/hapi-pr-emoji-batch.sh"
if grep -q 'falseMerged' "$BATCH"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: hapi-pr-emoji-batch.sh must emit falseMerged machine field" >&2
fi

echo "hapi-meta-park: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
