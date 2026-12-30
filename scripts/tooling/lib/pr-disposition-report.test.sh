#!/usr/bin/env bash
# Tests for the #398 disposition check.
#
# Live PRs validated this code first, but live cases DRIFT — tips move, bots
# re-review, markers get corrected (#1753 changed shape three times in two
# hours). These fixtures pin the behaviour so the acceptance bar survives that.
#
# Every case here is derived from a real observed artefact, not invented:
#   positive        #2983, marker AT the defect, no pointer clause
#   cross-pointer   #1753 after correction, cited site -> another file
#   self-pointer    #1753's defect site naming its own file
#   995-line gap    #1753 before correction — the case that killed anywhere-matching
#   wrong PR        risk 3
#   not enumerable  risk 1 — the acceptance criterion
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=pr-disposition-report.sh
. "$HERE/pr-disposition-report.sh"

PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); }
no() { FAIL=$((FAIL+1)); printf 'FAIL: %s\n  want=%s got=%s\n' "$1" "$2" "$3" >&2; }
eq() { [ "$2" = "$3" ] && ok || no "$1" "$2" "$3"; }

# A fake gh: serves FIXTURE_BLOB base64-encoded, so no network and no real repo.
FIXTURE_BLOB=""
fake_gh() { printf '%s' "$FIXTURE_BLOB" | base64 -w0 2>/dev/null || printf '%s' "$FIXTURE_BLOB" | base64; }

mk_body() { printf -- '- [%s] %s — `%s:%s`\n' "$1" "$2" "$3" "$4"; }

# --- marker at site ---------------------------------------------------------
FIXTURE_BLOB="$(printf 'a\nb\n// ACCEPTED RESIDUAL (declined on #2983): reason\nconst x = 1\n')"
eq "marker 1 line above the citation counts" \
   "ACCEPTED RESIDUAL (declined on #2983)" "$(pdr_marker_at_site "$FIXTURE_BLOB" 2983 4)"

# risk 3 — a marker naming ANOTHER pr must not release this one
eq "marker naming a different PR does not count" \
   "" "$(pdr_marker_at_site "$FIXTURE_BLOB" 1753 4)"

# risk 2 — the 995-line case that killed anywhere-in-file matching
FAR="$(printf '// KNOWN GAP (tiann/hapi#3125, declined on #1753): other finding\n'; for i in $(seq 1 60); do printf 'line %s\n' "$i"; done)"
eq "marker far outside the window does not count" \
   "" "$(pdr_marker_at_site "$FAR" 1753 58)"
eq "same marker DOES count for a citation near it" \
   "KNOWN GAP (tiann/hapi#3125, declined on #1753)" "$(pdr_marker_at_site "$FAR" 1753 3)"

# --- pointer clause: reported, never interpreted ----------------------------
FIXTURE_BLOB="$(printf '// KNOWN GAP (tiann/hapi#3125, declined on #1753): defect at cursorStaleModelRemap.ts\ncode\n')"
eq "cross-file pointer is captured" \
   "defect at cursorStaleModelRemap.ts" "$(pdr_pointer_at_site "$FIXTURE_BLOB" 1753 2)"

# a pointer naming its OWN file is valid, not a redirect and not an error
FIXTURE_BLOB="$(printf '// KNOWN GAP (tiann/hapi#3125, declined on #1753): defect at self.ts\ncode\n')"
eq "self-referential pointer is captured, not rejected" \
   "defect at self.ts" "$(pdr_pointer_at_site "$FIXTURE_BLOB" 1753 2)"

# a clean marker with NO pointer must still be dispositioned (#2983's shape)
FIXTURE_BLOB="$(printf '// ACCEPTED RESIDUAL (declined on #2983): the walk below\ncode\n')"
eq "absent pointer is not an error" "" "$(pdr_pointer_at_site "$FIXTURE_BLOB" 2983 2)"
eq "absent pointer still yields a marker" \
   "ACCEPTED RESIDUAL (declined on #2983)" "$(pdr_marker_at_site "$FIXTURE_BLOB" 2983 2)"

# --- the three verdict states ----------------------------------------------
FIXTURE_BLOB="$(printf '// ACCEPTED RESIDUAL (declined on #2983): reason\nconst x = 1\n')"
pdr_majors_dispositioned "o/r" 2983 "sha" "$(mk_body Major "t" "f.ts" 2)" fake_gh; rc=$?
eq "state 0: Major dispositioned at its cited site" "0" "$rc"

pdr_majors_dispositioned "o/r" 1753 "sha" "$(mk_body Major "t" "f.ts" 2)" fake_gh; rc=$?
eq "state 1: marker names another PR -> undispositioned" "1" "$rc"

# risk 1 — the acceptance criterion. Header-only / non-English verdicts carry no
# parseable findings; that must NEVER read as "nothing to disposition".
pdr_majors_dispositioned "o/r" 1753 "sha" '**⚠️ Needs changes** (1 Major)' fake_gh; rc=$?
eq "state 2: Major tags but no parseable citations -> fail closed" "2" "$rc"

pdr_majors_dispositioned "o/r" 1753 "sha" '**⚠️ 需要调整** 代码实现' fake_gh; rc=$?
eq "state 2: non-English header-only body -> fail closed" "2" "$rc"

# a findings list with only Minors is not this function's verdict to give
pdr_majors_dispositioned "o/r" 1753 "sha" "$(mk_body Minor "t" "f.ts" 2)" fake_gh; rc=$?
eq "state 2: findings parsed but no Major/Blocker -> defer, do not pass" "2" "$rc"

# unreadable file is UNKNOWN, not "no marker" and not "dispositioned"
unreadable_gh() { printf ''; }
pdr_majors_dispositioned "o/r" 2983 "sha" "$(mk_body Major "t" "f.ts" 2)" unreadable_gh; rc=$?
eq "state 2: cited file unreadable -> fail closed" "2" "$rc"

# --- parser anchoring -------------------------------------------------------
# #2983's prose body cites paths in running text; a bare path grep would report
# narrative citations as findings.
PROSE="$(printf -- '- web/src/components/SessionList.tsx:1021 groups by machine.\n- [Major] Real finding — `cli/src/x.ts:7`\n')"
eq "prose citations are not parsed as findings" \
   "1" "$(_pdr_findings "$PROSE" | wc -l | tr -d ' ')"
eq "the real finding is the one parsed" \
   "cli/src/x.ts" "$(_pdr_findings "$PROSE" | cut -f2)"

printf 'pr-disposition-report: %s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
