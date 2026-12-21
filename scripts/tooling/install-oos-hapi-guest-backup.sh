#!/usr/bin/env bash
# install-oos-hapi-guest-backup.sh
#
# Idempotent install/update of the hourly guest-local HAPI hub DB backup
# (backup-oos-hapi-db-guest.sh) on oos-linux (prometheus-automation). Copies
# the script to /var/lib/hapi/, installs the service+timer+drop-in, reloads
# systemd, and enables the timer. Safe to re-run.
#
# This script and everything it installs previously existed only as machine
# config with no copy in git — see
# docs/plans/2026-12-19-remat-blame-and-backup-ownership.md "Not tracked in
# git". This repo copy is now canonical; re-run this installer after editing
# scripts/tooling/backup-oos-hapi-db-guest.sh or the unit files here.
#
# Usage: sudo bash scripts/tooling/install-oos-hapi-guest-backup.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC_SCRIPT="$REPO_ROOT/scripts/tooling/backup-oos-hapi-db-guest.sh"
SRC_UNIT_DIR="$REPO_ROOT/scripts/tooling/systemd"

HAPI_HOME="${HAPI_HOME:-/var/lib/hapi}"
DEST_SCRIPT="${HAPI_HOME}/backup-oos-hapi-db-guest.sh"

[[ -f "$SRC_SCRIPT" ]] || { echo "install-oos-hapi-guest-backup: missing $SRC_SCRIPT" >&2; exit 1; }

install -o root -g root -m 0755 "$SRC_SCRIPT" "$DEST_SCRIPT"

install -o root -g root -m 0644 "$SRC_UNIT_DIR/hapi-guest-db-backup.service" \
  /etc/systemd/system/hapi-guest-db-backup.service
install -o root -g root -m 0644 "$SRC_UNIT_DIR/hapi-guest-db-backup.timer" \
  /etc/systemd/system/hapi-guest-db-backup.timer

mkdir -p /etc/systemd/system/hapi-guest-db-backup.service.d
install -o root -g root -m 0644 \
  "$SRC_UNIT_DIR/hapi-guest-db-backup.service.d/priority.conf" \
  /etc/systemd/system/hapi-guest-db-backup.service.d/priority.conf

systemctl daemon-reload
systemctl enable --now hapi-guest-db-backup.timer

echo "install-oos-hapi-guest-backup: installed script=$DEST_SCRIPT units=hapi-guest-db-backup.{service,timer}"
systemctl status hapi-guest-db-backup.timer --no-pager | head -5
