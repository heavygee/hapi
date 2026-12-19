#!/usr/bin/env bash
# Unit tests for pr-emoji-core (pure title + classify + ping-policy functions).
set -euo pipefail

LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=pr-emoji-core.sh
source "$LIB/pr-emoji-core.sh"

PASS=0
FAIL=0

eq() {
    local label="$1" got="$2" want="$3"
    if [[ "$got" == "$want" ]]; then
        PASS=$((PASS + 1))
        # echo "OK: $label"
    else
        FAIL=$((FAIL + 1))
        echo "FAIL: $label" >&2
        echo "   want: [$want]" >&2
        echo "   got:  [$got]" >&2
    fi
}

emoji_of() {
    # decode "<emoji>\t<action>" → emoji
    printf '%s' "${1%%$'\t'*}"
}
action_of() {
    printf '%s' "${1#*$'\t'}"
}

# ---- title: strip leading emojis (incl. stacked + VS16) ----
eq "strip single ✅" "$(pec_strip_leading_emojis "✅PR #941: foo")" "PR #941: foo"
eq "strip stacked ⚠️✅" "$(pec_strip_leading_emojis "⚠️✅PR #941: foo")" "PR #941: foo"
eq "strip ⚠️ with VS16 + space" "$(pec_strip_leading_emojis "⚠️ PR #941: foo")" "PR #941: foo"
eq "strip 🔧" "$(pec_strip_leading_emojis "🔧PR #7: bar")" "PR #7: bar"
eq "strip 🛑" "$(pec_strip_leading_emojis "🛑PR #1108: upgrade")" "PR #1108: upgrade"
eq "no emoji unchanged" "$(pec_strip_leading_emojis "PR #941: foo")" "PR #941: foo"

# ---- title: strip PR #N: once chip owns identity ----
eq "strip PR #941:" "$(pec_strip_pr_number_prefixes "PR #941: android watch")" "android watch"
eq "strip emoji then PR" "$(pec_strip_pr_number_prefixes "✅PR #941: android watch")" "android watch"
eq "strip multi PR #941/#923:" "$(pec_strip_pr_number_prefixes "PR #941/#923: stacked")" "stacked"
eq "strip pr#923:" "$(pec_strip_pr_number_prefixes "pr#923: thing")" "thing"
eq "keep Peer #1100:" "$(pec_strip_pr_number_prefixes "Peer #1100: incubating")" "Peer #1100: incubating"
eq "strip PR leave Peer suffix" "$(pec_strip_pr_number_prefixes "PR #1087: Peer #1085: banner")" "Peer #1085: banner"
eq "workstream-only unchanged" "$(pec_strip_pr_number_prefixes "opt-in awareness")" "opt-in awareness"

# ---- title: extract PR numbers ----
eq "extract PR #941" "$(pec_extract_pr_numbers "✅PR #941: foo" | tr '\n' ',')" "941,"
eq "extract pr#923" "$(pec_extract_pr_numbers "pr#923 thing" | tr '\n' ',')" "923,"
eq "extract multi 941/923" "$(pec_extract_pr_numbers "PR #941/#923: foo" | tr '\n' ',')" "941,923,"
eq "extract Peer #1100" "$(pec_extract_pr_numbers "📝Peer #1100: incubating" | tr '\n' ',')" "1100,"
eq "extract PR: 941" "$(pec_extract_pr_numbers "PR: 941 stuff" | tr '\n' ',')" "941,"
# HARD: bare #NNN must NEVER route Meta (Sparling "Module 02 … #395" incident 2026-08-06)
eq "bare #395 Module title → empty" "$(pec_extract_pr_numbers "Module 02: support case schema #395" | tr '\n' ',')" ""
eq "bare #1085 alone → empty" "$(pec_extract_pr_numbers "Dogfood: #1085 hang" | tr '\n' ',')" ""

# Linked-PR extractor (chip backfill): Peer / bare # must not become PR chips
eq "linked ignores Peer #1100" "$(pec_extract_linked_pr_numbers "📝Peer #1100: incubating" | tr '\n' ',')" ""
eq "linked ignores bare #1085 in Peer title" "$(pec_extract_linked_pr_numbers "Peer #1085: Dogfood: #1085 hang" | tr '\n' ',')" ""
eq "linked keeps PR #1087 when Peer also present" "$(pec_extract_linked_pr_numbers "PR #1087: Peer #1085: banner" | tr '\n' ',')" "1087,"
eq "linked extract PR #941" "$(pec_extract_linked_pr_numbers "✅PR #941: foo" | tr '\n' ',')" "941,"
# No-match must exit 0 — pipefail in hapi-meta-daily aborts on grep/[[ status 1.
eq "extract no-match exit 0" "$(set -euo pipefail; pec_extract_pr_numbers "session external_refs + PR chip"; echo OK)" "OK"
eq "linked no-match exit 0" "$(set -euo pipefail; pec_extract_linked_pr_numbers "opt-in awareness"; echo OK)" "OK"
# Scope protection: 1-2 digit internal workstream refs must NOT match (they would
# cross-wire overseer sessions to unrelated upstream PRs). See fn header.
eq "ignore two-digit #22 (overseer W1.6)" "$(pec_extract_pr_numbers "Peer: W1.6 provenance (#22)" | tr '\n' ',')" ""
eq "ignore two-digit PR #12" "$(pec_extract_pr_numbers "PR #12: small" | tr '\n' ',')" ""

# ---- estate path gate ----
eq "path hapi mirror" "$(pec_path_is_hapi_estate "/home/x/coding/hapi" && echo yes)" "yes"
eq "path hapi worktree" "$(pec_path_is_hapi_estate "/home/x/coding/hapi/worktrees/foo" && echo yes)" "yes"
eq "path sparling refuse" "$(pec_path_is_hapi_estate "/home/x/coding/sparling" && echo yes || echo no)" "no"
eq "path empty refuse" "$(pec_path_is_hapi_estate "" && echo yes || echo no)" "no"

# ---- title: build canonical titles ----
eq "build open PR" "$(pec_build_title "✅" 941 "✅PR #941: android watch" 0)" "✅PR #941: android watch"
eq "build pre-PR peer" "$(pec_build_title "📝" 1100 "📝Peer #1100: incubating" 1)" "📝Peer #1100: incubating"
eq "build renamed base" "$(pec_build_title "⚠️" 847 "🔁PR #847: codex usage" 0)" "⚠️PR #847: codex usage"

# ---- title: worst-emoji precedence ----
eq "worst ⚠️ vs ✅" "$(pec_worst_emoji "⚠️" "✅")" "⚠️"
eq "worst 🔁 vs 🔧" "$(pec_worst_emoji "🔁" "🔧")" "🔁"
eq "worst ? vs ⚠️" "$(pec_worst_emoji "?" "⚠️")" "?"
eq "worst ✅ vs 📝" "$(pec_worst_emoji "✅" "📝")" "✅"
eq "worst 🛑 vs ⚠️" "$(pec_worst_emoji "🛑" "⚠️")" "🛑"
eq "worst ⚠️ vs 🛑" "$(pec_worst_emoji "⚠️" "🛑")" "🛑"
eq "worst ⚠️ vs 🔧" "$(pec_worst_emoji "⚠️" "🔧")" "⚠️"
eq "worst 🛑 vs ?" "$(pec_worst_emoji "🛑" "?")" "🛑"

eq "leading emoji ⚠️" "$(pec_leading_emoji "⚠️PR #1: x")" "⚠️"
eq "leading emoji 🛑" "$(pec_leading_emoji "🛑PR #1: x")" "🛑"
eq "leading emoji none" "$(pec_leading_emoji "PR #1: x")" ""

# ---- decide_emoji: fixtures ----
# args: EXISTS MERGED CLOSED CHECKS_OK CHECKS_PENDING CHECKS_SEEN THREADS_N BOT_CLEAN BOT_MAJOR BOT_HAS_BODY MERGE_BAD DATA_UNAVAILABLE

r="$(pec_decide_emoji 1 0 0 1 0 1 0 1 0 0 0 0)"
eq "all green → ✅" "$(emoji_of "$r")" "✅"

r="$(pec_decide_emoji 1 0 0 0 1 1 0 1 0 0 0 0)"
eq "checks pending → 🔁" "$(emoji_of "$r")" "🔁"

# Sticky body-grep [Major] after threads resolved, while new pr-review/CI still
# pending, must not force ⚠️ (dogfood #1205 / session 20b195f3).
r="$(pec_decide_emoji 1 0 0 0 1 1 0 0 1 1 0 0)"
eq "pending CI + threads=0 + sticky bot_major → 🔁" "$(emoji_of "$r")" "🔁"
[[ "$(action_of "$r")" == *"CI running"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: pending+sticky-major action should mention CI running (got: $(action_of "$r"))" >&2; FAIL=$((FAIL + 1)); }

r="$(pec_decide_emoji 1 0 0 1 0 1 2 1 0 0 0 0)"
eq "2 threads → ⚠️" "$(emoji_of "$r")" "⚠️"
eq "2 threads action" "$(action_of "$r")" "resolve 2 open thread(s)"

r="$(pec_decide_emoji 1 0 0 0 0 1 0 0 1 1 0 0)"
eq "bot major → ⚠️" "$(emoji_of "$r")" "⚠️"

# FALSE-MERGED guard (heavygee/hapi#362, 2026-12-07). GitHub reports a PR merged
# when its head lands anywhere it can attribute — including driver/integration-wip,
# which is how every soup layer is absorbed. The cleanup brief would then order the
# peer to drop the soup layer, which for work not on its base is the ONLY carrier.
# Three cases, because the tri-state is the whole point:
#   "0" = caller CHECKED and the merge commit is not on the base -> refuse cleanup
#   "1" = caller checked and it IS on the base                   -> normal brief
#   ""  = caller did not check                                   -> unchanged
r="$(pec_decide_emoji 1 1 0 1 0 1 0 1 0 0 0 0 0 0 0 0 '' 0 0)"
eq "false-merged → ⚠️ not 🔧" "$(emoji_of "$r")" "⚠️"
[[ "$(action_of "$r")" == *"FALSE-MERGED"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: false-merged action should say FALSE-MERGED (got: $(action_of "$r"))" >&2; FAIL=$((FAIL + 1)); }
[[ "$(action_of "$r")" != *"exit reflection"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: false-merged must NOT advise cleanup/exit reflection" >&2; FAIL=$((FAIL + 1)); }

r="$(pec_decide_emoji 1 1 0 1 0 1 0 1 0 0 0 0 0 0 0 0 '' 0 1)"
eq "merged-on-base → 🔧" "$(emoji_of "$r")" "🔧"

r="$(pec_decide_emoji 1 1 0 1 0 1 0 1 0 0 0 0)"
eq "merged → 🔧 (ignores checks)" "$(emoji_of "$r")" "🔧"
[[ "$(action_of "$r")" == *"exit reflection"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: merged action should mention exit reflection (got: $(action_of "$r"))" >&2; FAIL=$((FAIL + 1)); }

r="$(pec_decide_emoji 0 0 0 1 0 0 0 1 0 0 0 0)"
eq "no PR exists → 📝" "$(emoji_of "$r")" "📝"

r="$(pec_decide_emoji 1 0 1 1 0 1 0 1 0 0 0 0)"
eq "closed unmerged → ⚠️ (not green)" "$(emoji_of "$r")" "⚠️"
eq "closed unmerged mentions superseded exit" "$(action_of "$r" | grep -c 'retarget chip to absorber')" "1"

r="$(pec_decide_emoji 1 0 1 0 0 0 0 0 0 0 0 0 0 1)"
eq "closed superseded hint → ⚠️" "$(emoji_of "$r")" "⚠️"
eq "closed superseded hint action" "$(action_of "$r" | grep -c 'closed superseded')" "1"

r="$(pec_decide_emoji 1 0 0 1 0 0 0 1 0 0 0 0)"
eq "no CI checks seen → NOT ✅" "$(emoji_of "$r")" "🔁"

# Fork PRs often have empty check rollups; open Codex threads must still ⚠️
# (🔁 never sticky-pings — #238 silent debt).
r="$(pec_decide_emoji 1 0 0 0 0 0 7 0 0 1 0 0)"
eq "no CI checks + open threads → ⚠️ not 🔁" "$(emoji_of "$r")" "⚠️"
[[ "$(action_of "$r")" == *"7 open thread"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: empty-CI+threads action should mention open threads (got: $(action_of "$r"))" >&2; FAIL=$((FAIL + 1)); }

r="$(pec_decide_emoji 1 0 0 0 0 0 0 1 0 0 0 0 0 0 1)"
eq "CRC + no rollup (503 path) → ✅ not ⚠️" "$(emoji_of "$r")" "✅"
[[ "$(action_of "$r")" == *"cold-review-clean"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: CRC+no rollup action should mention cold-review-clean (got: $(action_of "$r"))" >&2; FAIL=$((FAIL + 1)); }

r="$(pec_decide_emoji 1 0 0 0 0 0 0 0 0 0 0 0 0 0 1)"
eq "CRC + no rollup + bot not clean → 🔁 not push nag" "$(emoji_of "$r")" "🔁"
[[ "$(action_of "$r")" == *"push to trigger"* ]] && { echo "FAIL: CRC path should not nag push (got: $(action_of "$r"))" >&2; FAIL=$((FAIL + 1)); } || PASS=$((PASS + 1))

r="$(pec_decide_emoji 1 0 0 1 0 1 -1 1 0 0 0 0)"
eq "green but thread count unavailable → 🔁" "$(emoji_of "$r")" "🔁"

r="$(pec_decide_emoji 1 0 0 1 0 1 0 1 0 0 1 0)"
eq "merge dirty → ⚠️" "$(emoji_of "$r")" "⚠️"

r="$(pec_decide_emoji 0 0 0 0 0 0 0 0 0 0 0 1)"
eq "data unavailable → ? (not 📝)" "$(emoji_of "$r")" "?"

# Green path must NOT ignore bot_major when bot_clean is wrongly 1
# (Questions "- None." used to set bot_clean while Findings had [Major]).
r="$(pec_decide_emoji 1 0 0 1 0 1 0 1 1 1 0 0)"
eq "checks green + bot_clean + bot_major → ⚠️ not ✅" "$(emoji_of "$r")" "⚠️"
[[ "$(action_of "$r")" == *"[Major]"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: green+major action should mention [Major] (got: $(action_of "$r"))" >&2; FAIL=$((FAIL + 1)); }

# A [Major] with NO open threads is a different state from one with open threads,
# and the chip has to say which. On tiann/hapi#2983 all 94 threads were resolved
# with stated reasons, CI was 9/9 and merge CLEAN, yet the action read "address
# bot [Major] findings" — the same glyph and the same sentence a PR with live
# Majors gets, which is what an operator prices a promote from.
# Asserts the PROPERTY (the two states differ, and the no-threads one does not
# read as open work) rather than the literal wording, so a reword cannot quietly
# collapse them back together.
r="$(pec_decide_emoji 1 0 0 1 0 1 0 1 1 1 0 0)"
eq "major + 0 open threads → still ⚠️" "$(emoji_of "$r")" "⚠️"
_a_nothreads="$(action_of "$r")"
r="$(pec_decide_emoji 1 0 0 1 0 1 2 1 1 1 0 0)"
eq "major + 2 open threads → ⚠️" "$(emoji_of "$r")" "⚠️"
_a_threads="$(action_of "$r")"
[[ "$_a_nothreads" != "$_a_threads" ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: major action must differ between 0 open threads and 2 (both: $_a_nothreads)" >&2; FAIL=$((FAIL + 1)); }
[[ "$_a_nothreads" != *"address bot [Major] findings"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: with 0 open threads the action must not read as open work (got: $_a_nothreads)" >&2; FAIL=$((FAIL + 1)); }
[[ "$_a_threads" == *"address bot [Major] findings"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: with open threads the action should still say address (got: $_a_threads)" >&2; FAIL=$((FAIL + 1)); }
# It must NOT claim the findings were dispositioned: threads_n==0 also covers a
# [Major] that never had an inline thread, where nothing was answered at all.
[[ "$_a_nothreads" != *"dispositioned"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: action must not assert a disposition it cannot verify (got: $_a_nothreads)" >&2; FAIL=$((FAIL + 1)); }

# Open threads block green even when CI/bot look clean.
r="$(pec_decide_emoji 1 0 0 1 0 1 2 1 0 0 0 0)"
eq "checks green + 2 threads → ⚠️" "$(emoji_of "$r")" "⚠️"

# Formal CHANGES_REQUESTED blocks green (optional 13th arg).
r="$(pec_decide_emoji 1 0 0 1 0 1 0 1 0 0 0 0 1)"
eq "checks green + CHANGES_REQUESTED → ⚠️" "$(emoji_of "$r")" "⚠️"
[[ "$(action_of "$r")" == *"CHANGES_REQUESTED"* ]] && PASS=$((PASS + 1)) \
    || { echo "FAIL: CHANGES_REQUESTED action missing (got: $(action_of "$r"))" >&2; FAIL=$((FAIL + 1)); }

# CHANGES_REQUESTED is never sticky-suppressed while CI pending.
r="$(pec_decide_emoji 1 0 0 0 1 1 0 0 0 1 0 0 1)"
eq "pending CI + CHANGES_REQUESTED → ⚠️" "$(emoji_of "$r")" "⚠️"

# ---- chip thread counting: exclude outdated (#847 false ⚠️) ----
# Findings:None + CI green + 1 outdated unresolved bot Major → count 0 → ✅
eq "outdated unresolved alone → 0" \
    "$(pec_count_chip_unresolved_threads '[{"isResolved":false,"isOutdated":true}]')" "0"
eq "current unresolved still counts" \
    "$(pec_count_chip_unresolved_threads '[{"isResolved":false,"isOutdated":false},{"isResolved":false,"isOutdated":true}]')" "1"
eq "resolved current ignored" \
    "$(pec_count_chip_unresolved_threads '[{"isResolved":true,"isOutdated":false}]')" "0"
# #847 end-to-end: after filtering, threads_n=0 + botClean + CI green → ✅
r="$(pec_decide_emoji 1 0 0 1 0 1 0 1 0 0 0 0)"
eq "#847 fixture: Findings:None + CI green + outdated-only threads → ✅" "$(emoji_of "$r")" "✅"

# ---- ping policy ----
FP_A="$(pec_action_fingerprint "⚠️" "fix failing CI")"
FP_B="$(pec_action_fingerprint "⚠️" "resolve 1 open thread(s)")"
eq "fingerprint deterministic" "$FP_A" "$(pec_action_fingerprint "⚠️" "fix failing CI")"
[[ "$FP_A" != "$FP_B" ]] && PASS=$((PASS + 1)) || { echo "FAIL: fingerprints should differ" >&2; FAIL=$((FAIL + 1)); }

eq "transition ✅→⚠️ pings" "$(pec_should_ping "⚠️" "✅" "$FP_A" "x" 100 200 86400)" "yes"
eq "sticky ⚠️ same fp, no reminder → no" "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 200 300 86400)" "no"
eq "sticky ⚠️ window same-fp recent last_ping → no (backoff)" \
    "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 200 300 86400 1 || true)" "no"
eq "sticky ⚠️ window last_ping=0 → yes" "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 0 300 86400 1)" "yes"
eq "sticky ⚠️ window 2h elapsed streak 1 → yes" \
    "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 100 7400 86400 1 true 1)" "yes"
eq "sticky ⚠️ window streak 5 at 25h still no (weekly cap)" \
    "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 100 $((100 + 25 * 3600)) 86400 1 true 5 || true)" "no"
eq "sticky ⚠️ window streak 5 at 33h → yes" \
    "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 100 $((100 + 33 * 3600)) 86400 1 true 5)" "yes"
eq "sticky ⚠️ window fp change → yes immediately" \
    "$(pec_should_ping "⚠️" "⚠️" "$FP_B" "$FP_A" 200 300 86400 1)" "yes"
eq "sticky 🔧 window rouse → yes" "$(pec_should_ping "🔧" "🔧" "$FP_A" "$FP_A" 200 300 86400 1)" "yes"
eq "backoff secs streak 1 → 7200" "$(pec_warn_window_backoff_secs 1)" "7200"
eq "backoff secs streak 2 → 14400" "$(pec_warn_window_backoff_secs 2)" "14400"
eq "backoff secs streak 5 → 32h (not 24h)" "$(pec_warn_window_backoff_secs 5)" "115200"
eq "backoff secs streak 8 caps at weekly" "$(pec_warn_window_backoff_secs 8)" "604800"
eq "backoff secs explicit 24h cap still works" "$(pec_warn_window_backoff_secs 5 86400)" "86400"
eq "unchanged ✅ window rouse still no" "$(pec_should_ping "✅" "✅" "z" "z" 200 300 86400 1)" "no"
eq "sticky ⚠️ changed fp → yes" "$(pec_should_ping "⚠️" "⚠️" "$FP_B" "$FP_A" 200 300 86400)" "yes"
eq "sticky ⚠️ reminder elapsed → yes" "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 100 100000 86400)" "yes"
eq "sticky 🔧 same fp, no reminder → no" "$(pec_should_ping "🔧" "🔧" "$FP_A" "$FP_A" 200 300 86400)" "no"
eq "unchanged ✅ → no" "$(pec_should_ping "✅" "✅" "z" "z" 200 300 86400)" "no"
eq "unchanged 🔁 → no" "$(pec_should_ping "🔁" "🔁" "z" "z" 200 300 86400)" "no"
eq "unchanged 📝 → no" "$(pec_should_ping "📝" "📝" "z" "z" 200 300 86400)" "no"
eq "unknown ? → no" "$(pec_should_ping "?" "✅" "z" "z" 200 300 86400)" "no"
eq "hold 🛑 transition never pings peer" "$(pec_should_ping "🛑" "✅" "z" "x" 100 200 86400 || true)" "no"
eq "hold 🛑 window rouse never pings peer" "$(pec_should_ping "🛑" "🛑" "z" "z" 200 300 86400 1 || true)" "no"
eq "first sight (no prev) ⚠️ → yes" "$(pec_should_ping "⚠️" "" "$FP_A" "" 0 300 86400)" "yes"
eq "first sight (no prev) ✅ → yes" "$(pec_should_ping "✅" "" "z" "" 0 300 86400)" "yes"

# ---- rename policy ----
eq "rename when title differs" "$(pec_should_rename "✅PR #1: x" "PR #1: x" "✅")" "yes"
eq "no rename when identical" "$(pec_should_rename "✅PR #1: x" "✅PR #1: x" "✅")" "no"
eq "never rename to ?" "$(pec_should_rename "?PR #1: x" "PR #1: x" "?")" "no"

# ---- emit policy / keys / body builder (slice B) ----
eq "emit reason: first ✅ is transition" \
    "$(pec_emit_reason "✅" "" "z" "" 0 300 86400)" "transition"
eq "emit reason: steady ✅ is none" \
    "$(pec_emit_reason "✅" "✅" "z" "z" 200 300 86400)" "none"
eq "emit reason: sticky ⚠️ reminder" \
    "$(pec_emit_reason "⚠️" "⚠️" "$FP_A" "$FP_A" 100 100000 86400)" "reminder"
eq "emit reason: sticky ⚠️ window last_ping=0" \
    "$(pec_emit_reason "⚠️" "⚠️" "$FP_A" "$FP_A" 0 300 86400 1)" "window"
eq "emit reason: sticky ⚠️ window backoff skip" \
    "$(pec_emit_reason "⚠️" "⚠️" "$FP_A" "$FP_A" 200 300 86400 1 || true)" "none"
eq "emit reason: sticky ⚠️ fp change" \
    "$(pec_emit_reason "⚠️" "⚠️" "$FP_B" "$FP_A" 200 300 86400)" "fingerprint"

eq "eventType ⚠️ → blocked" "$(pec_event_type_for_emoji "⚠️")" "blocked"
eq "eventType ✅ → progress" "$(pec_event_type_for_emoji "✅")" "progress"
eq "eventType 🔧 → completed" "$(pec_event_type_for_emoji "🔧")" "completed"
eq "eventType 🛑 → needs_decision" "$(pec_event_type_for_emoji "🛑")" "needs_decision"
eq "eventType orphan-warn → needs_decision" "$(pec_event_type_for_emoji "⚠️" orphan)" "needs_decision"
eq "emit reason: first 🛑 is transition" \
    "$(pec_emit_reason "🛑" "✅" "z" "x" 100 200 86400)" "transition"
eq "emit reason: steady 🛑 is none (no hourly nag)" \
    "$(pec_emit_reason "🛑" "🛑" "z" "z" 200 300 86400 1 || true)" "none"

eq "idempotency base key" \
    "$(pec_contrib_idempotency_key "tiann/hapi" 999 "$FP_A")" \
    "contrib:tiann/hapi#999:$FP_A"
eq "idempotency reminder suffix" \
    "$(pec_contrib_idempotency_key "tiann/hapi" 999 "$FP_A" reminder 2026-07-25)" \
    "contrib:tiann/hapi#999:$FP_A:reminder:2026-07-25"
eq "dedupe includes fingerprint" \
    "$(pec_contrib_dedupe_key "tiann/hapi" 999 blocked "$FP_A")" \
    "contrib:tiann/hapi#999:blocked:$FP_A"
eq "dedupe fingerprint change differs" \
    "$(pec_contrib_dedupe_key "tiann/hapi" 999 blocked "$FP_B")" \
    "contrib:tiann/hapi#999:blocked:$FP_B"
[[ "$(pec_contrib_dedupe_key "tiann/hapi" 999 blocked "$FP_A")" != \
   "$(pec_contrib_dedupe_key "tiann/hapi" 999 blocked "$FP_B")" ]] \
    && PASS=$((PASS + 1)) \
    || { echo "FAIL: dedupe keys must differ across fingerprints" >&2; FAIL=$((FAIL + 1)); }
eq "dedupe reminder suffix keeps fingerprint" \
    "$(pec_contrib_dedupe_key "tiann/hapi" 999 blocked "$FP_A" reminder 2026-07-25)" \
    "contrib:tiann/hapi#999:blocked:$FP_A:reminder:2026-07-25"
eq "dedupe same eventType progress differs by fp" \
    "$(pec_contrib_dedupe_key "tiann/hapi" 999 progress "$FP_A")" \
    "contrib:tiann/hapi#999:progress:$FP_A"

# --- session-scoped keys (two sessions tracking one PR must not collide) ----
eq "idempotency session component appended" \
    "$(pec_contrib_idempotency_key "tiann/hapi" 947 "$FP_A" "" "" "3c141438")" \
    "contrib:tiann/hapi#947:$FP_A:sess:3c141438"
eq "dedupe session component appended" \
    "$(pec_contrib_dedupe_key "tiann/hapi" 947 progress "$FP_A" "" "" "3c141438")" \
    "contrib:tiann/hapi#947:progress:$FP_A:sess:3c141438"
[[ "$(pec_contrib_idempotency_key "tiann/hapi" 947 "$FP_A" "" "" "3c141438")" != \
   "$(pec_contrib_idempotency_key "tiann/hapi" 947 "$FP_A" "" "" "136df8b7")" ]] \
    && PASS=$((PASS + 1)) \
    || { echo "FAIL: idempotency keys must differ across sessions" >&2; FAIL=$((FAIL + 1)); }
[[ "$(pec_contrib_dedupe_key "tiann/hapi" 947 progress "$FP_A" "" "" "3c141438")" != \
   "$(pec_contrib_dedupe_key "tiann/hapi" 947 progress "$FP_A" "" "" "136df8b7")" ]] \
    && PASS=$((PASS + 1)) \
    || { echo "FAIL: dedupe keys must differ across sessions" >&2; FAIL=$((FAIL + 1)); }
eq "idempotency same session replay stable" \
    "$(pec_contrib_idempotency_key "tiann/hapi" 947 "$FP_A" "" "" "3c141438")" \
    "$(pec_contrib_idempotency_key "tiann/hapi" 947 "$FP_A" "" "" "3c141438")"
eq "orphan (no session) stays PR-scoped" \
    "$(pec_contrib_idempotency_key "tiann/hapi" 947 "$FP_A")" \
    "contrib:tiann/hapi#947:$FP_A"
eq "session + reminder both suffixed" \
    "$(pec_contrib_idempotency_key "tiann/hapi" 947 "$FP_A" reminder 2026-07-25 "3c141438")" \
    "contrib:tiann/hapi#947:$FP_A:sess:3c141438:reminder:2026-07-25"

body="$(pec_build_channel_event_body \
    --repo tiann/hapi --number 999 --emoji "✅" --action "full green - wait on tiann" \
    --fingerprint "$FP_A" --session-id "aaaaaaaa-1111" --reason transition \
    --date 2026-07-25)"
eq "body sourceKind channel" "$(jq -r '.sourceKind' <<<"$body")" "channel"
eq "body attentionCandidate 1 on ✅ transition" "$(jq -r '.attentionCandidate' <<<"$body")" "1"
eq "body relatedSessionId set" "$(jq -r '.relatedSessionId' <<<"$body")" "aaaaaaaa-1111"
eq "body artifact repo namespaced" "$(jq -r '.artifactRefs[0].repo' <<<"$body")" "tiann/hapi"
eq "body artifact number" "$(jq -r '.artifactRefs[0].number' <<<"$body")" "999"
eq "body never bare-number-only identity" "$(jq -r '.artifactRefs[0].number' <<<"$body")" "999"
eq "body dedupeKey embeds fingerprint + session" \
    "$(jq -r '.dedupeKey' <<<"$body")" \
    "contrib:tiann/hapi#999:progress:$FP_A:sess:aaaaaaaa-1111"
eq "body idempotencyKey embeds session" \
    "$(jq -r '.idempotencyKey' <<<"$body")" \
    "contrib:tiann/hapi#999:$FP_A:sess:aaaaaaaa-1111"

# Two sessions tracking the same PR + fingerprint → distinct body keys.
body_s1="$(pec_build_channel_event_body \
    --repo tiann/hapi --number 947 --emoji "✅" --action "green" \
    --fingerprint "$FP_A" --session-id "3c141438" --reason transition --date 2026-07-25)"
body_s2="$(pec_build_channel_event_body \
    --repo tiann/hapi --number 947 --emoji "✅" --action "green" \
    --fingerprint "$FP_A" --session-id "136df8b7" --reason transition --date 2026-07-25)"
[[ "$(jq -r '.idempotencyKey' <<<"$body_s1")" != "$(jq -r '.idempotencyKey' <<<"$body_s2")" ]] \
    && PASS=$((PASS + 1)) \
    || { echo "FAIL: body idempotencyKeys must differ across sessions (same PR)" >&2; FAIL=$((FAIL + 1)); }
[[ "$(jq -r '.dedupeKey' <<<"$body_s1")" != "$(jq -r '.dedupeKey' <<<"$body_s2")" ]] \
    && PASS=$((PASS + 1)) \
    || { echo "FAIL: body dedupeKeys must differ across sessions (same PR)" >&2; FAIL=$((FAIL + 1)); }

# Orphan body (no session) keeps PR-scoped keys (no :sess:).
body_orphan="$(pec_build_channel_event_body \
    --repo tiann/hapi --number 947 --emoji "⚠️" --action "fix CI" \
    --fingerprint "$FP_A" --session-id "" --reason transition --date 2026-07-25)"
eq "orphan body idempotencyKey PR-scoped" \
    "$(jq -r '.idempotencyKey' <<<"$body_orphan")" \
    "contrib:tiann/hapi#947:$FP_A"

body_b="$(pec_build_channel_event_body \
    --repo tiann/hapi --number 999 --emoji "✅" --action "still green" \
    --fingerprint "$FP_B" --session-id "aaaaaaaa-1111" --reason fingerprint \
    --date 2026-07-25)"
[[ "$(jq -r '.dedupeKey' <<<"$body")" != "$(jq -r '.dedupeKey' <<<"$body_b")" ]] \
    && PASS=$((PASS + 1)) \
    || { echo "FAIL: body dedupeKeys must differ for fingerprint change" >&2; FAIL=$((FAIL + 1)); }

# --- dependency resolver (packaging boundary) -------------------------------
RES_TMP="$(mktemp -d)"
mkdir -p "$RES_TMP/samedir" "$RES_TMP/primary/scripts/tooling"
# explicit injection wins
eq "resolve: explicit injection highest priority" \
    "$(pec_resolve_tool "$RES_TMP/samedir" "$RES_TMP/primary" "/opt/x/hapi-pr-emoji-batch.sh" hapi-pr-emoji-batch.sh)" \
    "/opt/x/hapi-pr-emoji-batch.sh"
# same-dir present → same-dir
touch "$RES_TMP/samedir/hapi-pr-emoji-batch.sh"
eq "resolve: same-dir present used" \
    "$(pec_resolve_tool "$RES_TMP/samedir" "$RES_TMP/primary" "" hapi-pr-emoji-batch.sh)" \
    "$RES_TMP/samedir/hapi-pr-emoji-batch.sh"
# same-dir absent + canonical present → canonical
touch "$RES_TMP/primary/scripts/tooling/hapi-ping-peer.sh"
eq "resolve: same-dir absent falls back to canonical" \
    "$(pec_resolve_tool "$RES_TMP/samedir" "$RES_TMP/primary" "" hapi-ping-peer.sh)" \
    "$RES_TMP/primary/scripts/tooling/hapi-ping-peer.sh"
rm -rf "$RES_TMP"

# ---- bot findings body (#1400 HAPI Bot "None at the current head") ----
_clean_body_none_at_head='**Findings**
- None at the current head.

**Summary**
- Residual risk: coverage remains helper-level.

**Testing**
- Suggested: add a component-level test.
'
_clean_body_none_dot='**Findings**
- None.

**Summary**
- No issues found.
'
_clean_body_reportable='**Findings**

No reportable issues found in the full latest diff.

**Summary**

Review mode: follow-up after new commits
'
_clean_body_reportable_code='Review mode: follow-up after new commits

**Requirement — Pass**

Durable links.

**Code — Reviewed**

No additional actionable defects were established through static review.

No reportable code issues found.

**Testing**

Not run.
'
_dirty_body_major='**Findings**
- [Major] Something broke.

**Summary**
- One major.
'
if pec_bot_body_findings_clean "$_clean_body_none_at_head"; then
    eq "findings clean: None at the current head" "yes" "yes"
else
    eq "findings clean: None at the current head" "no" "yes"
fi
if pec_bot_body_findings_clean "$_clean_body_none_dot"; then
    eq "findings clean: - None." "yes" "yes"
else
    eq "findings clean: - None." "no" "yes"
fi
if pec_bot_body_findings_clean "$_clean_body_reportable"; then
    eq "findings clean: No reportable issues" "yes" "yes"
else
    eq "findings clean: No reportable issues" "no" "yes"
fi
if pec_bot_body_findings_clean "$_clean_body_reportable_code"; then
    eq "findings clean: No reportable code issues" "yes" "yes"
else
    eq "findings clean: No reportable code issues" "no" "yes"
fi
if pec_bot_body_findings_clean "$_dirty_body_major"; then
    eq "findings dirty: Major" "yes" "no"
else
    eq "findings dirty: Major" "no" "no"
fi

# LANGUAGE AXIS (2026-12-09). Every check in pec_bot_body_findings_clean reads
# English prose, so a zh "needs changes" verdict with no findings list scored
# CLEAN — the #2147 false-green with the language flipped, and
# hapi-pr-merge-gate.sh uses this function as its final verdict test. The clean-zh
# case is here too: the veto must not simply reject anything non-English.
_zh_dirty_body='**⚠️ 需要调整**

**需求合理性 — 通过**

**实现方向 — 需要调整**

**建议**

- 要求确定的退出证据。

**代码实现 — 未评审**
'
_zh_clean_body='**✅ 所有阶段通过**

**需求合理性 — 通过**

**实现方向 — 通过**

**代码实现 — 通过**
'
# Regression guard: delegating to the parser's `clean` flag (rather than its
# verdict) flipped this previously-CLEAN body to not-clean, because the parser
# fails closed when it sees no stage lines.
_clean_body_headline_only_none='**✅ All stages passed**

**Findings**

- None.
'
if pec_bot_body_findings_clean "$_zh_dirty_body"; then
    eq "findings dirty: zh needs-changes, no findings list" "yes" "no"
else
    eq "findings dirty: zh needs-changes, no findings list" "no" "no"
fi
if pec_bot_body_findings_clean "$_zh_clean_body"; then
    eq "findings clean: zh all stages passed" "yes" "yes"
else
    eq "findings clean: zh all stages passed" "no" "yes"
fi
if pec_bot_body_findings_clean "$_clean_body_headline_only_none"; then
    eq "findings clean: headline + Findings None, no stage lines" "yes" "yes"
else
    eq "findings clean: headline + Findings None, no stage lines" "no" "yes"
fi

# Explicit "Needs changes" verdict with NO findings list and NO [Major] tags.
# Real shape: tiann/hapi#2147 round 9 (review 5986856502, tip 832dbd852625).
# The bot stopped at the approach, so it emitted no finding bullets and no
# **Findings** section — the old findings-section reader saw a missing section
# as an empty one and returned clean, chipping ✅ "full green" on a PR that
# simultaneously wore GitHub's `codex-review:changes` label. The most severe
# outcome (review aborted) produced the cleanest chip.
_dirty_body_needs_changes_no_findings='**⚠️ Needs changes**

Review mode: follow-up after new commits

**Requirement — Pass**

Boards gives operators a durable work queue.

**Approach — Needs changes**

Issue creation needs a stronger write contract.

**Code — Not reviewed**

Code review stopped at the issue-creation approach.

**Testing**

Not run (automation; PR code execution is prohibited).
'
if pec_bot_body_findings_clean "$_dirty_body_needs_changes_no_findings"; then
    eq "findings dirty: Needs changes verdict, no findings list" "yes" "no"
else
    eq "findings dirty: Needs changes verdict, no findings list" "no" "no"
fi

# Section-level verdict only (no header), em dash as the bot emits it.
_dirty_body_section_needs_changes='Review mode: initial

**Approach — Needs changes**

Policy resolution is unsound.
'
if pec_bot_body_findings_clean "$_dirty_body_section_needs_changes"; then
    eq "findings dirty: section-level Needs changes" "yes" "no"
else
    eq "findings dirty: section-level Needs changes" "no" "no"
fi

# Regression guard: the verdict check must not catch a passing header. 27 real
# "All stages passed" bodies on #2147 stayed clean after the fix.
_clean_body_all_stages_passed='**✅ All stages passed** (1 Minor)

Review mode: follow-up after new commits

**Requirement — Pass**

Fine.

**Code — Reviewed**

No reportable code issues found.
'
if pec_bot_body_findings_clean "$_clean_body_all_stages_passed"; then
    eq "findings clean: All stages passed header" "yes" "yes"
else
    eq "findings clean: All stages passed header" "no" "yes"
fi

# pec_attestation_is_stale: cold-review-clean attests the head it was given to.
# tiann/hapi#945 was labelled 04:12:22Z then pushed at 05:07:38Z and 05:18:42Z,
# and chipped ✅ "self-merge eligible" on a tip nobody had reviewed.
st() { pec_attestation_is_stale "$1" "$2" && echo stale || echo fresh; }
eq "attestation stale: head newer than label" \
    "$(st 2026-11-20T04:12:22Z 2026-11-20T05:18:42Z)" "stale"
eq "attestation fresh: head older than label" \
    "$(st 2026-11-20T05:18:42Z 2026-11-20T04:12:22Z)" "fresh"
eq "attestation fresh: identical timestamps" \
    "$(st 2026-11-20T04:12:22Z 2026-11-20T04:12:22Z)" "fresh"
# Unknown either side must NOT invent a downgrade — absence of evidence that the
# head moved is not evidence that it did.
eq "attestation fresh: empty head" "$(st 2026-11-20T04:12:22Z '')" "fresh"
eq "attestation fresh: empty label" "$(st '' 2026-11-20T05:18:42Z)" "fresh"
eq "attestation fresh: both empty" "$(st '' '')" "fresh"
# Crossing a day/month boundary must still compare correctly (lexical ISO).
eq "attestation stale: across month boundary" \
    "$(st 2026-11-30T23:59:59Z 2026-12-01T00:00:01Z)" "stale"

# bot_stale (arg 16): a clean verdict belonging to an older head must not read
# as "address latest bot review" — there is nothing to address, it needs a
# review of THIS tip. tiann/hapi#945 wore ✅ "self-merge eligible" off a verdict
# 984 commits behind the tip, with bot-skip so no fresh one would ever arrive.
_stale_decided="$(pec_decide_emoji 1 0 0 1 0 1 0 0 0 1 0 0 0 0 0 1)"
eq "bot_stale: emoji is not green" "$(emoji_of "$_stale_decided")" "⚠️"
eq "bot_stale: action names the stale head" \
    "$(action_of "$_stale_decided")" \
    "bot verdict is for an older head — re-review this tip (or attest with cold-review-clean)"

# Same inputs WITHOUT the stale bit must keep the old wording (regression guard).
_fresh_decided="$(pec_decide_emoji 1 0 0 1 0 1 0 0 0 1 0 0 0 0 0 0)"
eq "bot_stale unset: keeps address-latest wording" \
    "$(action_of "$_fresh_decided")" "address latest bot review"

# Omitting arg 16 entirely must behave exactly as passing 0 (back-compat: every
# existing call site passes 15 args).
eq "bot_stale omitted: same as 0" \
    "$(action_of "$(pec_decide_emoji 1 0 0 1 0 1 0 0 0 1 0 0 0 0 0)")" \
    "address latest bot review"

# "Stacked on #N" / "Depends on #N" are the same claim as "blocked on #N".
# tiann/hapi#2530 declares "**Stacked on #2520**" under a "## Depends on"
# heading; none of the old patterns matched, so it drew an hourly sticky ping
# for a dependency its peer could not act on — the bot's objection was exactly
# "land #2520 first, then rebase".
eq "blocked dep: Stacked on #N" \
    "$(pec_blocked_upstream_dep_from_body '**Stacked on #2520** (flagship chrome)')" "#2520"
eq "blocked dep: Depends on #N" \
    "$(pec_blocked_upstream_dep_from_body 'Depends on #77 landing first.')" "#77"
eq "blocked dep: blocked on #N still works" \
    "$(pec_blocked_upstream_dep_from_body 'blocked on #123')" "#123"
eq "blocked dep: no dependency stays empty" \
    "$(pec_blocked_upstream_dep_from_body 'Normal body mentioning #999.')" ""
eq "blocked dep: action names the dependency" \
    "$(pec_blocked_upstream_action '**Stacked on #2520**')" \
    "blocked upstream — wait on #2520 (status:blocked-upstream)"

eq "status_from_emoji clean" "$(pec_status_from_emoji '✅')" "clean"
eq "status_from_emoji needs_work" "$(pec_status_from_emoji '⚠️')" "needs_work"
eq "status_from_emoji unknown" "$(pec_status_from_emoji '?')" "unknown"
eq "emoji_from_status merged" "$(pec_emoji_from_status merged)" "🔧"
eq "status_from_emoji complete" "$(pec_status_from_emoji '🧹')" "complete"
eq "emoji_from_status complete" "$(pec_emoji_from_status complete)" "🧹"
eq "estate complete" "$(pec_estate_code_from_emoji '🧹')" "babysit.complete"
eq "status_from_emoji hold" "$(pec_status_from_emoji '🛑')" "needs_operator"
eq "emoji_from_status hold" "$(pec_emoji_from_status needs_operator)" "🛑"
eq "estate hold" "$(pec_estate_code_from_emoji '🛑')" "babysit.hold"
eq "worst 🔧 vs 🧹" "$(pec_worst_emoji "🔧" "🧹")" "🔧"
eq "strip 🧹" "$(pec_strip_leading_emojis "🧹PR #941: foo")" "PR #941: foo"

# #127 draft / blocked-upstream gates (never invent ✅)
eq "labels has blocked-upstream" \
    "$(pec_labels_csv_has "enhancement|status:blocked-upstream|area:cli" "status:blocked-upstream" && echo yes || echo no)" "yes"
eq "labels miss blocked-upstream" \
    "$(pec_labels_csv_has "enhancement|area:cli" "status:blocked-upstream" && echo yes || echo no)" "no"
eq "dep from body blocked on #1473" \
    "$(pec_blocked_upstream_dep_from_body "blocked on tiann/hapi#1473 before acceptance")" "#1473"
eq "dep from body missing" \
    "$(pec_blocked_upstream_dep_from_body "no blocker here" | wc -c | tr -d ' ')" "0"
GATE_DRAFT="$(pec_gate_draft_blocked true "enhancement" "")"
eq "draft alone → 📝" "$(printf '%s' "$GATE_DRAFT" | cut -f1)" "📝"
eq "draft alone → prePr 1" "$(printf '%s' "$GATE_DRAFT" | cut -f3)" "1"
eq "draft alone → blockedUpstream 0" "$(printf '%s' "$GATE_DRAFT" | cut -f4)" "0"
GATE_BLOCK="$(pec_gate_draft_blocked false "status:blocked-upstream" "blocked on #1473")"
eq "ready + blocked-upstream → ⚠️" "$(printf '%s' "$GATE_BLOCK" | cut -f1)" "⚠️"
eq "ready + blocked-upstream → prePr 0" "$(printf '%s' "$GATE_BLOCK" | cut -f3)" "0"
eq "ready + blocked-upstream → blockedUpstream 1" "$(printf '%s' "$GATE_BLOCK" | cut -f4)" "1"
eq "ready + blocked-upstream names dep" \
    "$(printf '%s' "$GATE_BLOCK" | cut -f2 | grep -q '#1473' && echo yes || echo no)" "yes"
GATE_BOTH="$(pec_gate_draft_blocked true "enhancement|status:blocked-upstream" "blocked by #99")"
eq "draft + blocked-upstream → ⚠️ wins" "$(printf '%s' "$GATE_BOTH" | cut -f1)" "⚠️"
eq "draft + blocked-upstream → prePr 0" "$(printf '%s' "$GATE_BOTH" | cut -f3)" "0"
eq "draft + blocked-upstream → blockedUpstream 1" "$(printf '%s' "$GATE_BOTH" | cut -f4)" "1"
eq "no gate when ready and unlabeled" \
    "$(pec_gate_draft_blocked false "enhancement" "" | wc -c | tr -d ' ')" "0"

eq "stickyPing default ⚠️" "$(pec_default_sticky_ping '⚠️')" "true"
eq "stickyPing default 🔧" "$(pec_default_sticky_ping '🔧')" "true"
eq "stickyPing default ✅" "$(pec_default_sticky_ping '✅')" "false"
eq "stickyPing blockedUpstream forces false" "$(pec_default_sticky_ping '⚠️' 1)" "false"
eq "stickyPing blockedUpstream true string" "$(pec_default_sticky_ping '⚠️' true)" "false"

eq "ping never on blockedUpstream sticky=false first sight" \
    "$(pec_should_ping "⚠️" "" "$FP_A" "" 0 300 86400 0 false || true)" "no"
eq "ping never on blockedUpstream sticky=false window" \
    "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 200 300 86400 1 false || true)" "no"
eq "ping never on blockedUpstream sticky=false fingerprint" \
    "$(pec_should_ping "⚠️" "⚠️" "$FP_B" "$FP_A" 200 300 86400 0 false || true)" "no"
eq "ping never on blockedUpstream sticky=false reminder" \
    "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 100 100000 86400 0 false || true)" "no"
eq "emit none when sticky=false window" \
    "$(pec_emit_reason "⚠️" "⚠️" "$FP_A" "$FP_A" 200 300 86400 1 false || true)" "none"
eq "emit none when sticky=false transition" \
    "$(pec_emit_reason "⚠️" "✅" "$FP_A" "x" 100 200 86400 0 false || true)" "none"
eq "ping sticky still yes when sticky=true window last_ping=0" \
    "$(pec_should_ping "⚠️" "⚠️" "$FP_A" "$FP_A" 0 300 86400 1 true)" "yes"

# complete never pings (incl. transition from 🔧)
eq "ping never on complete" "$(pec_should_ping "🧹" "🔧" "a" "b" 0 100 10 1 || true)" "no"
eq "ping sticky 🔧 on window" "$(pec_should_ping "🔧" "🔧" "a" "a" 0 100 10 1 || true)" "yes"
eq "emit none on complete" "$(pec_emit_reason "🧹" "🔧" "a" "b" 0 100 10 1 || true)" "none"

echo ""

# merge_state_raw (arg 17): merge_bad fires for dirty/behind/unknown/empty, and
# all four used to render as "merge state dirty" — false for three of them.
# tiann/hapi#2147 (2026-11-21): GitHub returned UNKNOWN on a cold cache, the
# chip said "rebase (merge state dirty)", and three sources said clean.
ms() { action_of "$(pec_decide_emoji 1 0 0 1 0 1 0 1 0 0 1 0 0 0 0 0 "$1")"; }
eq "merge_state dirty names dirty"    "$(ms dirty)"   "rebase (merge state dirty)"
eq "merge_state behind names behind"  "$(ms behind)"  "rebase (behind base)"
eq "merge_state unknown is not dirty" "$(ms unknown)" "merge state unknown — recheck before trusting"
eq "merge_state empty is not dirty"   "$(ms '')"      "merge state unknown — recheck before trusting"

# checks_inherited (arg 18): a head whose failing gate is ALSO red on the base
# tip cannot be fixed from the branch. tiann/hapi#945 (2026-11-23): upstream
# main had been red since the #2519 merge, the PR touched no e2e/auth code, and
# the chip still said "fix failing CI" — so the peer was told to debug someone
# else's regression, and acting on it would have voided a cold-review-clean
# attestation to change nothing. It refused the chip and was right to.
ci() { action_of "$(pec_decide_emoji 1 0 0 0 "$2" 1 0 1 0 0 0 0 0 0 0 0 "" "$1")"; }
eq "inherited red does not blame the PR" "$(ci 1 0)" \
    "CI red on the base too — not this PR's to fix; recheck when base is green"
eq "own red still says fix failing CI"   "$(ci 0 0)" "fix failing CI"
# Anti-drift: hapi-pr-emoji-batch recognises this exact string to suppress the
# peer nag (blockedUpstream contract, #128). If the emitter and the recogniser
# ever diverge the nag comes back silently, so pin them equal here.
eq "recogniser matches what decide emits" "$(ci 1 0)" "$(pec_checks_inherited_action)"
# Pending outranks both: an unfinished run is nobody's failure yet, so neither
# "fix" nor "inherited" may appear — and an inherited flag must not suppress it.
eq "pending beats inherited"             "$(ci 1 1)" "CI running"
eq "pending beats own red"               "$(ci 0 1)" "CI running"
# Default must stay blame-the-PR: callers that never pass arg 18 (and the
# uncertainty path in _base_checks_failing, which returns 0 on any doubt) must
# not silently excuse a genuinely broken PR.
eq "arg 18 omitted keeps old behaviour" \
    "$(action_of "$(pec_decide_emoji 1 0 0 0 0 1 0 1 0 0 0 0)")" "fix failing CI"

# ---------------------------------------------------------------------------
# Cold-review stage: mergeStateStatus is vs the PR's own base (fork main), but
# stage PRs land on upstream/main. Naming the wrong base is honest; saying
# "rebase" is a false instruction (heavygee/hapi#389, 2026-12-17).
# Detector matches hapi-fork-codex-debt.sh: title ^[cold-review] OR body
# "Not for merge" — NOT the cold-review-stage label (1/7 coverage).
# ---------------------------------------------------------------------------
ok_crs() { pec_is_cold_review_stage "$1" "${2:-}" && echo yes || echo no; }
eq "stage: title [cold-review]" "$(ok_crs '[cold-review] sticky orphan')" "yes"
eq "stage: title with leading space" "$(ok_crs '  [cold-review] x')" "yes"
eq "stage: body Not for merge" "$(ok_crs 'feat: something' '## Notes\nNot for merge — fork stage only.')" "yes"
eq "stage: normal title/body → no" "$(ok_crs 'feat: land upstream' 'Ready for review')" "no"
eq "stage: label-looking title without prefix → no" "$(ok_crs 'cold-review-stage: not a title marker')" "no"
eq "stage: cold-review-clean mention in body alone → no" \
    "$(ok_crs 'fix: threads' 'Apply cold-review-clean after tip match')" "no"

# Non-stage dirty still says rebase (regression pin).
eq "non-stage dirty still rebase" "$(ms dirty)" "rebase (merge state dirty)"

# Stage via env (NOT positional 20 - that scar at :484). Name the base; do not suppress.
# Env prefix must wrap pec_decide_emoji itself — prefixing action_of does not
# reach the command-substitution child (classic bash footgun).
ms_stage() {
    action_of "$(PEC_COLD_REVIEW_STAGE=1 pec_decide_emoji 1 0 0 1 0 1 0 1 0 0 1 0 0 0 0 0 "$1")"
}
eq "stage dirty names fork base" "$(ms_stage dirty)" \
    "dirty vs fork main; stage PR lands on upstream/main"
eq "stage behind names fork base" "$(ms_stage behind)" \
    "behind fork main; stage PR lands on upstream/main"
eq "stage unknown stays honest unknown" "$(ms_stage unknown)" \
    "merge state unknown — recheck before trusting"
# Env unset → historical rebase wording (callers that never export must not flip).
unset PEC_COLD_REVIEW_STAGE
eq "no stage env keeps rebase dirty" "$(ms dirty)" "rebase (merge state dirty)"
# Must not invent positional 20 in the decide signature (env seam, like
# PEC_MERGED_ON_BASE). Count "${20" inside the function body only.
if sed -n '/^pec_decide_emoji()/,/^}/p' "$LIB/pr-emoji-core.sh" | grep -F '${20' >/dev/null; then
    FAIL=$((FAIL + 1))
    echo "FAIL: pec_decide_emoji must not grow positional 20 for cold-review stage" >&2
else
    PASS=$((PASS + 1))
fi
# Batch must export the env from the shared predicate (title/body available there).
BATCH="$(cd "$(dirname "$LIB")" && pwd)/hapi-pr-emoji-batch.sh"
if grep -q 'PEC_COLD_REVIEW_STAGE' "$BATCH" && grep -q 'pec_is_cold_review_stage' "$BATCH"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: hapi-pr-emoji-batch must set PEC_COLD_REVIEW_STAGE via pec_is_cold_review_stage" >&2
fi
# Shared predicate must exist and must not inspect labels.
if declare -F pec_is_cold_review_stage >/dev/null \
    && ! grep -E 'cold-review-stage|labels' <<<"$(declare -f pec_is_cold_review_stage)" >/dev/null; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: pec_is_cold_review_stage missing or looks at labels" >&2
fi

# ---------------------------------------------------------------------------
# TSV empty-field sentinel (heavygee/hapi#393, 2026-12-17).
# Unlabeled stage PR: labels field empty → consecutive tabs → bash read
# collapses → title lands empty → stage detector silent → false "rebase".
# Emit "-" for empty optionals; undash after parse.
# ---------------------------------------------------------------------------
eq "undash hyphen → empty" "$(pec_tsv_undash '-')" ""
eq "undash keeps text" "$(pec_tsv_undash 'cold-review-stage')" "cold-review-stage"

# #393 shape: no labels, body present, [cold-review] title — with sentinels.
ROW393=$'open\tfalse\tdirty\ttest/branch\tfalse\t-\tNot for merge body here\t[cold-review] test(cli): skip version handoff'
mapfile -t F393 < <(pec_pr_classify_row_parse "$ROW393")
eq "393-shape title preserved" "${F393[7]}" "[cold-review] test(cli): skip version handoff"
eq "393-shape labels empty" "${F393[5]}" ""
eq "393-shape body kept" "${F393[6]}" "Not for merge body here"
ok_crs_393="$(pec_is_cold_review_stage "${F393[7]}" "${F393[6]}" && echo yes || echo no)"
eq "393-shape still STAGE after parse" "$ok_crs_393" "yes"

# The unfixed collapse: empty labels WITHOUT sentinel shifts fields.
ROW_BUG=$'open\tfalse\tdirty\ttest/branch\tfalse\t\tNot for merge body\t[cold-review] title'
mapfile -t FBUG < <(pec_pr_classify_row_parse "$ROW_BUG")
# Parser cannot invent missing columns — documents why emitter must use "-".
[[ "${FBUG[7]}" != "[cold-review] title" ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: expected collapsed row to lose title (sentinel contract)" >&2; }

# #389 shape: labeled, still parses.
ROW389=$'open\tfalse\tdirty\tfix/x\tfalse\tcold-review-stage\tbody text\t[cold-review] sticky orphan'
mapfile -t F389 < <(pec_pr_classify_row_parse "$ROW389")
eq "389-shape title" "${F389[7]}" "[cold-review] sticky orphan"
eq "389-shape labels" "${F389[5]}" "cold-review-stage"

# Batch jq must emit "-" for empty labels (wiring, not prose).
BATCH="$(cd "$(dirname "$LIB")" && pwd)/hapi-pr-emoji-batch.sh"
if grep -q 'then "-" else (\[\.labels' "$BATCH" \
    || grep -q 'length) == 0 then "-"' "$BATCH"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: batch jq must emit - for empty optional TSV fields" >&2
fi
if grep -q 'pec_pr_classify_row_parse' "$BATCH"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: batch must parse via pec_pr_classify_row_parse" >&2
fi

# ---------------------------------------------------------------------------
# Fork Codex verdict: prefer explicit receipt / tip-match over created_at
# (heavygee/hapi#389 — connector rewrites tracker in place).
# ---------------------------------------------------------------------------
TIP_A="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
TIP_B="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
# Hazard: rewritten tracker carries TIP_A (live); newer-created receipt is TIP_B
# with a [Major]. created_at|last would pick the Major; we must pick tip-matched A.
HAZARD=$(jq -nc --arg a "$TIP_A" --arg b "$TIP_B" '
  [
    {
      user:{login:"chatgpt-codex-connector[bot]"},
      created_at:"2026-12-11T20:46:13Z",
      updated_at:"2026-12-18T00:11:53Z",
      body:("<!-- codex-review-state:v1 {\"code_review\":{\"commit_sha\":\"" + $a + "\",\"has_any_findings\":false}} -->\nNo findings at tip A.")
    },
    {
      user:{login:"chatgpt-codex-connector[bot]"},
      created_at:"2026-12-17T15:37:37Z",
      updated_at:"2026-12-17T15:37:37Z",
      body:("<!-- codex-review-receipt:v1 -->\n**Reviewed commit:** `" + ($b[0:10]) + "`\n[Major] stale finding on tip B")
    }
  ]')
HAZ_OUT="$(pec_codex_fork_verdict_from_comments "$HAZARD" "$TIP_A")"
HAZ_SHA="${HAZ_OUT%%$'\n'*}"
HAZ_BODY="${HAZ_OUT#*$'\n'}"
eq "hazard tip-match picks tip A sha" "$HAZ_SHA" "$TIP_A"
[[ "$HAZ_BODY" != *"[Major]"* ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: hazard picked stale Major receipt" >&2; }
[[ "$HAZ_BODY" == *"tip A"* ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: hazard body should be tip A tracker" >&2; }

# created_at|last baseline would pick B — document the defect class.
CREATED_LAST_BODY="$(printf '%s' "$HAZARD" | jq -r '
  map(select(.user.login|test("chatgpt-codex"))) | sort_by(.created_at) | last | .body')"
[[ "$CREATED_LAST_BODY" == *"[Major]"* ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: fixture no longer exercises created_at|last hazard" >&2; }

# Tip-matched receipt beats older tip-matched state when both match.
BOTH=$(jq -nc --arg a "$TIP_A" '
  [
    {
      user:{login:"chatgpt-codex-connector[bot]"},
      created_at:"2026-12-11T20:46:13Z",
      updated_at:"2026-12-18T00:11:53Z",
      body:("<!-- codex-review-state:v1 {\"code_review\":{\"commit_sha\":\"" + $a + "\",\"has_any_findings\":false}} -->\nstate rewrite")
    },
    {
      user:{login:"chatgpt-codex-connector[bot]"},
      created_at:"2026-12-18T00:11:51Z",
      updated_at:"2026-12-18T00:11:51Z",
      body:("<!-- codex-review-receipt:v1 -->\n**Reviewed commit:** `" + ($a[0:10]) + "`\nDidn'\''t find any major issues. receipt")
    }
  ]')
BOTH_OUT="$(pec_codex_fork_verdict_from_comments "$BOTH" "$TIP_A")"
[[ "${BOTH_OUT#*$'\n'}" == *"receipt"* ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: tip-matched receipt should beat state rewrite" >&2; }

# No head → still prefer receipt over created_at-oldest rewrite.
NOHEAD_OUT="$(pec_codex_fork_verdict_from_comments "$HAZARD" "")"
[[ "${NOHEAD_OUT#*$'\n'}" == *"[Major]"* ]] && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: without head, prefer explicit receipt" >&2; }

# No verdict artefacts → created_at last fallback.
PLAIN=$(jq -nc '
  [
    {user:{login:"chatgpt-codex-connector[bot]"},created_at:"2026-01-01T00:00:00Z",updated_at:"2026-01-01T00:00:00Z",body:"old chatter"},
    {user:{login:"chatgpt-codex-connector[bot]"},created_at:"2026-06-01T00:00:00Z",updated_at:"2026-06-01T00:00:00Z",body:"newer chatter"}
  ]')
eq "no artefact → created_at last" \
    "$(pec_codex_fork_verdict_from_comments "$PLAIN" "$TIP_A" | tail -n +2)" \
    "newer chatter"

# Batch must call the pure picker (wiring).
if grep -q 'pec_codex_fork_verdict_from_comments' "$BATCH" \
    && grep -q 'fetch_latest_bot_review "\$n" "\$head_oid"' "$BATCH"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: batch must tip-pass head into pec_codex_fork_verdict_from_comments" >&2
fi
# Must not still use created_at|last as the primary fork selector.
if sed -n '/OWNER" == "heavygee"/,/else/p' "$BATCH" | grep -q 'sort_by(.created_at)'; then
    FAIL=$((FAIL + 1))
    echo "FAIL: fork path still sorts connector comments by created_at as primary" >&2
else
    PASS=$((PASS + 1))
fi

# ---------------------------------------------------------------------------
# Prefix tip-match (staleness consumer of the picker). 10-char Reviewed commit
# vs 40-char head must NOT be stale — exact != was the #389 false stale.
# ---------------------------------------------------------------------------
HEAD40="c1d9ccb9a34a7e99fb3115bec3a8adfe0ae22b26"
REC10="c1d9ccb9a3"
pec_sha_tip_match "$HEAD40" "$REC10" && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: 10-char receipt must match 40-char head" >&2; }
pec_sha_tip_match "$HEAD40" "$HEAD40" && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: full sha must match itself" >&2; }
pec_sha_tip_match "c1d9ccb" "$HEAD40" && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: shorter head prefix must match full reviewed" >&2; }
pec_sha_tip_match "$HEAD40" "deadbeef01" && { FAIL=$((FAIL + 1)); echo "FAIL: different tip must not match" >&2; } \
    || PASS=$((PASS + 1))
pec_sha_tip_match "$HEAD40" "-" && { FAIL=$((FAIL + 1)); echo "FAIL: sentinel dash must never match" >&2; } \
    || PASS=$((PASS + 1))
pec_sha_tip_match "$HEAD40" "c1d9cc" && { FAIL=$((FAIL + 1)); echo "FAIL: sub-7 reviewed must be refused" >&2; } \
    || PASS=$((PASS + 1))

# Sibling of the hazard fixture: picker returns 10-char receipt for matching tip;
# consumer must treat that as tip-matched (not exact-equality stale).
PREFIX_FIX=$(jq -nc --arg s "$REC10" '
  [{
    user:{login:"chatgpt-codex-connector[bot]"},
    created_at:"2026-12-18T00:17:01Z",
    updated_at:"2026-12-18T00:17:01Z",
    body:("<!-- codex-review-receipt:v1 -->\n**Reviewed commit:** `" + $s + "`\nDidn'\''t find any major issues.")
  }]')
PF_OUT="$(pec_codex_fork_verdict_from_comments "$PREFIX_FIX" "$HEAD40")"
PF_SHA="${PF_OUT%%$'\n'*}"
eq "prefix fixture returns 10-char sha" "$PF_SHA" "$REC10"
pec_sha_tip_match "$HEAD40" "$PF_SHA" && PASS=$((PASS + 1)) \
    || { FAIL=$((FAIL + 1)); echo "FAIL: staleness consumer must accept prefix receipt" >&2; }

# Batch must use pec_sha_tip_match outside [[ ]], not exact != head_oid.
if grep -q 'pec_sha_tip_match "\$head_oid" "\$bot_commit"' "$BATCH"; then
    PASS=$((PASS + 1))
else
    FAIL=$((FAIL + 1))
    echo "FAIL: batch staleness gate must call pec_sha_tip_match" >&2
fi
if grep -nE 'bot_commit" != "\$head_oid"|\[\[.*! pec_sha_tip_match' "$BATCH" >/dev/null; then
    FAIL=$((FAIL + 1))
    echo "FAIL: batch still exact-compares bot_commit or nests ! pec_sha_tip_match in [[" >&2
else
    PASS=$((PASS + 1))
fi

# ---- pec_bot_verdict_clean: FAIL-CLOSED is the property that matters ----------
# The parser itself is covered by codex-verdict-parse.test.mjs. What is tested
# here is this wrapper's own contract, which differs from pec_bot_verdict_rejects
# on purpose: `rejects` returns 1 for BOTH "pass" and "unparsed" (deliberately —
# a shared helper that vetoed every unknown format would make gate 4 unpassable),
# so `! pec_bot_verdict_rejects` would score an unreadable body as CLEAN. That is
# fail-OPEN on the input you know least about, and it is why this is a separate
# function rather than a negation.
if command -v node >/dev/null 2>&1; then
    pec_bot_verdict_clean "" \
        && { echo "FAIL: empty body must not be clean" >&2; FAIL=$((FAIL + 1)); } \
        || PASS=$((PASS + 1))
    pec_bot_verdict_clean "not a verdict at all, just prose" \
        && { echo "FAIL: unparseable body must not be clean (fail-closed)" >&2; FAIL=$((FAIL + 1)); } \
        || PASS=$((PASS + 1))

    # A real zh rejection, from the parser's own fixtures. parseOk=true and
    # clean=false here, so this exercises the REJECT branch rather than the
    # parse-failure branch — a distinction worth keeping, because a control that
    # merely fails to parse proves only that unreadable input is refused.
    # It also pins the language axis the CLEAN_REGEX alternations cannot reach:
    # an English-phrase regex scores zero on this body whatever it says.
    _zh_reject=$'**⚠️ 需要调整**\n\n评审模式: 新提交后的复评\n\n**需求合理性 — 通过**\n\n编排方需要一种受支持的方式来停止已完成的对等会话。\n\n**依据**\n\n- Issue #2020 记录了手动流程。\n\n**实现方向 — 需要调整**\n\n复用归档端点符合需求，但静默终端回退仍允许在未确认退出的情况下归档。\n\n**依据**\n\n- Hub 在 syncEngine.ts:4090 将任何探测错误转为回退。\n\n**建议**\n\n- 对已记录 hostPid 的终端会话要求确定的退出证据。\n\n**代码实现 — 未评审**\n\n代码评审在实现方向阶段停止。\n\n**验证情况**\n\n未运行测试（自动评审禁止执行 PR 代码）。\n\n<!-- hapi-pr-review:v2:dfef68b40fff -->\n*HAPI Bot*'
    pec_bot_verdict_clean "$_zh_reject" \
        && { echo "FAIL: zh rejection must not be clean" >&2; FAIL=$((FAIL + 1)); } \
        || PASS=$((PASS + 1))

    # An en pass carrying deferred Minors IS clean — nine accepted Minors do not
    # unpass a verdict the reviewer passed. This is the case that had
    # hapi-pr-status reporting a Ready PR as NOT clean.
    _en_pass=$'**✅ All stages passed** (2 Minor)\n\nReview mode: follow-up after new commits\n\n**Requirement — Pass**\n\nAgents need a supported way to recover an older peer session id.\n\n**Evidence**\n\n- Issue #2010 documents the manual workflow.\n\n**Approach — Pass**\n\nReusing the search endpoint fits the requirement.\n\n**Evidence**\n\n- The CLI registers the command at registry.ts:46\n\n**Code — Reviewed**\n\nReviewed the full merge-base diff.\n\n- [Minor] Advertise the MCP query limit — `cli/src/pi/hapiExtension.ts:282`\n- [Minor] Sanitize the no-match query — `cli/src/commands/searchPeers.ts:133`\n\n**Testing**\n\nNot run (automation; PR code execution is prohibited).\n\n<!-- hapi-pr-review:v2:6b3c1918eabc -->\n*HAPI Bot*'
    pec_bot_verdict_clean "$_en_pass" \
        && PASS=$((PASS + 1)) \
        || { echo "FAIL: en pass with deferred Minors should be clean" >&2; FAIL=$((FAIL + 1)); }
else
    echo "SKIP: pec_bot_verdict_clean cases (node unavailable)" >&2
fi

echo "pr-emoji-core.test.sh: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]] || exit 1
