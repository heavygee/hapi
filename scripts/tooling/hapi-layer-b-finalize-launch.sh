#!/usr/bin/env bash
# Privileged Layer B finalize launcher (fleet system-scope).
#
# The unprivileged hub service (User=hapi) cannot create system-manager
# transient units via systemd-run (polkit manage-units requires auth_admin).
# This root-owned helper is the narrow authorized path: sudoers grants the
# hub account NOPASSWD to invoke ONLY this script, which then systemd-runs
# `hapi layer-b-finalize` outside the hub cgroup.
#
# Usage (from hub, via sudo -n):
#   hapi-layer-b-finalize-launch \
#     --bin /opt/hapi/hapi \
#     --hub-unit hapi-hub.service \
#     --runner-unit hapi-runner.service|none \
#     --stage-dir /var/lib/hapi/.cache/hapi-install \
#     --health-url http://127.0.0.1:3006/health \
#     [--listen-port 3006] \
#     [--home /var/lib/hapi] \
#     [--webhook-url URL]
#
# Install: scripts/tooling/install-hapi-systemd-units.sh --profile fleet-binary
# (copies to /usr/local/sbin + sudoers.d/hapi-layer-b).
set -euo pipefail

BIN=""
HUB_UNIT="hapi-hub.service"
RUNNER_UNIT="hapi-runner.service"
STAGE_DIR=""
HEALTH_URL=""
LISTEN_PORT=""
HAPI_HOME_DIR=""
WEBHOOK_URL=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --bin) BIN="${2:-}"; shift 2 ;;
        --hub-unit) HUB_UNIT="${2:-}"; shift 2 ;;
        --runner-unit) RUNNER_UNIT="${2:-}"; shift 2 ;;
        --stage-dir) STAGE_DIR="${2:-}"; shift 2 ;;
        --health-url) HEALTH_URL="${2:-}"; shift 2 ;;
        --listen-port) LISTEN_PORT="${2:-}"; shift 2 ;;
        --home) HAPI_HOME_DIR="${2:-}"; shift 2 ;;
        --webhook-url) WEBHOOK_URL="${2:-}"; shift 2 ;;
        -h|--help)
            sed -n '2,25p' "$0"
            exit 0
            ;;
        *)
            echo "ERROR: unknown arg: $1" >&2
            exit 2
            ;;
    esac
done

if [[ -z "$BIN" || ! -x "$BIN" ]]; then
    echo "ERROR: --bin must be an executable hapi binary (got: ${BIN:-empty})" >&2
    exit 2
fi
if [[ "$BIN" != /* ]]; then
    echo "ERROR: --bin must be an absolute path" >&2
    exit 2
fi
if [[ -z "$HUB_UNIT" || "$HUB_UNIT" != *.service ]]; then
    echo "ERROR: --hub-unit must be a .service name" >&2
    exit 2
fi

UNIT="hapi-layer-b-finalize-$(date +%s)"
ARGV=(
    systemd-run
    --collect
    "--unit=${UNIT}"
    --property=Type=oneshot
    --property=RemainAfterExit=no
    --setenv=HAPI_LAYER_B_MODE=finalize
    --setenv=HAPI_LAYER_B_SYSTEMCTL=system
    "--setenv=HAPI_HUB_BIN=${BIN}"
    "--setenv=HAPI_LAYER_B_HUB_UNIT=${HUB_UNIT}"
    "--setenv=HAPI_LAYER_B_RUNNER_UNIT=${RUNNER_UNIT}"
)
[[ -n "$STAGE_DIR" ]] && ARGV+=("--setenv=HAPI_LAYER_B_STAGE_DIR=${STAGE_DIR}")
[[ -n "$HEALTH_URL" ]] && ARGV+=("--setenv=HAPI_LAYER_B_HEALTH_URL=${HEALTH_URL}")
[[ -n "$LISTEN_PORT" ]] && ARGV+=("--setenv=HAPI_LISTEN_PORT=${LISTEN_PORT}")
[[ -n "$HAPI_HOME_DIR" ]] && ARGV+=("--setenv=HAPI_HOME=${HAPI_HOME_DIR}")
[[ -n "$WEBHOOK_URL" ]] && ARGV+=("--setenv=HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL=${WEBHOOK_URL}")

ARGV+=("$BIN" layer-b-finalize)
exec "${ARGV[@]}"
