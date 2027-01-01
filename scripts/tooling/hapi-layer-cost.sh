#!/usr/bin/env bash
# hapi-layer-cost — rank fork divergence by what it will COST to keep.
#
# WHY: the fork carries ~96 soup layers and ~175 heals. Every one is rent we
# pay on every absorb. This answers the only question that prioritises the
# upstream backlog: *which divergences are most expensive to keep, and would
# therefore most repay being merged upstream?*
#
# The cost is not "how big is our change" and it is not "how often does
# upstream touch this file". It is the PRODUCT:
#
#   cost(file) = upstream_commits_touching_it(window) x fork_changed_lines
#
# A file upstream rewrites weekly that we barely touch is cheap (we re-apply a
# one-liner). A file we rewrote that upstream never touches is also cheap (it
# never conflicts). The expensive case is both at once — upstream develops it
# actively AND we have substantial divergence in it. That is the file that
# conflicts on every single absorb, forever, and it is the file whose fork
# behaviour most wants an upstream home.
#
# Corroboration, 2027-01-01: the top of this ranking is exactly what cost the
# tip-forward absorb its whole day —
#   run.ts      (#1) 2 conflicts + the hubReadyAt near-miss (heal 171/173)
#   syncEngine  (#2) 6 conflicts
#   store/index (top-10 by churn) the v43->v44 schema drop, a fleet outage
#   pingPeer    (#7) the file the ancestry-vs-presence gap lost TWICE
# The metric was not tuned to produce that; it fell out.
#
# Usage:
#   hapi-layer-cost                 # top 20
#   hapi-layer-cost --all           # every diverged file
#   hapi-layer-cost --days 90       # narrower churn window (default 180)
#   hapi-layer-cost --tsv           # machine-readable: score<TAB>churn<TAB>lines<TAB>path
#
# Reads only. Safe to run during a remat.
set -euo pipefail

DAYS=180
LIMIT=20
TSV=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --days) DAYS="$2"; shift 2 ;;
        --all) LIMIT=0; shift ;;
        --tsv) TSV=1; shift ;;
        -h|--help) sed -n '2,36p' "$0"; exit 0 ;;
        *) echo "unknown arg: $1" >&2; exit 2 ;;
    esac
done

REPO="${HAPI_REPO:-$HOME/coding/hapi}"
cd "$REPO"

git rev-parse --verify --quiet upstream/main >/dev/null || {
    echo "hapi-layer-cost: no upstream/main ref — run 'git fetch upstream' first" >&2
    exit 1
}

MB="$(git merge-base origin/main upstream/main)"

# One pass for churn; per-file git log over thousands of files is unusable.
CHURN="$(mktemp)"; FILES="$(mktemp)"; OUT="$(mktemp)"
trap 'rm -f "$CHURN" "$FILES" "$OUT"' EXIT

git log --since="${DAYS} days ago" --name-only --pretty=format: upstream/main \
    | grep -v '^$' | sort | uniq -c \
    | awk '{c=$1; $1=""; sub(/^ /,""); print c"\t"$0}' > "$CHURN"

# Generated/vendored paths are divergence we cannot upstream and would never
# want to: excluding them keeps the ranking actionable rather than merely true.
git diff --name-only "$MB" origin/main \
    | grep -vE '^(docs/|\.github/|config/|scripts/|web/public/operator-dock/)' \
    | grep -vE '(bun\.lock|\.generated\.(ts|kt|swift)$|/locales/)' > "$FILES"

while read -r f; do
    [ -n "$f" ] || continue
    churn="$(awk -F'\t' -v k="$f" '$2==k{print $1; exit}' "$CHURN")"; churn="${churn:-0}"
    delta="$(git diff --numstat "$MB" origin/main -- "$f" 2>/dev/null | awk '{print $1+$2}')"; delta="${delta:-0}"
    printf '%s\t%s\t%s\t%s\n' "$((churn * delta))" "$churn" "$delta" "$f" >> "$OUT"
done < "$FILES"

sort -rn "$OUT" > "${OUT}.sorted"

if [ "$TSV" = "1" ]; then
    if [ "$LIMIT" = "0" ]; then cat "${OUT}.sorted"; else head -n "$LIMIT" "${OUT}.sorted"; fi
    rm -f "${OUT}.sorted"; exit 0
fi

total="$(awk -F'\t' '{s+=$1} END{print s+0}' "${OUT}.sorted")"
n="$(wc -l < "${OUT}.sorted")"
echo "fork divergence cost — ${n} file(s), ${DAYS}d upstream churn window, total ${total}"
echo "  cost = upstream commits touching the file x lines the fork changed in it"
echo
printf '%10s  %-6s %-8s %s\n' "COST" "CHURN" "OURLINES" "FILE"
if [ "$LIMIT" = "0" ]; then cat "${OUT}.sorted"; else head -n "$LIMIT" "${OUT}.sorted"; fi \
    | awk -F'\t' '{printf "%10s  %-6s %-8s %s\n",$1,$2,$3,$4}'
echo
echo "Highest rows are the strongest upstream-PR candidates: we pay their cost on"
echo "every absorb, and upstreaming them deletes the rent rather than deferring it."
rm -f "${OUT}.sorted"
