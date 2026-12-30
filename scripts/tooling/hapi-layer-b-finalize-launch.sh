#!/usr/bin/env bash
# Privileged Layer B finalize launcher (fleet system-scope).
#
# SECURITY: Runs as root via NOPASSWD sudo from User=hapi. Must NOT execute
# the service-writable /opt/hapi/hapi as root — that path is replaced by the
# hub before sudo (putHubBinaryInPlace), so a compromised hub account could
# plant arbitrary bytes there. This script is root-owned at
# /usr/local/sbin/hapi-layer-b-finalize-launch; finalize orchestration lives
# HERE, not in the fleet binary (#360 P1).
#
# INVARIANT (one bug, five findings — bin exec, rollback tmp, previous read,
# currency write, cross-fs mv): root may touch only root-owned, root-only-
# writable paths. Anything under /var/lib/hapi or /opt/hapi goes through
# as_service_user. The sole root write into a service-controlled name is
# `mv -fT` onto INSTALL_BIN, which is safe ONLY via rename(2) — so INSTALL_BIN
# must be asserted non-symlink AND on the same filesystem as the staging dir
# (cross-fs mv degrades to copy+unlink, and copy follows a planted symlink).
# as_service_user is only meaningful if SERVICE_USER is not uid 0 — assert that
# at resolution (name blacklist misses aliased root accounts). Privilege-drop
# tooling is hardcoded (/usr/sbin/runuser, /bin/systemctl) so PATH wrappers
# cannot silently redefine the drop.
#
# Two phases:
#   1) entry (from hub via sudo -n): systemd-run a oneshot that re-execs THIS
#      script with --finalize (escapes hub KillMode=control-group).
#   2) --finalize: systemctl restart + /health poll + restore hapi.previous.
#
# Usage (from hub):
#   hapi-layer-b-finalize-launch \
#     [--hub-unit hapi-hub.service] \
#     [--runner-unit hapi-runner.service|none] \
#     [--stage-dir /var/lib/hapi/.cache/hapi-install] \
#     [--health-url http://127.0.0.1:3006/health] \
#     [--listen-port 3006] \
#     [--home /var/lib/hapi] \
#     [--db-path /var/lib/hapi/hapi.db] \
#     [--webhook-url URL] \
#     [--health-wait-ms 90000]
#
# Install: scripts/tooling/install-hapi-systemd-units.sh --profile fleet-binary
set -euo pipefail

# Assign before readonly — otherwise the ! -x fallback dies under set -e
# (bash: "SELF: readonly variable") when the installed path is missing (dev/test).
SELF=/usr/local/sbin/hapi-layer-b-finalize-launch
[[ -x "$SELF" ]] || SELF="$(readlink -f "$0")"
readonly SELF
# Root-controlled install path (installer writes /etc/hapi/layer-b.conf). Never
# accept --bin from the unprivileged caller — that was the hub→root hole (#360).
readonly LAYER_B_CONF=/etc/hapi/layer-b.conf
assert_layer_b_conf_safe() {
    if [[ ! -e "$LAYER_B_CONF" ]]; then
        return 0
    fi
    if [[ -L "$LAYER_B_CONF" ]]; then
        echo "ERROR: $LAYER_B_CONF must not be a symlink" >&2
        exit 2
    fi
    local owner mode world_bits
    owner="$(stat -c '%u' -- "$LAYER_B_CONF")"
    mode="$(stat -c '%a' -- "$LAYER_B_CONF")"
    world_bits=$((8#$mode & 8#022))
    if [[ "$owner" != 0 || "$world_bits" -ne 0 ]]; then
        echo "ERROR: $LAYER_B_CONF must be root-owned and not group/world-writable" >&2
        exit 2
    fi
}

conf_get() {
    local key="$1" default="$2" value
    assert_layer_b_conf_safe
    if [[ -e "$LAYER_B_CONF" ]]; then
        value="$(sed -n "s/^${key}=//p" "$LAYER_B_CONF" | head -1 | tr -d '\r')"
        if [[ -n "$value" ]]; then
            printf '%s' "$value"
            return 0
        fi
    fi
    printf '%s' "$default"
}

resolve_install_bin() {
    local bin
    bin="$(conf_get INSTALL_BIN /opt/hapi/hapi)"
    if [[ "$bin" != /* || "$bin" == *..* ]]; then
        echo "ERROR: INSTALL_BIN must be an absolute path without .." >&2
        exit 2
    fi
    printf '%s' "$bin"
}

resolve_service_user() {
    local user uid
    user="$(conf_get SERVICE_USER hapi)"
    if [[ ! "$user" =~ ^[a-z_][a-z0-9_-]*$ ]]; then
        echo "ERROR: SERVICE_USER invalid: $user" >&2
        exit 2
    fi
    # Check uid when the account exists — "root" / any uid-0 alias would make
    # every as_service_user call a no-op. Missing user is fail-closed later in
    # as_service_user (argv validation must still run on hosts without `hapi`).
    uid="$(id -u "$user" 2>/dev/null || true)"
    if [[ "$uid" == "0" ]]; then
        echo "ERROR: SERVICE_USER must not be uid 0 — privilege drop would be a no-op" >&2
        exit 2
    fi
    printf '%s' "$user"
}

INSTALL_BIN="$(resolve_install_bin)"
readonly INSTALL_BIN
# Fleet service identity from installer (--hapi-user); never invent from argv.
SERVICE_USER="$(resolve_service_user)"
readonly SERVICE_USER
# Installed HAPI_HOME (supports --hapi-home); stage-dir must stay under this.
resolve_hapi_home() {
    local home
    home="$(conf_get HAPI_HOME /var/lib/hapi)"
    if [[ "$home" != /* || "$home" == *..* ]]; then
        echo "ERROR: HAPI_HOME must be an absolute path without .." >&2
        exit 2
    fi
    printf '%s' "$home"
}
CONF_HAPI_HOME="$(resolve_hapi_home)"
readonly CONF_HAPI_HOME
# Optional root-recorded paths for installs that place DB / listen outside the
# HAPI_HOME tree (still exact-match only — not caller-chosen arbitrary paths).
CONF_DB_PATH="$(conf_get DB_PATH '')"
readonly CONF_DB_PATH
CONF_LISTEN_HOST="$(conf_get LISTEN_HOST '127.0.0.1')"
readonly CONF_LISTEN_HOST

# Absolute path — same class as /bin/systemctl. secure_path prefers
# /usr/local/* wrappers; bare `runuser` would silently change what "drop
# privileges" means. Prefer /usr/sbin then /sbin.
readonly RUNUSER_BIN="$(
    if [[ -x /usr/sbin/runuser ]]; then printf '%s' /usr/sbin/runuser
    elif [[ -x /sbin/runuser ]]; then printf '%s' /sbin/runuser
    else printf '%s' ''
    fi
)"

# Drop to the service identity for any read/write under /var/lib/hapi (and for
# reading hapi.previous). Root following a planted symlink there is the bug.
as_service_user() {
    if [[ "$(id -u)" -eq 0 ]]; then
        local drop_uid
        drop_uid="$(id -u "$SERVICE_USER" 2>/dev/null || true)"
        if [[ -z "$drop_uid" ]]; then
            echo "ERROR: service user $SERVICE_USER missing" >&2
            return 1
        fi
        if [[ "$drop_uid" == "0" ]]; then
            echo "ERROR: SERVICE_USER must not be uid 0 — privilege drop would be a no-op" >&2
            return 1
        fi
        if [[ -z "$RUNUSER_BIN" ]]; then
            echo "ERROR: /usr/sbin/runuser (or /sbin/runuser) required to drop privileges" >&2
            return 1
        fi
        "$RUNUSER_BIN" -u "$SERVICE_USER" -- "$@"
    else
        # Dev/test (launcher not invoked via sudo): already unprivileged.
        "$@"
    fi
}

HUB_UNIT="hapi-hub.service"
RUNNER_UNIT="hapi-runner.service"
STAGE_DIR=""
HEALTH_URL=""
LISTEN_PORT=""
HAPI_HOME_DIR=""
DB_PATH_ARG=""
WEBHOOK_URL=""
HEALTH_WAIT_MS=90000
FINALIZE=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --finalize) FINALIZE=1; shift ;;
        --bin|--bin=*)
            echo "ERROR: --bin is not accepted; finalize never execs the fleet binary as root" >&2
            exit 2
            ;;
        --hub-unit) HUB_UNIT="${2:-}"; shift 2 ;;
        --runner-unit) RUNNER_UNIT="${2:-}"; shift 2 ;;
        --stage-dir) STAGE_DIR="${2:-}"; shift 2 ;;
        --health-url) HEALTH_URL="${2:-}"; shift 2 ;;
        --listen-port) LISTEN_PORT="${2:-}"; shift 2 ;;
        --home) HAPI_HOME_DIR="${2:-}"; shift 2 ;;
        --db-path) DB_PATH_ARG="${2:-}"; shift 2 ;;
        --webhook-url) WEBHOOK_URL="${2:-}"; shift 2 ;;
        --health-wait-ms) HEALTH_WAIT_MS="${2:-}"; shift 2 ;;
        -h|--help)
            sed -n '2,36p' "$0"
            exit 0
            ;;
        *)
            echo "ERROR: unknown arg: $1" >&2
            exit 2
            ;;
    esac
done

case "$HUB_UNIT" in
    hapi-hub.service) ;;
    *) echo "ERROR: --hub-unit not allowlisted (got: ${HUB_UNIT})" >&2; exit 2 ;;
esac
case "$RUNNER_UNIT" in
    hapi-runner.service|none) ;;
    *) echo "ERROR: --runner-unit not allowlisted (got: ${RUNNER_UNIT})" >&2; exit 2 ;;
esac

if [[ -n "$STAGE_DIR" ]]; then
    if [[ "$STAGE_DIR" != "$CONF_HAPI_HOME" && "$STAGE_DIR" != "$CONF_HAPI_HOME"/* ]]; then
        echo "ERROR: --stage-dir must be under $CONF_HAPI_HOME (got: ${STAGE_DIR})" >&2
        exit 2
    fi
    if [[ "$STAGE_DIR" == *..* ]]; then
        echo "ERROR: --stage-dir must not contain .." >&2
        exit 2
    fi
fi
if [[ -n "$HAPI_HOME_DIR" && "$HAPI_HOME_DIR" != "$CONF_HAPI_HOME" ]]; then
    echo "ERROR: --home must match installed HAPI_HOME ($CONF_HAPI_HOME) (got: ${HAPI_HOME_DIR})" >&2
    exit 2
fi
# DB_PATH: under installed HAPI_HOME, or exact match of root-recorded DB_PATH in
# layer-b.conf (supports HAPI_HOME=/var/lib/hapi + DB_PATH=/srv/hapi-db/hapi.db).
if [[ -n "$DB_PATH_ARG" ]]; then
    if [[ "$DB_PATH_ARG" == *..* ]]; then
        echo "ERROR: --db-path must not contain .." >&2
        exit 2
    fi
    if [[ "$DB_PATH_ARG" == "$CONF_HAPI_HOME"/* ]]; then
        :
    elif [[ -n "$CONF_DB_PATH" && "$DB_PATH_ARG" == "$CONF_DB_PATH" ]]; then
        :
    else
        echo "ERROR: --db-path must be under $CONF_HAPI_HOME/ or match layer-b.conf DB_PATH (got: ${DB_PATH_ARG})" >&2
        exit 2
    fi
fi
# Health URL must hit the hub's configured bind host (loopback or conf LISTEN_HOST).
if [[ -n "$HEALTH_URL" ]]; then
    health_ok=0
    if [[ "$HEALTH_URL" =~ ^http://(.+):([0-9]{1,5})/health$ ]]; then
        url_host="${BASH_REMATCH[1]}"
        conf_host="$CONF_LISTEN_HOST"
        if [[ "$conf_host" == *:* && "$conf_host" != \[* ]]; then
            conf_host="[$conf_host]"
        fi
        case "$url_host" in
            127.0.0.1|'[::1]'|"$conf_host") health_ok=1 ;;
        esac
    fi
    if [[ "$health_ok" -ne 1 ]]; then
        echo "ERROR: --health-url must be http://<loopback|LISTEN_HOST>:<port>/health (got: ${HEALTH_URL})" >&2
        exit 2
    fi
fi
if [[ -n "$LISTEN_PORT" && ! "$LISTEN_PORT" =~ ^[0-9]{1,5}$ ]]; then
    echo "ERROR: --listen-port must be numeric" >&2
    exit 2
fi
if [[ -n "$WEBHOOK_URL" && ! "$WEBHOOK_URL" =~ ^https?://[A-Za-z0-9._~:/?#\[\]@!$\&\'\(\)\*\+,;=%-]+$ ]]; then
    echo "ERROR: --webhook-url rejected" >&2
    exit 2
fi
if [[ ! "$HEALTH_WAIT_MS" =~ ^[0-9]+$ ]]; then
    echo "ERROR: --health-wait-ms must be numeric" >&2
    exit 2
fi

if [[ -z "$HEALTH_URL" && -n "$LISTEN_PORT" ]]; then
    HEALTH_URL="http://127.0.0.1:${LISTEN_PORT}/health"
fi
if [[ -z "$HEALTH_URL" ]]; then
    HEALTH_URL="http://127.0.0.1:3006/health"
fi
if [[ -z "$STAGE_DIR" ]]; then
    STAGE_DIR="${CONF_HAPI_HOME}/.cache/hapi-install"
fi
if [[ -z "$HAPI_HOME_DIR" ]]; then
    HAPI_HOME_DIR="$CONF_HAPI_HOME"
fi
PREVIOUS="${STAGE_DIR}/hapi.previous"

notify() {
    local kind="$1" reason="$2" phase="$3"
    [[ -z "$WEBHOOK_URL" ]] && return 0
    local payload
    # -I (isolated): do not prepend cwd to sys.path — sudoers can invoke this
    # as root from an attacker-controlled directory with a planted json.py (#360 P1).
    payload="$(printf '{"kind":"%s","reason":%s,"policy":"auto","at":"%s","phase":"%s","machineId":"__hub__"}' \
        "$kind" "$(printf '%s' "$reason" | python3 -I -c 'import json,sys; print(json.dumps(sys.stdin.read()))')" \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$phase")" || return 0
    curl -fsS -m 5 -H 'content-type: application/json' -d "$payload" "$WEBHOOK_URL" >/dev/null 2>&1 || true
}

pending_clear() {
    local home="${HAPI_HOME_DIR:-/var/lib/hapi}"
    local marker="$home/layer-b-finalize-pending"
    as_service_user rm -f "$marker" || true
}

currency_clear() {
    pending_clear
    local home="${HAPI_HOME_DIR:-/var/lib/hapi}"
    local file="$home/fleet-upgrade-currency.json"
    # Existence check as service user — root must not touch this path.
    as_service_user test -f "$file" || return 0
    as_service_user python3 - "$file" <<'PY' || true
import json, sys
path = sys.argv[1]
try:
    data = json.load(open(path))
except Exception:
    raise SystemExit(0)
machines = data.get("machines") or {}
if "__hub__" in machines:
    del machines["__hub__"]
    data["machines"] = machines
    open(path, "w").write(json.dumps(data, indent=2) + "\n")
PY
}

# Rollback/recovery finished with previous bytes restored. Drop the pending
# marker so armHubLayerBApply can retry after cooldown; keep the currency clock.
resolved_rollback() {
    pending_clear
    currency_cooldown
}

currency_cooldown() {
    local home="${HAPI_HOME_DIR:-/var/lib/hapi}"
    local file="$home/fleet-upgrade-currency.json"
    local until_ms=$(( $(date +%s%3N) + 3600000 ))
    as_service_user test -f "$file" || return 0
    as_service_user python3 - "$file" "$until_ms" <<'PY' || true
import json, sys
path, until = sys.argv[1], int(sys.argv[2])
try:
    data = json.load(open(path))
except Exception:
    raise SystemExit(0)
row = (data.get("machines") or {}).get("__hub__")
if not row:
    raise SystemExit(0)
row["cooldownUntilMs"] = until
row["noticeArmedAtMs"] = None
data["machines"]["__hub__"] = row
open(path, "w").write(json.dumps(data, indent=2) + "\n")
PY
}

health_ok() {
    curl -fsS -m 5 "$HEALTH_URL" >/dev/null 2>&1
}

wait_health() {
    local deadline=$(( $(date +%s%3N) + HEALTH_WAIT_MS ))
    while (( $(date +%s%3N) < deadline )); do
        if health_ok; then return 0; fi
        sleep 2
    done
    return 1
}

# Absolute path — /usr/local/sbin/systemctl is the operator guard that BLOCKS
# hub restarts even as root. Layer B finalize is an authorized root path and
# must talk to real systemd (#360 P1).
SYSTEMCTL_BIN=/bin/systemctl

layer_b_units() {
    local -a units=("$HUB_UNIT")
    [[ "$RUNNER_UNIT" != none ]] && units+=("$RUNNER_UNIT")
    printf '%s\n' "${units[@]}"
}

supervisor_reset_failed() {
    local -a units
    mapfile -t units < <(layer_b_units)
    [[ ! -x "$SYSTEMCTL_BIN" ]] && return 1
    "$SYSTEMCTL_BIN" reset-failed "${units[@]}" >/dev/null 2>&1 || true
}

supervisor_stop() {
    local -a units
    mapfile -t units < <(layer_b_units)
    [[ ! -x "$SYSTEMCTL_BIN" ]] && return 1
    "$SYSTEMCTL_BIN" stop "${units[@]}"
}

supervisor_start() {
    local -a units
    mapfile -t units < <(layer_b_units)
    [[ ! -x "$SYSTEMCTL_BIN" ]] && return 1
    supervisor_reset_failed
    "$SYSTEMCTL_BIN" start "${units[@]}"
}

supervisor_restart() {
    supervisor_stop && supervisor_start
}

resolve_db_path() {
    if [[ -n "$DB_PATH_ARG" ]]; then
        printf '%s' "$DB_PATH_ARG"
    else
        printf '%s' "${HAPI_HOME_DIR:-/var/lib/hapi}/hapi.db"
    fi
}

# #361 — WAL-safe pre-migrate snapshot via VACUUM INTO (as service user).
# Prints snapshot path on stdout; fails closed on error.
take_pre_migrate_snapshot() {
    local db home snap_dir snap
    db="$(resolve_db_path)"
    home="${HAPI_HOME_DIR:-/var/lib/hapi}"
    snap_dir="${home}/upgrade-snapshots"
    if ! as_service_user test -f "$db"; then
        echo "ERROR: pre-migrate snapshot: database missing: $db" >&2
        return 1
    fi
    as_service_user mkdir -p -m 0700 -- "$snap_dir" || return 1
    snap="${snap_dir}/hapi.db.pre-migrate.$(date -u +%Y%m%dT%H%M%S%NZ).db"
    # Fail closed on free space: 2× on a shared FS, else 1× on snap FS + 1× on
    # DB FS (staged restore lives next to the live DB — #362 Codex).
    if ! as_service_user python3 - "$db" "$snap_dir" <<'PY'
import os, sys
db, snap_dir = sys.argv[1], sys.argv[2]
db_dir = os.path.dirname(db) or "."
footprint = 0
for path in (db, db + "-wal", db + "-shm"):
    try:
        footprint += os.path.getsize(path)
    except OSError:
        pass
footprint = max(footprint, 4096)
snap_st = os.statvfs(snap_dir)
snap_free = snap_st.f_bavail * snap_st.f_frsize
db_st = os.statvfs(db_dir)
db_free = db_st.f_bavail * db_st.f_frsize
shared = os.stat(snap_dir).st_dev == os.stat(db_dir).st_dev
if shared:
    need = footprint * 2
    if snap_free < need:
        raise SystemExit(
            f"pre-migrate snapshot refused: free space {snap_free} < snapshot+restore peak {need} "
            f"(2× footprint {footprint})"
        )
else:
    if snap_free < footprint:
        raise SystemExit(
            f"pre-migrate snapshot refused: snapshot FS free {snap_free} < footprint {footprint}"
        )
    if db_free < footprint:
        raise SystemExit(
            f"pre-migrate snapshot refused: DB FS free {db_free} < restore footprint {footprint}"
        )
PY
    then
        return 1
    fi
    if ! as_service_user python3 - "$db" "$snap" <<'PY'
import os, sqlite3, sys
from urllib.parse import quote
db, snap = sys.argv[1], sys.argv[2]
# SQLite URI path must percent-encode # ? % or file:…?mode=ro opens the wrong DB.
def sqlite_ro_uri(path: str) -> str:
    return "file:" + quote(path, safe="/") + "?mode=ro"
partial = snap + f".partial-{os.getpid()}"
for path in (partial, partial + "-wal", partial + "-shm", snap):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
conn = sqlite3.connect(sqlite_ro_uri(db), uri=True)
try:
    # VACUUM INTO argument is a SQL string literal.
    lit = "'" + partial.replace("'", "''") + "'"
    conn.execute(f"VACUUM INTO {lit}")
finally:
    conn.close()
check = sqlite3.connect(sqlite_ro_uri(partial), uri=True)
try:
    row = check.execute("PRAGMA integrity_check").fetchone()
    if not row or row[0] != "ok":
        raise SystemExit(f"pre-migrate snapshot integrity_check failed: {row!r}")
finally:
    check.close()
os.chmod(partial, 0o600)
os.rename(partial, snap)
# Retention N=2
snap_dir = os.path.dirname(snap)
names = sorted(
    (n for n in os.listdir(snap_dir)
     if n.startswith("hapi.db.pre-migrate.") and n.endswith(".db") and ".partial-" not in n),
    reverse=True,
)
for extra in names[2:]:
    try:
        os.unlink(os.path.join(snap_dir, extra))
    except OSError:
        pass
meta = os.path.join(snap_dir, "pre-migrate-latest.json")
import json, time
open(meta, "w").write(json.dumps({
    "path": snap,
    "createdAtMs": int(time.time() * 1000),
    "sizeBytes": os.path.getsize(snap),
    "dbPath": db,
}, indent=2) + "\n")
os.chmod(meta, 0o600)
print(snap)
PY
    then
        as_service_user rm -f -- "${snap}.partial-"* 2>/dev/null || true
        echo "ERROR: pre-migrate VACUUM INTO failed" >&2
        return 1
    fi
}

restore_db_from_snapshot() {
    local db="$1" snap="$2"
    if [[ -z "$snap" ]] || ! as_service_user test -f "$snap"; then
        echo "ERROR: pre-migrate restore: snapshot missing: ${snap:-<empty>}" >&2
        return 1
    fi
    as_service_user python3 - "$db" "$snap" <<'PY'
import os, shutil, sys
db, snap = sys.argv[1], sys.argv[2]
tmp = f"{db}.restore-{os.getpid()}"
try:
    os.unlink(tmp)
except FileNotFoundError:
    pass
# Stage complete copy BEFORE deleting live files (ENOSPC must not wipe the DB).
# On any failure before replace, drop the staged tmp — PID-suffixed debris is
# invisible to snapshot retention and can exhaust the data FS (#362 Codex).
promoted = False
try:
    shutil.copyfile(snap, tmp)
    os.chmod(tmp, 0o600)
    for side in (db + "-wal", db + "-shm"):
        try:
            os.unlink(side)
        except FileNotFoundError:
            pass
    os.replace(tmp, db)
    promoted = True
    os.chmod(db, 0o600)
finally:
    if not promoted:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
PY
}

# Root-only staging beside /opt/hapi (same FS as INSTALL_BIN). Must NOT live
# under the service-writable install dir — hub can plant INSTALL_BIN.rollback-<pid>
# as a symlink and trick a naive cp/mv into overwriting arbitrary root files (#360 P1).
rollback_tmp_dir() {
    local install_dir opt_parent
    install_dir="$(dirname -- "$INSTALL_BIN")"
    opt_parent="$(dirname -- "$install_dir")"
    printf '%s/.hapi-layer-b' "$opt_parent"
}

ensure_rollback_tmp_dir() {
    local dir="$1"
    if [[ -L "$dir" ]]; then
        echo "ERROR: rollback tmp dir is a symlink: $dir" >&2
        return 1
    fi
    if [[ ! -d "$dir" ]]; then
        mkdir -m 0700 -p -- "$dir" || return 1
    fi
    if [[ -L "$dir" ]]; then
        echo "ERROR: rollback tmp dir became a symlink: $dir" >&2
        return 1
    fi
    local owner mode
    owner="$(stat -c '%u' -- "$dir")"
    mode="$(stat -c '%a' -- "$dir")"
    if [[ "$owner" != 0 ]] || [[ "$mode" != 700 ]]; then
        echo "ERROR: $dir must be root-owned mode 0700 (got uid=$owner mode=$mode)" >&2
        return 1
    fi
}

restore_previous() {
    # Refuse obvious symlink plant (defense in depth). Real fix is reading
    # under SERVICE_USER so root never opens a service-writable path (#360 P1).
    if [[ -L "$PREVIOUS" ]]; then
        echo "ERROR: previous binary must not be a symlink: $PREVIOUS" >&2
        return 1
    fi
    if ! as_service_user test -f "$PREVIOUS"; then
        echo "ERROR: previous binary missing at $PREVIOUS" >&2
        return 1
    fi
    local dir tmp
    dir="$(rollback_tmp_dir)"
    ensure_rollback_tmp_dir "$dir" || return 1
    tmp="$(mktemp -p "$dir" hapi.rollback.XXXXXX)" || return 1
    # shellcheck disable=SC2064
    trap "rm -f -- '$tmp'" RETURN
    # Read as service user into root-owned staging — hapi cannot open /etc/shadow
    # even if PREVIOUS is swapped for a symlink between the checks above and cat.
    if ! as_service_user cat -- "$PREVIOUS" >"$tmp"; then
        echo "ERROR: failed to read previous binary as $SERVICE_USER" >&2
        return 1
    fi
    chmod 0755 -- "$tmp"
    # INSTALL_BIN is service-writable: refuse symlink + demand same FS as
    # staging so mv stays rename(2). Cross-fs mv → copy+unlink follows links.
    if [[ -L "$INSTALL_BIN" ]]; then
        echo "ERROR: $INSTALL_BIN is a symlink; refusing" >&2
        return 1
    fi
    local tmp_dev dest_dev
    tmp_dev="$(stat -c '%d' -- "$tmp")"
    dest_dev="$(stat -c '%d' -- "$(dirname -- "$INSTALL_BIN")")"
    if [[ "$tmp_dev" != "$dest_dev" ]]; then
        echo "ERROR: rollback staging and $INSTALL_BIN are on different filesystems (would degrade mv to copy)" >&2
        return 1
    fi
    mv -fT -- "$tmp" "$INSTALL_BIN"
    trap - RETURN
}

do_finalize() {
    # Root-owned orchestration only — never exec INSTALL_BIN.
    # #361 order: stop → VACUUM INTO snapshot → start → health;
    # rollback: stop → restore DB → restore binary → start → health.
    local db snap=""
    db="$(resolve_db_path)"

    if ! supervisor_stop; then
        # armHubLayerBApply already put the candidate on INSTALL_BIN. A failed
        # stop leaves the old process running; restore previous bytes so the
        # next start does not boot the unapplied candidate.
        echo "ERROR: supervisor stop failed; refusing upgrade" >&2
        if ! restore_previous; then
            notify upgrade-rollback "stop failed before snapshot; previous restore also failed — left candidate on disk" cooldown
            currency_cooldown
            exit 1
        fi
        notify upgrade-rollback "stop failed before snapshot; restored previous binary" cooldown
        resolved_rollback
        exit 1
    fi

    if ! snap="$(take_pre_migrate_snapshot)"; then
        # Staged tip binary is already on INSTALL_BIN — only restart after we
        # have restored the previous binary. Starting the new bytes without a
        # snapshot would migrate unprotected (#361 / Codex P2).
        echo "ERROR: pre-migrate snapshot failed — upgrade deferred" >&2
        if ! restore_previous; then
            notify upgrade-rollback "pre-migrate snapshot failed; previous restore also failed — left stopped" cooldown
            currency_cooldown
            exit 1
        fi
        if ! supervisor_start || ! wait_health; then
            notify upgrade-rollback "pre-migrate snapshot failed; recovery start/health failed" cooldown
            currency_cooldown
            exit 1
        fi
        notify upgrade-rollback "pre-migrate snapshot failed; deferred with previous binary" cooldown
        resolved_rollback
        exit 1
    fi
    echo "Layer B finalize: pre-migrate snapshot at $snap"

    if ! supervisor_start; then
        echo "WARN: initial supervisor start failed; attempting rollback" >&2
        if ! supervisor_stop; then
            notify upgrade-rollback "start failed; stop for restore refused" cooldown
            currency_cooldown
            exit 1
        fi
        # Never install previous binary against a possibly-migrated DB (#361 / Codex P1).
        if ! restore_db_from_snapshot "$db" "$snap"; then
            notify upgrade-rollback "start failed; DB restore failed — left stopped" cooldown
            currency_cooldown
            exit 1
        fi
        if ! restore_previous; then
            notify upgrade-rollback "start failed; previous missing" cooldown
            currency_cooldown
            exit 1
        fi
        if ! supervisor_start || ! wait_health; then
            notify upgrade-rollback "start failed; rollback health failed" cooldown
            currency_cooldown
            exit 1
        fi
        notify upgrade-rollback "start failed; restored previous+DB" cooldown
        resolved_rollback
        exit 0
    fi

    if wait_health; then
        currency_clear
        notify upgrade-applied "Layer B applied at ${INSTALL_BIN}" force
        echo "Layer B finalize: applied (health ok)"
        exit 0
    fi

    echo "WARN: new hub unhealthy; restoring previous+DB" >&2
    if ! supervisor_stop; then
        notify upgrade-rollback "unhealthy; stop for restore refused" cooldown
        currency_cooldown
        exit 1
    fi
    if ! restore_db_from_snapshot "$db" "$snap"; then
        notify upgrade-rollback "unhealthy; DB restore failed" cooldown
        currency_cooldown
        exit 1
    fi
    if ! restore_previous; then
        notify upgrade-rollback "unhealthy; previous missing" cooldown
        currency_cooldown
        exit 1
    fi
    if ! supervisor_start || ! wait_health; then
        notify upgrade-rollback "unhealthy; rollback health failed" cooldown
        currency_cooldown
        exit 1
    fi
    notify upgrade-rollback "unhealthy; restored previous+DB" cooldown
    resolved_rollback
    echo "Layer B finalize: rolled back (binary+DB)"
    exit 0
}

if [[ "$FINALIZE" -eq 1 ]]; then
    do_finalize
fi

# Entry: escape hub cgroup via systemd-run oneshot that re-execs THIS root-owned script.
UNIT="hapi-layer-b-finalize-$(date +%s)-${RANDOM}${RANDOM}"
ARGV=(
    systemd-run
    --collect
    "--unit=${UNIT}"
    --property=Type=oneshot
    --property=RemainAfterExit=no
    "$SELF"
    --finalize
    --hub-unit "$HUB_UNIT"
    --runner-unit "$RUNNER_UNIT"
    --stage-dir "$STAGE_DIR"
    --health-url "$HEALTH_URL"
    --health-wait-ms "$HEALTH_WAIT_MS"
)
[[ -n "$LISTEN_PORT" ]] && ARGV+=(--listen-port "$LISTEN_PORT")
[[ -n "$HAPI_HOME_DIR" ]] && ARGV+=(--home "$HAPI_HOME_DIR")
[[ -n "$DB_PATH_ARG" ]] && ARGV+=(--db-path "$DB_PATH_ARG")
[[ -n "$WEBHOOK_URL" ]] && ARGV+=(--webhook-url "$WEBHOOK_URL")

exec "${ARGV[@]}"
