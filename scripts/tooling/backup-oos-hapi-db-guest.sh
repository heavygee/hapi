#!/usr/bin/env bash
# Guest-local SQLite backup of live hub DB on oos-linux.
#
# Local dumps on /work are for *fast* restore only. Encrypted history lives on
# proxmox in hapi-hub-db.borg (protect-oos-hapi-state / backup-oos-hapi-db-live,
# 4x daily). Do NOT keep a full day of hourlies here — each dump is ~5 GiB and
# /work is shared with Jessica CI (needs >=20 GiB free).
#
# GFS retention (union):
#   KEEP_HOURLY newest hourlies, KEEP_DAILY one-per-day, KEEP_WEEKLY one-per-ISO-week.
# Only the current `hapi-guest-latest.db` is kept uncompressed (fast restore);
# every dump it supersedes is gzipped in place as soon as a newer one lands.
# Defaults 2/2/1 => worst case 5 kept dumps, ~4 compressed (~2.9G) + 1 live
# (~5.2G) ~= 17G, comfortably under MAX_DIR_GB=20 (a true backstop, not a
# routine clamp — see docs/plans/2026-12-19-remat-blame-and-backup-ownership.md
# for why the old 3/3/2 + uncompressed-everything combination could never
# satisfy its own cap).
#
# Install: scripts/tooling/install-oos-hapi-guest-backup.sh
# Prune only: HAPI_GUEST_PRUNE_ONLY=1 $0
set -euo pipefail

HAPI_HOME="${HAPI_HOME:-/var/lib/hapi}"
# Cold volume holds ACP stores — dumps must not live there (2026-08-19 ENOSPC).
BACKUP_DIR="${HAPI_BACKUP_DIR:-/work/hapi-guest-backups}"
KEEP_HOURLY="${HAPI_GUEST_KEEP_HOURLY:-2}"
KEEP_DAILY="${HAPI_GUEST_KEEP_DAILY:-2}"
KEEP_WEEKLY="${HAPI_GUEST_KEEP_WEEKLY:-1}"
# Above Jessica CI docker admission floor (20 GiB on /work).
MIN_FREE_GB="${HAPI_GUEST_MIN_FREE_GB:-25}"
MAX_DIR_GB="${HAPI_GUEST_MAX_DIR_GB:-20}"
# Foreign producer: backup-oos-hapi-db-live.sh (lockhouse-janus, runs on the
# homelab orchestrator) stages a transient copy here via SSH, rsyncs it out,
# then `sudo rm -f`s it. Files matching this glob older than the age guard
# below are leftovers from a run whose cleanup step never completed (network
# drop, host reboot mid-transfer) — not managed data, and not ours to retain.
ORPHAN_AGE_SECONDS="${HAPI_GUEST_ORPHAN_AGE_SECONDS:-14400}"

# Serialize against concurrent invocations (timer vs. a manual/debug run). Two
# unlocked runs racing prune_gfs against each other produced transient
# "No such file or directory" unlink warnings during testing on 2026-12-20 —
# harmless (caught, logged, both finished), but worth closing. 30s is well
# over normal variance; a real overlap waits briefly, then skips rather than
# piling up VACUUM INTOs.
LOCK_DIR="${HAPI_HOME}/locks"
mkdir -p "$LOCK_DIR" 2>/dev/null || true
exec 200>"${LOCK_DIR}/guest-db-backup.lock"
if ! flock -w 30 200; then
  echo "backup-oos-hapi-db-guest: another run holds the lock, skipping" >&2
  exit 0
fi

prune_gfs() {
  python3 - "$BACKUP_DIR" "$KEEP_HOURLY" "$KEEP_DAILY" "$KEEP_WEEKLY" "$MAX_DIR_GB" "$ORPHAN_AGE_SECONDS" <<'PY'
import re
import sys
import time
from datetime import datetime
from pathlib import Path

backup_dir = Path(sys.argv[1])
keep_hourly, keep_daily, keep_weekly = (int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]))
max_dir_gb = float(sys.argv[5])
orphan_age_seconds = float(sys.argv[6])
backup_dir.mkdir(parents=True, exist_ok=True)

# One-shot orphans from ad-hoc live pulls / old names
for orphan in backup_dir.glob("hapi-live-*.db"):
    try:
        orphan.unlink()
        print(f"backup-oos-hapi-db-guest: dropped orphan {orphan.name}")
    except OSError as exc:
        print(f"WARN drop orphan {orphan}: {exc}", file=sys.stderr)

# Foreign producer (backup-oos-hapi-db-live.sh on the homelab orchestrator)
# stages transiently here and is supposed to self-delete over SSH after
# rsync. Age-guard so we never touch a file mid-transfer.
now = time.time()
for orphan in list(backup_dir.glob("hapi-homelab-pull-*.db")) + list(backup_dir.glob("hapi-homelab-pull-*.db.gz")):
    try:
        if now - orphan.stat().st_mtime < orphan_age_seconds:
            continue
        orphan.unlink()
        print(f"backup-oos-hapi-db-guest: dropped stale foreign-producer leftover {orphan.name}")
    except OSError as exc:
        print(f"WARN drop foreign leftover {orphan}: {exc}", file=sys.stderr)

def strip_suffix(name: str) -> str:
    return re.sub(r"\.db(\.gz)?$", "", name.removeprefix("hapi-guest-"))

files = sorted(
    [
        p
        for p in list(backup_dir.glob("hapi-guest-*.db")) + list(backup_dir.glob("hapi-guest-*.db.gz"))
        if p.is_file() and not p.is_symlink()
    ],
    key=lambda p: p.name,
    reverse=True,
)
keep: set[Path] = set()

for f in files[:keep_hourly]:
    keep.add(f.resolve())

seen_days: set[str] = set()
for f in files:
    stamp = strip_suffix(f.name)
    if len(stamp) < 8:
        continue
    day = stamp[:8]
    if day in seen_days:
        continue
    seen_days.add(day)
    keep.add(f.resolve())
    if len(seen_days) >= keep_daily:
        break

seen_weeks: set[str] = set()
for f in files:
    stamp = strip_suffix(f.name)
    try:
        dt = datetime.strptime(stamp, "%Y%m%d%H%M%S")
    except ValueError:
        continue
    week = dt.strftime("%G-W%V")
    if week in seen_weeks:
        continue
    seen_weeks.add(week)
    keep.add(f.resolve())
    if len(seen_weeks) >= keep_weekly:
        break

latest = backup_dir / "hapi-guest-latest.db"
if latest.exists():
    try:
        keep.add(latest.resolve())
    except OSError:
        pass

removed = 0
bytes_removed = 0
for f in files:
    if f.resolve() in keep:
        continue
    try:
        bytes_removed += f.stat().st_size
        f.unlink()
        removed += 1
    except OSError as exc:
        print(f"WARN prune failed {f}: {exc}", file=sys.stderr)

# Hard cap: drop oldest keepers until under MAX_DIR_GB (never drop latest symlink target).
def dir_bytes() -> int:
    total = 0
    for p in list(backup_dir.glob("hapi-guest-*.db")) + list(backup_dir.glob("hapi-guest-*.db.gz")):
        if p.is_symlink() or not p.is_file():
            continue
        try:
            total += p.stat().st_size
        except OSError:
            pass
    return total

latest_target = None
if latest.exists():
    try:
        latest_target = latest.resolve()
    except OSError:
        latest_target = None

cap_removed = 0
max_bytes = int(max_dir_gb * (1024**3))
while dir_bytes() > max_bytes:
    remaining = sorted(
        [
            p
            for p in list(backup_dir.glob("hapi-guest-*.db")) + list(backup_dir.glob("hapi-guest-*.db.gz"))
            if p.is_file()
            and not p.is_symlink()
            and (latest_target is None or p.resolve() != latest_target)
        ],
        key=lambda p: p.name,
    )
    if not remaining:
        break
    victim = remaining[0]
    try:
        bytes_removed += victim.stat().st_size
        victim.unlink()
        removed += 1
        cap_removed += 1
        keep.discard(victim.resolve())
    except OSError as exc:
        print(f"WARN cap prune failed {victim}: {exc}", file=sys.stderr)
        break

print(
    f"backup-oos-hapi-db-guest: gfs keep={len(keep)} "
    f"hourly={keep_hourly} daily={keep_daily} weekly={keep_weekly} "
    f"max_dir_gb={max_dir_gb} cap_removed={cap_removed} "
    f"removed={removed} freed_gb={bytes_removed / (1024**3):.1f} "
    f"dir_gb={dir_bytes() / (1024**3):.1f}"
)
PY
}

free_gb_on() {
  local path="$1"
  df -BG --output=avail "$path" 2>/dev/null | awk 'NR==2 {gsub(/G/,""); print $1+0}'
}

mkdir -p "$BACKUP_DIR"

# Leftover 6-hourly live-pull temps on cold (canonical copy is homelab Borg).
find /var/lib/hapi/cold/backups -maxdepth 1 -type f \( \
  -name 'hapi-20*.db' -o -name 'hapi-guest-*.db-journal' -o -name 'hapi-phase-q-pre-*' \
\) -delete 2>/dev/null || true

# One-shot migration: GFS-prune leftover dumps on the cold volume, then leave
# that directory empty so ACP can breathe. New dumps go to BACKUP_DIR (/work).
COLD_BACKUPS="/var/lib/hapi/cold/backups"
if [[ -d "$COLD_BACKUPS" ]]; then
  BACKUP_DIR="$COLD_BACKUPS" prune_gfs || true
  # After GFS, still don't keep dumps on cold — move keepers to /work, drop rest.
  python3 - "$COLD_BACKUPS" "$BACKUP_DIR" <<'PY'
import shutil, sys
from pathlib import Path
src, dest = Path(sys.argv[1]), Path(sys.argv[2])
dest.mkdir(parents=True, exist_ok=True)
moved = 0
for f in sorted(src.glob("hapi-guest-*.db")):
    if f.is_symlink():
        f.unlink(missing_ok=True)
        continue
    target = dest / f.name
    if target.exists():
        f.unlink()
        continue
    try:
        shutil.move(str(f), str(target))
        moved += 1
    except OSError as exc:
        print(f"WARN move {f.name}: {exc}", file=sys.stderr)
print(f"backup-oos-hapi-db-guest: moved {moved} keepers cold -> {dest}")
PY
fi

prune_gfs

if [[ "${HAPI_GUEST_PRUNE_ONLY:-0}" == "1" ]]; then
  echo "backup-oos-hapi-db-guest: prune-only done dir=${BACKUP_DIR}"
  exit 0
fi

avail="$(free_gb_on "$BACKUP_DIR")"
if [[ -z "$avail" ]] || (( avail < MIN_FREE_GB )); then
  echo "backup-oos-hapi-db-guest: REFUSING create — ${BACKUP_DIR} has ${avail:-?}G free (need >= ${MIN_FREE_GB}G)" >&2
  exit 1
fi

[[ -f "${HAPI_HOME}/hapi.db" ]] || { echo "backup-oos-hapi-db-guest: missing ${HAPI_HOME}/hapi.db" >&2; exit 1; }
command -v sqlite3 >/dev/null || { echo "backup-oos-hapi-db-guest: install sqlite3" >&2; exit 1; }

STAMP="$(date +%Y%m%d%H%M%S)"
OUT="${BACKUP_DIR}/hapi-guest-${STAMP}.db"

# VACUUM INTO, not `.backup`. Changed 2026-12-05 by tooling/meta (session
# cbd1073e) after MEASURING both against the live DB.
#
# `.backup` steps the live database page by page and restarts when a writer
# commits. Against this hub that stalled DB-touching requests badly: POST
# /api/auth measured 0-1ms on nine samples outside the backup window and 11-12s
# inside it, repeatedly, which is past the 10s token-exchange timeout — so
# fleet coordination (ping_peer, token exchange) failed for part of every hour.
# An earlier attempt to fix that with `Nice=19` + idle IO priority made the job
# 4m41s -> 36s and left the 12s stall untouched, because the contention is on
# the DATABASE, not the scheduler. See the priority.conf drop-in, which says so.
#
# VACUUM INTO takes ONE read transaction. In WAL mode readers do not block
# writers, so the hub keeps serving. Measured on this box, 4.6G source:
#   duration     3m04s wall, 7.6s user, 19.8s sys  (I/O bound, barely any CPU)
#   output       4.3G (defragmented), PRAGMA integrity_check = ok, 41 tables
#                matching the source
#   auth during  30 samples: mean 4ms, max 60ms, ZERO over 1s
#   auth before  10 samples: median 0.6ms
# i.e. no measurable stall while copying the whole database.
#
# Two caveats worth keeping:
#  - VACUUM INTO REFUSES if the target exists. OUT is timestamped to the second
#    so a collision needs two runs in the same second; the rm -f makes that a
#    non-event instead of a failed backup.
#  - This does NOT make the hub immune to starvation generally. A heavy remat or
#    concurrent CI still slows DB-touching requests. It removes the hourly
#    scheduled trigger, not the class. Do not read it as "auth is fixed".
rm -f "${OUT}"
sqlite3 "${HAPI_HOME}/hapi.db" "VACUUM INTO '${OUT}'"

# Refuse to publish or prune on a copy that is not a readable database. The
# script runs under `set -euo pipefail`, so a non-zero sqlite3 already aborts
# before the symlink — but an exit-0-with-garbage would previously have been
# symlinked as `latest` AND triggered prune_gfs, deleting good older backups in
# favour of a broken one. quick_check rather than integrity_check: it is the
# cheap structural pass, appropriate for every hourly run.
if ! sqlite3 "${OUT}" 'PRAGMA quick_check;' 2>/dev/null | head -1 | grep -qx 'ok'; then
  echo "backup-oos-hapi-db-guest: REFUSING publish — ${OUT} failed quick_check" >&2
  exit 1
fi

# Capture the dump we are about to supersede BEFORE repointing the symlink, so
# it can be compressed once it is no longer "latest". Only the current latest
# is ever kept uncompressed — everything older gets gzipped here, immediately,
# rather than relying on a separate pass (which previously left `.db.gz` files
# that prune_gfs's glob didn't match at all, permanently exempting them from
# retention — see docs/plans/2026-12-19-remat-blame-and-backup-ownership.md).
PREV_LATEST=""
if [[ -L "${BACKUP_DIR}/hapi-guest-latest.db" ]]; then
  PREV_LATEST="$(readlink -f "${BACKUP_DIR}/hapi-guest-latest.db" || true)"
fi

ln -sfn "$(basename "$OUT")" "${BACKUP_DIR}/hapi-guest-latest.db"

if [[ -n "$PREV_LATEST" && -f "$PREV_LATEST" && "$PREV_LATEST" != "$OUT" && "$PREV_LATEST" != *.gz ]]; then
  # -1: the 2026-12-19 manual compression used -1 for the same reason — this
  # run measured 24m wall / 5m55s CPU at the default level 6 on a 5.2G dump
  # under Nice=19, which eats most of the gap before the next hourly trigger.
  gzip -1 -f "$PREV_LATEST" || echo "backup-oos-hapi-db-guest: WARN gzip failed for ${PREV_LATEST}" >&2
fi

prune_gfs
echo "backup-oos-hapi-db-guest: ${OUT}"
