#!/usr/bin/env bash
# Force tip convergence on THIS hub's active runners (heavygee/hapi#382 / #383).
#
# FORK-ONLY. Same hammer, two callers — do not conflate:
#   1) Soup kitchen tip thrash — remat arms HAPI_FLEET_PUSH_AFTER_RESTART into
#      hapi-restart-hub, or remat calls this when restart is skipped + idle.
#   2) Fleet seal — estate-hub dispatch after spoken seal; Layer A hubs after
#      they materialize a sealed tip (#383, hub-side).
# Bare hub restart / unrelated upgrades must NOT call this.
# Soft A6.5 keepalive remains reconnect backup only.
#
# Usage:
#   hapi-fleet-push-at-safe-idle.sh [--skip-working-check] [--dry-run]
#
# Env:
#   HAPI_HOST / HAPI_API_URL     hub base (default http://127.0.0.1:3006)
#   CLI_API_TOKEN                or ~/.hapi/settings.json cliApiToken
#   HAPI_SKIP_FLEET_PUSH_ON_RESTART=1    — no-op exit 0 (canonical; heavygee/hapi#382)
#   HAPI_SKIP_FLEET_PUSH_ON_SAFE_IDLE=1  — alias for the same skip
#   HAPI_FLEET_PUSH_FORCE_ALERT=0        — do not force alert-policy hosts (default 1)
#
set -euo pipefail

SKIP_WORKING_CHECK=0
DRY_RUN=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --skip-working-check) SKIP_WORKING_CHECK=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        -h|--help)
            sed -n '2,22p' "$0"
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            exit 2
            ;;
    esac
done

if [[ "${HAPI_SKIP_FLEET_PUSH_ON_RESTART:-}" == "1" || "${HAPI_SKIP_FLEET_PUSH_ON_SAFE_IDLE:-}" == "1" ]]; then
    echo "fleet-push-safe-idle: skipped (HAPI_SKIP_FLEET_PUSH_ON_RESTART / SAFE_IDLE)"
    exit 0
fi

HAPI_HOST="${HAPI_HOST:-${HAPI_API_URL:-http://127.0.0.1:3006}}"
HAPI_HOST="${HAPI_HOST%/}"
FORCE_ALERT="${HAPI_FLEET_PUSH_FORCE_ALERT:-1}"
if [[ "$FORCE_ALERT" == "1" ]]; then
    FORCE_JSON=true
else
    FORCE_JSON=false
fi

if [[ -z "${CLI_API_TOKEN:-}" ]] && command -v jq >/dev/null 2>&1; then
    SETTINGS_FILE="${HAPI_HOME:-$HOME/.hapi}/settings.json"
    if [[ -f "$SETTINGS_FILE" ]]; then
        CLI_API_TOKEN="$(jq -r '.cliApiToken // empty' "$SETTINGS_FILE" 2>/dev/null || true)"
    fi
fi
if [[ -z "${CLI_API_TOKEN:-}" ]]; then
    echo "fleet-push-safe-idle: ERROR — CLI_API_TOKEN missing (env or settings.json)" >&2
    exit 1
fi

# Hub must be answering before we fan out RPCs.
#
# Window sized for a POST-RESTART probe, which is the only context this runs in:
# hapi-driver-rebuild calls it immediately after `systemctl restart`, so "not
# answering yet" is the expected first state, not an error. The previous window
# was 15 attempts and on 2026-12-19 the hub bound after it expired — the remat
# reported "hub health not 200" and skipped the fleet push while the hub came up
# healthy seconds later. systemctl returning from `restart` means the unit is
# active, NOT that the listener is bound.
#
# `|| echo 000` was also wrong and produced the confusing "got 000000": curl with
# `-w '%{http_code}'` ALREADY prints 000 when the connection fails, and also
# exits non-zero, so the fallback appended a second 000 to curl's own. Use
# `|| true` so the variable holds exactly what curl reported.
code=000
for _ in $(seq 1 40); do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "$HAPI_HOST/health" 2>/dev/null || true)"
    if [[ "$code" == "200" ]]; then
        break
    fi
    sleep 1
done
if [[ "$code" != "200" ]]; then
    echo "fleet-push-safe-idle: ERROR — hub health not 200 at $HAPI_HOST (got ${code:-<no response>}) after 40 attempts" >&2
    exit 1
fi

mint_jwt() {
    curl -sS -X POST "$HAPI_HOST/api/auth" \
        --max-time 15 \
        -H 'Content-Type: application/json' \
        -d "$(jq -nc --arg t "$CLI_API_TOKEN" '{accessToken:$t}')" \
        | jq -r '.token // empty'
}

JWT="$(mint_jwt)"
if [[ -z "$JWT" ]]; then
    echo "fleet-push-safe-idle: ERROR — failed to mint JWT" >&2
    exit 1
fi

if [[ "$SKIP_WORKING_CHECK" -ne 1 ]]; then
    # Hub /api/sessions thinking flag = fleet idle-gate. Avoid hanging
    # hapi-sessions-health.sh which can stall remat for minutes.
    thinking="$(curl -sS --max-time 20 -H "Authorization: Bearer $JWT" \
        "$HAPI_HOST/api/sessions?limit=500" \
        | jq -r '[.sessions[]? | select(.thinking == true)] | length' 2>/dev/null || echo "")"
    if [[ -z "$thinking" || "$thinking" == "null" ]]; then
        echo "fleet-push-safe-idle: skip — could not measure thinking sessions; soft keepalive remains" >&2
        exit 0
    fi
    # Self-exempt: wrapped agent mid-turn should not block kitchen push forever.
    if [[ -n "${HAPI_SESSION_ID:-}" || -n "${CURSOR_AGENT:-}" || "${HAPI_AGENT_CONTEXT:-}" == "1" ]]; then
        if [[ "$thinking" -gt 0 ]]; then
            thinking=$((thinking - 1))
        fi
    fi
    if [[ "$thinking" -gt 0 ]]; then
        echo "fleet-push-safe-idle: skip — thinking=$thinking (not a safe idle moment)" >&2
        exit 0
    fi
fi

MACHINES_JSON="$(curl -sS --max-time 20 "$HAPI_HOST/api/machines" -H "Authorization: Bearer $JWT")"
IDS="$(printf '%s' "$MACHINES_JSON" | jq -r '[.machines[]? | select(.active == true) | .id] | unique | .[]' 2>/dev/null || true)"
if [[ -z "$IDS" ]]; then
    # Some hubs return a bare array
    IDS="$(printf '%s' "$MACHINES_JSON" | jq -r '[.[]? | select(.active == true) | .id] | unique | .[]' 2>/dev/null || true)"
fi
ID_COUNT="$(printf '%s\n' "$IDS" | sed '/^$/d' | wc -l | tr -d ' ')"
if [[ "$ID_COUNT" -eq 0 ]]; then
    echo "fleet-push-safe-idle: no active machines — nothing to push"
    exit 0
fi

BODY="$(printf '%s\n' "$IDS" | jq -Rsc --argjson force "$FORCE_JSON" '
  (split("\n") | map(select(length > 0))) as $ids
  | {machineIds: $ids, forceAlert: $force}
')"

echo "fleet-push-safe-idle: pushing tip to $ID_COUNT active machine(s) (forceAlert=$FORCE_JSON)"
if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "fleet-push-safe-idle: dry-run body: $BODY"
    exit 0
fi

RESP="$(curl -sS --max-time 120 -X POST "$HAPI_HOST/api/fleet/push-upgrade" \
    -H "Authorization: Bearer $JWT" \
    -H 'Content-Type: application/json' \
    -d "$BODY")"
echo "$RESP" | jq -c '{
  upgraded: [.results[]? | select(.action=="upgraded") | (.host // .machineId // .id)],
  already: [.results[]? | select(.action=="already-current") | (.host // .machineId // .id)],
  banner: [.results[]? | select(.action=="banner") | (.host // .machineId // .id)],
  skipped: [.results[]? | select(.action=="skipped") | (.host // .machineId // .id)],
  errors: [.results[]? | select(.action=="error") | {host:(.host // .machineId), message}]
}' 2>/dev/null || echo "$RESP"
echo "fleet-push-safe-idle: done"
