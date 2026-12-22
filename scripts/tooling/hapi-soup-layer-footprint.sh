#!/usr/bin/env bash
# hapi-soup-layer-footprint — compute WHICH FILES a soup manifest layer actually
# owns, without the false-huge answer you get from diffing against origin/main.
#
# WHY THIS EXISTS (heavygee/hapi#405, part of the absorb-pain programme —
# see docs/tooling/absorb-pain-map.md)
#   Most `driver/*`-prefixed manifest layers were cut FROM a composed soup tip,
#   not from origin/main. A branch cut that way carries, in its own history,
#   every OTHER layer that was already in the soup tip at cut time. Diffing it
#   against `merge-base(branch, origin/main)` walks back past all of that and
#   reports the whole soup as "this layer's footprint" — measured on
#   driver/a2a-2251-strict-delta: 1800 files. Two dozen other active layers
#   measured 800-1800 files the same way. That makes "which layer owns this
#   file" uncomputable, which in turn blocks #406 (detecting a stale layer that
#   silently reverts an upstream fix) from having anything to compare against.
#
# THE FIX
#   Don't diff against main. Diff against the layer's own TRUE fork point,
#   recovered from the TIP ref's (driver/integration's) own merge history, not
#   from manifest comments (most are undocumented or stale after a re-thin).
#   Every layer merge during a remat is a real two-parent commit on the tip's
#   first-parent chain: parent1 = soup state immediately before this layer,
#   parent2 = that layer's branch tip at remat time. Walking the tip
#   `--first-parent` newest-first and matching parent2 against the branch
#   (exact, or either side an ancestor of the other, to tolerate re-thins and
#   post-compose growth) finds that merge commit. parent1 IS the true base.
#
#   Validated 2026-12-21 on driver/a2a-2251-strict-delta: naive method (diff
#   vs merge-base with origin/main) = 1800 files. True method (diff vs the
#   recovered parent1) = 1 file (config/driver-manifest.yaml). Same branch,
#   same tip, two different questions — only the second one is "what does
#   this layer own."
#
#   THREE-DOT, NOT TWO-DOT. The diff from the recovered base must be
#   `git diff <base>...<tip>` (merge-base form), not `<base>..<tip>` (tree
#   form). <base> is NOT guaranteed to be an ancestor of the branch tip — a
#   layer forked at <base>, after which the soup composed something else onto
#   <base> before this layer was finally remerged, leaves <base> and the
#   branch as siblings. A two-dot tree diff then reports BOTH the layer's own
#   files AND the files it is simply missing relative to that sibling drift —
#   noise that grows with exactly the staleness #406 exists to catch. Proven
#   on driver/1922-parent-stamp-delta (one of the two layers behind #402):
#   two-dot 32 files, three-dot 31 — the extra file was reverse-direction
#   noise, not something the layer owns.
#
#   REAL VALIDATION (not synthetic): running this script on
#   driver/1922-parent-stamp-delta recovers merge 04c2df80a (parent1
#   bd69f6037) and reports a 31-file true footprint that includes
#   cli/src/modules/spawnPeer/spawnPeer.ts — the exact file #402 traced by
#   hand through symbol-count bisection because this primitive did not exist.
#   That is the whole point of the script: "which layer owns this file" is
#   now a query, not an investigation.
#
# SELF-TEST (why this script cannot report a false-narrow answer)
#   A check that can silently return "narrow" when it actually fell back to
#   the wide method is worse than no check (see hapi-soup-excision-check.sh's
#   own self-test note — same discipline applies here). This script builds a
#   throwaway synthetic repo shaped exactly like the failure (a "soup" branch
#   with prior-layer content, a "target" layer branched from it with ONE new
#   file, merged back), proves the naive method returns the wide count (2),
#   the true method returns the narrow count (1), and the recovered base
#   equals the known fork point. Refuses to run (exit 2) if any of that does
#   not hold.
#
# Usage:
#   hapi-soup-layer-footprint.sh --layer <branch> [--tip <ref>] [--json]
#   hapi-soup-layer-footprint.sh --self-test
#
# Exit: 0 ok (recovered or degraded-but-labeled) · 1 usage/resolve error ·
#       2 self-test failed (probe cannot be trusted)
set -uo pipefail

TIP="${HAPI_LAYER_FOOTPRINT_TIP:-driver/integration}"
LAYER=""
AS_JSON=0
SELF_TEST=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --layer) LAYER="${2:?}"; shift 2 ;;
        --tip) TIP="${2:?}"; shift 2 ;;
        --json) AS_JSON=1; shift ;;
        --self-test) SELF_TEST=1; shift ;;
        -h|--help) sed -n '1,40p' "$0"; exit 0 ;;
        *) echo "hapi-soup-layer-footprint: unknown arg: $1" >&2; exit 1 ;;
    esac
done

# find_true_base REPO TIP_REF BRANCH_SHA
# Sets globals TRUE_BASE (recovered parent1 of the newest matching merge) and
# TRUE_CANDIDATE_COUNT (how many historical merges on tip's first-parent chain
# matched this branch — >1 means the layer has been re-thinned / remerged
# repeatedly, which correlates with the staleness #406 cares about).
#
# EXACT MATCH ONLY (parent2 == branch_sha) — deliberately not "branch_sha is
# an ancestor of parent2" or vice versa. A `driver/*` layer is typically cut
# FROM a fat soup tip, so its tip is an ancestor of (or ancestor-of) almost
# every other merge on the chain purely by inheritance — an ancestor-based
# match matched nearly everything and returned the wrong base. Measured:
# with that fallback, driver/a2a-2251-strict-delta reported 647 "candidates"
# and a 0-file footprint — the match had degenerated into noise. Exact match
# only, and report `degraded` honestly when the branch has moved since its
# last compose, is correct; a permissive guess that is usually wrong is not.
# Single `git rev-list --parents` call, not one per commit — 2754 first-
# parent commits on driver/integration made a per-commit subprocess loop
# (plus two `merge-base --is-ancestor` calls each) take ~50s and still be wrong.
TRUE_BASE=""
TRUE_CANDIDATE_COUNT=0
find_true_base() {
    local repo="$1" tip="$2" branch_sha="$3" line parts p1 p2
    TRUE_BASE=""
    TRUE_CANDIDATE_COUNT=0
    while IFS= read -r line; do
        # shellcheck disable=SC2086
        set -- $line        # $1=commit $2=parent1 [$3=parent2 ...]
        [ "$#" -ge 3 ] || continue   # need at least two parents (a merge)
        p1="$2"; p2="$3"
        if [ "$p2" = "$branch_sha" ]; then
            TRUE_CANDIDATE_COUNT=$((TRUE_CANDIDATE_COUNT + 1))
            [ -n "$TRUE_BASE" ] || TRUE_BASE="$p1"   # rev-list is newest-first; first hit wins
        fi
    done < <(git -C "$repo" rev-list --first-parent --parents "$tip")
    [ -n "$TRUE_BASE" ]
}

run_self_test() {
    local tmp
    tmp=$(mktemp -d) || return 2
    trap 'rm -rf "$tmp"' RETURN

    export GIT_AUTHOR_NAME=probe GIT_AUTHOR_EMAIL=probe@test.invalid
    export GIT_COMMITTER_NAME=probe GIT_COMMITTER_EMAIL=probe@test.invalid

    # --- Scenario 1: recovery vs the naive (merge-base-with-main) method ---
    git -C "$tmp" init -q -b main
    echo base > "$tmp/base.txt"
    git -C "$tmp" add -A && git -C "$tmp" commit -q -m "main0"

    git -C "$tmp" checkout -q -b soup
    echo otherlayer > "$tmp/other-layer-file.txt"
    git -C "$tmp" add -A && git -C "$tmp" commit -q -m "other-layer content (simulates prior soup layers)"
    local soup_before_target
    soup_before_target=$(git -C "$tmp" rev-parse HEAD)

    git -C "$tmp" checkout -q -b target
    echo targetonly > "$tmp/target-own-file.txt"
    git -C "$tmp" add -A && git -C "$tmp" commit -q -m "target layer's own content"
    local target_tip
    target_tip=$(git -C "$tmp" rev-parse HEAD)

    git -C "$tmp" checkout -q soup
    git -C "$tmp" merge -q --no-ff target -m "Merge target into soup"

    local naive_mb naive_count true_base narrow_count
    naive_mb=$(git -C "$tmp" merge-base target main)
    naive_count=$(git -C "$tmp" diff --name-only "$naive_mb" target | wc -l | tr -d ' ')

    find_true_base "$tmp" soup "$target_tip"
    true_base="$TRUE_BASE"
    narrow_count=0
    if [ -n "$true_base" ]; then
        narrow_count=$(git -C "$tmp" diff --name-only "$true_base"..."$target_tip" | wc -l | tr -d ' ')
    fi

    if [ "$naive_count" != "2" ] || [ "$narrow_count" != "1" ] || [ "$true_base" != "$soup_before_target" ]; then
        echo "hapi-soup-layer-footprint: SELF-TEST FAILED (scenario 1) — probe cannot be trusted" >&2
        echo "  naive(wide)=$naive_count want=2   true(narrow)=$narrow_count want=1" >&2
        echo "  recovered_base=$true_base want=$soup_before_target" >&2
        echo "  A clean-looking narrow report would be meaningless. Refusing to run." >&2
        return 2
    fi

    # --- Scenario 2: three-dot vs two-dot, reproducing the stale-sibling case.
    # fork_point -> target (own file) and fork_point -> soup (unrelated later
    # file) diverge as SIBLINGS before soup remerges target. The recovered
    # base (soup's tip right before the merge) is then NOT an ancestor of
    # target, so a two-dot tree diff reports the unrelated file TOO (it is
    # "missing" from target's side of the tree) while three-dot correctly
    # reports only what target itself adds.
    git -C "$tmp" checkout -q -b fork_point soup
    local fork_point
    fork_point=$(git -C "$tmp" rev-parse HEAD)

    git -C "$tmp" checkout -q -b target2 fork_point
    echo target2only > "$tmp/target2-own-file.txt"
    git -C "$tmp" add -A && git -C "$tmp" commit -q -m "target2's own content"
    local target2_tip
    target2_tip=$(git -C "$tmp" rev-parse HEAD)

    git -C "$tmp" checkout -q soup
    echo unrelated > "$tmp/unrelated-soup-advance.txt"
    git -C "$tmp" add -A && git -C "$tmp" commit -q -m "unrelated soup advance before remerge"
    git -C "$tmp" merge -q --no-ff target2 -m "Merge target2 into soup (stale sibling case)"

    find_true_base "$tmp" soup "$target2_tip"
    local base2 two_dot_count three_dot_count
    base2="$TRUE_BASE"
    two_dot_count=$(git -C "$tmp" diff --name-only "$base2".."$target2_tip" | wc -l | tr -d ' ')
    three_dot_count=$(git -C "$tmp" diff --name-only "$base2"..."$target2_tip" | wc -l | tr -d ' ')

    if [ "$two_dot_count" != "2" ] || [ "$three_dot_count" != "1" ]; then
        echo "hapi-soup-layer-footprint: SELF-TEST FAILED (scenario 2) — three-dot correction unproven" >&2
        echo "  two-dot(wide)=$two_dot_count want=2   three-dot(narrow)=$three_dot_count want=1" >&2
        echo "  Refusing to run." >&2
        return 2
    fi

    echo "self-test: scenario1 naive=$naive_count true=$narrow_count base=correct;" \
         "scenario2 two-dot=$two_dot_count three-dot=$three_dot_count — probe proven" >&2
    return 0
}

if [ "$SELF_TEST" -eq 1 ]; then
    run_self_test
    exit $?
fi

# Always prove the probe before trusting any real-repo result.
run_self_test || exit 2

[ -n "$LAYER" ] || { echo "hapi-soup-layer-footprint: --layer required" >&2; exit 1; }

git rev-parse --verify -q "$TIP" >/dev/null 2>&1 || {
    echo "hapi-soup-layer-footprint: cannot resolve tip ref: $TIP" >&2; exit 1; }

BRANCH_REF="$LAYER"
if ! git rev-parse --verify -q "$BRANCH_REF" >/dev/null 2>&1; then
    BRANCH_REF="origin/$LAYER"
    git rev-parse --verify -q "$BRANCH_REF" >/dev/null 2>&1 || {
        echo "hapi-soup-layer-footprint: cannot resolve layer branch: $LAYER (also tried $BRANCH_REF)" >&2
        exit 1
    }
fi
BRANCH_SHA=$(git rev-parse "$BRANCH_REF")

METHOD="recovered"
CANDIDATES=0
if find_true_base "." "$TIP" "$BRANCH_SHA"; then
    BASE="$TRUE_BASE"
    CANDIDATES="$TRUE_CANDIDATE_COUNT"
else
    METHOD="degraded"
    BASE=$(git merge-base "$BRANCH_REF" origin/main 2>/dev/null || true)
    [ -n "$BASE" ] || {
        echo "hapi-soup-layer-footprint: no merge-base found against origin/main either — cannot compute footprint" >&2
        exit 1
    }
fi

# Three-dot: diff from merge-base(BASE, BRANCH_REF) to BRANCH_REF. BASE is not
# guaranteed to be an ancestor of the branch (stale-sibling case) — see header.
mapfile -t FILES < <(git diff --name-only "$BASE"..."$BRANCH_REF" 2>/dev/null)

if [ "$AS_JSON" -eq 1 ]; then
    printf '{"layer":"%s","ref":"%s","tip":"%s","method":"%s","base":"%s","candidates":%d,"fileCount":%d,"files":[' \
        "$LAYER" "$BRANCH_REF" "$TIP" "$METHOD" "$BASE" "$CANDIDATES" "${#FILES[@]}"
    for i in "${!FILES[@]}"; do
        [ "$i" -gt 0 ] && printf ','
        printf '"%s"' "${FILES[$i]//\"/\\\"}"
    done
    printf ']}\n'
else
    echo "layer-footprint: layer=$LAYER ref=$BRANCH_REF tip=$TIP"
    echo "  method=$METHOD base=$BASE candidates=$CANDIDATES"
    if [ "$METHOD" = "degraded" ]; then
        echo "  WARNING: no matching merge commit found on $TIP's first-parent history —"
        echo "  this layer has not yet been composed, or history was rewritten. Falling back"
        echo "  to merge-base vs origin/main, which OVERCOUNTS for any branch cut from a soup"
        echo "  tip rather than from main. Treat this file count as an upper bound, not a fact."
    elif [ "$CANDIDATES" -gt 1 ]; then
        echo "  NOTE: $CANDIDATES historical merges matched this branch — layer has been"
        echo "  re-thinned/remerged repeatedly, which correlates with #402-class staleness."
    fi
    echo "  files: ${#FILES[@]}"
    for f in "${FILES[@]}"; do
        echo "    $f"
    done
fi
