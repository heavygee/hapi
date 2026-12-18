#!/usr/bin/env bash
# Queue routing for ✅ chips — fast, so it actually runs.
#
# Why this file exists separately from hapi-meta-daily.test.sh: that suite is
# ~26 minutes with 13 pre-existing failures and is skipped in CI, so routing
# added to it would not be exercised by anyone. The `ready` branch added on
# 2026-12-11 had never executed, and would have first run at the moment
# #2741's 48h window elapsed (2026-12-13T19:00:21Z) — i.e. precisely when a
# real merge decision depended on it, with the wrong queue looking exactly like
# a chip that still says "countdown". The Meta PR watcher caught that the
# disclosed test gap had a deadline attached. These cases close it.
set -euo pipefail
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/hapi-meta-daily.sh"
PASS=0; FAIL=0

# Extract the pure router and exercise it directly — the daily's body runs a
# whole GitHub pass, which is what made this logic untestable in practice.
H="$(mktemp)"
trap 'rm -f "$H"' EXIT
{ sed -n '/^meta_ok_queue_for()/,/^}/p' "$S"
  echo 'meta_ok_queue_for "$1" "$2"'
} > "$H"
[[ -s "$H" ]] || { echo "FAIL: could not extract meta_ok_queue_for from the daily" >&2; exit 1; }

q() { bash "$H" "$1" "$2" 2>/dev/null; }
eq() {
    local label="$1" got="$2" want="$3"
    if [[ "$got" == "$want" ]]; then PASS=$((PASS+1))
    else FAIL=$((FAIL+1)); echo "FAIL: $label want=$want got=$got" >&2; fi
}

READY_ACTION='full green - self-merge eligible (dogfooded window elapsed — this IS lane-B auth, no grant needed)'
WAIT_ACTION='full green - dogfooded countdown (12h 4m left; gate blocks until the window elapses)'

# --- the branch that had never run -----------------------------------------
eq "ready → SELF-MERGE (#2741 window exit)" "$(q ready "$READY_ACTION")" "SELF_MERGE"

# --- the branch that runs every pass until then -----------------------------
eq "waiting → COUNTDOWN"                    "$(q waiting "$WAIT_ACTION")" "DOGFOOD"
eq "unknown stamp → COUNTDOWN"              "$(q unknown 'full green - dogfooded countdown (stamp unknown — check label events / PR comment)')" "DOGFOOD"

# --- the field must beat the text, in both directions -----------------------
# A chip rendered before the window elapsed can still be cached when the state
# has already flipped. If text won, #2741 would sit in COUNTDOWN while
# mergeable — the exact silent misplacement the field exists to prevent.
eq "ready beats a stale countdown phrase"   "$(q ready "$WAIT_ACTION")" "SELF_MERGE"
eq "waiting beats a self-merge phrase"      "$(q waiting "$READY_ACTION")" "DOGFOOD"

# --- fallback: records written before the field existed ---------------------
eq "no field + countdown phrase"            "$(q '' "$WAIT_ACTION")" "DOGFOOD"
eq "no field + self-merge phrase"           "$(q '' "$READY_ACTION")" "SELF_MERGE"
eq "no field + Meta/operator may merge"     "$(q '' 'full green - Meta/operator may merge (fork promote)')" "SELF_MERGE"
eq "no field + wait on Meta/operator"       "$(q '' 'full green - wait on Meta/operator')" "WAIT_FORK"
eq "no field + wait on tiann"               "$(q '' 'full green - wait on tiann')" "WAIT_TIANN"
eq "no field, no phrase → WAIT TIANN"       "$(q '' 'full green')" "WAIT_TIANN"

# An unrecognised state must fall through to the phrase, not vanish into a
# queue nobody reads — same contract the pre-field code had.
eq "unexpected state falls back to phrase"  "$(q bogus "$WAIT_ACTION")" "DOGFOOD"

# --- the daily must actually consult it -------------------------------------
if grep -q 'meta_ok_queue_for "\$dogfood_state" "\$acts"' "$S"; then PASS=$((PASS+1))
else FAIL=$((FAIL+1)); echo "FAIL: main() no longer routes through meta_ok_queue_for" >&2; fi

# No pipe-into-grep in the router: under this file's `set -o pipefail`, grep -q
# can SIGPIPE the writer and turn a MATCH into status 141, routing a chip to the
# wrong queue intermittently. Behaviour, not style.
if sed -n '/^meta_ok_queue_for()/,/^}/p' "$S" | grep -q 'grep -q'; then
    FAIL=$((FAIL+1)); echo "FAIL: router pipes into grep -q — racy under pipefail, use a bash pattern" >&2
else
    PASS=$((PASS+1))
fi

echo "hapi-meta-daily-queue: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
