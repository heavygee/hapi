#!/usr/bin/env bash
# pr-park-core - per-PR Meta park (deferral with review_by). Pure; NO network.
# Sourced by hapi-meta-daily.sh and hapi-meta-park.sh.
#
# Distinct from hold (🛑): hold is maintainer-comment provenance; park is a
# Meta/watcher decision that a correctly-classified PR should not hourly-ping
# until review_by. A park without a reason cannot be created. Expire loudly:
# when today >= review_by, suppression stops and the daily surfaces the park.

pec_park_state_key() {
    local repo="${1:-}" pr="${2:-}"
    printf '%s#%s' "$repo" "$pr"
}

# pec_park_trim S → leading/trailing whitespace stripped
pec_park_trim() {
    local s="${1:-}"
    s="${s#"${s%%[![:space:]]*}"}"
    s="${s%"${s##*[![:space:]]}"}"
    printf '%s' "$s"
}

# pec_park_validate_reason REASON → 0 if non-empty after trim
pec_park_validate_reason() {
    local r
    r="$(pec_park_trim "${1:-}")"
    [[ -n "$r" ]]
}

# pec_park_validate_review_by YYYY-MM-DD → 0 if well-formed
pec_park_validate_review_by() {
    local d="${1:-}"
    [[ "$d" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 1
    # Reject impossible months/days without inventing calendar libraries.
    local y="${d:0:4}" m="${d:5:2}" day="${d:8:2}"
    local mi=$((10#$m)) di=$((10#$day))
    (( mi >= 1 && mi <= 12 && di >= 1 && di <= 31 )) || return 1
    # GNU date round-trip when available; otherwise accept regex+range.
    if date -d "$d" +%Y-%m-%d >/dev/null 2>&1; then
        [[ "$(date -d "$d" +%Y-%m-%d)" == "$d" ]] || return 1
    fi
    return 0
}

# pec_park_today [OVERRIDE] → YYYY-MM-DD (UTC)
pec_park_today() {
    if [[ -n "${1:-}" ]]; then
        printf '%s' "$1"
        return 0
    fi
    date -u +%Y-%m-%d
}

# pec_park_upsert_state STATE REPO PR REASON REVIEW_BY PARKED_BY [PARKED_AT]
# Prints new state JSON. Refuses (rc 1, no stdout) without a non-empty reason
# or a valid review_by.
pec_park_upsert_state() {
    local state="${1-}" repo="${2:-}" pr="${3:-}" reason="${4:-}" review_by="${5:-}" \
        parked_by="${6:-}" parked_at="${7:-}"
    [[ -n "$state" ]] || state='{}'
    reason="$(pec_park_trim "$reason")"
    pec_park_validate_reason "$reason" || return 1
    pec_park_validate_review_by "$review_by" || return 1
    [[ -n "$repo" && -n "$pr" ]] || return 1
    parked_by="$(pec_park_trim "$parked_by")"
    [[ -n "$parked_by" ]] || parked_by="meta"
    if [[ -z "$parked_at" ]]; then
        parked_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    fi
    local key
    key="$(pec_park_state_key "$repo" "$pr")"
    printf '%s' "$state" | jq -c \
        --arg k "$key" --arg repo "$repo" --arg pr "$pr" \
        --arg reason "$reason" --arg review_by "$review_by" \
        --arg parked_by "$parked_by" --arg parked_at "$parked_at" '
        .park = (.park // {})
        | .park[$k] = {
            repo: $repo,
            pr: $pr,
            reason: $reason,
            review_by: $review_by,
            parked_at: $parked_at,
            parked_by: $parked_by
        }
    '
}

# pec_park_remove_state STATE REPO PR → new state (idempotent)
pec_park_remove_state() {
    local state="${1-}" repo="${2:-}" pr="${3:-}"
    [[ -n "$state" ]] || state='{}'
    local key
    key="$(pec_park_state_key "$repo" "$pr")"
    printf '%s' "$state" | jq -c --arg k "$key" '
        .park = ((.park // {}) | del(.[$k]))
    '
}

# pec_park_record STATE REPO PR → JSON object or empty
pec_park_record() {
    local state="${1-}" repo="${2:-}" pr="${3:-}"
    [[ -n "$state" ]] || state='{}'
    local key
    key="$(pec_park_state_key "$repo" "$pr")"
    printf '%s' "$state" | jq -c --arg k "$key" '
        if ((.park // {}) | has($k)) then .park[$k] else empty end
    '
}

# pec_park_status STATE REPO PR [TODAY] → none|active|expired
# active: today < review_by (still deferred)
# expired: record exists and today >= review_by (ping resumes)
pec_park_status() {
    local state="${1-}" repo="${2:-}" pr="${3:-}" today="${4:-}"
    [[ -n "$state" ]] || state='{}'
    today="$(pec_park_today "$today")"
    local key rec review_by
    key="$(pec_park_state_key "$repo" "$pr")"
    rec="$(printf '%s' "$state" | jq -c --arg k "$key" '(.park // {})[$k] // empty')"
    [[ -n "$rec" ]] || { printf 'none'; return 0; }
    review_by="$(printf '%s' "$rec" | jq -r '.review_by // empty')"
    pec_park_validate_review_by "$review_by" || { printf 'expired'; return 0; }
    # Lexicographic ISO date compare inside [[ ]] (do NOT prefix LC_ALL=C -
    # that makes bash treat < as a redirect). YYYY-MM-DD sorts chronologically.
    if [[ "$today" < "$review_by" ]]; then
        printf 'active'
    else
        printf 'expired'
    fi
}

# pec_park_is_active STATE REPO PR [TODAY] → rc 0 if suppress-worthy
pec_park_is_active() {
    local st
    st="$(pec_park_status "$@")"
    [[ "$st" == "active" ]]
}

# pec_park_suppress_ping STATE REPO PR [TODAY] → yes|no
pec_park_suppress_ping() {
    if pec_park_is_active "$@"; then
        printf 'yes'
    else
        printf 'no'
    fi
}

# pec_park_session_suppress STATE DEFAULT_REPO PRS_SPACE EMOJIS_SPACE [TODAY]
# → yes|no
#
# Suppress the session peer-ping only when every sticky work chip (⚠️/🔧) on
# the session is actively parked. One unparked work PR keeps the ping.
# Non-work emojis are ignored. Machine field only - never chip display text.
#
# PRS and EMOJIS are parallel space-separated lists (same order / count).
# When counts differ, fall back to "any linked PR actively parked" only if
# there is a single PR; otherwise no suppress (fail open toward pinging).
pec_park_session_suppress() {
    local state="${1-}" default_repo="${2:-}" prs="${3:-}" emojis="${4:-}" today="${5:-}"
    [[ -n "$state" ]] || state='{}'
    today="$(pec_park_today "$today")"
    local -a pr_arr=() emoji_arr=()
    # shellcheck disable=SC2206
    pr_arr=($prs)
    # shellcheck disable=SC2206
    emoji_arr=($emojis)
    local i n_work=0 n_parked=0 pr emoji repo key
    if [[ ${#pr_arr[@]} -eq 0 ]]; then
        printf 'no'
        return 0
    fi
    if [[ ${#emoji_arr[@]} -ne ${#pr_arr[@]} ]]; then
        if [[ ${#pr_arr[@]} -eq 1 ]]; then
            if pec_park_is_active "$state" "$default_repo" "${pr_arr[0]}" "$today"; then
                printf 'yes'
            else
                printf 'no'
            fi
            return 0
        fi
        printf 'no'
        return 0
    fi
    for i in "${!pr_arr[@]}"; do
        pr="${pr_arr[$i]}"
        emoji="${emoji_arr[$i]}"
        # 2026-12-24: count EVERY chip state, not just ⚠️|🔧.
        #
        # The old filter skipped non-work chips, so n_work stayed 0 and the
        # `n_work > 0 && n_parked == n_work` test below could never return yes —
        # park gave no cover at all to a ✅/🔁/📝 PR. Measured: of 23 parked PRs,
        # #375 (parked to 2026-12-30, chip ✅ and CORRECT — genuinely full-green
        # waiting on an operator) was pinged anyway.
        #
        # This narrowness was briefly argued as a feature, because it "surfaced"
        # #386's misclassified 🔁. That conflated two cases. A parked PR whose
        # chip is ACCURATE and non-work should be suppressed — that is what park
        # is for. A parked PR whose chip is WRONG should surface. Suppression
        # keyed on chip class cannot separate them, because it reads the very
        # field that was wrong. #386 is fixed at the classifier instead
        # (9e5084afb), which is where a wrong chip belongs.
        #
        # The visibility narrowness bought by accident is kept on purpose below:
        # an unexpected state on a parked PR is announced, not muted.
        case "$emoji" in
            ⚠️|🔧) ;;
            *)
                # Not an error — ✅/🔁/📝 on a parked PR is usually legitimate.
                # Loud because the alternative is silence, and silence is how a
                # misclassification hides behind a park.
                echo "park: ${default_repo}#${pr} parked in non-work state ${emoji} — suppressing; verify the chip if this persists" >&2
                ;;
        esac
        n_work=$((n_work + 1))
        # Repo may be encoded as repo#n in the PR token; else default_repo.
        if [[ "$pr" == */*\#* ]]; then
            repo="${pr%%\#*}"
            pr="${pr##*\#}"
        else
            repo="$default_repo"
        fi
        if pec_park_is_active "$state" "$repo" "$pr" "$today"; then
            n_parked=$((n_parked + 1))
        fi
    done
    if (( n_work > 0 && n_parked == n_work )); then
        printf 'yes'
    else
        printf 'no'
    fi
}

# pec_park_format_line STATE REPO PR [TODAY] → human one-liner or empty
pec_park_format_line() {
    local state="${1-}" repo="${2:-}" pr="${3:-}" today="${4:-}"
    local st rec reason review_by by at
    st="$(pec_park_status "$state" "$repo" "$pr" "$today")"
    [[ "$st" != "none" ]] || return 0
    rec="$(pec_park_record "$state" "$repo" "$pr")"
    reason="$(printf '%s' "$rec" | jq -r '.reason // ""')"
    review_by="$(printf '%s' "$rec" | jq -r '.review_by // ""')"
    by="$(printf '%s' "$rec" | jq -r '.parked_by // ""')"
    at="$(printf '%s' "$rec" | jq -r '.parked_at // ""')"
    if [[ "$st" == "active" ]]; then
        printf '%s#%s  parked until %s - %s (by %s @ %s)' \
            "$repo" "$pr" "$review_by" "$reason" "$by" "$at"
    else
        printf '%s#%s  PARK EXPIRED review_by=%s - %s (by %s @ %s) - pinging again' \
            "$repo" "$pr" "$review_by" "$reason" "$by" "$at"
    fi
}

# pec_park_list_lines STATE [TODAY] → one line per park record (active then expired)
pec_park_list_lines() {
    local state="${1-}" today="${2:-}"
    [[ -n "$state" ]] || state='{}'
    today="$(pec_park_today "$today")"
    local keys key repo pr
    keys="$(printf '%s' "$state" | jq -r '(.park // {}) | keys[]' 2>/dev/null || true)"
    [[ -n "$keys" ]] || return 0
    while IFS= read -r key; do
        [[ -n "$key" ]] || continue
        repo="${key%%\#*}"
        pr="${key##*\#}"
        pec_park_format_line "$state" "$repo" "$pr" "$today"
        printf '\n'
    done <<<"$keys"
}

# pec_park_false_merged_reason → stable short reason for hapi-meta-park --reason.
# FALSE-MERGED is not peer-actionable: content is not on the base; babysit can
# only hold carriers until a land vehicle lands. Keep this factual and short
# enough to paste; Meta may enrich when latching the live entry.
pec_park_false_merged_reason() {
    printf '%s' \
        "FALSE-MERGED: GitHub reports merged but merge commit is not on the PR base (likely absorbed into driver/integration-wip); not peer-actionable - hold carriers until the land vehicle lands; do not resume-work or drop soup"
}

# pec_park_shell_single_quote S → safely single-quoted for copy-paste
pec_park_shell_single_quote() {
    local s="${1:-}"
    # Close quote, escaped quote, reopen: 'foo'\''bar'
    s="${s//\'/\'\\\'\'}"
    printf "'%s'" "$s"
}

# pec_park_recommend_line STATE REPO PR FALSE_MERGED_01 [REASON] [REVIEW_BY] [TODAY]
# → one recommendation line with copy-paste hapi-meta-park, or empty.
#
# Conservative option (not auto-park): FALSE-MERGED that is not actively parked
# prompts Meta. Already-parked (active) stays silent. Expired parks re-prompt.
# Does NOT mutate state. falseMerged is a machine 0/1 - never gate on chip text.
pec_park_recommend_line() {
    local state="${1-}" repo="${2:-}" pr="${3:-}" false_merged="${4:-0}" \
        reason="${5:-}" review_by="${6:-}" today="${7:-}"
    [[ -n "$state" ]] || state='{}'
    [[ "$false_merged" == "1" || "$false_merged" == "true" ]] || return 0
    [[ -n "$repo" && -n "$pr" ]] || return 0
    today="$(pec_park_today "$today")"
    if pec_park_is_active "$state" "$repo" "$pr" "$today"; then
        return 0
    fi
    if [[ -z "$reason" ]]; then
        reason="$(pec_park_false_merged_reason)"
    fi
    if [[ -z "$review_by" ]]; then
        # Default deferral window: two weeks. Meta can shorten when latching.
        if ! review_by="$(date -u -d '+14 days' +%Y-%m-%d 2>/dev/null)"; then
            review_by="YYYY-MM-DD"
        fi
    fi
    local qreason
    qreason="$(pec_park_shell_single_quote "$reason")"
    printf '%s#%s  park-recommended (FALSE-MERGED, not peer-actionable) - %s\n  -> hapi-meta-park %s#%s --reason %s --review-by %s' \
        "$repo" "$pr" "$reason" "$repo" "$pr" "$qreason" "$review_by"
}
