#!/usr/bin/env bash
# Remat / driver-tool exit contract (2026-12-09).
#
#   0  = did the requested work
#  75 = refused / incomplete (EX_TEMPFAIL) — precondition not met, or recipe
#       did not fully apply. NOT success. Callers that only check $? must treat
#       this as "do not claim done."
#  76 = remat hold / lease (already used; EX_NOPERM-ish)
#  other non-zero = tried and failed
#
# 75 is ALSO used by hapi-driver-status --quiet / driver_status_acquire for
# "stack busy". Grep the machine line to tell them apart:
#
#   REMAT_EXIT=75 reason=<token> [detail=...]
#
# Do not sleep-and-retry on every 75 — currency_ahead / fat_tip_skip /
# memory_pressure will not heal by waiting. stack_busy may.
#
# Capturing the code (callers AND this repo):
#   rc=0; cmd || rc=$?          # safe under set -e
#   printf '... %s\n' "$?"      # WRONG if anything ran in the same
#                               # command (e.g. $(date)) — $? becomes
#                               # that command's status (2026-12-09 meta
#                               # harness false alarm).
# Never `set -e` inside a function right before `return $nonzero` —
# set -e is shell-global and will abort the caller before it can
# capture $? / run rollback (remat-queue-4 incident).
#
# Post-promote meaning of 75 depends on reason=:
#   memory_pressure / compose refuse → tip ROLLED BACK (nothing kept)
#   fat_tip_skip → tip may have ADVANCED; recipe incomplete
#
# Sourced by rebuild, compose-base, build-web-preflight, agent-guard.

HAPI_REMAT_EXIT_OK="${HAPI_REMAT_EXIT_OK:-0}"
HAPI_REMAT_EXIT_REFUSED="${HAPI_REMAT_EXIT_REFUSED:-75}"
HAPI_REMAT_EXIT_HOLD="${HAPI_REMAT_EXIT_HOLD:-76}"

# driver_remat_refuse <reason-token> [detail...]
# Prints REMAT_EXIT machine line + human text; returns 75.
driver_remat_refuse() {
    local reason="${1:?driver_remat_refuse: reason token required}"
    shift || true
    local detail="$*"

    printf 'REMAT_EXIT=%s reason=%s' "$HAPI_REMAT_EXIT_REFUSED" "$reason" >&2
    if [[ -n "$detail" ]]; then
        # Single-line detail: collapse whitespace so job logs stay greppable.
        detail="$(printf '%s' "$detail" | tr '\n' ' ' | sed 's/[[:space:]]\{1,\}/ /g')"
        printf ' detail=%s' "$detail" >&2
    fi
    printf '\n' >&2

    echo "REFUSED ($reason)${detail:+: $detail}" >&2
    echo "       Exit $HAPI_REMAT_EXIT_REFUSED = refused / incomplete — not success." >&2
    echo "       Same number as stack-busy; use REMAT_EXIT reason= to distinguish." >&2
    echo "       Do not sleep-retry unless reason is retryable (stack_busy)." >&2
    return "$HAPI_REMAT_EXIT_REFUSED"
}

# driver_remat_exit_refuse <reason-token> [detail...]
# Terminal form — always exits 75 after printing.
driver_remat_exit_refuse() {
    driver_remat_refuse "$@" || exit "$HAPI_REMAT_EXIT_REFUSED"
    exit "$HAPI_REMAT_EXIT_REFUSED"
}
