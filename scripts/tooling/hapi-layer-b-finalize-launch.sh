#!/usr/bin/env bash
# Privileged Layer B finalize launcher (fleet system-scope).
#
# SECURITY: This script runs as root via NOPASSWD sudo from the unprivileged
# hub account (User=hapi). Argument handling MUST NOT allow that account to
# pick an arbitrary executable — that is hub→root escalation.
#
# Contract:
#   - Binary is HARDCODED to /opt/hapi/hapi (fleet-binary install path).
#     There is no --bin flag. Callers cannot override it.
#   - Unit names are allowlisted (exact match).
#   - Paths/URLs are constrained to fleet-safe shapes.
#
# Usage (from hub, via sudo -n):
#   hapi-layer-b-finalize-launch \
#     [--hub-unit hapi-hub.service] \
#     [--runner-unit hapi-runner.service|none] \
#     [--stage-dir /var/lib/hapi/.cache/hapi-install] \
#     [--health-url http://127.0.0.1:3006/health] \
#     [--listen-port 3006] \
#     [--home /var/lib/hapi] \
#     [--webhook-url URL]
#
# Install: scripts/tooling/install-hapi-systemd-units.sh --profile fleet-binary
# (copies to /usr/local/sbin + sudoers.d/hapi-layer-b).
set -euo pipefail

# Hardcoded — never accept from argv (Meta #360 security finding).
readonly BIN=/opt/hapi/hapi

HUB_UNIT="hapi-hub.service"
RUNNER_UNIT="hapi-runner.service"
STAGE_DIR=""
HEALTH_URL=""
LISTEN_PORT=""
HAPI_HOME_DIR=""
WEBHOOK_URL=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --bin|--bin=*)
            echo "ERROR: --bin is not accepted; binary is fixed at ${BIN}" >&2
            exit 2
            ;;
        --hub-unit) HUB_UNIT="${2:-}"; shift 2 ;;
        --runner-unit) RUNNER_UNIT="${2:-}"; shift 2 ;;
        --stage-dir) STAGE_DIR="${2:-}"; shift 2 ;;
        --health-url) HEALTH_URL="${2:-}"; shift 2 ;;
        --listen-port) LISTEN_PORT="${2:-}"; shift 2 ;;
        --home) HAPI_HOME_DIR="${2:-}"; shift 2 ;;
        --webhook-url) WEBHOOK_URL="${2:-}"; shift 2 ;;
        -h|--help)
            sed -n '2,30p' "$0"
            exit 0
            ;;
        *)
            echo "ERROR: unknown arg: $1" >&2
            exit 2
            ;;
    esac
done

if [[ ! -x "$BIN" ]]; then
    echo "ERROR: fleet binary missing or not executable: $BIN" >&2
    exit 2
fi

# Exact allowlist — do not pattern-match unit names.
case "$HUB_UNIT" in
    hapi-hub.service) ;;
    *)
        echo "ERROR: --hub-unit not allowlisted (got: ${HUB_UNIT})" >&2
        exit 2
        ;;
esac
case "$RUNNER_UNIT" in
    hapi-runner.service|none) ;;
    *)
        echo "ERROR: --runner-unit not allowlisted (got: ${RUNNER_UNIT})" >&2
        exit 2
        ;;
esac

# Stage / home must stay under the fleet HAPI_HOME tree (no /tmp tricks).
if [[ -n "$STAGE_DIR" ]]; then
    if [[ "$STAGE_DIR" != /var/lib/hapi && "$STAGE_DIR" != /var/lib/hapi/* ]]; then
        echo "ERROR: --stage-dir must be under /var/lib/hapi (got: ${STAGE_DIR})" >&2
        exit 2
    fi
    # Reject path components that escape via .. even if prefix-matched badly.
    if [[ "$STAGE_DIR" == *..* ]]; then
        echo "ERROR: --stage-dir must not contain .." >&2
        exit 2
    fi
fi
if [[ -n "$HAPI_HOME_DIR" && "$HAPI_HOME_DIR" != /var/lib/hapi ]]; then
    echo "ERROR: --home must be exactly /var/lib/hapi (got: ${HAPI_HOME_DIR})" >&2
    exit 2
fi
if [[ -n "$HEALTH_URL" && ! "$HEALTH_URL" =~ ^http://127\.0\.0\.1:[0-9]{1,5}/health$ ]]; then
    echo "ERROR: --health-url must be http://127.0.0.1:<port>/health" >&2
    exit 2
fi
if [[ -n "$LISTEN_PORT" && ! "$LISTEN_PORT" =~ ^[0-9]{1,5}$ ]]; then
    echo "ERROR: --listen-port must be numeric" >&2
    exit 2
fi
if [[ -n "$WEBHOOK_URL" && ! "$WEBHOOK_URL" =~ ^https?://[A-Za-z0-9._~:/?#\[\]@!$\&\'\(\)\*\+,;=%-]+$ ]]; then
    echo "ERROR: --webhook-url rejected" >&2
    exit 2
fi

UNIT="hapi-layer-b-finalize-$(date +%s)-${RANDOM}${RANDOM}"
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
