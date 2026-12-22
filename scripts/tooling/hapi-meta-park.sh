#!/usr/bin/env bash
# hapi-meta-park - per-PR Meta park (deferral). Stops hourly peer pings until
# review_by, then expires loudly. Distinct from hold-ack (🛑).
#
# Usage:
#   hapi-meta-park <owner/repo>#<n> --reason '…' --review-by YYYY-MM-DD
#   hapi-meta-park --unpark <owner/repo>#<n>
#   hapi-meta-park --list
#   hapi-meta-park tiann/hapi#2740 --reason 'depends on #2845' --review-by 2026-12-25
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# shellcheck source=lib/pr-park-core.sh
source "$SCRIPT_DIR/lib/pr-park-core.sh"

STATE_FILE="${HAPI_META_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/hapi/meta-daily.json}"
# Serialize against meta-daily / hold-ack BEFORE shifting argv (same pattern as
# hapi-meta-daily.sh). Bare flock-without-args would drop the park request.
if [[ -z "${HAPI_META_LOCKED:-}" ]]; then
    _lock="${HAPI_META_LOCK:-$(dirname "$STATE_FILE")/meta-daily.lock}"
    mkdir -p "$(dirname "$_lock")"
    export HAPI_META_LOCKED=1
    exec flock -w 600 "$_lock" "$0" "$@"
fi

REPO="${HAPI_PR_REPO:-tiann/hapi}"
PR=""
REASON=""
REVIEW_BY=""
PARKED_BY="${HAPI_META_PARK_BY:-}"
UNPARK=0
LIST=0
DRY_RUN=0

err() { echo "hapi-meta-park: $*" >&2; }
die() { err "$*"; exit 2; }

usage() {
    cat <<'EOF'
hapi-meta-park - park / unpark / list Meta daily per-PR deferrals.

Usage:
  hapi-meta-park <owner/repo>#<n> --reason '…' --review-by YYYY-MM-DD
  hapi-meta-park --repo owner/repo <n> --reason '…' --review-by YYYY-MM-DD
  hapi-meta-park --unpark <owner/repo>#<n>
  hapi-meta-park --list

A park without --reason is refused. review_by is a hard expiry: on that date
(and after), suppression stops and the daily pings again (visible as PARK
EXPIRED). Does not change the PR chip emoji - park is a ping deferral, not
a classifier state.

Env:
  HAPI_META_STATE   state file (default ~/.local/state/hapi/meta-daily.json)
  HAPI_META_PARK_BY parked_by stamp (default: $USER or "meta")
  HAPI_PR_REPO      default repo when only a number is given
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        --list) LIST=1; shift ;;
        --unpark) UNPARK=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        --repo) REPO="$2"; shift 2 ;;
        --reason) REASON="$2"; shift 2 ;;
        --review-by) REVIEW_BY="$2"; shift 2 ;;
        --by) PARKED_BY="$2"; shift 2 ;;
        --state) STATE_FILE="$2"; shift 2 ;;
        *)
            if [[ "$1" == */*\#* ]]; then
                REPO="${1%%\#*}"
                PR="${1##*\#}"
            elif [[ "$1" == *\#* ]]; then
                PR="${1##*\#}"
            elif [[ "$1" =~ ^[0-9]+$ ]]; then
                PR="$1"
            else
                die "unknown arg: $1 (try --help)"
            fi
            shift
            ;;
    esac
done

if [[ -z "$PARKED_BY" ]]; then
    PARKED_BY="${USER:-meta}"
fi

load_state() {
    if [[ -f "$STATE_FILE" ]]; then
        jq -c '.' "$STATE_FILE" 2>/dev/null || echo '{"schema":1,"park":{}}'
    else
        echo '{"schema":1,"park":{}}'
    fi
}

save_state() {
    local json="$1" dir tmp
    dir="$(dirname "$STATE_FILE")"
    mkdir -p "$dir"
    tmp="$(mktemp "$dir/.meta-park.XXXXXX")"
    printf '%s\n' "$json" >"$tmp"
    mv -f "$tmp" "$STATE_FILE"
}

state="$(load_state)"
# Ensure park map exists without clobbering hold/sessions.
state="$(printf '%s' "$state" | jq -c '.park = (.park // {})')"

if [[ "$LIST" -eq 1 ]]; then
    lines="$(pec_park_list_lines "$state" || true)"
    if [[ -z "${lines// }" ]]; then
        echo "hapi-meta-park: (no parks)"
        exit 0
    fi
    printf '%s\n' "$lines"
    exit 0
fi

[[ -n "$PR" ]] || die "missing PR (see --help)"
[[ "$PR" =~ ^[0-9]+$ ]] || die "PR must be a number (got: $PR)"
[[ -n "$REPO" ]] || die "missing repo"

key="$(pec_park_state_key "$REPO" "$PR")"

if [[ "$UNPARK" -eq 1 ]]; then
    if ! printf '%s' "$state" | jq -e --arg k "$key" '(.park // {}) | has($k)' >/dev/null 2>&1; then
        err "nothing parked for $key"
        exit 1
    fi
    next="$(pec_park_remove_state "$state" "$REPO" "$PR")"
    if [[ "$DRY_RUN" -eq 1 ]]; then
        echo "hapi-meta-park: [dry-run] would unpark $key"
        exit 0
    fi
    save_state "$next"
    echo "hapi-meta-park: unparked $key - next Meta run may ping again"
    exit 0
fi

[[ -n "$REASON" ]] || die "park requires --reason (a park without a reason is refused)"
[[ -n "$REVIEW_BY" ]] || die "park requires --review-by YYYY-MM-DD"
pec_park_validate_review_by "$REVIEW_BY" || die "invalid --review-by (want YYYY-MM-DD, got: $REVIEW_BY)"

# REPLACING an existing park must be loud. `pec_park_upsert_state` is an upsert
# with no existing-entry check, and the success line below reads identically
# whether it created or replaced — so on 2026-12-20 two seats parked
# tiann/hapi#2891 46 seconds apart, both saw "parked … until …", and the first
# seat's reason and review_by were gone with no indication. That seat then quoted
# its own stdout to a third session as proof the park existed. The flock at the
# top of this script is working; it serialises the WRITES. What was missing is
# that an upsert destroying a prior decision said nothing about it.
#
# A park is specifically a thing someone relies on LATER, so losing one silently
# is the worst available failure. Printing the prior entry lets the replacer
# fold in whatever the earlier reason carried.
prev_json="$(printf '%s' "$state" | jq -c --arg k "$key" '(.park // {})[$k] // empty' 2>/dev/null || true)"

next="$(pec_park_upsert_state "$state" "$REPO" "$PR" "$REASON" "$REVIEW_BY" "$PARKED_BY")" \
    || die "park refused (reason/review_by invalid)"

if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "hapi-meta-park: [dry-run] would park $key until $REVIEW_BY - $REASON"
    [[ -n "$prev_json" ]] && echo "  [dry-run] WOULD REPLACE an existing park: $prev_json"
    exit 0
fi
save_state "$next"

if [[ -n "$prev_json" ]]; then
    echo "hapi-meta-park: REPLACED an existing park on $key. The previous entry was:" >&2
    printf '%s' "$prev_json" | jq -r '"    review_by=\(.review_by // "?")  parked_by=\(.parked_by // "?")\n    reason=\(.reason // "?")"' 2>/dev/null \
        || printf '    %s\n' "$prev_json" >&2
    echo "  If that reason carried something yours does not, re-park with both." >&2
fi

echo "hapi-meta-park: parked $key until $REVIEW_BY - $REASON"
echo "  (hourly Meta pings suppressed while today < $REVIEW_BY; expires loudly after)"

# Read BACK from the state file rather than trusting the in-memory value we just
# wrote. The whole defect above was a seat believing its stdout over the file.
verify_json="$(jq -c --arg k "$key" '(.park // {})[$k] // empty' "$STATE_FILE" 2>/dev/null || true)"
verify_rb="$(printf '%s' "$verify_json" | jq -r '.review_by // empty' 2>/dev/null || true)"
if [[ "$verify_rb" != "$REVIEW_BY" ]]; then
    echo "hapi-meta-park: WARNING — read-back disagrees with what was just written." >&2
    echo "  expected review_by=$REVIEW_BY, state file says '${verify_rb:-<absent>}'." >&2
    echo "  Do NOT rely on this park; inspect $STATE_FILE before telling anyone it exists." >&2
    exit 1
fi
echo "  verified in $STATE_FILE (review_by=$verify_rb)"
