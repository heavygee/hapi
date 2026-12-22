#!/usr/bin/env bash
# pr-emoji-core — pure functions for HAPI PR-watcher emoji classification, title
# rewriting, and ping policy. NO network, NO hub, NO gh: everything here takes
# explicit inputs so it can be unit-tested (scripts/tooling/lib/pr-emoji-core.test.sh).
#
# Sourced by:
#   scripts/tooling/hapi-pr-emoji-batch.sh    (gh I/O → calls pec_decide_emoji)
#   scripts/tooling/hapi-meta-daily.sh         (orchestrator → ping policy + state)
#   (hapi-pr-session-emoji.sh is a removed stub — no longer sources this)
#
# Emoji contract (canonical YAML: config/pr-chip-states.yaml; docs/operator/AGENTS.md):
#   ✅  open PR, CI green, 0 threads, bot clean, mergeable — wait on tiann
#   🔁  CI/bot in flight, or thread/CI data momentarily unavailable — retry
#   ⚠️  needs work — failing CI, *current* open threads, bot findings, rebase, or closed-unmerged
#                     (outdated unresolved threads do not count — #847 false ⚠️)
#   📝  pre-PR — tracked number, no open PR on upstream yet; OR open draft PR
#                 (draft must never classify green — heavygee/hapi#127)
#   🔧  merged — clean up soup/worktree/branch/archive still owed (sticky ping)
#   🧹  complete — fully cleaned by estate predicates; babysit ended (never ping)
#   🛑  needs_operator / babysit.hold — human maintainer comment; operator ack only
#       (never hourly-ping the coding peer; rank 7 beats ⚠️ and ?)
#   ?   UNKNOWN — GitHub data unavailable this run; caller MUST NOT rename/ping on this
#
# Lives on fork main under scripts/tooling/lib/ — commit here; never hand-edit driver.

# ---------------------------------------------------------------------------
# Title helpers
# ---------------------------------------------------------------------------

pec_trim_ws() {
    local s="$1"
    s="${s#"${s%%[![:space:]]*}"}"
    s="${s%"${s##*[![:space:]]}"}"
    # Drop a dangling VS16 (U+FE0F) left behind after emoji strip.
    while [[ "$s" == $'\xEF\xB8\x8F'* ]]; do
        s="${s#$'\xEF\xB8\x8F'}"
        s="${s#"${s%%[![:space:]]*}"}"
    done
    printf '%s' "$s"
}

pec_strip_leading_emojis() {
    local s="$1"
    while true; do
        case "$s" in
            ✅*) s="${s#✅}" ;;
            🔁*) s="${s#🔁}" ;;
            ⚠️*) s="${s#⚠️}" ;;
            📝*) s="${s#📝}" ;;
            🔧*) s="${s#🔧}" ;;
            🧹*) s="${s#🧹}" ;;
            🛑*) s="${s#🛑}" ;;
            "?"*) s="${s#\?}" ;;
            *) break ;;
        esac
        s="$(pec_trim_ws "$s")"
    done
    printf '%s' "$s"
}

pec_normalize_title_base() {
    local s="$1"
    s="$(pec_trim_ws "$s")"
    while [[ "$s" == *"  "* ]]; do
        s="${s//  / }"
    done
    printf '%s' "$s"
}

# Extract PR / Peer numbers (3-4 digits) from a session title. Prints one per line.
# Handles: "PR #941:", "pr#923", "PR #941/#923:", "PR: 941", "Peer #1100:".
#
# The 3-digit floor is DELIBERATE scope protection: peer/overseer sessions carry
# internal workstream refs like "W1.6 provenance (#22)" whose 1-2 digit numbers
# would otherwise cross-wire to unrelated upstream tiann/hapi PRs of the same
# number. Upstream PRs relevant to this fork are all 3-4 digits. For a rare
# low-numbered upstream PR (#48, #75) use `--pr <N>` explicitly.
#
# HARD RULE (2026-08-06 Sparling incident): NEVER match bare `#NNN`.
# Titles like "Module 02: support case schema #395" (non-HAPI monorepos) must
# NOT latch Meta onto tiann/hapi PR 395. Daily Meta discovery ignores titles
# entirely (github_pr chips only); this helper remains for tests / backfill /
# strip helpers. Chip backfill: pec_extract_linked_pr_numbers.
pec_extract_pr_numbers() {
    local name="$1"
    local re_multi re_peer
    re_multi='[Pp][Rr][[:space:]]*#([0-9]{3,4})/#([0-9]{3,4})'
    re_peer='[Pp]eer[[:space:]#:]*#?([0-9]{3,4})'
    if [[ "$name" =~ [Pp][Rr][[:space:]]*#?([0-9]{3,4}):[[:space:]]*#?([0-9]{3,4}) ]]; then
        echo "${BASH_REMATCH[1]}"; echo "${BASH_REMATCH[2]}"; return
    fi
    if [[ "$name" =~ [Pp][Rr][[:space:]]*#?([0-9]{3,4})[[:space:]]+#?([0-9]{3,4}): ]]; then
        echo "${BASH_REMATCH[1]}"; echo "${BASH_REMATCH[2]}"; return
    fi
    if [[ "$name" =~ $re_multi ]]; then
        echo "${BASH_REMATCH[1]}"; echo "${BASH_REMATCH[2]}"; return
    fi
    if [[ "$name" =~ [Pp][Rr]:[[:space:]]*#?([0-9]{3,4}) ]]; then
        echo "${BASH_REMATCH[1]}"; return
    fi
    local first
    first="$(printf '%s' "$name" | grep -oiE '[Pp][Rr][[:space:]]*#?[0-9]{3,4}' | head -1 | grep -oE '[0-9]{3,4}' || true)"
    [[ -n "$first" ]] && { echo "$first"; return; }
    if [[ "$name" =~ $re_peer ]]; then
        echo "${BASH_REMATCH[1]}"; return
    fi
    # No bare #NNN fallback. Empty stdout + exit 0 (pipefail-safe).
    return 0
}

# True if session cwd is inside the HAPI estate (mirror / worktrees / driver).
# Non-HAPI paths (Sparling, YAACC, server-setup, …) must never receive Meta
# merge-wave cleanup pings from title scrapes.
pec_path_is_hapi_estate() {
    local path="${1:-}"
    [[ -z "$path" ]] && return 1
    case "$path" in
        */coding/hapi|*/coding/hapi/*) return 0 ;;
        *) return 1 ;;
    esac
}

# Explicit pull-request markers only (ADR D6 backfill / chip identity).
# Ignores Peer #N (issue/workstream) and bare #N (issue mentions in titles).
pec_extract_linked_pr_numbers() {
    local name="$1"
    local re_multi
    re_multi='[Pp][Rr][[:space:]]*#([0-9]{3,4})/#([0-9]{3,4})'
    if [[ "$name" =~ [Pp][Rr][[:space:]]*#?([0-9]{3,4}):[[:space:]]*#?([0-9]{3,4}) ]]; then
        echo "${BASH_REMATCH[1]}"; echo "${BASH_REMATCH[2]}"; return
    fi
    if [[ "$name" =~ [Pp][Rr][[:space:]]*#?([0-9]{3,4})[[:space:]]+#?([0-9]{3,4}): ]]; then
        echo "${BASH_REMATCH[1]}"; echo "${BASH_REMATCH[2]}"; return
    fi
    if [[ "$name" =~ $re_multi ]]; then
        echo "${BASH_REMATCH[1]}"; echo "${BASH_REMATCH[2]}"; return
    fi
    if [[ "$name" =~ [Pp][Rr]:[[:space:]]*#?([0-9]{3,4}) ]]; then
        echo "${BASH_REMATCH[1]}"; return
    fi
    local first
    first="$(printf '%s' "$name" | grep -oiE '[Pp][Rr][[:space:]]*#?[0-9]{3,4}' | head -1 | grep -oE '[0-9]{3,4}' || true)"
    [[ -n "$first" ]] && echo "$first"
    return 0
}

# Strip leading "PR #N:" / "PR #N/#M:" markers from a title.
# Chip owns PR identity (ADR D8+) — titles should be workstream-only once chipped.
# Does NOT strip "Peer #N:" (issue/workstream incubating titles stay until issue chips exist).
pec_strip_pr_number_prefixes() {
    local s="$1" prev
    s="$(pec_trim_ws "$(pec_strip_leading_emojis "$s")")"
    while true; do
        prev="$s"
        if [[ "$s" =~ ^[Pp][Rr][[:space:]]*#[0-9]{3,4}/#[0-9]{3,4}:[[:space:]]*(.*)$ ]]; then
            s="${BASH_REMATCH[1]}"
        elif [[ "$s" =~ ^[Pp][Rr][[:space:]]*#[0-9]{3,4}:[[:space:]]*(.*)$ ]]; then
            s="${BASH_REMATCH[1]}"
        elif [[ "$s" =~ ^pr#[0-9]{3,4}:[[:space:]]*(.*)$ ]]; then
            s="${BASH_REMATCH[1]}"
        elif [[ "$s" =~ ^[Pp][Rr][[:space:]]*#[0-9]{3,4}[[:space:]]+(.*)$ ]]; then
            s="${BASH_REMATCH[1]}"
        elif [[ "$s" =~ ^[Pp][Rr]:[[:space:]]*#?[0-9]{3,4}[[:space:]]*:?[[:space:]]*(.*)$ ]]; then
            s="${BASH_REMATCH[1]}"
        else
            break
        fi
        s="$(pec_trim_ws "$s")"
        [[ "$s" == "$prev" || -z "$s" ]] && break
    done
    printf '%s' "$s"
}

# Strip emoji + "PR #N:" / "Peer #N:" marker from a title, returning the base label.
pec_title_base_from() {
    local name="$1" pr="$2" base marker
    name="$(pec_strip_leading_emojis "$name")"
    for marker in "PR #${pr}:" "pr#${pr}:" "PR #${pr} " "pr#${pr} " \
        "PR: ${pr}:" "PR: ${pr} " "PR:${pr}:" "PR:${pr} " \
        "Peer #${pr}:" "peer #${pr}:"; do
        if [[ "$name" == *"$marker"* ]]; then
            base="${name##*"$marker"}"
            base="$(pec_normalize_title_base "$(pec_trim_ws "$base")")"
            [[ "$base" == [Pp]eer[[:space:]#]*#"${pr}"*:* ]] && base="${base#*:}" && base="$(pec_normalize_title_base "$(pec_trim_ws "$base")")"
            printf '%s' "$base"
            return
        fi
    done
    pec_normalize_title_base "$(pec_trim_ws "$name")"
}

pec_title_base_multi_from() {
    local name="$1" p1="$2" p2="$3" base marker
    name="$(pec_strip_leading_emojis "$name")"
    for marker in "PR #${p1}/#${p2}:" "pr#${p1}/${p2}:" "PR #${p1}/#${p2} " "pr#${p1}/${p2} " \
        "PR #${p1} #${p2}:" "pr#${p1} #${p2}:" \
        "PR #${p1}: #${p2}:" "pr#${p1}: #${p2}:"; do
        if [[ "$name" == *"$marker"* ]]; then
            base="${name##*"$marker"}"
            pec_normalize_title_base "$(pec_trim_ws "$base")"
            return
        fi
    done
    pec_title_base_from "$name" "$p1"
}

# Build a canonical single-PR title. pre_pr=1 → "📝Peer #N:", else "<emoji>PR #N:".
# LEGACY: Meta no longer writes status emoji into titles (ADR D8 — chip owns health).
# Kept for unit tests (legacy title helpers; Meta no longer retitles with emoji).
pec_build_title() {
    local emoji="$1" pr="$2" base="$3" pre_pr="${4:-0}"
    base="$(pec_title_base_from "$base" "$pr")"
    [[ -n "$base" ]] || base="session"
    if [[ "$pre_pr" == "1" ]]; then
        echo "${emoji}Peer #${pr}: ${base}"
    else
        echo "${emoji}PR #${pr}: ${base}"
    fi
}

# Severity ordering — higher rank wins when a session tracks multiple PRs.
pec_emoji_rank() {
    case "$1" in
        🛑) echo 7 ;;
        "?") echo 6 ;;
        ⚠️) echo 5 ;;
        🔁) echo 4 ;;
        ✅) echo 3 ;;
        📝) echo 2 ;;
        🔧) echo 1 ;;
        🧹) echo 0 ;;
        *) echo 0 ;;
    esac
}

pec_worst_emoji() {
    local a="$1" b="$2"
    if [[ "$(pec_emoji_rank "$a")" -ge "$(pec_emoji_rank "$b")" ]]; then
        echo "$a"
    else
        echo "$b"
    fi
}

# pec_estate_code_from_emoji <emoji> → babysit.* / peer.incubating (estate display keys)
# Protocol no longer stores Meta status enums — chip terms come from pr-chip-display.json.
pec_estate_code_from_emoji() {
    case "$1" in
        ✅) printf 'babysit.green' ;;
        🔁) printf 'babysit.pending' ;;
        ⚠️) printf 'babysit.needs_work' ;;
        📝) printf 'peer.incubating' ;;
        🔧) printf 'babysit.merged' ;;
        🧹) printf 'babysit.complete' ;;
        🛑) printf 'babysit.hold' ;;
        *) printf '' ;;
    esac
}

# pec_status_from_emoji — LEGACY alias for unit tests; prefer pec_estate_code_from_emoji.
# Maps emoji → protocol GithubPrStatus (written to externalRefs.status).
pec_status_from_emoji() {
    case "$1" in
        ✅) printf 'clean' ;;
        🔁) printf 'pending' ;;
        ⚠️) printf 'needs_work' ;;
        📝) printf 'pre_pr' ;;
        🔧) printf 'merged' ;;
        🧹) printf 'complete' ;;
        🛑) printf 'needs_operator' ;;
        *) printf 'unknown' ;;
    esac
}

# pec_count_chip_unresolved_threads <json-array-of-thread-nodes>
# Count threads that should block chip ✅: unresolved AND not outdated.
# True when a bot review body indicates a clean **Findings** section.
# Never match bare "- None." globally — Codex puts that under **Questions**
# even when **Findings** still has [Major] (#1108 attach-time false ✅).
# HAPI Bot clean variants include "- None.", "- None at the current head.",
# "No Blocker, Major, Minor, or Nit findings…" (#1400 false ⚠️), and
# "No reportable issues found…" (align with hapi-pr-status CLEAN_REGEX; #1821 false ⚠️).
# "No reportable code issues found" / "No additional actionable…" (#1163 Codex v2).
# An attestation names the head it was given to. `cold-review-clean` means "a
# human read THIS diff", so a push after the label lands invalidates it exactly
# as a new commit invalidates a bot verdict. Nothing on GitHub strips the label
# on push, so the chip has to notice.
#
# Observed on tiann/hapi#945: labelled 2026-11-20T04:12:22Z, then force-pushed
# at 05:07:38Z and pushed again at 05:18:42Z. The chip read ✅ "full green -
# self-merge eligible (dogfooded; window elapsed)" on a tip that neither the
# bot nor a human had ever looked at — the same stale-attestation defect the
# bot-verdict gate fixes, one level up, and let through by that gate's own
# __LABEL__ exemption.
#
# Returns 0 (stale) when the head is newer than the attestation. Both args are
# ISO-8601 UTC. Unknown/empty either side → NOT stale: absence of evidence that
# it moved is not evidence that it did, and this must not invent a downgrade.
pec_attestation_is_stale() {
    local label_iso="${1:-}" head_iso="${2:-}"
    [[ -n "$label_iso" && -n "$head_iso" ]] || return 1
    # ISO-8601 UTC with a fixed shape sorts lexically, so no date(1) needed.
    [[ "$head_iso" > "$label_iso" ]]
}

# pec_sha_tip_match HEAD REVIEWED → 0 when either is a prefix of the other.
# Codex "Reviewed commit" lines are often 10 hex chars; GraphQL headRefOid is
# 40. Exact `[[ "$bot_commit" != "$head_oid" ]]` then falsely marks tip-matched
# receipts stale (heavygee/hapi#389, 2026-12-18). Same both-directions rule as
# pec_codex_fork_verdict_from_comments tip_match and hapi-pr-status.sh.
# Sentinels "-" / "__LABEL__" never match. Sub-7-char strings refused (too short
# to be a git short SHA in this estate's contract).
pec_sha_tip_match() {
    local head="${1:-}" reviewed="${2:-}"
    [[ -n "$head" && -n "$reviewed" ]] || return 1
    [[ "$reviewed" == "-" || "$reviewed" == "__LABEL__" ]] && return 1
    [[ ${#head} -ge 7 && ${#reviewed} -ge 7 ]] || return 1
    [[ "$head" == "$reviewed"* || "$reviewed" == "$head"* ]]
}

# pec_bot_verdict_rejects <body>
# Exit 0 when codex-verdict-parse.mjs positively identifies a NON-clean verdict,
# in any language. Used as a veto, so a wrong answer here can only block a merge,
# never allow one.
#
# Scoping decision, stated because it is the arguable part: this vetoes on a
# rejecting VERDICT (parser recognised one and it is not `pass`), NOT on the
# parser's `clean` flag, and a body the parser cannot parse falls through to the
# English logic rather than vetoing.
#
# Delegating to `clean` — the obvious wiring, and what was recommended — was
# measured and REGRESSED a case: the parser fails closed to clean=false on a
# headline with no stage lines (its own test covers "headline only, no stages"),
# so `**✅ All stages passed**` + `**Findings** - None.` flipped from CLEAN to
# not-clean. That is the parser being correctly strict about verifying stages,
# but inheriting it here would make previously-passing clean bodies reject.
# Vetoing on the verdict closes the demonstrated hole — a needs_changes verdict
# scored clean — and inherits none of the parser's extra strictness.
# Full fail-closed (veto on every parse failure) is the stricter option, and for a
# merge gate that is normally right — but this helper is shared with the chip and
# runs on every review body, so a format the parser does not yet know would turn
# every PR not-clean and make gate 4 unpassable. A gate that never passes gets
# worked around, which is worse than one that is strict. The demonstrated hole is
# closed either way, because zh verdicts ARE parsed.
# pec_bot_verdict_clean BODY → 0 when the structured parser says this verdict
# both PARSED and is CLEAN. Exit 1 on reject, on an unparseable body, or when
# node / the parser is unavailable.
#
# NOT the negation of pec_bot_verdict_rejects. That helper returns 1 for BOTH
# "pass" and "unparsed" — deliberately, per the note above — so
# `! pec_bot_verdict_rejects` would score a body the parser could not read as
# clean, i.e. fail OPEN on exactly the input you know least about. Gating on
# parseOk is what keeps this one fail-CLOSED. The two helpers therefore lean the
# same way (toward "not clean") from opposite directions, which is the point.
#
# Prefer this over grepping a body for English clean-phrases: those alternations
# are ASCII/English-only, so a zh verdict scores zero against them regardless of
# what it actually says.
pec_bot_verdict_clean() {
    local body="$1" lib_dir parser out
    [[ -n "$body" ]] || return 1
    lib_dir="${BASH_SOURCE[0]%/*}"
    parser="$lib_dir/codex-verdict-parse.mjs"
    [[ -f "$parser" ]] || return 1
    command -v node >/dev/null 2>&1 || return 1
    out="$(printf '%s' "$body" | HAPI_VERDICT_PARSER="$parser" node --input-type=module -e '
        import { pathToFileURL } from "node:url";
        const { parseCodexVerdict } = await import(pathToFileURL(process.env.HAPI_VERDICT_PARSER).href);
        let b = "";
        process.stdin.setEncoding("utf8");
        for await (const c of process.stdin) b += c;
        const r = parseCodexVerdict(b);
        if (!r || !r.parseOk) { console.log("unparsed"); }
        else if (r.verdict === "pass" && r.clean === true) { console.log("clean"); }
        else { console.log("notclean"); }
    ' 2>/dev/null)" || return 1
    [[ "$out" == "clean" ]]
}

pec_bot_verdict_rejects() {
    local body="$1" lib_dir parser out
    [[ -n "$body" ]] || return 1
    lib_dir="${BASH_SOURCE[0]%/*}"
    parser="$lib_dir/codex-verdict-parse.mjs"
    [[ -f "$parser" ]] || return 1
    command -v node >/dev/null 2>&1 || return 1
    out="$(printf '%s' "$body" | HAPI_VERDICT_PARSER="$parser" node --input-type=module -e '
        import { pathToFileURL } from "node:url";
        const { parseCodexVerdict } = await import(pathToFileURL(process.env.HAPI_VERDICT_PARSER).href);
        let b = "";
        process.stdin.setEncoding("utf8");
        for await (const c of process.stdin) b += c;
        const r = parseCodexVerdict(b);
        if (!r || !r.verdict) { console.log("unparsed"); }
        else { console.log(r.verdict === "pass" ? "pass" : "reject"); }
    ' 2>/dev/null)" || return 1
    [[ "$out" == "reject" ]]
}

pec_bot_body_findings_clean() {
    local body="$1" findings stripped
    # An EXPLICIT verdict outranks findings-section shape. The 2026-11 review
    # format states its verdict in the header ("**⚠️ Needs changes**") and per
    # section ("**Approach — Needs changes**"), carries NO `[Major]` tags, and
    # may omit **Findings** entirely. The findings logic below reads a missing
    # section as an empty one and returns clean — so a Needs-changes review
    # scored ✅ "full green" on tiann/hapi#2147 round 9 while the PR also wore
    # GitHub's own `codex-review:changes` label. Absence of a findings list is
    # not absence of objections.
    if printf '%s' "$body" | grep -qE \
        '^\*\*[^*]*Needs changes|[—-][[:space:]]*Needs changes'; then
        return 1
    fi
    # LANGUAGE-INDEPENDENT VETO (2026-12-09). Every check in this function reads
    # ENGLISH prose, so the #2147 fix above is blind on the language axis — and
    # we do not choose the language, the bot sets result.language itself.
    # Reproduced by execution:
    #   zh '**⚠️ 需要调整** … **实现方向 — 需要调整** … **代码实现 — 未评审**'
    #     -> this function returned CLEAN
    #   the same body in English -> not-clean   (so the function works; the hole
    #                                            is specifically the language)
    # Path: the zh headline misses the Needs-changes grep, misses the English
    # "no findings" allowlist, then the awk below looks for a literal
    # **Findings** heading that a zh body spells 代码实现, extracts nothing, and
    # `[[ -z "$stripped" ]] && return 0` reads empty findings as clean. That is
    # exactly the stage rejection that carries NO findings — the shape the bot
    # emits when requirement/approach fails, which appeared 23 of 23 times in the
    # archive_peer postmortem. hapi-pr-merge-gate.sh calls this as its final
    # verdict test, so a zh Approach rejection could reach Ready-YES with the bot
    # actively rejecting the PR.
    # This veto can only make the answer STRICTER: it never turns not-clean into
    # clean. Deliberately NOT fully fail-closed on unparseable bodies — see
    # pec_bot_verdict_rejects.
    if pec_bot_verdict_rejects "$body"; then
        return 1
    fi
    if printf '%s' "$body" | grep -qiE \
        'No findings|No high-confidence|No issues found|No reportable (code )?issues|No additional actionable|No actionable|Didn.t find any|No new issues found|No Blocker, Major, Minor, or Nit findings|No Blocker[[:space:]].*findings|None at the current head'; then
        return 0
    fi
    findings="$(printf '%s' "$body" | awk '
        BEGIN { p = 0 }
        /^\*\*Findings\*\*/ { p = 1; next }
        /^\*\*[A-Za-z]/ { if (p) exit }
        p { print }
    ')"
    stripped="$(printf '%s' "$findings" | sed '/^[[:space:]]*$/d')"
    [[ -z "$stripped" ]] && return 0
    # Findings block must be only clean None lines (no other bullets).
    if printf '%s\n' "$stripped" | grep -qvE \
        '^[[:space:]]*(-[[:space:]]*)?None(\.|[[:space:]]+at[[:space:]]+the[[:space:]]+current[[:space:]]+head\.?)?[[:space:]]*$'; then
        return 1
    fi
    return 0
}

# Outdated unresolved bot Majors left open after tip fixes (#847) must not
# force ⚠️ when Findings:None + CI green on current head.
# Stdin or $1: JSON array like [{"isResolved":false,"isOutdated":true}, ...]
# Prints integer count on stdout.
pec_count_chip_unresolved_threads() {
    local json="${1:-}"
    if [[ -z "$json" ]]; then
        json="$(cat)"
    fi
    printf '%s' "$json" | jq '
        if type != "array" then 0
        else
          [.[] | select((.isResolved == false) and (.isOutdated != true))] | length
        end
    '
}

# pec_emoji_from_status <status> → emoji
pec_emoji_from_status() {
    case "$1" in
        clean) printf '✅' ;;
        pending) printf '🔁' ;;
        needs_work) printf '⚠️' ;;
        pre_pr) printf '📝' ;;
        merged) printf '🔧' ;;
        complete) printf '🧹' ;;
        needs_operator) printf '🛑' ;;
        *) printf '?' ;;
    esac
}

pec_leading_emoji() {
    local s="$1"
    case "$s" in
        ✅*) echo "✅" ;;
        🔁*) echo "🔁" ;;
        ⚠️*) echo "⚠️" ;;
        📝*) echo "📝" ;;
        🔧*) echo "🔧" ;;
        🧹*) echo "🧹" ;;
        🛑*) echo "🛑" ;;
        "?"*) echo "?" ;;
        *) echo "" ;;
    esac
}

# ---------------------------------------------------------------------------
# Classification decision (pure) — inputs are booleans (0/1) + thread count.
#
# Usage:
#   pec_decide_emoji EXISTS MERGED CLOSED CHECKS_OK CHECKS_PENDING CHECKS_SEEN \
#                    THREADS_N BOT_CLEAN BOT_MAJOR BOT_HAS_BODY MERGE_BAD DATA_UNAVAILABLE \
#                    [REVIEW_CHANGES_REQUESTED] [SUPERSEDED_HINT] [CRC_ATTESTED]
#   → prints "<emoji>\t<action>"
#
# THREADS_N: >=0 actionable unresolved count (caller excludes isOutdated — #847), -1 = unavailable.
# REVIEW_CHANGES_REQUESTED: 1 when GraphQL reviewDecision == CHANGES_REQUESTED.
# SUPERSEDED_HINT: 1 when caller detected empty-vs-main / absorber merge (close as superseded).
# ---------------------------------------------------------------------------

# The single inherited-CI action string, exposed so a caller can RECOGNISE it
# without keeping a second copy of the text — two copies drift the moment
# either is reworded, and the recogniser failing silently would restore the
# peer nag this exists to stop.
pec_checks_inherited_action() {
    printf '%s' "CI red on the base too — not this PR's to fix; recheck when base is green"
}

# pec_is_cold_review_stage TITLE [BODY] → rc 0 if this is a fork cold-review
# stage PR (Codex pass; lands via a *new* PR on tiann/hapi, not fork main).
#
# Canon matches hapi-fork-codex-debt.sh: title starts with `[cold-review]` OR
# body contains `Not for merge`. Do NOT key off the `cold-review-stage` label —
# measured 2026-12-17 across 62 open fork PRs that label covers 1/7 stages.
# Shared so callers stop re-deciding the rule.
pec_is_cold_review_stage() {
    local title body
    title="$(pec_trim_ws "${1:-}")"
    body="${2:-}"
    [[ "$title" == "[cold-review]"* ]] && return 0
    [[ "$body" == *"Not for merge"* ]] && return 0
    return 1
}

# pec_codex_fork_verdict_from_comments COMMENTS_JSON [HEAD_SHA]
# Pick the fork Codex verdict body for chip scoring. Prefer the EXPLICIT
# artefact (codex-review-receipt / Reviewed commit / codex-review-state:v1)
# over created_at ordering — the connector rewrites tracker comments in place
# (heavygee/hapi#389: created_at 2026-12-11, updated_at seven days later with
# the current tip SHA). created_at|last then returns a stale receipt while the
# live verdict sits in the rewrite. Match the artefact (same shape as
# hapi-pr-status.sh), tip-match Reviewed commit / commit_sha to HEAD when
# known, fall back to ordering only when no verdict artefact exists.
# Prints: "<commit_or_->\n<body>"  (commit enables the classify_one staleness gate)
pec_codex_fork_verdict_from_comments() {
    local comments_json="${1-}" head="${2:-}"
    [[ -n "$comments_json" ]] || { printf '%s\n' "-" ""; return 0; }
    printf '%s' "$comments_json" | jq -r --arg head "$head" '
        def is_codex:
            ((.user.login // "") | test("chatgpt-codex-connector"));
        def body: (.body // "");
        def has_receipt: (body | test("codex-review-receipt"));
        def has_state: (body | test("codex-review-state:v1"));
        def has_reviewed: (body | test("Reviewed commit"));
        def is_verdict: (has_receipt or has_state or has_reviewed);
        def reviewed_sha:
            # jq 1.6: no ?. — use try/catch. Prefer Reviewed commit prose, else
            # codex-review-state commit_sha JSON.
            (body
             | (try (capture("Reviewed commit:\\*{0,2}\\s*`(?<s>[0-9a-f]{7,40})`"; "i") | .s) catch null)
               // (try (capture("\"commit_sha\"\\s*:\\s*\"(?<s>[0-9a-f]{40})\""; "i") | .s) catch null)
               // null);
        def tip_match($sha):
            ($sha != null)
            and (($head | length) >= 7)
            and (
                ($head | startswith($sha))
                or ($sha | startswith($head[0:($sha | length)]))
            );
        def at: (.updated_at // .created_at // "");
        # Prefer explicit receipt / Reviewed commit over state-only rewrite;
        # within that class, newest at (updated_at so in-place rewrites win).
        def pick_preferred:
            (map(select(has_receipt or has_reviewed)) | sort_by(at) | reverse | .[0])
            // (sort_by(at) | reverse | .[0]);
        (map(select(is_codex)) // []) as $all
        | ($all | map(select(is_verdict)) // []) as $verdicts
        | (
            if ($verdicts | length) == 0 then
                ($all | sort_by(.created_at) | last // null)
            elif ($head | length) >= 7 then
                ($verdicts
                 | map(. + {sha: reviewed_sha})
                 | map(select(.sha != null and tip_match(.sha)))
                ) as $matched
                | if ($matched | length) > 0 then
                    ($matched | pick_preferred)
                  else
                    ($verdicts | pick_preferred)
                  end
            else
                ($verdicts | pick_preferred)
            end
          ) as $pick
        | if $pick == null then
            "-\n"
          else
            (($pick | reviewed_sha) // "-") + "\n" + ($pick.body // "")
          end
    '
}

# pec_tsv_undash S → empty string if S is the empty-field sentinel "-", else S.
# Pair with emitters that write "-" for empty optional TSV fields. bash `read`
# with IFS=$'\t' collapses consecutive tabs (tab is IFS *whitespace*), so a
# blank labels or body field shifts title into body and leaves title empty —
# which made pec_is_cold_review_stage see '' '' and fall through to the generic
# "rebase (merge state dirty)" on unlabeled stage PRs (heavygee/hapi#393,
# 2026-12-17). Same class as _fetch_review_signals' "-" sentinel.
pec_tsv_undash() {
    local s="${1-}"
    if [[ "$s" == "-" ]]; then
        printf ''
    else
        printf '%s' "$s"
    fi
}

# pec_pr_classify_row_parse TSV_LINE
# Parses the 8-field classify_one PR row (state, merged, merge_state, head_ref,
# draft, labels, body, title). Optional empties MUST already be "-" in the
# line. Prints eight lines (undashed). Pure — for unit tests + batch.
pec_pr_classify_row_parse() {
    local line="${1-}"
    local pr_state pr_json merge_state head_ref draft_flag labels_csv pr_body pr_title
    IFS=$'\t' read -r pr_state pr_json merge_state head_ref draft_flag labels_csv pr_body pr_title <<<"$line"
    printf '%s\n' \
        "$(pec_tsv_undash "$pr_state")" \
        "$(pec_tsv_undash "$pr_json")" \
        "$(pec_tsv_undash "$merge_state")" \
        "$(pec_tsv_undash "$head_ref")" \
        "$(pec_tsv_undash "$draft_flag")" \
        "$(pec_tsv_undash "$labels_csv")" \
        "$(pec_tsv_undash "$pr_body")" \
        "$(pec_tsv_undash "$pr_title")"
}

pec_decide_emoji() {
    local exists="$1" merged="$2" closed="$3" checks_ok="$4" checks_pending="$5" \
        checks_seen="$6" threads_n="$7" bot_clean="$8" bot_major="$9" \
        bot_has_body="${10}" merge_bad="${11}" data_unavailable="${12}" \
        review_changes="${13:-0}" superseded_hint="${14:-0}" crc_attested="${15:-0}" \
        bot_stale="${16:-0}" merge_state_raw="${17:-}" checks_inherited="${18:-0}" \
        merged_on_base="${19:-}"

    # POSITIONAL 19 WAS UNREACHABLE AND THE GUARD BELOW NEVER FIRED (fixed
    # 2026-12-10). Every merged-path caller passes 12 arguments, so supplying the
    # 19th meant filling six unrelated slots — awkward enough that the guard was
    # written and never wired. Measured: `grep -rn merged_on_base scripts/`
    # returned 3 hits, ALL inside this file. Zero callers. Meanwhile #362 was
    # being chipped 🔧 with the destructive cleanup brief and its owning session
    # had to refuse it in writing.
    #
    # So it is readable from the environment as well. A caller that has done the
    # ancestry check exports PEC_MERGED_ON_BASE=0|1 and needs to know nothing
    # about argument order. Env wins over the positional when both are set,
    # because only a caller that deliberately exported it has actually checked.
    # Tri-state is preserved: unset/"" still means "nobody checked".
    if [[ -n "${PEC_MERGED_ON_BASE:-}" ]]; then
        merged_on_base="${PEC_MERGED_ON_BASE}"
    fi

    if [[ "$data_unavailable" == "1" ]]; then
        printf '%s\t%s' "?" "GitHub data unavailable this run — retry sweep (title unchanged)"
        return
    fi
    if [[ "$exists" != "1" ]]; then
        printf '%s\t%s' "📝" "pre-PR — no open PR on upstream yet; file when ready"
        return
    fi
    if [[ "$merged" == "1" ]]; then
        # FALSE-MERGED guard. GitHub will report a PR as merged when its HEAD
        # branch is merged anywhere it can attribute — including into
        # driver/integration-wip, which is routine practice for every soup layer
        # in this fork. The cleanup brief below then orders the peer to drop the
        # soup layer and remove the worktree, and for a layer whose work is NOT
        # on its base that soup layer is the ONLY carrier. A remat resets the WIP
        # branch, so the advice destroys the last copy.
        #
        # Observed 2026-12-07 on heavygee/hapi#362: GitHub state MERGED,
        # mergeCommit f4f2f6bb9 = "Merge branch
        # 'driver/361-pre-migrate-db-snapshot' into driver/integration-wip" —
        # the remat seat's own absorb commit, dated 37 hours before `mergedAt`.
        # Not an ancestor of fork main, not an ancestor of the PR's base, and
        # hub/src/upgrade/preMigrateDbSnapshot.ts absent from both. Caught by the
        # owning session, not by this pipeline.
        #
        # `merged_on_base` is tri-state on purpose: "0" means the caller CHECKED
        # and the merge commit is not on the base; "" means it did not check, and
        # we keep the historical behaviour rather than silently changing every
        # caller. Prevalence measured before making it loud: of 40 merged fork
        # PRs, ancestry-vs-own-base flags exactly ONE (#362) with zero false
        # positives. The cheaper ancestry-vs-fork-main test flagged THREE, two
        # of them legitimate (a stacked PR merged into its driver base, and a
        # squash whose content reached main by another route) — so base, not
        # main, is the discriminating comparison.
        if [[ "$merged_on_base" == "0" ]]; then
            printf '%s\t%s' "⚠️" "FALSE-MERGED — GitHub reports merged but the merge commit is NOT an ancestor of this PR's base; it was most likely absorbed into driver/integration-wip. Do NOT run wave cleanup: if the work is not on the base, the soup layer is the only carrier and a remat resets the WIP branch. Verify where the content actually lives (git cat-file -e <base>:<path>), then either retarget the chip to the real absorber or reopen. Report it — a PR GitHub thinks is merged but isn't is a defect, not a tidy-up."
            return
        fi
        # Owned-cleanup default. Consumers with driver-manifest context MUST run
        # mw_overlay_merged_watch_only (hapi-pr-emoji-batch + hapi-meta-daily) so
        # uncited third-party watches become 🧹 nothing-owed — otherwise batch
        # --table and the hourly dance disagree (#2526, 2026-11-20).
        # Keep in sync with docs/tooling/feature-work-lifecycle.md § After upstream merge.
        printf '%s\t%s' "🔧" "MERGED — notify peer: (1) drop soup layer(s) (2) remove worktree+branch (3) exit reflection docs/plans/retros/TEMPLATE-exit-reflection.md or skip: (4) ack; do NOT self-archive mid-turn (orphans tool UI); meta rematerializes soup once wave cleanup done, then archives when idle"
        return
    fi
    if [[ "$closed" == "1" ]]; then
        if [[ "$superseded_hint" == "1" ]]; then
            printf '%s\t%s' "⚠️" "PR closed superseded (empty-vs-main / absorbed) — retarget chip to absorbing merged PR; drop layer/worktree; do not rebase forever"
            return
        fi
        # Default closed-unmerged: first-class exit is retarget-to-absorber when
        # another upstream PR already shipped the same work (#958→#1405).
        printf '%s\t%s' "⚠️" "PR closed WITHOUT merge — if empty-vs-main after an absorbing upstream merge: close superseded + retarget chip to absorber (not endless rebase); else reopen or drop session"
        return
    fi

    local parts=()
    # Body-grep [Major] is sticky until the new pr-review check completes.
    # While CI is still pending and open threads are cleared, treat that Major
    # as stale (not actionable) so we stay on 🔁 "receiving" rather than ⚠️.
    # Formal CHANGES_REQUESTED is never treated as sticky noise.
    local bot_major_actionable="$bot_major"
    if [[ "$checks_pending" == "1" && "$threads_n" == "0" && "$review_changes" != "1" ]]; then
        bot_major_actionable=0
    fi
    # Name the state actually observed. merge_bad fires for FOUR states —
    # dirty, behind, unknown and empty — and this used to render all four as
    # "merge state dirty", which is a false statement for three of them. An
    # indeterminate state reported as a definite one sent a peer chasing a
    # clean PR (tiann/hapi#2147, 2026-11-21). Caller passes the raw state.
    #
    # Cold-review stage (PEC_COLD_REVIEW_STAGE=1, set by caller via
    # pec_is_cold_review_stage — NOT a new positional; see :484 scar): GitHub's
    # mergeStateStatus is vs the PR's own base (fork main), but stage PRs exist
    # to earn cold-review-clean then land via a *new* PR on upstream/main.
    # "rebase (merge state dirty)" is then a false instruction (heavygee/hapi#389).
    # Name the wrong base; do NOT suppress — an operator-directed fork merge can
    # make that conflict live (#386).
    local cold_review_stage=0
    [[ "${PEC_COLD_REVIEW_STAGE:-}" == "1" ]] && cold_review_stage=1
    if [[ "$merge_bad" == "1" ]]; then
        if [[ "$cold_review_stage" -eq 1 ]]; then
            case "$merge_state_raw" in
                dirty)   parts+=("dirty vs fork main; stage PR lands on upstream/main") ;;
                behind)  parts+=("behind fork main; stage PR lands on upstream/main") ;;
                unknown|"") parts+=("merge state unknown — recheck before trusting") ;;
                *)       parts+=("merge state ${merge_state_raw} vs fork main; stage PR lands on upstream/main") ;;
            esac
        else
            case "$merge_state_raw" in
                dirty)   parts+=("rebase (merge state dirty)") ;;
                behind)  parts+=("rebase (behind base)") ;;
                unknown|"") parts+=("merge state unknown — recheck before trusting") ;;
                *)       parts+=("rebase (merge state ${merge_state_raw})") ;;
            esac
        fi
    fi
    [[ "$review_changes" == "1" ]] && parts+=("address CHANGES_REQUESTED review")
    if [[ "$checks_ok" == "0" && "$checks_pending" == "1" ]]; then
        parts+=("CI running")
    elif [[ "$checks_ok" == "0" && "$checks_inherited" == "1" ]]; then
        # The same check is red on the base tip, so the branch cannot be the
        # cause and there is nothing here to fix. Saying "fix failing CI" at a
        # session in this state sends it to debug someone else's regression —
        # and on tiann/hapi#945 (2026-11-23) it did exactly that: upstream main
        # had been red since the #2519 merge, the PR touched no e2e or auth
        # code, and acting on the chip would have voided a cold-review-clean
        # attestation to change nothing. The peer refused the chip and was
        # right to; a signal that has to be overridden to be correct is broken.
        parts+=("$(pec_checks_inherited_action)")
    elif [[ "$checks_ok" == "0" && ! ( "$crc_attested" == "1" && "$checks_seen" == "0" ) ]]; then
        parts+=("fix failing CI")
    fi
    [[ "$threads_n" -gt 0 ]] 2>/dev/null && parts+=("resolve ${threads_n} open thread(s)")
    [[ "$threads_n" -lt 0 ]] 2>/dev/null && parts+=("thread count unavailable (retry)")

    # "address bot [Major] findings" reads as OPEN WORK, and it fired whether or
    # not any thread was still open. On tiann/hapi#2983 every one of 94 threads
    # was resolved with a stated reason — two documented residuals with boundary
    # tests, one fixed and cited — CI 9/9, mergeable CLEAN, and the same verdict
    # recorded "Requirement — Pass". The chip still said "address bot [Major]
    # findings", which is the same glyph and the same sentence a PR with live
    # Majors gets. An operator pricing a promote across three PRs reads that
    # first, and the difference between the two states is the whole decision.
    #
    # DELIBERATELY NOT CLAIMING "dispositioned". threads_n == 0 means "no
    # actionable unresolved threads", which is NOT the same as "every finding was
    # answered": a [Major] can sit in a review summary with no inline thread at
    # all, in which case nothing was dispositioned and zero is the honest count.
    # So this reports the two measured facts side by side and leaves the
    # inference to the reader, rather than asserting a disposition the chip
    # cannot verify. Same discipline as the tip-attribution gap filed alongside
    # it: a record presented as current state needs its provenance attached.
    local _major_part="address bot [Major] findings"
    if [[ "$threads_n" == "0" ]]; then
        _major_part="bot [Major] in verdict, no open threads — re-review this tip or attest"
    fi

    if [[ "$bot_clean" == "0" ]]; then
        if [[ "$bot_major_actionable" == "1" ]]; then
            parts+=("$_major_part")
        elif [[ "$checks_pending" == "1" && "$threads_n" == "0" && "$review_changes" != "1" ]]; then
            : # receiving — skip sticky body-grep bot nag until pr-review finishes
        elif [[ "$bot_stale" == "1" ]]; then
            # The verdict is clean but belongs to an older head. Nothing to
            # "address" — it needs a review OF THIS TIP. Sending an operator to
            # read a verdict for a different commit is how #945 came to wear
            # "self-merge eligible" off a review 984 commits behind.
            parts+=("bot verdict is for an older head — re-review this tip (or attest with cold-review-clean)")
        elif [[ "$bot_has_body" == "1" ]]; then
            parts+=("address latest bot review")
        elif [[ "$review_changes" != "1" && "$crc_attested" != "1" ]]; then
            parts+=("push to trigger bot review")
        fi
    elif [[ "$bot_major_actionable" == "1" ]]; then
        # bot_clean lied (e.g. Questions "- None." matched a global clean regex)
        # while [Major] findings remain — still surface the Major.
        parts+=("$_major_part")
    fi

    local emoji action
    # Never ✅ while Majors / CHANGES_REQUESTED / open threads remain — even if
    # a stale bot_clean bit is set. Operators read green as "healthy PR".
    if [[ "$checks_ok" == "1" && "$checks_seen" == "1" && "$threads_n" == "0" \
        && "$bot_clean" == "1" && "$bot_major_actionable" == "0" \
        && "$merge_bad" == "0" && "$review_changes" == "0" ]]; then
        emoji="✅"; action="full green - wait on tiann"
    elif [[ "$crc_attested" == "1" && "$checks_seen" == "0" && "$threads_n" == "0" \
        && "$bot_clean" == "1" && "$bot_major_actionable" == "0" \
        && "$merge_bad" == "0" && "$review_changes" == "0" ]]; then
        # cold-review-clean + merge clean but GH returned empty rollup / 503 — do not
        # invent ⚠️ or "push to trigger bot review" (#91 / #132 flake noise).
        emoji="✅"; action="cold-review-clean — CI rollup empty/unavailable (merge clean)"
    elif [[ "$checks_seen" == "0" && "$merge_bad" == "0" && "$bot_major_actionable" == "0" && "$review_changes" == "0" ]] \
        && ! [[ "$threads_n" -gt 0 ]] 2>/dev/null; then
        # No CI evidence yet: never call it green. Nudge instead of false ✅.
        # Open unresolved threads still win (fork PRs often have empty check
        # rollups — do not hide Codex debt behind 🔁; 🔁 never sticky-pings).
        emoji="🔁"; action="no CI checks visible yet — push/retry then re-sweep"
    elif [[ "$checks_pending" == "1" && "$threads_n" == "0" && "$merge_bad" == "0" && "$review_changes" == "0" ]]; then
        # Prefer 🔁 while CI/pr-review is in flight and threads are clear —
        # sticky body-grep Majors must not force needs_work (see above).
        emoji="🔁"; action="$([[ ${#parts[@]} -gt 0 ]] && (IFS='; '; echo "${parts[*]}") || echo "CI in flight")"
    elif [[ "$checks_ok" == "1" && "$checks_seen" == "1" && "$threads_n" -lt 0 \
        && "$bot_clean" == "1" && "$bot_major_actionable" == "0" \
        && "$merge_bad" == "0" && "$review_changes" == "0" ]] 2>/dev/null; then
        emoji="🔁"; action="CI/bot green — thread count unavailable; retry sweep"
    else
        emoji="⚠️"; action="$(IFS='; '; echo "${parts[*]}")"
        [[ -n "$action" ]] || action="needs attention — run hapi-pr-status"
    fi
    printf '%s\t%s' "$emoji" "$action"
}

# ---------------------------------------------------------------------------
# Draft / blocked-upstream gates (before CI/bot green can paint ✅)
# ---------------------------------------------------------------------------

# pec_labels_csv_has LABELS_CSV NEEDLE → 0 if needle is a pipe/comma-separated entry
pec_labels_csv_has() {
    local csv="${1:-}" needle="${2:-}"
    [[ -n "$csv" && -n "$needle" ]] || return 1
    local IFS=',|' entry
    for entry in $csv; do
        entry="${entry#"${entry%%[![:space:]]*}"}"
        entry="${entry%"${entry##*[![:space:]]}"}"
        [[ "$entry" == "$needle" ]] && return 0
    done
    return 1
}

# pec_blocked_upstream_dep_from_body BODY → "#N" or empty
# Best-effort: "blocked on/by … #N" or owner/repo#N near blocked.
pec_blocked_upstream_dep_from_body() {
    local body="${1:-}" dep=""
    [[ -n "$body" ]] || { printf ''; return 0; }
    # "Stacked on #N" / "Depends on #N" are the same claim as "blocked on #N" —
    # a stacked PR cannot go green on its own merge-base diff until its parent
    # lands. tiann/hapi#2530 says "**Stacked on #2520**" under a "## Depends on"
    # heading and was matched by none of these, so it drew an hourly sticky ping
    # for a thing its peer could not act on: the bot's whole objection was
    # "land #2520 first, then rebase".
    if [[ "$body" =~ ([Bb]locked|[Ss]tacked|[Dd]epends)[[:space:]]+(on|by)[[:space:]]+[^[:digit:]#]{0,80}#([0-9]+) ]]; then
        dep="#${BASH_REMATCH[3]}"
    elif [[ "$body" =~ ([Bb]locked|[Ss]tacked|[Dd]epends)[[:space:]]+(on|by)[[:space:]]+([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+) ]]; then
        dep="${BASH_REMATCH[3]}"
    fi
    printf '%s' "$dep"
}

# pec_blocked_upstream_action [BODY] → statusAction for ⚠️ blocked-upstream
pec_blocked_upstream_action() {
    local body="${1:-}" dep
    dep="$(pec_blocked_upstream_dep_from_body "$body")"
    if [[ -n "$dep" ]]; then
        printf 'blocked upstream — wait on %s (status:blocked-upstream)' "$dep"
    else
        printf 'blocked upstream (status:blocked-upstream) — known dependency; not green'
    fi
}

# pec_gate_draft_blocked DRAFT LABELS_CSV [BODY]
# Prints "emoji\taction\tprePr\tblockedUpstream" when a gate fires; empty if no gate.
# Precedence: status:blocked-upstream (⚠️, prePr=0, blockedUpstream=1) beats draft alone
# (📝, prePr=1, blockedUpstream=0). blockedUpstream is structured — never infer from
# statusAction prose (heavygee/hapi#128).
pec_gate_draft_blocked() {
    local draft="${1:-0}" labels_csv="${2:-}" body="${3:-}"
    local is_draft=0
    case "${draft,,}" in
        1|true|yes) is_draft=1 ;;
    esac
    if pec_labels_csv_has "$labels_csv" "status:blocked-upstream"; then
        printf '%s\t%s\t%s\t%s' "⚠️" "$(pec_blocked_upstream_action "$body")" "0" "1"
        return 0
    fi
    if [[ "$is_draft" -eq 1 ]]; then
        printf '%s\t%s\t%s\t%s' "📝" "draft PR — not ready for green; mark ready when unblocked" "1" "0"
        return 0
    fi
    printf ''
}

# pec_default_sticky_ping EMOJI [BLOCKED_UPSTREAM]
# Estate stickyPing for peer nags (config/pr-chip-states.yaml). blockedUpstream
# forces false while keeping ⚠️ / needs_work visible (#128).
pec_default_sticky_ping() {
    local emoji="$1" blocked="${2:-0}"
    case "${blocked,,}" in
        1|true|yes)
            printf 'false'
            return 0
            ;;
    esac
    case "$emoji" in
        ⚠️|🔧) printf 'true' ;;
        *) printf 'false' ;;
    esac
}

# ---------------------------------------------------------------------------
# Ping policy (pure)
# ---------------------------------------------------------------------------

# Stable, deterministic fingerprint of a disposition (emoji + action string).
pec_action_fingerprint() {
    local emoji="$1" action="$2"
    printf '%s|%s' "$emoji" "$action" | cksum | awk '{print $1}'
}

# pec_warn_window_backoff_secs STREAK [CAP_SECS]
# Hours to wait after STREAK consecutive same-fp ⚠️ pings: 2h, 4h, 8h, … cap.
# Default CAP is 7d (604800) — infra stalls (Sol distributor empty) must not
# re-rouse weekly. STREAK 0/empty still counts as 1 when a last_ping exists.
pec_warn_window_backoff_secs() {
    local streak="${1:-0}" cap="${2:-604800}"
    local n="$streak"
    [[ "$n" =~ ^[0-9]+$ ]] || n=0
    (( n < 1 )) && n=1
    [[ "$cap" =~ ^[0-9]+$ ]] || cap=604800
    (( cap < 3600 )) && cap=3600
    local secs=3600 i=0 next
    while (( i < n )); do
        next=$((secs * 2))
        if (( next < secs || next >= cap )); then
            secs=$cap
            break
        fi
        secs=$next
        i=$((i + 1))
    done
    (( secs > cap )) && secs=$cap
    printf '%s' "$secs"
}

# pec_warn_window_due LAST_PING NOW REMINDER STREAK NEW_FP PREV_FP [CAP_SECS]
# Return 0 if a ⚠️ ping-window rouse should fire. Fingerprint change or never
# pinged → due. Same fp → exponential wait vs last_ping.
# REMINDER is unused for the wait (kept for call-site compat). CAP defaults to
# 7d and is independent of the 24h non-window reminder interval.
pec_warn_window_due() {
    local last_ping="${1:-0}" now="${2:-0}" _reminder="${3:-}" \
        streak="${4:-0}" new_fp="${5:-}" prev_fp="${6:-}" \
        cap="${7:-604800}"
    if [[ "$new_fp" != "$prev_fp" ]]; then
        return 0
    fi
    if [[ "$last_ping" -le 0 ]]; then
        return 0
    fi
    local wait
    wait="$(pec_warn_window_backoff_secs "$streak" "$cap")"
    if (( now - last_ping >= wait )); then
        return 0
    fi
    return 1
}

# Decide whether to ping a session, given its previous recorded state.
#   pec_should_ping NEW_EMOJI PREV_EMOJI NEW_FP PREV_FP LAST_PING_EPOCH NOW_EPOCH REMINDER_SECS [WINDOW_ROUSE] [STICKY_PING] [PING_STREAK] [WARN_BACKOFF_CAP]
# Prints "yes" / "no" and returns 0/1 respectively.
#
# Rules:
#   - "?" (unknown)                     → never ping
#   - 🧹 (complete)                     → never ping (incl. 🔧→🧹 transition)
#   - 🛑 (needs_operator)               → never ping the coding peer (operator hold)
#   - STICKY_PING=0|false               → never ping (blocked-upstream-only, #128)
#   - emoji changed vs recorded state   → ping (transition)
#   - sticky ⚠️ or 🔧:
#       - WINDOW_ROUSE=1 + 🔧            → always yes (merge cleanup is doable)
#       - WINDOW_ROUSE=1 + ⚠️            → yes on first sight / fp change;
#         same fp exponential backoff (2h, 4h, 8h … cap WARN_BACKOFF_CAP,
#         default 7d). Stops token burn on infra stalls (Sol 503).
#       - action fingerprint changed         → ping (new instruction)
#       - reminder interval elapsed          → ping (nag; non-window path)
#       - otherwise                          → no
#   - unchanged ✅ / 🔁 / 📝            → no (even on ping windows)
#
# STICKY_PING empty → treat as true for ⚠️/🔧 (legacy). Meta aggregates per-PR
# stickyPing flags before calling; a session with any actionable sticky ⚠️/🔧
# keeps normal policy even when a sibling PR is blockedUpstream.
pec_should_ping() {
    local new_emoji="$1" prev_emoji="$2" new_fp="$3" prev_fp="$4" \
        last_ping="${5:-0}" now="${6:-0}" reminder="${7:-86400}" window_rouse="${8:-0}" \
        sticky_ping="${9:-}" ping_streak="${10:-0}" warn_backoff_cap="${11:-604800}"

    if [[ "$new_emoji" == "?" || "$new_emoji" == "🧹" || "$new_emoji" == "🛑" ]]; then
        echo "no"; return 1
    fi
    case "${sticky_ping,,}" in
        0|false|no)
            echo "no"; return 1
            ;;
    esac
    if [[ "$new_emoji" != "$prev_emoji" ]]; then
        echo "yes"; return 0
    fi
    if [[ "$new_emoji" == "⚠️" || "$new_emoji" == "🔧" ]]; then
        if [[ "$window_rouse" -eq 1 ]]; then
            if [[ "$new_emoji" == "🔧" ]]; then
                echo "yes"; return 0
            fi
            if pec_warn_window_due "$last_ping" "$now" "$reminder" "$ping_streak" "$new_fp" "$prev_fp" "$warn_backoff_cap"; then
                echo "yes"; return 0
            fi
            echo "no"; return 1
        fi
        if [[ "$new_fp" != "$prev_fp" ]]; then
            echo "yes"; return 0
        fi
        if [[ "$last_ping" -gt 0 && "$now" -gt 0 ]] 2>/dev/null; then
            if (( now - last_ping >= reminder )); then
                echo "yes"; return 0
            fi
        fi
    fi
    echo "no"; return 1
}

# Rename is warranted whenever the computed title differs from the live one AND
# the computed emoji is a real disposition (never rewrite to "?").
pec_should_rename() {
    local new_title="$1" cur_title="$2" new_emoji="$3"
    [[ "$new_emoji" == "?" ]] && { echo "no"; return 1; }
    if [[ "$new_title" != "$cur_title" ]]; then
        echo "yes"; return 0
    fi
    echo "no"; return 1
}

# ---------------------------------------------------------------------------
# Channel event emit helpers (ContributionState → POST /api/system-events)
# ---------------------------------------------------------------------------

# pec_emit_reason NEW_EMOJI PREV_EMOJI NEW_FP PREV_FP LAST_PING NOW REMINDER [WINDOW_ROUSE] [STICKY_PING] [PING_STREAK] [WARN_BACKOFF_CAP]
# → transition | fingerprint | reminder | window | none
# Same triggers as pec_should_ping, but returns why (reminder/window need key suffix).
# STICKY_PING=0|false → none (no window/reminder/fingerprint/transition nags for
# blocked-upstream-only sessions; #128). ⚠️ window emits honor the same
# exponential backoff as pec_should_ping (cap default 7d).
pec_emit_reason() {
    local new_emoji="$1" prev_emoji="$2" new_fp="$3" prev_fp="$4" \
        last_ping="${5:-0}" now="${6:-0}" reminder="${7:-86400}" window_rouse="${8:-0}" \
        sticky_ping="${9:-}" ping_streak="${10:-0}" warn_backoff_cap="${11:-604800}"

    if [[ "$new_emoji" == "?" || "$new_emoji" == "🧹" ]]; then
        echo "none"; return 1
    fi
    case "${sticky_ping,,}" in
        0|false|no)
            echo "none"; return 1
            ;;
    esac
    if [[ "$new_emoji" != "$prev_emoji" ]]; then
        echo "transition"; return 0
    fi
    if [[ "$new_emoji" == "⚠️" || "$new_emoji" == "🔧" ]]; then
        if [[ "$window_rouse" -eq 1 ]]; then
            if [[ "$new_emoji" == "🔧" ]]; then
                echo "window"; return 0
            fi
            if pec_warn_window_due "$last_ping" "$now" "$reminder" "$ping_streak" "$new_fp" "$prev_fp" "$warn_backoff_cap"; then
                echo "window"; return 0
            fi
            echo "none"; return 1
        fi
        if [[ "$new_fp" != "$prev_fp" ]]; then
            echo "fingerprint"; return 0
        fi
        if [[ "$last_ping" -gt 0 && "$now" -gt 0 ]] 2>/dev/null; then
            if (( now - last_ping >= reminder )); then
                echo "reminder"; return 0
            fi
        fi
    fi
    echo "none"; return 1
}

# pec_event_type_for_emoji EMOJI [orphan]
pec_event_type_for_emoji() {
    local emoji="$1" mode="${2:-}"
    if [[ "$mode" == "orphan" ]]; then
        echo "needs_decision"
        return 0
    fi
    case "$emoji" in
        ⚠️) echo "blocked" ;;
        🔧) echo "completed" ;;
        🛑) echo "needs_decision" ;;
        ✅|🔁|📝) echo "progress" ;;
        *) echo "needs_decision" ;;
    esac
}

# pec_contrib_idempotency_key REPO NUMBER FINGERPRINT [KIND] [DATE] [SESSION]
# Session-bound events append ":sess:<id>" so multiple sessions tracking the
# same PR do not collide on the hub's UNIQUE idempotency/dedupe indexes.
# Orphan/unbound events (empty SESSION) stay PR-scoped.
pec_contrib_idempotency_key() {
    local repo="$1" number="$2" fp="$3" kind="${4:-}" date="${5:-}" session="${6:-}"
    local key="contrib:${repo}#${number}:${fp}"
    [[ -n "$session" ]] && key="${key}:sess:${session}"
    if [[ ( "$kind" == "reminder" || "$kind" == "window" ) && -n "$date" ]]; then
        key="${key}:${kind}:${date}"
    fi
    printf '%s' "$key"
}

# pec_contrib_dedupe_key REPO NUMBER EVENT_TYPE FINGERPRINT [KIND] [DATE] [SESSION]
# Must be unique per insert identity — events.dedupe_key has a UNIQUE index.
# Align with idempotency by embedding the fingerprint (and the session when
# bound, and the reminder/window date when nagging).
pec_contrib_dedupe_key() {
    local repo="$1" number="$2" event_type="$3" fp="$4" kind="${5:-}" date="${6:-}" session="${7:-}"
    local key="contrib:${repo}#${number}:${event_type}:${fp}"
    [[ -n "$session" ]] && key="${key}:sess:${session}"
    if [[ ( "$kind" == "reminder" || "$kind" == "window" ) && -n "$date" ]]; then
        key="${key}:${kind}:${date}"
    fi
    printf '%s' "$key"
}

# pec_resolve_tool DIR PRIMARY INJECTED NAME
# Resolve a sibling operator tool with a robust precedence:
#   1. explicit injection (INJECTED non-empty) — highest priority
#   2. same-dir (DIR/NAME) if it exists — normal mirror layout
#   3. canonical PRIMARY/scripts/tooling/NAME — soup/driver packaging where the
#      low-level batch/ping tools are not copied alongside meta-daily
# Never probes the network; pure path arithmetic + existence check.
pec_resolve_tool() {
    local dir="$1" primary="$2" injected="$3" name="$4"
    if [[ -n "$injected" ]]; then printf '%s' "$injected"; return 0; fi
    if [[ -e "$dir/$name" ]]; then printf '%s' "$dir/$name"; return 0; fi
    printf '%s' "$primary/scripts/tooling/$name"
}

pec_pr_target_for_repo() {
    case "$1" in
        tiann/hapi) printf '%s\t%s' "upstream" "theirs" ;;
        heavygee/hapi) printf '%s\t%s' "fork" "ours" ;;
        *) printf '%s\t%s' "upstream" "theirs" ;;
    esac
}

pec_severity_for_emoji() {
    case "$1" in
        🛑) echo 4 ;;
        ⚠️) echo 3 ;;
        🔧) echo 2 ;;
        ✅|🔁|📝) echo 1 ;;
        *) echo 2 ;;
    esac
}

# Build a channel SystemEvent JSON body for POST /api/system-events.
# Flags: --repo --number --emoji --action --fingerprint --session-id --reason
#        --date YYYY-MM-DD [--notif] [--url]
pec_build_channel_event_body() {
    local repo="" number="" emoji="" action="" fingerprint="" session_id="" \
        reason="transition" date="" notif=0 url=""
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --repo) repo="$2"; shift 2 ;;
            --number) number="$2"; shift 2 ;;
            --emoji) emoji="$2"; shift 2 ;;
            --action) action="$2"; shift 2 ;;
            --fingerprint) fingerprint="$2"; shift 2 ;;
            --session-id) session_id="$2"; shift 2 ;;
            --reason) reason="$2"; shift 2 ;;
            --date) date="$2"; shift 2 ;;
            --notif) notif=1; shift ;;
            --url) url="$2"; shift 2 ;;
            *) echo "pec_build_channel_event_body: unknown arg $1" >&2; return 2 ;;
        esac
    done
    [[ -n "$repo" && -n "$number" && -n "$emoji" && -n "$fingerprint" && -n "$date" ]] \
        || { echo "pec_build_channel_event_body: missing required fields" >&2; return 2; }

    local event_type mode="" rem_kind="" rem_date=""
    [[ -z "$session_id" && "$emoji" == "⚠️" ]] && mode="orphan"
    [[ "$notif" -eq 1 ]] && mode="orphan"  # needs_decision taxonomy for notifs
    event_type="$(pec_event_type_for_emoji "$emoji" "$mode")"
    if [[ "$notif" -eq 1 ]]; then
        event_type="needs_decision"
    fi
    if [[ "$reason" == "reminder" || "$reason" == "window" ]]; then
        rem_kind="$reason"
        rem_date="$date"
    fi

    local idempo dedupe target control severity summary op_req=1
    idempo="$(pec_contrib_idempotency_key "$repo" "$number" "$fingerprint" "$rem_kind" "$rem_date" "$session_id")"
    dedupe="$(pec_contrib_dedupe_key "$repo" "$number" "$event_type" "$fingerprint" "$rem_kind" "$rem_date" "$session_id")"
    IFS=$'\t' read -r target control <<<"$(pec_pr_target_for_repo "$repo")"
    severity="$(pec_severity_for_emoji "$emoji")"
    [[ "$emoji" == "✅" || "$emoji" == "🔁" || "$emoji" == "📝" ]] && op_req=0

    summary="${action:-ContributionState $emoji}"
    [[ ${#summary} -gt 280 ]] && summary="${summary:0:277}..."
    [[ -z "$url" ]] && url="https://github.com/${repo}/pull/${number}"

    local github_state="open"
    [[ "$emoji" == "🔧" ]] && github_state="merged"

    jq -cn \
        --arg sourceRef "contrib-state:${repo}" \
        --arg eventType "$event_type" \
        --argjson attention 1 \
        --argjson opReq "$op_req" \
        --arg summary "$summary" \
        --arg sessionId "$session_id" \
        --arg repo "$repo" \
        --argjson number "$number" \
        --arg url "$url" \
        --arg target "$target" \
        --arg control "$control" \
        --arg ghState "$github_state" \
        --arg emoji "$emoji" \
        --arg action "$action" \
        --arg reason "$reason" \
        --arg dedupe "$dedupe" \
        --arg idempo "$idempo" \
        --argjson severity "$severity" \
        '{
            sourceKind: "channel",
            sourceRef: $sourceRef,
            eventType: $eventType,
            attentionCandidate: $attention,
            operatorActionRequired: $opReq,
            summary: $summary,
            relatedSessionId: (if $sessionId == "" then null else $sessionId end),
            artifactRefs: [{
                kind: "github_pr",
                url: $url,
                repo: $repo,
                number: $number,
                target_id: $target,
                control: $control,
                github_state: $ghState,
                source: "external"
            }],
            payload: { emoji: $emoji, action: $action, emitReason: $reason },
            tags: ["contrib-state"],
            dedupeKey: $dedupe,
            idempotencyKey: $idempo,
            provenance: "contrib-state@meta-daily",
            severity: $severity
        }'
}
