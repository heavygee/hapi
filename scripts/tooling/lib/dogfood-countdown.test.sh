#!/usr/bin/env bash
# Guards the dogfood→lane-B rule against the drift that produced it.
#
# The rule was restated freehand at five sites; three had drifted apart, and the
# chip action fired "needs laneb auth" at exactly the moment the gate started
# allowing the merge. It had already been repaired as string edits once and
# regressed, so the repair is a renderer plus this test.
set -euo pipefail
LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLING="$(cd "$LIB/.." && pwd)"
# shellcheck source=dogfood-countdown.sh
source "$LIB/dogfood-countdown.sh"

PASS=0; FAIL=0
eq() {
    local label="$1" got="$2" want="$3"
    if [[ "$got" == "$want" ]]; then PASS=$((PASS+1))
    else FAIL=$((FAIL+1)); echo "FAIL: $label want=[$want] got=[$got]" >&2; fi
}
has() {
    local label="$1" hay="$2" needle="$3"
    if [[ "$hay" == *"$needle"* ]]; then PASS=$((PASS+1))
    else FAIL=$((FAIL+1)); echo "FAIL: $label — [$needle] not in [$hay]" >&2; fi
}
hasnt() {
    local label="$1" hay="$2" needle="$3"
    if [[ "$hay" != *"$needle"* ]]; then PASS=$((PASS+1))
    else FAIL=$((FAIL+1)); echo "FAIL: $label — [$needle] present in [$hay]" >&2; fi
}

# --- the renderers say what the gate does -----------------------------------
NOTE="$(dogfood_authorisation_note)"
has  "note: elapsed window IS the auth"      "$NOTE" "IS lane-B auth"
has  "note: names the alternative path"      "$NOTE" "alternative path"
has  "note: cites the public process"        "$NOTE" "discussions/2083"
hasnt "note: does not demand a second step"  "$NOTE" "needs"

WIN="$(dogfood_window_note)"
has  "window note: 48h UTC"                  "$WIN" "48h UTC"
has  "window note: elapsed = auth"           "$WIN" "IS lane-B auth"

# --- chip actions keep the phrases hapi-meta-daily.sh splits on -------------
# Those greps are load-bearing: lose the phrase and PRs fall out of the queue
# silently rather than noisily.
W="$(dogfood_chip_action waiting '12h 4m')"
has  "waiting: queue phrase"                 "$W" "dogfooded countdown"
has  "waiting: remaining time rendered"      "$W" "12h 4m left"
has  "waiting: says the gate blocks"         "$W" "gate blocks"

R="$(dogfood_chip_action ready)"
has  "ready: queue phrase"                   "$R" "self-merge eligible"
has  "ready: elapsed IS the auth"            "$R" "IS lane-B auth"
has  "ready: no grant needed"                "$R" "no grant needed"
# the exact inversion that shipped — merging is allowed here, not blocked
hasnt "ready: never demands a grant"         "$R" "needs laneb auth"

U="$(dogfood_chip_action unknown)"
has  "unknown: queue phrase"                 "$U" "dogfooded countdown"
has  "unknown: points at the stamp"          "$U" "stamp unknown"

if dogfood_chip_action bogus >/dev/null 2>&1; then
    FAIL=$((FAIL+1)); echo "FAIL: unknown status should be rejected, not rendered" >&2
else
    PASS=$((PASS+1))
fi

# --- drift guard: no caller restates the rule in its own words --------------
# Patterns are the drifted wordings themselves, not a general "dogfood near
# laneb" match: legitimate co-mentions are everywhere (the gate prints the
# grant command, the daily lists `low-impact/dogfooded/allowlist`), so a broad
# pattern would fire on the healthy tree and teach everyone to ignore it.
DRIFT=(
    'merge after window'
    'needs laneb auth'
    'window elapsed.*needs'
    'after window . laneb'
    '48h window.*hapi-laneb-authorise'
)

# Positive control first: the patterns must find the defect in the pre-fix
# content, or a clean result below means nothing. Skipped outside a checkout.
if git -C "$TOOLING" rev-parse --git-dir >/dev/null 2>&1; then
    control=0
    for f in hapi-meta-daily.sh hapi-pr-emoji-batch.sh hapi-dogfood-fit-weekly.sh; do
        before="$(git -C "$TOOLING" show "0de05a60d:scripts/tooling/$f" 2>/dev/null || true)"
        [[ -n "$before" ]] || continue
        for pat in "${DRIFT[@]}"; do
            if printf '%s' "$before" | grep -qiE "$pat"; then control=$((control+1)); fi
        done
    done
    if [[ "$control" -ge 3 ]]; then
        PASS=$((PASS+1))
    else
        FAIL=$((FAIL+1))
        echo "FAIL: positive control found only $control pre-fix restatements (want >=3)" >&2
        echo "      the drift patterns no longer detect the defect — fix them, not the tree" >&2
    fi
fi

# Now the negative: the live tree must carry none of them.
for pat in "${DRIFT[@]}"; do
    # The lib and this test are exempt: both quote the drifted wordings on
    # purpose — one to explain why the renderer exists, one to assert the
    # inversion can't come back. The renderers' own text is covered by the
    # unit assertions above, so exempting the authority costs no coverage.
    hits="$(grep -rniE "$pat" "$TOOLING" --include='*.sh' 2>/dev/null \
            | grep -vE 'lib/dogfood-countdown(\.test)?\.sh:' || true)"
    if [[ -z "$hits" ]]; then
        PASS=$((PASS+1))
    else
        FAIL=$((FAIL+1))
        echo "FAIL: freehand restatement of the dogfood rule [$pat]:" >&2
        printf '%s\n' "$hits" | sed 's/^/      /' >&2
        echo "      render dogfood_authorisation_note / dogfood_chip_action instead" >&2
    fi
done

# --- the consumers actually source the lib they render from -----------------
for f in hapi-meta-daily.sh hapi-pr-emoji-batch.sh hapi-dogfood-fit-weekly.sh hapi-pr-merge-gate.sh; do
    if grep -q 'dogfood-countdown.sh' "$TOOLING/$f"; then
        PASS=$((PASS+1))
    else
        FAIL=$((FAIL+1)); echo "FAIL: $f renders the rule but does not source the lib" >&2
    fi
done

echo "dogfood-countdown: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
