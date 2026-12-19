#!/usr/bin/env bash
set -euo pipefail
LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=pr-merge-policy.sh
source "$LIB/pr-merge-policy.sh"

PASS=0; FAIL=0
eq() {
    local label="$1" got="$2" want="$3"
    if [[ "$got" == "$want" ]]; then PASS=$((PASS+1))
    else FAIL=$((FAIL+1)); echo "FAIL: $label want=[$want] got=[$got]" >&2; fi
}

POL="$(pmp_default_policy_json | jq -c .)"

# test-only auto-B (#1268 class) — product file count is 0, but tests exist
files=$'cli/src/modules/common/cursorModels.test.ts\ncli/src/modules/common/cursorModelsSharedCache.test.ts'
got="$(pmp_classify "$POL" 1268 "$files" 16 0 "")"
eq "1268-like tests-only → auto_tests_only" "$got" $'self_merge\tauto_tests_only'

# small product + colocated test: test path ignored for file cap
files=$'shared/src/cursorCliSku.ts\nshared/src/cursorCliSku.test.ts'
got="$(pmp_classify "$POL" 99 "$files" 40 5 "" 40 5)"
eq "product+test under caps (prod delta) → self_merge" "$got" $'self_merge\tauto_size'

# same pair with fat *total* delta but small product delta → still auto-B
got="$(pmp_classify "$POL" 99 "$files" 500 60 "" 40 5)"
eq "fat total delta but small product delta → self_merge" "$got" $'self_merge\tauto_size'

# without product delta args, fat totals still gate (legacy caller)
got="$(pmp_classify "$POL" 99 "$files" 500 60 "")"
eq "legacy caller fat totals → too_large_delta" "$got" $'maintainer\ttoo_large_delta:560>120'

# oversized product → maintainer on delta
got="$(pmp_classify "$POL" 1270 "$files" 136 10 "" 136 10)"
eq "1270-like oversized → too_large_delta" "$got" $'maintainer\ttoo_large_delta:146>120'

# 9 product files → fringe (+1) passes file cap
files=$'a.ts\nb.ts\nc.ts\nd.ts\ne.ts\nf.ts\ng.ts\nh.ts\ni.ts\na.test.ts\nb.test.ts'
got="$(pmp_classify "$POL" 1 "$files" 50 0 "" 50 0)"
eq "9 product + tests fringe → auto_size" "$got" $'self_merge\tauto_size'

# 10 product files → too_many_files (beyond fringe)
files=$'a.ts\nb.ts\nc.ts\nd.ts\ne.ts\nf.ts\ng.ts\nh.ts\ni.ts\nj.ts\na.test.ts'
got="$(pmp_classify "$POL" 1 "$files" 50 0 "" 50 0)"
eq "10 product → too_many_files:10>8" "$got" $'maintainer\ttoo_many_files:10>8'

# lockfiles excluded from product file count
files=$'shared/src/foo.ts\nshared/package.json\nbun.lock\nshared/src/foo.test.ts'
got="$(pmp_classify "$POL" 3 "$files" 50 0 "" 50 0)"
eq "lockfile + pkg + product under fringe" "$got" $'self_merge\tauto_size'

# 8 product + many tests → under file cap
files=$'a.ts\nb.ts\nc.ts\nd.ts\ne.ts\nf.ts\ng.ts\nh.ts\na.test.ts\nb.test.ts\nc.test.ts'
got="$(pmp_classify "$POL" 2 "$files" 50 0 "" 50 0)"
eq "8 product + tests → auto_size" "$got" $'self_merge\tauto_size'

# promote by label
files=$'shared/src/cursorCliSku.ts\nshared/src/cursorCliSku.test.ts'
got="$(pmp_classify "$POL" 1270 "$files" 136 10 "low-impact,needs-review" 136 10)"
eq "1270 + low-impact label → self_merge" "$got" $'self_merge\tpromoted_label:low-impact'

# promote by allowlist
POL2="$(printf '%s' "$POL" | jq -c '.self_merge.allow_pr_numbers = [1270]')"
got="$(pmp_classify "$POL2" 1270 "$files" 500 60 "" 500 60)"
eq "1270 allowlisted → self_merge" "$got" $'self_merge\tpromoted_allowlist:1270'

# fat non-product docs → maintainer (docs still count)
files=$'docs/guide/foo.md\ndocs/guide/bar.md'
got="$(pmp_classify "$POL" 1 "$files" 200 50 "" 200 50)"
eq "fat docs → maintainer" "$got" $'maintainer\ttoo_large_delta:250>120'

eq "action self_merge" "$(pmp_action_for_lane self_merge)" "full green - low-impact shape; needs lane-B grant or dogfooded+48h"

# The assertion above pins a literal; this one pins the PROPERTY, which is what
# actually matters. pmp_action_for_lane classifies SHAPE and checks neither
# authorised path (a Lane B grant, or `dogfooded` plus an elapsed 48h window), so
# its upstream string must never assert eligibility. It previously said
# "self-merge eligible (low-impact/dogfooded)" for every reason including the
# size heuristics, and a peer read that off a Meta daily chip as authorisation
# for a PR 96 minutes old with no label and no grant. Asserting the absence of
# the claim stops a future reword quietly reintroducing it.
case "$(pmp_action_for_lane self_merge)" in
    *"self-merge eligible"*|*"may merge"*)
        FAIL=$((FAIL+1))
        echo "FAIL: upstream self_merge action asserts authority it cannot check" >&2 ;;
    *) PASS=$((PASS+1)) ;;
esac

# dogfooded promote label
got="$(pmp_classify "$POL" 1598 "$files" 500 60 "dogfooded,enhancement" 500 60)"
eq "1598 + dogfooded label → self_merge" "$got" $'self_merge\tpromoted_label:dogfooded'
eq "action maintainer tiann default" "$(pmp_action_for_lane maintainer)" "full green - wait on tiann"
eq "action maintainer tiann explicit" "$(pmp_action_for_lane maintainer tiann/hapi)" "full green - wait on tiann"
eq "action maintainer fork" "$(pmp_action_for_lane maintainer heavygee/hapi)" "full green - wait on Meta/operator (fork)"
eq "action self_merge fork" "$(pmp_action_for_lane self_merge heavygee/hapi)" "full green - Meta/operator may merge (fork)"

eq "is_test path" "$(pmp_is_test_path 'web/src/foo.test.ts' && echo yes || echo no)" "yes"
eq "is_product path" "$(pmp_is_test_path 'web/src/foo.ts' && echo yes || echo no)" "no"
eq "is_lockfile path" "$(pmp_is_lockfile_path 'bun.lock' && echo yes || echo no)" "yes"
eq "is_not_lockfile path" "$(pmp_is_lockfile_path 'shared/package.json' && echo yes || echo no)" "no"

# ---- the LAST path must not be dropped (boundary, product-terminated) --------
# pmp_product_files fed its loop with `printf '%s'` (no trailing newline), so
# `read` left the final path unterminated, returned non-zero, and the loop body
# never ran for it. Always exactly one path, always the last, so every internal
# consumer looked correct.
#
# THE EXISTING 10-FILE BOUNDARY TEST ABOVE DID NOT CATCH THIS. Its fixture ends
# with `a.test.ts`, so the dropped path was a test path that pmp_is_test_path
# filters anyway. The fixture that discriminates is one whose LAST element is a
# PRODUCT path — which is the `rows == limit` shape: the single input that
# distinguishes the behaviours is the one nobody writes a fixture for.
eq "3 product paths, input NOT newline-terminated" \
    "$(pmp_product_files $'a/one.ts\nb/two.ts\nc/three.ts' | grep -c .)" "3"
eq "3 product paths, input newline-terminated (no phantom entry)" \
    "$(pmp_product_files $'a/one.ts\nb/two.ts\nc/three.ts\n' | grep -c .)" "3"

# Lane boundary with product-terminated input. The first WRONG LANE is at cap+2,
# not cap+1: 9 counted as 8 still passes via the max+1 fringe, but 10 counted as
# 9 reads as within-fringe and hands self_merge to a PR that must go maintainer.
_nine=$'a.ts\nb.ts\nc.ts\nd.ts\ne.ts\nf.ts\ng.ts\nh.ts\ni.ts'
eq "9 product (fringe, product-terminated) → auto_size" \
    "$(pmp_classify "$POL" 1 "$_nine" 10 0 "" 10 0)" $'self_merge\tauto_size'
_ten=$'a.ts\nb.ts\nc.ts\nd.ts\ne.ts\nf.ts\ng.ts\nh.ts\ni.ts\nj.ts'
eq "10 product (product-terminated) → too_many_files:10>8" \
    "$(pmp_classify "$POL" 1 "$_ten" 10 0 "" 10 0)" $'maintainer\ttoo_many_files:10>8'

echo "pr-merge-policy.test.sh: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]] || exit 1
