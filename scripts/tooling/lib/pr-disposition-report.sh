#!/usr/bin/env bash
# pr-disposition-report.sh — REPORT-ONLY #398 disposition diagnostic.
#
# Tells the operator WHAT HE IS ATTESTING when he applies cold-review-clean, by
# answering per Major/Blocker finding: does the finding's own cited site carry a
# matching #398 marker?
#
# DELIBERATELY REPORT-ONLY. It prints; it never changes a verdict, a FAIL, or an
# exit code. The gate's decision must not depend on this parser — if the parser
# is wrong, the cost is a confusing line of output, not a wrong merge. Promoting
# it to a decision is a separate, later change (risks 2 and 3 below must land
# first).
#
# WHY THIS EXISTS (2026-12-27): hapi-pr-merge-gate.sh refuses on
# `grep -qiE '\[Major\]|\[Blocker\]'` against the bot body — it has no notion
# that a finding can be DISPOSITIONED. So a PR that has done everything the #398
# ruling asks still reads as blocked, and the only sanctioned release is the
# operator applying cold-review-clean by hand. Used as the routine unblocker,
# that label degrades from "an operator cold-reviewed this tip" to "the tool was
# wrong again", and a real cold review becomes indistinguishable from the
# twentieth rubber stamp. This restores the distinction without touching the gate.
#
# NOT SELF-ATTESTATION, which is the whole point of the #398 semantics:
#   the REVIEWER supplies the finding list and its file:line citations
#   the TREE supplies the markers at those sites
# The author controls only one of the two. A check against "does the PR body
# claim it is dispositioned" would be worth nothing.
#
# THREE STATES, NEVER TWO. "could not parse findings" and "parsed findings, none
# carry markers" lead to OPPOSITE operator decisions, so they must never collapse
# into one zero:
#   DISPOSITIONED  finding's cited site carries a marker naming this PR
#   UNMARKED       finding parsed, site read, no matching marker
#   NOT ENUMERABLE no `- [Severity] … \`path:line\`` lines could be parsed
# The 2026-11 header-only verdict format carries no [Major] tags at all, and a
# zh body spells its headings differently — conflating either with "zero findings"
# is the exact shape that let a zh Approach rejection reach Ready-YES.

# _pdr_findings BODY -> lines "SEVERITY<TAB>PATH<TAB>LINE<TAB>TITLE"
# Anchored on the findings-list shape, NOT on a bare path grep: the prose body
# also contains file:line references (seen on #2983, where the Summary cites
# SessionList.tsx:1021-1023 and sessionFactory.ts:231 in running text). A bare
# grep would report narrative citations as findings.
_pdr_findings() {
    printf '%s' "$1" | grep -oE '^- \[(Blocker|Major|Minor|Nit)\][^`]*`[^`]+:[0-9]+' \
        | sed -E 's/^- \[([A-Za-z]+)\][[:space:]]*(.*)[[:space:]]*—?[[:space:]]*`([^`]+):([0-9]+)$/\1\t\3\t\4\t\2/' \
        || true
}

# pdr_report REPO PR HEAD BODY GH_BIN [WINDOW]
# Prints a human diagnostic to stderr. Always returns 0 — it is not a gate.
pdr_report() {
    local repo="$1" pr="$2" head="$3" body="$4" gh="${5:-gh}" window="${6:-12}"
    local findings sev path line title blob marker lo hi
    local n_major=0 n_disp=0 n_unmarked=0

    findings="$(_pdr_findings "$body")"

    if [ -z "$findings" ]; then
        if printf '%s' "$body" | grep -qiE '\[Major\]|\[Blocker\]'; then
            printf '  %-6s %s\n' "398" \
                "NOT ENUMERABLE — body carries Major/Blocker tags but no parseable '- [Sev] … \`path:line\`' lines; cannot say whether they are dispositioned" >&2
        else
            printf '  %-6s %s\n' "398" \
                "NOT ENUMERABLE — no findings list parsed (header-only or non-English verdict format); absence of a parseable list is NOT absence of findings" >&2
        fi
        return 0
    fi

    while IFS=$'\t' read -r sev path line title; do
        [ -n "$sev" ] || continue
        case "$sev" in Blocker|Major) ;; *) continue ;; esac
        n_major=$((n_major + 1))
        lo=$(( line > window ? line - window : 1 )); hi=$(( line + window ))

        blob="$("$gh" api "repos/${repo}/contents/${path}?ref=${head}" --jq '.content' 2>/dev/null \
            | base64 -d 2>/dev/null || true)"
        if [ -z "$blob" ]; then
            printf '  %-6s %s\n' "398" "UNREADABLE  ${path}:${line} — could not fetch at ${head:0:9} (not: 'no marker')" >&2
            continue
        fi

        # The marker must name THIS pr. "declined on #2983" on a finding for
        # #1753 is not a disposition.
        marker="$(printf '%s' "$blob" | sed -n "${lo},${hi}p" \
            | grep -oE '(KNOWN GAP|ACCEPTED RESIDUAL) \([^)]*declined on #'"${pr}"'\)' | head -1 || true)"
        if [ -n "$marker" ]; then
            n_disp=$((n_disp + 1))
            printf '  %-6s %s\n' "398" "DISPOSITIONED ${path}:${line} — ${marker}" >&2
        else
            n_unmarked=$((n_unmarked + 1))
            # A bare UNMARKED misleads in BOTH directions, so say which case it
            # is. Observed on #1753: the file carries
            # `KNOWN GAP (tiann/hapi#3118, declined on #1753)` at line 127 while
            # the finding cites 1122 — ~1000 lines away. Under the #398 rule the
            # marker must be at the finding's OWN cited site, so that is not a
            # disposition for THIS finding; but "no marker anywhere" and "the
            # author dispositioned something else in this file" are different
            # facts and lead to different operator decisions.
            local elsewhere
            elsewhere="$(printf '%s' "$blob" | grep -nE '(KNOWN GAP|ACCEPTED RESIDUAL) \([^)]*declined on #'"${pr}"'\)' \
                | head -1 | cut -d: -f1 || true)"
            if [ -n "$elsewhere" ]; then
                printf '  %-6s %s\n' "398" \
                    "UNMARKED    ${path}:${line} — no marker at the cited site; file DOES carry a 'declined on #${pr}' marker at line ${elsewhere} (~$(( line > elsewhere ? line - elsewhere : elsewhere - line )) lines away, so it dispositions a different finding) — ${title}" >&2
            else
                printf '  %-6s %s\n' "398" \
                    "UNMARKED    ${path}:${line} — no 'declined on #${pr}' marker at the cited site or anywhere in the file — ${title}" >&2
            fi
        fi
    done <<< "$findings"

    if [ "$n_major" -gt 0 ]; then
        printf '  %-6s %s\n' "398" \
            "summary: ${n_disp}/${n_major} Major+Blocker finding(s) dispositioned at their cited sites, ${n_unmarked} unmarked" >&2
    fi
    return 0
}
