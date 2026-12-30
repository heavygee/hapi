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

# MARKER PROXIMITY RULE — stated, not defaulted (risk 2).
#
# A #398 marker counts for a finding only if it sits at that finding's OWN cited
# site. "Site" needs a number, and the number must be argued, because both
# failure modes are real and were observed live:
#
#   #2983  marker 3 lines ABOVE the cited line        must COUNT
#   #1753  marker ~995 lines away in the same file    must NOT count
#
# ASYMMETRIC on purpose: these markers are comments that PRECEDE the code they
# excuse. A marker atop a function whose body is cited sits above the citation;
# a trailing note sits just below it. A symmetric window would have to be twice
# as wide upward to cover the same real cases, and every extra line downward is
# pure risk of capturing the NEXT declaration's marker.
#
# 25 up / 8 down: 25 covers a marker above a function signature when the finding
# cites a line inside that function; 8 covers a trailing note without reaching a
# following block. Neither number is sacred — but they are chosen, and a future
# change should move them for a stated reason rather than because a PR failed.
PDR_WINDOW_UP="${PDR_WINDOW_UP:-25}"
PDR_WINDOW_DOWN="${PDR_WINDOW_DOWN:-8}"

# pdr_marker_at_site BLOB PR LINE -> prints the marker, or empty
# Enforces `declined on #<this-pr>` (risk 3): a marker naming a DIFFERENT PR is
# someone else's disposition and must not release this one.
pdr_marker_at_site() {
    local blob="$1" pr="$2" line="$3" lo hi hit
    lo=$(( line > PDR_WINDOW_UP ? line - PDR_WINDOW_UP : 1 ))
    hi=$(( line + PDR_WINDOW_DOWN ))
    hit="$(printf '%s' "$blob" | sed -n "${lo},${hi}p" \
        | grep -oE '(KNOWN GAP|ACCEPTED RESIDUAL) \([^)]*declined on #'"${pr}"'\)' | head -1 || true)"
    printf '%s' "$hit"
}

# pdr_pointer_at_site BLOB PR LINE -> the `defect at <path>` clause, or empty
#
# #398 final form (2026-12-27):
#     // KNOWN GAP (tiann/hapi#NNNN, declined on #<pr>): defect at <path>[:<line>]
#
# REPORTED, NOT ENFORCED, and the distinction is load-bearing. The pointer clause
# is required only WHERE THE DEFECT LIVES ELSEWHERE, and the gate cannot tell
# when that is — locating a defect's true site requires understanding the defect.
# #2983's clean marker carries no pointer because the marker IS at the defect;
# blocking on the clause universally would fail it. By the ruling's own principle
# — a rule the gate cannot evaluate is not a rule — the gate verifies the part it
# can know (a cited-site marker naming the issue and the declining PR) and
# REPORTS the pointer so a human can see whether traceability is present.
#
# The LINE is optional and is deliberately NOT validated: line numbers drift, and
# `defect at foo.ts:46` becomes actively misleading once anything above it
# shifts, whereas a path alone stays true. Captured for display only.
#
# A POINTER MAY POINT AT ITSELF, and that is VALID — not a bug, not a redirect.
# `cursorStaleModelRemap.ts:46` carries `defect at cursorStaleModelRemap.ts`,
# naming its own file: the defect genuinely is there, and the literal clause is
# required for greppability regardless. The amendment's two roles — cited-site
# pointer and defect-site reasoning — collapse into ONE marker whenever the
# reviewer cites the defect directly, which is the common case.
#
# So do NOT "simplify" this by treating `defect at <path>` as meaning the defect
# is ELSEWHERE, or by comparing the pointer's path against the cited file and
# flagging a match. This function deliberately captures the clause as an opaque
# string and never interprets it. Both observed live on #1753 within one hour:
# a cross-file pointer (cursorModelsSharedCache.ts:1122 -> cursorStaleModelRemap.ts)
# and a self-referential one (cursorStaleModelRemap.ts:46 -> itself).
pdr_pointer_at_site() {
    local blob="$1" pr="$2" line="$3" lo hi
    lo=$(( line > PDR_WINDOW_UP ? line - PDR_WINDOW_UP : 1 ))
    hi=$(( line + PDR_WINDOW_DOWN ))
    printf '%s' "$blob" | sed -n "${lo},${hi}p" \
        | grep -oE 'defect at [^[:space:],)]+' | head -1 || true
}

# pdr_majors_dispositioned REPO PR HEAD BODY GH_BIN
#   0 = every Major/Blocker finding is dispositioned at its own cited site
#   1 = at least one Major/Blocker is NOT dispositioned
#   2 = findings NOT ENUMERABLE — caller MUST fail closed (risk 1)
#
# Risk 1 is the acceptance criterion, not a caveat. The 2026-11 header-only
# format carries no [Major] tags and a zh body spells its headings differently;
# both already defeated prose matching once and let an Approach rejection reach
# Ready-YES. "I could not parse findings" must never resolve to "nothing to
# disposition" — they lead to opposite decisions, and a gate that guesses is
# worse than one that refuses.
pdr_majors_dispositioned() {
    local repo="$1" pr="$2" head="$3" body="$4" gh="${5:-gh}"
    local findings sev path line title blob seen=0

    findings="$(_pdr_findings "$body")"
    [ -n "$findings" ] || return 2

    while IFS=$'\t' read -r sev path line title; do
        [ -n "$sev" ] || continue
        case "$sev" in Blocker|Major) ;; *) continue ;; esac
        seen=1
        blob="$("$gh" api "repos/${repo}/contents/${path}?ref=${head}" --jq '.content' 2>/dev/null \
            | base64 -d 2>/dev/null || true)"
        # Unreadable is NOT "no marker" and NOT "dispositioned" — it is unknown,
        # and unknown fails closed like any other thing this gate cannot verify.
        [ -n "$blob" ] || return 2
        [ -n "$(pdr_marker_at_site "$blob" "$pr" "$line")" ] || return 1
    done <<< "$findings"

    # Parsed a findings list but it contained no Major/Blocker: that is not this
    # function's business to pass — the caller's existing cleanliness checks own
    # that case. Report not-enumerable rather than inventing a verdict.
    [ "$seen" -eq 1 ] || return 2
    return 0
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
            local ptr
            ptr="$(pdr_pointer_at_site "$blob" "$pr" "$line")"
            if [ -n "$ptr" ]; then
                printf '  %-6s %s\n' "398" "DISPOSITIONED ${path}:${line} — ${marker} [${ptr}]" >&2
            else
                # No pointer clause. Fine when the marker sits at the defect
                # itself (#2983); a traceability gap when the defect is
                # elsewhere — which the gate cannot distinguish, so it says so
                # rather than ruling.
                printf '  %-6s %s\n' "398" "DISPOSITIONED ${path}:${line} — ${marker} [no 'defect at <path>' pointer — fine if the marker is AT the defect, a traceability gap if not]" >&2
            fi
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
