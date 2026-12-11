#!/usr/bin/env bash
# Unit tests for meta-wave.sh (gate A wave-clear helpers).
set -euo pipefail

LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=meta-wave.sh
source "$LIB/meta-wave.sh"

PASS=0
FAIL=0
eq() {
    local label="$1" got="$2" want="$3"
    if [[ "$got" == "$want" ]]; then
        PASS=$((PASS + 1))
    else
        FAIL=$((FAIL + 1))
        echo "FAIL: $label" >&2
        echo "   want: [$want]" >&2
        echo "   got:  [$got]" >&2
    fi
}
ok() { PASS=$((PASS + 1)); }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $1" >&2; }

MANIFEST_ACTIVE=$(cat <<'EOF'
base: upstream/main
layers:
  # Drop when upstream #896 merges. Worktree: agent-import-picker
  - branch: feat/agent-session-import-picker

  # DROPPED 2026-07-24: merged as #1144
  # - branch: feat/session-copy-link

  - pr: 945
EOF
)

MANIFEST_CLEAN=$(cat <<'EOF'
base: upstream/main
layers:
  # DROPPED 2026-07-29: feat/foo MERGED as #896
  # - branch: feat/foo
EOF
)

# --- manifest layer attribution ---
if mw_manifest_pr_layer_active "$MANIFEST_ACTIVE" 896; then ok; else bad "896 active via comment block"; fi
if mw_manifest_pr_layer_active "$MANIFEST_ACTIVE" 945; then ok; else bad "945 active via - pr:"; fi
if mw_manifest_pr_layer_active "$MANIFEST_ACTIVE" 1144; then bad "1144 DROPPED should be clean"; else ok; fi
if mw_manifest_pr_layer_active "$MANIFEST_CLEAN" 896; then bad "896 dropped should be clean"; else ok; fi

# Incidental compound "#1195/#896" on another layer must NOT attribute 896
MANIFEST_INCIDENTAL=$(cat <<'EOF'
base: upstream/main
layers:
  # Post-#1195/#896 detect rebase — history note only
  - branch: feat/cursor-model-error-bridge
EOF
)
if mw_manifest_pr_layer_active "$MANIFEST_INCIDENTAL" 896; then bad "incidental /#896 must not count"; else ok; fi
if mw_manifest_pr_layer_active "$MANIFEST_INCIDENTAL" 1195; then bad "incidental Post-#1195 must not count"; else ok; fi


# --- worktree presence ---
WT="$(mktemp -d)"
mkdir -p "$WT/worktrees/foo"
touch "$WT/worktrees/foo/.git"
if mw_worktree_present "$WT/worktrees/foo"; then ok; else bad "existing worktree"; fi
mkdir -p "$WT/worktrees/husk/.cursor/rules"
if mw_worktree_present "$WT/worktrees/husk"; then bad "IDE husk (.cursor only) must be absent"; else ok; fi
if mw_worktree_present "$WT/worktrees/missing"; then bad "missing worktree"; else ok; fi
if mw_worktree_present "$HOME/coding/hapi"; then bad "mirror is not a worktree"; else ok; fi
if mw_worktree_present ""; then bad "empty path"; else ok; fi
rm -rf "$WT"

# --- member clean ---
got="$(mw_wave_member_clean "$MANIFEST_CLEAN" "/nope/worktrees/x" 896)" && ok || bad "clean exit 0"
eq "member clean both gone" "$got" "clean"
# Isolate declared Worktree: lookups from the real estate (agent-import-picker may exist).
EMPTY_WT_ROOT="$(mktemp -d)"
export HAPI_META_WORKTREES_ROOT="$EMPTY_WT_ROOT"
reason="$(mw_wave_member_clean "$MANIFEST_ACTIVE" "" 896 || true)"
eq "member dirty layer only" "$reason" "layer"
unset HAPI_META_WORKTREES_ROOT
rmdir "$EMPTY_WT_ROOT"
WT="$(mktemp -d)"; mkdir -p "$WT/worktrees/foo"; touch "$WT/worktrees/foo/.git"
reason="$(mw_wave_member_clean "$MANIFEST_CLEAN" "$WT/worktrees/foo" 896 || true)"
eq "member dirty worktree only" "$reason" "worktree"
# husk after worktree remove must not dirty gate A
mkdir -p "$WT/worktrees/husk/.cursor"
got="$(mw_wave_member_clean "$MANIFEST_CLEAN" "$WT/worktrees/husk" 896)" && ok || bad "husk should be clean"
eq "member clean IDE husk" "$got" "clean"
rm -rf "$WT"

# Stale session path pointing at an unrelated live worktree must NOT keep Gate A
# dirty after the PR layer is DROPPED (2026-08-11 #1413 ping loop).
WT="$(mktemp -d)"
mkdir -p "$WT/worktrees/hub-runner-version-skew" "$WT/worktrees/share-native-deeplink"
touch "$WT/worktrees/hub-runner-version-skew/.git"
# Feature wt already gone; only unrelated wt remains
rm -rf "$WT/worktrees/share-native-deeplink"
MANIFEST_DROP_1413=$(cat <<'EOF'
base: upstream/main
layers:
  # DROPPED 2026-08-11: feat/share-native-fileurl (was driver/share-native-deeplink)
  # MERGED as tiann/hapi#1413 (a0621194 — Fixes #1412)
  # Worktree: ~/coding/hapi/worktrees/share-native-deeplink
EOF
)
got="$(mw_wave_member_clean "$MANIFEST_DROP_1413" "$WT/worktrees/hub-runner-version-skew" 1413)" && ok || bad "stale unrelated path must be Gate A clean"
eq "stale unrelated session path clean" "$got" "clean"

# Declared Worktree: for this PR still on disk → dirty even if session path is mirror
mkdir -p "$WT/worktrees/share-native-deeplink"
touch "$WT/worktrees/share-native-deeplink/.git"
# Override resolver root for declared relative worktrees
export HAPI_META_WORKTREES_ROOT="$WT/worktrees"
reason="$(mw_wave_member_clean "$MANIFEST_DROP_1413" "$HOME/coding/hapi" 1413 || true)"
eq "declared Worktree still present dirty" "$reason" "worktree"
# Attributable session path still present → dirty
reason="$(mw_wave_member_clean "$MANIFEST_DROP_1413" "$WT/worktrees/share-native-deeplink" 1413 || true)"
eq "attributable session path dirty" "$reason" "worktree"
unset HAPI_META_WORKTREES_ROOT
rm -rf "$WT"

# Active layer + unrelated session path still dirties (legacy fail-closed)
WT="$(mktemp -d)"
mkdir -p "$WT/worktrees/other-feature"
touch "$WT/worktrees/other-feature/.git"
reason="$(mw_wave_member_clean "$MANIFEST_ACTIVE" "$WT/worktrees/other-feature" 896 || true)"
eq "active layer + any live session wt dirty" "$reason" "layer+worktree"
rm -rf "$WT"

# MERGED as owner/repo#N counts as DROPPED
MANIFEST_OWNER_REPO=$(cat <<'EOF'
base: upstream/main
layers:
  # DROPPED 2026-08-11: tip
  # MERGED as tiann/hapi#1413
  - branch: should-not-count-because-dropped-block-wrong
EOF
)
# The active - branch: after a DROPPED block that mentions 1413 should be clean
# for 1413 (dropped matcher), not attributed as active — unless the DROPPED
# prose names that same branch (incomplete drop; covered below).
if mw_manifest_pr_layer_active "$MANIFEST_OWNER_REPO" 1413; then bad "tiann/hapi#1413 DROPPED must be clean"; else ok; fi

# Incomplete drop: DROPPED #N prose but `- branch:` for that named layer still live.
MANIFEST_INCOMPLETE_DROP=$(cat <<'EOF'
base: upstream/main
layers:
  # DROPPED 2026-10-12: driver/large-empty-dictate MERGED upstream as tiann/hapi#2007
  # Was: driver/large-empty-dictate @ a0bb74078
  - branch: driver/large-empty-dictate

  # DROPPED 2026-10-12: driver/1724-auto-continue-delta MERGED fork as heavygee/hapi#241
  # Was: driver/1724-auto-continue-delta @ b5dd9ff77
  # - branch: driver/1724-auto-continue-delta
EOF
)
if mw_manifest_pr_layer_active "$MANIFEST_INCOMPLETE_DROP" 2007; then ok; else bad "incomplete drop #2007 must stay dirty"; fi
reason="$(mw_wave_member_clean "$MANIFEST_INCOMPLETE_DROP" "" 2007 || true)"
eq "incomplete drop #2007 dirty" "$reason" "layer"
# Fully commented drop for #241 stays clean.
got="$(mw_wave_member_clean "$MANIFEST_INCOMPLETE_DROP" "" 241)" && ok || bad "complete drop #241 exit"
eq "complete drop #241 clean" "$got" "clean"

# Parent "stacked on driver/…" prose must NOT keep a DROPPED child dirty while the
# parent layer is still live (#2376 hourly 🔧 false positive, 2026-11-20).
MANIFEST_STACKED_PARENT=$(cat <<'EOF'
base: upstream/main
layers:
  # Layer 2/3 — tiann/hapi#1996 blocked filter.
  - branch: driver/1996-consolidate-blocked-filter-wip

  # Layer 3/3 — tiann/hapi#2002 (Active + Working), stacked on
  # driver/1996-consolidate-blocked-filter-wip above.
  #
  # DROPPED 2026-11-19: MERGED upstream as tiann/hapi#2376 (squash fa9fd8cc0).
  # - branch: driver/2002-session-filter-active-working-wip
EOF
)
got="$(mw_wave_member_clean "$MANIFEST_STACKED_PARENT" "" 2376)" && ok || bad "DROPPED #2376 with live parent exit"
eq "DROPPED #2376 clean despite live parent stack note" "$got" "clean"
if mw_manifest_incomplete_drop_active "$MANIFEST_STACKED_PARENT" 2376; then
    bad "incomplete_drop must ignore stacked-on parent branch prose"
else
    ok
fi
# Parent itself still dirty (its own live layer).
reason="$(mw_wave_member_clean "$MANIFEST_STACKED_PARENT" "" 1996 || true)"
eq "live parent #1996 still dirty" "$reason" "layer"

# --- issue≠PR / ancestor-ref footgun (w-241-2007 premature WAVE CLEAR) ---
MANIFEST_ISSUE_NOT_PR=$(cat <<'EOF'
base: upstream/main
layers:
  # tiann/hapi#2006 — full-height composer primary (voice ↔ send) for Quest / touch.
  # Worktree: ~/coding/hapi/worktrees/large-empty-dictate-soup
  - branch: driver/large-empty-dictate

  # tiann/hapi#1724 / heavygee#209 — restore auto-Continue after post-tool ACP death.
  # Worktree: ~/coding/hapi/worktrees/1724-auto-continue-delta
  - branch: driver/1724-auto-continue-delta
EOF
)
EMPTY_WT_ROOT="$(mktemp -d)"
export HAPI_META_WORKTREES_ROOT="$EMPTY_WT_ROOT"
# Blind PR-number check falsely reports clean (the bug that unlocked w-241-2007).
got="$(mw_wave_member_clean "$MANIFEST_ISSUE_NOT_PR" "" 2007)" && ok || bad "2007 alone exit"
eq "2007 alone false-clean without related" "$got" "clean"
got="$(mw_wave_member_clean "$MANIFEST_ISSUE_NOT_PR" "" 241)" && ok || bad "241 alone exit"
eq "241 alone false-clean without related" "$got" "clean"
# Closing-issue / title "(#2006)" related ref catches the live layer.
reason="$(mw_wave_member_clean "$MANIFEST_ISSUE_NOT_PR" "" 2007 "2006" || true)"
eq "2007 dirty via related #2006" "$reason" "layer"
# Body/soup branch hint catches the live driver/ layer when comments cite ancestors.
reason="$(mw_wave_member_clean "$MANIFEST_ISSUE_NOT_PR" "" 241 "" "driver/1724-auto-continue-delta" || true)"
eq "241 dirty via branch hint" "$reason" "layer"
if mw_manifest_branch_layer_active "$MANIFEST_ISSUE_NOT_PR" "driver/large-empty-dictate"; then ok; else bad "exact branch active"; fi
eq "title paren issues" "$(mw_extract_title_paren_issues 'feat Enlarge (#2006)' | tr '\n' ' ' | sed 's/ *$//')" "2006"
eq "body branch hints" "$(mw_extract_branch_hints_from_text 'dogfooded as driver/1724-auto-continue-delta @ b5dd' | tr '\n' ' ' | sed 's/ *$//')" "driver/1724-auto-continue-delta"
unset HAPI_META_WORKTREES_ROOT
rmdir "$EMPTY_WT_ROOT"

# --- wave id ---
eq "wave id sorted" "$(mw_wave_id_from_prs 945 896)" "w-896-945"

# --- advance: all dirty → idle ---
out="$(mw_advance_wave '{"status":"idle"}' '[{"pr":896,"sid":"aaaa","clean":false}]' 1000 1800 0)"
eq "all dirty status idle" "$(jq -r '.wave.status' <<<"$out")" "idle"
eq "all dirty no unlock" "$(jq -r '.unlock' <<<"$out")" "false"

# --- advance: first clean → collecting ---
out="$(mw_advance_wave '{"status":"idle"}' '[{"pr":896,"sid":"aaaa","clean":true},{"pr":945,"sid":"bbbb","clean":false}]' 1000 1800 0)"
eq "mixed status collecting" "$(jq -r '.wave.status' <<<"$out")" "collecting"
eq "mixed emit_collect" "$(jq -r '.emit_collect' <<<"$out")" "true"
eq "mixed no unlock" "$(jq -r '.unlock' <<<"$out")" "false"
eq "collect deadline" "$(jq -r '.wave.collect_deadline_at' <<<"$out")" "2800"

# --- advance: all clean early → unlock/dispatch ---
out="$(mw_advance_wave '{"status":"idle"}' '[{"pr":896,"sid":"aaaa","clean":true}]' 1000 1800 0)"
eq "all clean unlock" "$(jq -r '.unlock' <<<"$out")" "true"
eq "all clean dispatched" "$(jq -r '.wave.status' <<<"$out")" "dispatched"
eq "all clean emit_ready" "$(jq -r '.emit_ready' <<<"$out")" "true"

# --- advance: ready + rebuild busy → stay ready, no unlock ---
prev="$(jq -c '.wave' <<<"$out" | jq -c '.status="ready"')"
out="$(mw_advance_wave "$prev" '[{"pr":896,"sid":"aaaa","clean":true}]' 2000 1800 1 1)"
eq "busy no unlock" "$(jq -r '.unlock' <<<"$out")" "false"
eq "busy stay ready" "$(jq -r '.wave.status' <<<"$out")" "ready"
eq "busy defer" "$(jq -r '.defer_reason' <<<"$out")" "rebuild_busy"
eq "busy no re-emit ready" "$(jq -r '.emit_ready' <<<"$out")" "false"

# --- advance: ready + allow_dispatch=0 (--no-ping) → stay ready ---
out="$(mw_advance_wave "$prev" '[{"pr":896,"sid":"aaaa","clean":true}]' 2000 1800 0 0)"
eq "no-ping no unlock" "$(jq -r '.unlock' <<<"$out")" "false"
eq "no-ping stay ready" "$(jq -r '.wave.status' <<<"$out")" "ready"
eq "no-ping defer window" "$(jq -r '.defer_reason' <<<"$out")" "awaiting_ping_window"

# --- advance: already dispatched → no re-unlock ---
prev="$(jq -c '.wave' <<<"$(mw_advance_wave '{"status":"idle"}' '[{"pr":896,"sid":"aaaa","clean":true}]' 1000 1800 0)")"
out="$(mw_advance_wave "$prev" '[{"pr":896,"sid":"aaaa","clean":true}]' 3000 1800 0)"
eq "dispatched sticky" "$(jq -r '.wave.status' <<<"$out")" "dispatched"
eq "dispatched no unlock" "$(jq -r '.unlock' <<<"$out")" "false"
eq "dispatched defer" "$(jq -r '.defer_reason' <<<"$out")" "already_dispatched"

# --- dispatched survives dirty flicker (2026-08-10 hourly re-unlock) ---
flicker="$(mw_advance_wave "$prev" '[{"pr":896,"sid":"aaaa","clean":false}]' 4000 1800 0)"
eq "dispatched sticky while dirty" "$(jq -r '.wave.status' <<<"$flicker")" "dispatched"
eq "dispatched dirty no unlock" "$(jq -r '.unlock' <<<"$flicker")" "false"
out="$(mw_advance_wave "$(jq -c '.wave' <<<"$flicker")" '[{"pr":896,"sid":"aaaa","clean":true}]' 5000 1800 0)"
eq "dispatched after re-clean" "$(jq -r '.wave.status' <<<"$out")" "dispatched"
eq "dispatched after re-clean no unlock" "$(jq -r '.unlock' <<<"$out")" "false"

# --- dispatched survives empty-member blip (hub drops archived 🔧) ---
empty_blip="$(mw_advance_wave "$prev" '[]' 4500 1800 0)"
eq "empty after dispatched stays dispatched" "$(jq -r '.wave.status' <<<"$empty_blip")" "dispatched"
eq "empty after dispatched keeps id" "$(jq -r '.wave.id' <<<"$empty_blip")" "w-896"
eq "empty after dispatched no unlock" "$(jq -r '.unlock' <<<"$empty_blip")" "false"
out="$(mw_advance_wave "$(jq -c '.wave' <<<"$empty_blip")" '[{"pr":896,"sid":"aaaa","clean":true}]' 4600 1800 1)"
eq "after empty blip still dispatched" "$(jq -r '.wave.status' <<<"$out")" "dispatched"
eq "after empty blip no re-unlock" "$(jq -r '.unlock' <<<"$out")" "false"

# --- duplicate PR rows must not change wave id / re-unlock (w-1821 spam) ---
eq "wave id dedupes" "$(mw_wave_id_from_prs 1821 1821)" "w-1821"
dup_members='[{"pr":1821,"sid":"a","clean":true,"path":"/x","reason":"clean"},{"pr":1821,"sid":"b","clean":true,"path":"/y","reason":"clean"}]'
prev_1821='{"id":"w-1821","members":[{"pr":1821,"sid":"a","clean":true,"path":"/x","reason":"clean"}],"collect_started_at":1,"collect_deadline_at":2,"status":"dispatched"}'
out="$(mw_advance_wave "$prev_1821" "$dup_members" 4700 1800 1)"
eq "dup rows same id" "$(jq -r '.wave.id' <<<"$out")" "w-1821"
eq "dup rows no re-unlock" "$(jq -r '.unlock' <<<"$out")" "false"
# Legacy stored id w-1821-1821 vs unique members → still latch
prev_legacy='{"id":"w-1821-1821","members":[],"collect_started_at":1,"collect_deadline_at":2,"status":"dispatched"}'
out="$(mw_advance_wave "$prev_legacy" '[{"pr":1821,"sid":"a","clean":true,"path":"/x","reason":"clean"}]' 4800 1800 1)"
eq "legacy dup id normalizes" "$(jq -r '.wave.id' <<<"$out")" "w-1821"
eq "legacy dup id no re-unlock" "$(jq -r '.unlock' <<<"$out")" "false"

# --- orphans never in members (caller contract) — empty members → idle (when not dispatched) ---
out="$(mw_advance_wave '{"status":"ready"}' '[]' 1000 1800 0)"
eq "empty members idle" "$(jq -r '.wave.status' <<<"$out")" "idle"

# --- event body ---
body="$(mw_build_wave_event_body --repo tiann/hapi --wave-id w-896 --prs-csv 896 --kind ready --session-id meta-tooling --date 2026-07-29)"
eq "event tags soup-rebuild" "$(jq -r '.tags[0]' <<<"$body")" "soup-rebuild"
eq "event type needs_decision" "$(jq -r '.eventType' <<<"$body")" "needs_decision"
eq "event summary wave clear" "$(jq -r '.summary' <<<"$body" | grep -c 'WAVE CLEAR')" "1"

# --- complete (🧹) predicates ---
GIT_TMP="$(mktemp -d)"
git -C "$GIT_TMP" init -q
git -C "$GIT_TMP" commit --allow-empty -q -m init
# default branch tip exists but feat/gone does not
if mw_branch_absent "$GIT_TMP" "feat/gone"; then ok; else bad "absent branch should be clean"; fi
git -C "$GIT_TMP" checkout -q -b feat/alive
if mw_branch_absent "$GIT_TMP" "feat/alive"; then bad "alive branch present"; else ok; fi

# "git could not be asked" must NOT read as absence (2026-12-11).
#
# This predicate gates brooming a member to 🧹 "nothing owed", and the wave
# unlock then dispatches branch delete AND session archive. It used to fall
# through to absent=clean whenever git failed for any reason, which is a
# fail-open inside a contract that fails closed on every other unknown.
#
# Not hypothetical: ~194 worktrees exist and are created/removed constantly, so
# a worktree disappearing mid-run makes every git query against it fail — and
# concurrent worktree cleanup is the tooling seat's own lane.
GIT_GONE="$(mktemp -d)"; rmdir "$GIT_GONE"
if mw_branch_absent "$GIT_GONE" "feat/whatever"; then
    bad "removed worktree read as absent — fail-open authorises branch delete + archive"
else ok; fi
GIT_NOREPO="$(mktemp -d)"
if mw_branch_absent "$GIT_NOREPO" "feat/whatever"; then
    bad "non-repo dir read as absent — fail-open authorises branch delete + archive"
else ok; fi
rmdir "$GIT_NOREPO"
# and genuine absence must still be reported, or the fix has eaten the feature
if mw_branch_absent "$GIT_TMP" "feat/definitely-gone"; then ok; else
    bad "fail-closed change broke genuine absence detection"; fi

MANIFEST_DROP="$(cat <<'EOF'
  # DROPPED 2026-08-04: feat/x MERGED as #1366
  # - branch: feat/x
EOF
)"
reason="$(mw_member_complete "$MANIFEST_DROP" "/tmp/no-wt" 1366 archived "$GIT_TMP" "feat/gone" || true)"
eq "complete all preds" "$reason" "complete"
# mw_member_complete exits 0 on complete — re-run for exit check
if mw_member_complete "$MANIFEST_DROP" "/tmp/no-wt" 1366 archived "$GIT_TMP" "feat/gone"; then ok; else bad "should be complete"; fi

reason="$(mw_member_complete "$MANIFEST_DROP" "/tmp/no-wt" 1366 running "$GIT_TMP" "feat/gone" || true)"
eq "complete needs archived" "$reason" "not_archived"

reason="$(mw_member_complete "$MANIFEST_DROP" "/tmp/no-wt" 1366 archived "$GIT_TMP" "" || true)"
eq "complete needs headRef" "$reason" "no_branch"

# --- broom latch (recover 🔧 after not_archived demotion) ---
if mw_broom_latch "🧹" "not_archived"; then ok; else bad "prev broom should latch"; fi
if mw_broom_latch "🔧" "not_archived"; then ok; else bad "not_archived alone should recover"; fi
if mw_broom_latch "🔧" "not_archived+no_branch"; then ok; else bad "not_archived+no_branch should recover"; fi
if mw_broom_latch "🔧" "not_archived+layer"; then bad "layer must not recover"; else ok; fi
if mw_broom_latch "🔧" "not_archived+worktree"; then bad "worktree must not recover"; else ok; fi
if mw_broom_latch "🔧" "not_archived+branch"; then bad "branch must not recover"; else ok; fi
if mw_broom_latch "🔧" "layer+worktree"; then bad "soup dirt must not recover"; else ok; fi
if mw_broom_latch "" "complete"; then bad "complete reason must not latch here"; else ok; fi

# --- pipefail + grep -q SIGPIPE false negative (cite looks missing) ---
# Match mid-file so grep -q would close the pipe early under the old printf|grep.
big="$(printf '%s\n' "# padding" {1..5000} "# DROPPED as tiann/hapi#2376" "# - branch: driver/x")"
if mw_manifest_pr_cited "$big" 2376; then ok; else bad "mw_manifest_pr_cited under pipefail (no SIGPIPE 141)"; fi

# --- watch-only / third-party merged (#2526 sticky-🔧, 2026-11-20) ---
MANIFEST_NO_2526=$(cat <<'EOF'
base: upstream/main
layers:
  # DROPPED 2026-11-19: MERGED upstream as tiann/hapi#2376
  # - branch: driver/2002-session-filter-active-working-wip
  - branch: driver/1996-consolidate-blocked-filter-wip
EOF
)
if mw_manifest_pr_cited "$MANIFEST_NO_2526" 2526; then bad "#2526 must be uncited"; else ok; fi
if mw_manifest_pr_cited "$MANIFEST_NO_2526" 2376; then ok; else bad "#2376 DROPPED cite must count"; fi
if mw_manifest_pr_cited "$MANIFEST_NO_2526" 1996; then bad "bare branch name must not cite #1996"; else ok; fi
if mw_merged_nothing_owed "$MANIFEST_NO_2526" "/home/heavygee/coding/hapi" 2526; then ok; else bad "uncited merged must be nothing-owed"; fi
if mw_merged_nothing_owed "$MANIFEST_NO_2526" "/home/heavygee/coding/hapi" 2376; then
    bad "DROPPED-cited #2376 must still owe archive (not watch-only)"
else
    ok
fi
ov="$(mw_overlay_merged_watch_only "$MANIFEST_NO_2526" "" 2526 "🔧" "MERGED — notify peer: drop soup")"
eq "overlay watch-only emoji" "${ov%%$'\t'*}" "🧹"
eq "overlay watch-only action" "${ov#*$'\t'}" "MERGED — nothing owed (watch-only / third-party; no soup layer ever)"
ov="$(mw_overlay_merged_watch_only "$MANIFEST_NO_2526" "" 2376 "🔧" "MERGED — notify peer: drop soup")"
eq "overlay owned keeps wrench" "${ov%%$'\t'*}" "🔧"
eq "overlay owned keeps action" "${ov#*$'\t'}" "MERGED — notify peer: drop soup"

# Stale composition mirror lacks DROPPED cite; provenance recipe still has it —
# must NOT reclassify owned #2376 as watch-only (dance inverse bug, 2026-11-20).
MANIFEST_STALE_COMPOSITION=$(cat <<'EOF'
base: upstream/main
layers:
  - branch: driver/1996-consolidate-blocked-filter-wip
EOF
)
if mw_merged_nothing_owed "$MANIFEST_NO_2526" "" 2376 "" "" "$MANIFEST_STALE_COMPOSITION"; then
    bad "provenance DROPPED cite must beat stale composition (no #2376)"
else
    ok
fi
if mw_merged_nothing_owed "$MANIFEST_STALE_COMPOSITION" "" 2376 "" "" "$MANIFEST_STALE_COMPOSITION"; then
    ok  # both stale → looks watch-only (the bug mode); provenance arg prevents it above
else
    bad "stale-only pair should look watch-only when cite text is also stale"
fi
ov="$(mw_overlay_merged_watch_only "$MANIFEST_NO_2526" "" 2376 "🔧" "drop soup" "" "" "$MANIFEST_STALE_COMPOSITION")"
eq "overlay provenance wins over stale composition" "${ov%%$'\t'*}" "🔧"

rm -rf "$GIT_TMP"

echo ""
echo "meta-wave.test.sh: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]] || exit 1
