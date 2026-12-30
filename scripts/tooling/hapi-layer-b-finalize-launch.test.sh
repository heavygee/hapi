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

# Home must match installed HAPI_HOME from conf (default /var/lib/hapi)
out="$("$LAUNCHER" --home /tmp 2>&1)" && rc=0 || rc=$?
check "rejects non-installed --home" test "$rc" -eq 2
if grep -qi 'HAPI_HOME\|must match' <<<"$out"; then
    echo "ok - non-installed --home message"
else
    echo "not ok - non-installed --home message"
    fail=1
fi

# Dev/test fallback: missing /usr/local/sbin path must not die on readonly SELF
out="$("$LAUNCHER" --hub-unit evil.service 2>&1)" && rc=0 || rc=$?
check "missing SELF fallback reaches validation (not readonly abort)" test "$rc" -eq 2
if grep -qi 'readonly variable' <<<"$out"; then
    echo "not ok - missing SELF fallback not readonly error"
    fail=1
else
    echo "ok - missing SELF fallback not readonly error"
fi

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

# Rollback must not stage beside INSTALL_BIN (service-writable symlink plant)
if grep -E 'INSTALL_BIN\}\.rollback|\$\{INSTALL_BIN\}\.rollback' "$LAUNCHER"; then
    echo "not ok - rollback temp must not live beside INSTALL_BIN"
    fail=1
else
    echo "ok - rollback temp not beside INSTALL_BIN"
fi
if grep -q '/.hapi-layer-b' "$LAUNCHER" && grep -q 'mv -fT' "$LAUNCHER"; then
    echo "ok - rollback uses root-only /.hapi-layer-b + mv -fT"
else
    echo "not ok - rollback uses root-only /.hapi-layer-b + mv -fT"
    fail=1
fi

# Service-writable paths must be touched via as_service_user / hardcoded runuser, not root
if grep -q 'as_service_user' "$LAUNCHER" \
    && grep -q 'RUNUSER_BIN' "$LAUNCHER" \
    && grep -q '/usr/sbin/runuser' "$LAUNCHER"; then
    echo "ok - drops to service user via hardcoded runuser"
else
    echo "not ok - drops to service user via hardcoded runuser"
    fail=1
fi
if grep -q 'SERVICE_USER must not be uid 0' "$LAUNCHER"; then
    echo "ok - SERVICE_USER refuses uid 0 (privilege-drop integrity)"
else
    echo "not ok - SERVICE_USER refuses uid 0 (privilege-drop integrity)"
    fail=1
fi
if grep -E 'as_service_user python3 - "\$file"' "$LAUNCHER" | grep -q .; then
    echo "ok - currency updates run as service user"
else
    echo "not ok - currency updates run as service user"
    fail=1
fi
if grep -q 'as_service_user cat' "$LAUNCHER"; then
    echo "ok - rollback reads previous as service user"
else
    echo "not ok - rollback reads previous as service user"
    fail=1
fi
if grep -q 'INSTALL_BIN is a symlink; refusing' "$LAUNCHER" \
    && grep -q "stat -c '%d'" "$LAUNCHER"; then
    echo "ok - INSTALL_BIN must be non-symlink + same FS as staging"
else
    echo "not ok - INSTALL_BIN must be non-symlink + same FS as staging"
    fail=1
fi
if grep -q 'INVARIANT' "$LAUNCHER" && grep -q 'rename(2)' "$LAUNCHER"; then
    echo "ok - privileged-path invariant documented in launcher"
else
    echo "not ok - privileged-path invariant documented in launcher"
    fail=1
fi
if grep -q 'LAYER_B_CONF=/etc/hapi/layer-b.conf' "$LAUNCHER" \
    && grep -q 'resolve_install_bin' "$LAUNCHER" \
    && grep -q 'resolve_service_user' "$LAUNCHER"; then
    echo "ok - INSTALL_BIN + SERVICE_USER from root-owned layer-b.conf"
else
    echo "not ok - INSTALL_BIN + SERVICE_USER from root-owned layer-b.conf"
    fail=1
fi
if grep -q 'SERVICE_USER=' "$ROOT/scripts/tooling/install-hapi-primary-hub-tier1.sh" \
    && grep -q 'layer-b.conf' "$ROOT/scripts/tooling/install-hapi-primary-hub-tier1.sh"; then
    echo "ok - installer writes layer-b.conf with SERVICE_USER"
else
    echo "not ok - installer writes layer-b.conf with SERVICE_USER"
    fail=1
fi
if grep -q 'tickHubLocalLayerBSchedule' "$ROOT/hub/src/sync/syncEngine.ts" \
    && ! grep -E 'await armHubLayerBApply\(' "$ROOT/hub/src/sync/syncEngine.ts"; then
    echo "ok - runner-success routes Layer B through hub scheduler"
else
    echo "not ok - runner-success routes Layer B through hub scheduler"
    fail=1
fi
if grep -q 'SYSTEMCTL_BIN=/bin/systemctl' "$LAUNCHER" \
    && grep -q '"\$SYSTEMCTL_BIN" stop' "$LAUNCHER" \
    && grep -q '"\$SYSTEMCTL_BIN" start' "$LAUNCHER"; then
    echo "ok - finalize uses /bin/systemctl not PATH wrapper"
else
    echo "not ok - finalize uses /bin/systemctl not PATH wrapper"
    fail=1
fi
# #361 — system-scope finalize must snapshot+restore DB (not binary-only).
if grep -q 'take_pre_migrate_snapshot' "$LAUNCHER" \
    && grep -q 'restore_db_from_snapshot' "$LAUNCHER" \
    && grep -q 'VACUUM INTO' "$LAUNCHER"; then
    echo "ok - finalize snapshots DB via VACUUM INTO before migrate"
else
    echo "not ok - finalize snapshots DB via VACUUM INTO before migrate"
    fail=1
fi
if grep -q 'need = footprint \* 2' "$LAUNCHER" \
    && grep -q 'snapshot+restore peak' "$LAUNCHER" \
    && grep -q 'DB FS free' "$LAUNCHER"; then
    echo "ok - finalize free-space preflight budgets snap+DB FS independently"
else
    echo "not ok - finalize free-space preflight budgets snap+DB FS independently"
    fail=1
fi
if grep -q 'sqlite_ro_uri' "$LAUNCHER" \
    && grep -q 'quote(path, safe="/")' "$LAUNCHER"; then
    echo "ok - finalize percent-encodes SQLite URI paths"
else
    echo "not ok - finalize percent-encodes SQLite URI paths"
    fail=1
fi
# Functional: # in DB path must not open a truncated URI target.
uri_sim="$(mktemp -d)"
if out="$(python3 - "$uri_sim" <<'PY'
import os, sqlite3, sys
from urllib.parse import quote
root = sys.argv[1]
wrong = os.path.join(root, "hapi.db")
right = os.path.join(root, "hapi.db#production")
for path, val in ((wrong, "WRONG"), (right, "RIGHT")):
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE t(x)")
    conn.execute("INSERT INTO t VALUES (?)", (val,))
    conn.commit()
    conn.close()
def sqlite_ro_uri(path: str) -> str:
    return "file:" + quote(path, safe="/") + "?mode=ro"
naive = sqlite3.connect(f"file:{right}?mode=ro", uri=True)
naive_row = naive.execute("SELECT x FROM t").fetchone()[0]
naive.close()
enc = sqlite3.connect(sqlite_ro_uri(right), uri=True)
enc_row = enc.execute("SELECT x FROM t").fetchone()[0]
enc.close()
assert naive_row == "WRONG", naive_row
assert enc_row == "RIGHT", enc_row
print("uri-encode-ok")
PY
)" && [[ "$out" == *uri-encode-ok* ]]; then
    echo "ok - SQLite URI # fragment does not steal the live DB path"
else
    echo "not ok - SQLite URI # fragment does not steal the live DB path"
    printf '%s\n' "$out" >&2
    fail=1
fi
rm -rf "$uri_sim"
# Fail-closed: never start new bytes without a restored previous after snapshot fail,
# and never restore previous against a DB whose snapshot restore failed.
if grep -A12 'pre-migrate snapshot failed — upgrade deferred' "$LAUNCHER" \
    | grep -q 'if ! restore_previous; then'; then
    echo "ok - snapshot-fail requires successful previous restore before start"
else
    echo "not ok - snapshot-fail requires successful previous restore before start"
    fail=1
fi
if grep -q 'restore_previous || true' "$LAUNCHER" \
    || grep -qE 'restore_db_from_snapshot.*"\$snap" \|\| true' "$LAUNCHER"; then
    echo "not ok - start-fail does not ignore DB restore errors"
    fail=1
else
    echo "ok - start-fail does not ignore DB restore errors"
fi
if grep -q 'markMessageQueued' "$ROOT/hub/src/sync/syncEngine.ts" \
    && grep -A12 'markMessageQueued' "$ROOT/hub/src/sync/syncEngine.ts" | grep -q 'touchFleetUpgradeWorkingState'; then
    echo "ok - queued prompt resets upgrade idle clocks"
else
    echo "not ok - queued prompt resets upgrade idle clocks"
    fail=1
fi

# DB_PATH must stay under installed CONF_HAPI_HOME (#361 / Codex P2)
out="$("$LAUNCHER" --db-path /tmp/evil.db 2>&1)" && rc=0 || rc=$?
check "rejects /tmp --db-path" test "$rc" -eq 2

out="$("$LAUNCHER" --db-path '/var/lib/hapi/../tmp/evil.db' 2>&1)" && rc=0 || rc=$?
check "rejects --db-path with .." test "$rc" -eq 2

if grep -Fq 'DB_PATH_ARG" == "$CONF_HAPI_HOME"/*' "$LAUNCHER" \
    && grep -Fq 'CONF_DB_PATH' "$LAUNCHER"; then
    echo "ok - --db-path allowlist uses CONF_HAPI_HOME or conf DB_PATH"
else
    echo "not ok - --db-path allowlist uses CONF_HAPI_HOME or conf DB_PATH"
    fail=1
fi
if grep -Eq 'DB_PATH_ARG" != /var/lib/hapi/\*' "$LAUNCHER"; then
    echo "not ok - --db-path must not hardcode /var/lib/hapi allowlist"
    fail=1
else
    echo "ok - --db-path must not hardcode /var/lib/hapi allowlist"
fi
if grep -Fq 'CONF_LISTEN_HOST' "$LAUNCHER" \
    && grep -Fq 'loopback|LISTEN_HOST' "$LAUNCHER"; then
    echo "ok - --health-url allowlist includes conf LISTEN_HOST"
else
    echo "not ok - --health-url allowlist includes conf LISTEN_HOST"
    fail=1
fi
# Staged restore tmp must be unlinked when copy/promote fails (ENOSPC debris).
if grep -A40 'restore_db_from_snapshot()' "$LAUNCHER" | grep -q 'promoted = False' \
    && grep -A40 'restore_db_from_snapshot()' "$LAUNCHER" | grep -q 'if not promoted' \
    && grep -A40 'restore_db_from_snapshot()' "$LAUNCHER" | grep -q 'os.unlink(tmp)'; then
    echo "ok - restore_db cleans staged *.restore-<pid> on failure"
else
    echo "not ok - restore_db cleans staged *.restore-<pid> on failure"
    fail=1
fi

# Functional NEGATIVE: mid-copy failure must not leave *.restore-<pid> debris.
restore_sim="$(mktemp -d)"
if out="$(python3 - "$LAUNCHER" "$restore_sim" <<'PY'
import pathlib, re, resource, subprocess, sys
src, root = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
text = src.read_text()
# Anchor on restore_db_from_snapshot — earlier VACUUM INTO also uses "$db" "$snap".
fn = text.index("restore_db_from_snapshot()")
m = re.search(r"<<'PY'\n(.*)\nPY\n", text[fn:], re.S)
assert m, "restore_db python block missing"
py = m.group(1)
assert "promoted = False" in py and "shutil.copyfile" in py, py[:200]
db = root / "hapi.db"
snap = root / "snap.db"
db.write_bytes(b"LIVE-DB")
snap.write_bytes(b"X" * (2 * 1024 * 1024))  # 2 MiB
# Soft file-size limit 1 MiB — copyfile should fail mid-write.
resource.setrlimit(resource.RLIMIT_FSIZE, (1024 * 1024, 1024 * 1024))
proc = subprocess.run(
    [sys.executable, "-", str(db), str(snap)],
    input=py,
    text=True,
    capture_output=True,
)
debris = list(root.glob("hapi.db.restore-*"))
assert proc.returncode != 0, f"expected restore copy to fail under RLIMIT_FSIZE; stderr={proc.stderr!r}"
assert "IndentationError" not in (proc.stderr or ""), proc.stderr
assert debris == [], f"staged restore debris left behind: {debris}"
assert db.read_bytes() == b"LIVE-DB", "live DB must stay untouched"
print("restore-cleanup-ok")
PY
)" && [[ "$out" == *restore-cleanup-ok* ]]; then
    echo "ok - restore_db ENOSPC/size-limit leaves no staged debris"
else
    echo "not ok - restore_db ENOSPC/size-limit leaves no staged debris"
    printf '%s\n' "$out" >&2
    fail=1
fi
rm -rf "$restore_sim"

# Functional: plant a symlink at the naive tmp path; root-owned dir restore must
# not follow it. Simulate /opt/hapi layout under a temp prefix by extracting
# restore helpers with a rewritten INSTALL_BIN.
sim="$(mktemp -d)"
mkdir -m 0755 -p "$sim/opt/hapi" "$sim/var/lib/hapi/.cache/hapi-install"
mkdir -m 0700 -p "$sim/opt/.hapi-layer-b"
# Pretend we are uid 0 for the ownership check by relaxing ensure via rewrite:
# use a copy of the launcher functions with INSTALL_BIN pointed at the sim tree
# and owner check patched to accept current uid.
printf 'OLD\n' >"$sim/opt/hapi/hapi"
printf 'PREV\n' >"$sim/var/lib/hapi/.cache/hapi-install/hapi.previous"
# Symlink plant at the OLD vulnerable path — must remain untouched / unused
victim="$sim/opt/hapi/hapi.rollback-plant"
ln -s /etc/passwd "$victim"
# Build a tiny driver that sources the restore path logic
uid="$(id -u)"
python3 - "$LAUNCHER" "$sim" "$uid" "$victim" <<'PY' >"$sim/restore-driver.sh"
import sys
src, sim, uid, victim = sys.argv[1:5]
text = open(src).read()
start = text.index("rollback_tmp_dir()")
end = text.index("do_finalize()")
body = text[start:end]
# Rewrite hardcoded install bin + ownership check for non-root test
body = body.replace('dirname -- "$INSTALL_BIN"', f'dirname -- "{sim}/opt/hapi/hapi"')
body = body.replace(
    'printf \'%s/.hapi-layer-b\' "$opt_parent"',
    f'printf "%s" "{sim}/opt/.hapi-layer-b"',
)
body = body.replace('[[ "$owner" != 0 ]]', f'[[ "$owner" != {uid} ]]')
body = body.replace('mv -fT -- "$tmp" "$INSTALL_BIN"', f'mv -fT -- "$tmp" "{sim}/opt/hapi/hapi"')
print("#!/usr/bin/env bash")
print("set -euo pipefail")
print("SERVICE_USER=hapi")
# Unprivileged stub — same contract as as_service_user when not root
print('as_service_user() { "$@"; }')
print(f'PREVIOUS="{sim}/var/lib/hapi/.cache/hapi-install/hapi.previous"')
print(f'INSTALL_BIN="{sim}/opt/hapi/hapi"')
print(body)
print("restore_previous")
print(f'test "$(cat "{sim}/opt/hapi/hapi")" = PREV')
print(f'test -L "{victim}"')  # plant untouched
print(f'test "$(readlink "{victim}")" = /etc/passwd')
# Symlink PREVIOUS must be refused (disclosure vector)
print(f'rm -f "{sim}/var/lib/hapi/.cache/hapi-install/hapi.previous"')
print(f'ln -s /etc/passwd "{sim}/var/lib/hapi/.cache/hapi-install/hapi.previous"')
print('restore_previous && exit 1 || true')
# Symlink INSTALL_BIN must be refused (cross-fs copy follow / rename safety)
print(f'rm -f "{sim}/var/lib/hapi/.cache/hapi-install/hapi.previous"')
print(f'printf PREV2\\\\n > "{sim}/var/lib/hapi/.cache/hapi-install/hapi.previous"')
print(f'rm -f "{sim}/opt/hapi/hapi"')
print(f'ln -s /etc/passwd "{sim}/opt/hapi/hapi"')
print('restore_previous && exit 1 || true')
print(f'test -L "{sim}/opt/hapi/hapi"')
print(f'test "$(readlink "{sim}/opt/hapi/hapi")" = /etc/passwd')
PY
chmod +x "$sim/restore-driver.sh"
if bash "$sim/restore-driver.sh"; then
    echo "ok - rollback ignores INSTALL_BIN.rollback symlink plant"
else
    echo "not ok - rollback ignores INSTALL_BIN.rollback symlink plant"
    fail=1
fi
rm -rf "$sim"

# Initial stop failure must restore the candidate binary already put in place.
if awk '
    /supervisor stop failed; refusing upgrade/ { hit=1 }
    hit && /restore_previous/ { found=1 }
    hit && /exit 1/ { exit }
    END { exit found ? 0 : 1 }
' "$LAUNCHER"; then
    echo "ok - initial stop failure restores previous binary"
else
    echo "not ok - initial stop failure restores previous binary"
    fail=1
fi

# After serialize, pending is a hard apply gate. Successful rollback must
# drop the marker or later ticks return armed forever.
if awk '
    /unhealthy; restored previous\+DB/ { hit=1 }
    hit && /pending_clear|currency_clear|resolved_rollback/ { found=1 }
    hit && /exit 0/ { exit }
    END { exit found ? 0 : 1 }
' "$LAUNCHER"; then
    echo "ok - successful rollback clears Layer B finalize pending"
else
    echo "not ok - successful rollback clears Layer B finalize pending"
    fail=1
fi

# Unresolved recovery that left the candidate installed must keep the marker
# so a second put-in-place cannot overwrite hapi.previous.
if awk '
    /previous restore also failed — left candidate on disk/ { hit=1 }
    hit && /pending_clear|currency_clear/ { leaked=1 }
    hit && /exit 1/ { exit }
    END { exit leaked ? 1 : 0 }
' "$LAUNCHER"; then
    echo "ok - unresolved candidate restore keeps Layer B finalize pending"
else
    echo "not ok - unresolved candidate restore keeps Layer B finalize pending"
    fail=1
fi

if [[ "$fail" -ne 0 ]]; then
    echo "FAILED"
    exit 1
fi
echo "all ok"
