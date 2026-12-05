#!/usr/bin/env bash
# Security regressions for the privileged Layer B launcher (#360).
# Run: bash scripts/tooling/hapi-layer-b-finalize-launch.test.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LAUNCHER="$ROOT/scripts/tooling/hapi-layer-b-finalize-launch.sh"
fail=0
check() {
    local name="$1"
    shift
    if "$@"; then
        echo "ok - $name"
    else
        echo "not ok - $name"
        fail=1
    fi
}

# --bin must be rejected (hub→root escalation vector)
out="$("$LAUNCHER" --bin /tmp/evil --hub-unit hapi-hub.service 2>&1)" && rc=0 || rc=$?
check "rejects --bin" test "$rc" -eq 2
check "rejects --bin message" grep -qi 'not accepted\|never execs' <<<"$out"

# Arbitrary hub unit rejected
out="$("$LAUNCHER" --hub-unit evil.service 2>&1)" && rc=0 || rc=$?
check "rejects non-allowlisted hub-unit" test "$rc" -eq 2

# Runner unit must be allowlisted (symmetric with hub-unit)
out="$("$LAUNCHER" --runner-unit evil.service 2>&1)" && rc=0 || rc=$?
check "rejects non-allowlisted runner-unit" test "$rc" -eq 2

# Stage dir outside /var/lib/hapi rejected
out="$("$LAUNCHER" --stage-dir /tmp/stage 2>&1)" && rc=0 || rc=$?
check "rejects /tmp stage-dir" test "$rc" -eq 2

out="$("$LAUNCHER" --stage-dir '/var/lib/hapi/../tmp/x' 2>&1)" && rc=0 || rc=$?
check "rejects stage-dir with .." test "$rc" -eq 2

# Home must be exact
out="$("$LAUNCHER" --home /tmp 2>&1)" && rc=0 || rc=$?
check "rejects non-fleet --home" test "$rc" -eq 2

# Must not exec service-writable /opt/hapi/hapi as the systemd-run payload
if grep -E 'ARGV\+=\("\$BIN"|ARGV\+=\("\$INSTALL_BIN"|/opt/hapi/hapi layer-b-finalize' "$LAUNCHER"; then
    echo "not ok - no systemd-run of /opt/hapi/hapi"
    fail=1
else
    echo "ok - no systemd-run of /opt/hapi/hapi"
fi
if grep -q '\$SELF' "$LAUNCHER" && grep -q -- '--finalize' "$LAUNCHER"; then
    echo "ok - finalize re-execs SELF not fleet binary"
else
    echo "not ok - finalize re-execs SELF not fleet binary"
    fail=1
fi

if [[ "$fail" -ne 0 ]]; then
    echo "FAILED"
    exit 1
fi
echo "all ok"
