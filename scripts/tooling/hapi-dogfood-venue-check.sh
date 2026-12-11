#!/usr/bin/env bash
# hapi-dogfood-venue-check.sh — can the soup honestly dogfood this PR?
#
# Answers one question: if we dogfood this change inside the composed soup, are we
# exercising the artefact that will actually ship?
#
#   For an UPSTREAM-destined change: only if the files it touches are NOT ones the
#   fork has already rewritten. Where they overlap, the soup runs fork-shaped code
#   that the upstream artefact does not contain, so a green dogfood proves nothing
#   about what ships.
#
#   For a FORK-destined change: always yes. The thing that ships IS the fork shape,
#   so there is no other artefact to be honest about. This script REFUSES to print
#   an overlap verdict in that case rather than printing a meaningless number.
#
# WHY THE REFUSAL IS THE POINT. The overlap count was used on a fork PR
# (heavygee/hapi#373) within one message of its two qualifiers being stated and
# agreed; it returned 7-of-7 and implied "the soup cannot host this", which is
# false for a fork-local change. The count is the part that travels between people;
# the qualifiers are the part that gets dropped. So the qualifiers live in the tool.
#
# Second qualifier, also mechanical here: overlap must be on SUBJECT MATTER. The
# fork adds i18n strings, so locale files overlap for nearly every PR — a raw total
# has a built-in false-positive floor. #373's seven were README + four locales +
# one settings page and its test (two substantive). #2520's twenty-five landed on
# SessionList.tsx, sessionAttention.ts, useSSE.ts, useSessions.ts and api/client.ts
# — the behaviour under change. Same metric, opposite meanings. So peripheral paths
# are counted separately and never totalled into the verdict.
#
# Usage:
#   hapi-dogfood-venue-check.sh <pr-number> [--repo owner/name] [--tip <sha>]
#   hapi-dogfood-venue-check.sh 2520 --repo tiann/hapi
#   hapi-dogfood-venue-check.sh 373             # refuses: fork-destined
#
# Exit: 0 honest venue · 1 not honest (substantive overlap) · 2 refused (not
#       upstream-destined, or inputs unavailable). 2 is "wrong question", not "no".
set -euo pipefail

PR=""
REPO="heavygee/hapi"
TIP=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --repo) REPO="${2:?}"; shift 2 ;;
        --tip) TIP="${2:?}"; shift 2 ;;
        -h|--help) sed -n '2,36p' "$0"; exit 0 ;;
        *) PR="$1"; shift ;;
    esac
done
[[ -n "$PR" ]] || { echo "usage: hapi-dogfood-venue-check.sh <pr-number> [--repo owner/name] [--tip sha]" >&2; exit 2; }

PRIMARY="${HAPI_PRIMARY:-$HOME/coding/hapi}"
DRIVER="${HAPI_DRIVER:-$PRIMARY/driver}"

# Destination gate FIRST. Everything below is meaningless if this is not an
# upstream-destined change, so it is checked before any measurement is taken.
#
# The base repo IS the --repo argument: `gh pr view --repo X` resolves PR numbers
# in X, and a PR's base branch lives in X by definition. There is no
# `baseRepository` JSON field (gh rejects it — that cost a test that "passed" with
# exit 2 for the wrong reason, refusing on a read failure rather than on the
# destination gate). So read $REPO, and prove the PR exists separately.
base_repo="$REPO"
if ! gh pr view "$PR" --repo "$REPO" --json url >/dev/null 2>&1; then
    echo "REFUSED: cannot read PR $REPO#$PR (auth, number, or network)." >&2
    exit 2
fi
if [[ "$base_repo" != tiann/* ]]; then
    cat >&2 <<EOF
REFUSED — $REPO#$PR is not upstream-destined (base repo: $base_repo).

This check only means something for a change that will ship as an UPSTREAM
artefact. A fork-destined change ships as the fork shape, which is exactly what
the soup runs, so the soup is an honest venue regardless of how many files
overlap. Printing an overlap number here would invite the wrong conclusion.

If this PR is a fork staging branch for work that WILL go upstream, re-run it
against the upstream PR number once that exists.
EOF
    exit 2
fi

[[ -n "$TIP" ]] || TIP="$(git -C "$DRIVER" rev-parse driver/integration 2>/dev/null || true)"
[[ -n "$TIP" ]] || { echo "REFUSED: no soup tip (pass --tip)." >&2; exit 2; }
git -C "$PRIMARY" rev-parse -q --verify refs/remotes/upstream/main >/dev/null 2>&1 \
    || { echo "REFUSED: refs/remotes/upstream/main missing — fetch upstream first." >&2; exit 2; }

# Peripheral = present in the repo but not the behaviour under change. Locales
# overlap for nearly any PR (the fork adds strings); docs and fixtures never ship
# as behaviour; tests are not the artefact being dogfooded.
is_peripheral() {
    case "$1" in
        *locales*|*/README.md|*.md|*e2e-fixtures*|*.test.*|*.spec.*) return 0 ;;
        *) return 1 ;;
    esac
}

pr_web="$(gh pr view "$PR" --repo "$REPO" --json files --jq '.files[].path' 2>/dev/null \
    | grep '^web/' | sort -u || true)"
if [[ -z "$pr_web" ]]; then
    echo "HONEST VENUE: $REPO#$PR touches no web/ files — the fork's web divergence cannot affect it."
    exit 0
fi
divergence="$(git -C "$PRIMARY" diff --name-only "$TIP" refs/remotes/upstream/main -- web/ 2>/dev/null | sort -u)"

overlap="$(comm -12 <(printf '%s\n' "$pr_web") <(printf '%s\n' "$divergence") || true)"
substantive=(); peripheral=()
while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    if is_peripheral "$f"; then peripheral+=("$f"); else substantive+=("$f"); fi
done <<<"$overlap"

echo "PR            $REPO#$PR  (base repo $base_repo — upstream-destined)"
echo "soup tip      ${TIP:0:12}"
echo "upstream/main $(git -C "$PRIMARY" rev-parse --short refs/remotes/upstream/main)"
echo "web files in PR: $(printf '%s\n' "$pr_web" | grep -c . || true)   fork-diverged web files: $(printf '%s\n' "$divergence" | grep -c . || true)"
echo ""
echo "SUBSTANTIVE overlap (${#substantive[@]}) — the behaviour under change:"
if [[ ${#substantive[@]} -eq 0 ]]; then echo "    (none)"; else printf '    %s\n' "${substantive[@]}"; fi
echo "PERIPHERAL overlap (${#peripheral[@]}) — locales/docs/fixtures/tests, NOT counted in the verdict:"
if [[ ${#peripheral[@]} -eq 0 ]]; then echo "    (none)"; else printf '    %s\n' "${peripheral[@]}"; fi
echo ""

if [[ ${#substantive[@]} -eq 0 ]]; then
    echo "HONEST VENUE: no substantive overlap. Thin-cut onto the soup tip and dogfood normally."
    exit 0
fi
cat <<EOF
NOT AN HONEST VENUE: ${#substantive[@]} substantive file(s) overlap.
Dogfooding this in the soup exercises fork-shaped versions of exactly the files
under change, so a green result says nothing about the upstream artefact. No
amount of thinning helps — thinness fixes composability, not shape-honesty.
An honest venue is upstream/main + this PR alone (a plain checkout and build;
it does NOT need a second composed soup). Use sanctioned tooling for any second
instance — a hand-rolled hub is refused by the production-mutation guard.
EOF
exit 1
