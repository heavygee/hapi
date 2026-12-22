#!/usr/bin/env bash
# session-open-smoke-gate.sh — post-web-dist dogfood gate with auto-rollback.
#
# verify-soup-web-dist can be green while every /sessions/:id route error-boundaries
# (React #185 / Show Error). This wraps hapi-session-open-smoke and restores
# web/dist.prev (+ optional live tip) on failure so soup remat cannot leave
# dogfood broken.
#
# After open smoke, runs hapi-session-send-smoke (type + Send/Enter). Mount-only
# smoke missed restoredIntent ReferenceError (2026-08-08) — send is how the
# operator tells agents anything is wrong.
#
# Skip: HAPI_SKIP_SESSION_OPEN_SMOKE=1 (skips both; operator emergency only).
#       HAPI_SKIP_SESSION_SEND_SMOKE=1 (skips send probe only — not recommended).
# shellcheck shell=bash

driver_rollback_web_dist() {
    local driver="$1"
    local dist="$driver/web/dist"
    local prev="$driver/web/dist.prev"
    if [[ -d "$prev" ]]; then
        rm -rf "$dist"
        mv "$prev" "$dist"
        echo "Rolled back web/dist → previous bundle." >&2
        return 0
    fi
    echo "WARNING: no web/dist.prev to restore" >&2
    return 1
}

# driver_session_open_smoke_gate DRIVER
# Returns 0 on pass/skip. On fail: rolls back web/dist to dist.prev and returns 1.
# Tip restore is the caller's job (hapi-driver-rebuild remat_rollback_live_tip).
driver_session_open_smoke_gate() {
    local driver="$1"
    local primary="${HAPI_PRIMARY:-$HOME/coding/hapi}"
    local smoke="${HAPI_SESSION_OPEN_SMOKE:-$primary/scripts/tooling/hapi-session-open-smoke.mjs}"
    local bun="${BUN:-$HOME/.bun/bin/bun}"
    local hub="${HAPI_HUB_URL:-${HAPI_HOST:-http://127.0.0.1:3006}}"

    if [[ "${HAPI_SKIP_SESSION_OPEN_SMOKE:-}" == "1" ]]; then
        echo "session-open-smoke: SKIP (HAPI_SKIP_SESSION_OPEN_SMOKE=1)"
        return 0
    fi
    if [[ ! -f "$smoke" ]]; then
        echo "WARNING: session-open-smoke script missing ($smoke) — skipping gate" >&2
        return 0
    fi

    # This gate runs TWO smokes, so it must say which one failed. The caller used
    # to hardcode "session-open-smoke failed" for every failure, which then became
    # the remat-hold reason — on 2026-12-07 a session-SEND failure was recorded and
    # reported as a session-OPEN failure, pointing the next reader at the wrong
    # script. Set the reason at every failing return.
    _HAPI_SMOKE_GATE_REASON=""

    # RETRY, added 2026-12-09. A SINGLE 5s probe used to decide this, and on a
    # loaded box that is a measurement taken at the wrong moment rather than a
    # sick hub. Measured case: this gate rolled back a promoted, web-verified tip
    # (7c8ec1cd8b49) at 14:11 while loadavg was 101/157/82 on 8 cores. Six probes
    # immediately afterwards returned HTTP 200 in ~10ms each, and the hub's
    # ActiveEnterTimestamp was unchanged — it never restarted and was never
    # unhealthy. One timed-out curl discarded a run that had passed every other
    # gate, and the old message ("hub health failed") reads as an outage to
    # whoever sees it.
    # 4 attempts with growing timeout and backoff; a hub that is genuinely down
    # still fails, just not in under six seconds.
    local _hc_try _hc_ok=0 _hc_timeout
    for _hc_try in 1 2 3 4; do
        _hc_timeout=$(( 5 + _hc_try * 5 ))
        if curl -sf --max-time "$_hc_timeout" "$hub/health" >/dev/null 2>&1; then
            _hc_ok=1
            if [[ "$_hc_try" -gt 1 ]]; then
                echo "hub health OK on attempt $_hc_try (earlier probes timed out — box under load, not a sick hub)" >&2
            fi
            break
        fi
        if [[ "$_hc_try" -lt 4 ]]; then
            sleep $(( _hc_try * 5 ))
        fi
    done
    if [[ "$_hc_ok" -ne 1 ]]; then
        echo "ERROR: hub health unreachable at $hub after 4 attempts (timeouts 10/15/20/25s) — cannot session-open-smoke; refusing to leave unverified dist" >&2
        echo "       loadavg $(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null) — under high load this can be probe starvation rather than a down hub; check 'systemctl is-active hapi-hub-oos.service' before assuming an outage" >&2
        _HAPI_SMOKE_GATE_REASON="hub health unreachable at $hub after 4 probes (no smoke ran)"
        driver_rollback_web_dist "$driver" || true
        return 1
    fi

    echo "Dogfood gate: hapi-session-open-smoke against $hub ..."
    local out rc=0
    out="$("$bun" run "$smoke" --hub "$hub" 2>&1)" || rc=$?
    printf '%s\n' "$out"
    if [[ "$rc" -ne 0 ]]; then
        echo "ERROR: session-open-smoke failed (exit $rc) — rolling back dogfood web/dist" >&2
        _HAPI_SMOKE_GATE_REASON="session-open-smoke failed"
        driver_rollback_web_dist "$driver" || true
        return 1
    fi

    # Mount ≠ send. Tip-forward absorb shipped composer Enter no-op while open-smoke stayed green.
    if [[ "${HAPI_SKIP_SESSION_SEND_SMOKE:-}" == "1" ]]; then
        echo "session-send-smoke: SKIP (HAPI_SKIP_SESSION_SEND_SMOKE=1)"
        return 0
    fi
    local send_smoke="${HAPI_SESSION_SEND_SMOKE:-$primary/scripts/tooling/hapi-session-send-smoke.mjs}"
    if [[ ! -f "$send_smoke" ]]; then
        echo "ERROR: session-send-smoke script missing ($send_smoke) — refuse unverified send path" >&2
        _HAPI_SMOKE_GATE_REASON="session-send-smoke script missing ($send_smoke)"
        driver_rollback_web_dist "$driver" || true
        return 1
    fi
    echo "Dogfood gate: hapi-session-send-smoke against $hub ..."
    rc=0
    out="$("$bun" run "$send_smoke" --hub "$hub" 2>&1)" || rc=$?
    printf '%s\n' "$out"
    if [[ "$rc" -ne 0 ]]; then
        echo "ERROR: session-send-smoke failed (exit $rc) — rolling back dogfood web/dist" >&2
        _HAPI_SMOKE_GATE_REASON="session-send-smoke failed"
        driver_rollback_web_dist "$driver" || true
        return 1
    fi
    return 0
}
