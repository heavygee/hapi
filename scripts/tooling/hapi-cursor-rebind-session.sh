#!/usr/bin/env bash
# hapi-cursor-rebind-session — bring back a crashed Cursor session that will not restart.
#
# THE SYMPTOM
#   Clicking restart gives `{"error":"operation has timed out","code":"resume_failed"}`
#   and nothing else. The session stays archived with
#   `archiveReason: "Session crashed"`.
#
# THE CAUSE
#   The hub resumes a Cursor session by passing its stored `cursorSessionId` to
#   `cursor-agent` as `--resume`. When cursor-agent no longer recognises that id
#   it answers `session/load -> Invalid params {"Session \"<id>\" not found"}`,
#   the child exits 1 during the agent-ready phase, and the caller sees only a
#   timeout. The ACP store is usually still on disk and intact — cursor-agent
#   simply will not load it, and nothing HAPI-side can force it to.
#
# THE FIX
#   Do not resume. Bind a FRESH Cursor agent to the EXISTING hub row with
#   `--existing-session-id` and NO `--resume`. The row, its title and its entire
#   HAPI-side message history are kept; only cursor-agent's own context starts
#   clean. The CLI then writes a fresh `cursorSessionId` over the dead one, so
#   the session resumes normally from then on.
#
# TWO TRAPS THIS SCRIPT EXISTS TO AVOID
#   1. HAPI_API_URL. Some hosts run their OWN hub on 127.0.0.1:3006 (proxmox
#      does). A manual `hapi cursor` inherits no HAPI_API_URL, defaults to
#      localhost, silently binds the wrong hub and the session never appears.
#      Always pass the hub the RUNNER on that host uses — read it from the
#      runner process rather than assuming.
#   2. `--started-by runner` is REQUIRED. Without it the CLI takes the local
#      interactive launcher (`cursor-agent --yolo`), which exits 1 immediately
#      in a detached non-TTY context.
#
# Usage:
#   hapi-cursor-rebind-session <session-id> [--host SSH_TARGET] [--dry-run]
#
#   Session id and cwd are read from the hub DB — never retype them.
#   Runs one session at a time: proxmox is memory-tight and earlyoom will kill
#   concurrent ACP agents.
#
# Exit: 0 session is active · 1 did not come up · 2 usage/infra
set -euo pipefail

err() { echo "hapi-cursor-rebind-session: $*" >&2; }
die() { err "$*"; exit 2; }

SID="${1:-}"
[[ -n "$SID" ]] || die "need a session id"
shift || true
SSH_TARGET=""
DRY=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --host) SSH_TARGET="${2:-}"; [[ -n "$SSH_TARGET" ]] || die "--host needs a target"; shift 2 ;;
        --dry-run) DRY=1; shift ;;
        -h|--help) sed -n '1,45p' "$0"; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done

DB="${HAPI_HUB_DB:-/var/lib/hapi/hapi.db}"
[[ -f "$DB" ]] || die "hub DB not found: $DB"

# mode=ro, never immutable=1 (immutable ignores the WAL and serves a stale snapshot).
read -r FULL_SID CWD HOST FLAVOR LIFECYCLE < <(python3 - "$DB" "$SID" <<'PY'
import json, sqlite3, sys
db, want = sys.argv[1], sys.argv[2]
con = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
hosts = {}
for mid, mmd in con.execute('SELECT id, metadata FROM machines'):
    try:
        hosts[mid] = (json.loads(mmd) or {}).get('host') or mid
    except Exception:
        hosts[mid] = mid
hit = None
for sid, cmid, md in con.execute('SELECT id, machine_id, metadata FROM sessions'):
    if not sid.startswith(want) or not md:
        continue
    m = json.loads(md)
    hit = (sid, m.get('path') or '-', hosts.get(m.get('machineId') or cmid, '-'),
           m.get('flavor') or '-', m.get('lifecycleState') or '-')
    break
if not hit:
    print('- - - - -')
else:
    print(' '.join(str(x) for x in hit))
PY
)
[[ "$FULL_SID" != "-" ]] || die "no session matching '$SID'"
[[ "$FLAVOR" == "cursor" ]] || die "session $FULL_SID is flavor=$FLAVOR, not cursor"

SSH_TARGET="${SSH_TARGET:-$HOST}"
echo "session   : $FULL_SID"
echo "host      : $HOST   (ssh target: $SSH_TARGET)"
echo "cwd       : $CWD"
echo "lifecycle : $LIFECYCLE"

run_remote() {
    if [[ "$SSH_TARGET" == "$(hostname)" ]]; then bash -lc "$1"; else
        ssh -n -o BatchMode=yes -o ConnectTimeout=25 "$SSH_TARGET" "$1"
    fi
}

# Trap 1: take the hub URL from the host's own runner, not from a guess.
API_URL="$(run_remote 'for p in $(pgrep -f "hapi.*runner" | head -1); do tr "\0" "\n" < /proc/$p/environ 2>/dev/null | sed -n "s/^HAPI_API_URL=//p"; done' | head -1 || true)"
[[ -n "$API_URL" ]] || die "could not read HAPI_API_URL from the runner on $SSH_TARGET"
echo "hub       : $API_URL"

run_remote "[ -d '$CWD' ]" || die "cwd does not exist on $SSH_TARGET: $CWD"

if [[ "$DRY" == "1" ]]; then
    echo "(dry run — not launching)"
    exit 0
fi

LOG="/tmp/hapi-cursor-rebind-${FULL_SID:0:8}.log"
# Trap 2: --started-by runner is required; --resume is deliberately absent.
run_remote "cd '$CWD' && setsid env HAPI_API_URL='$API_URL' PATH=\$HOME/.local/bin:\$PATH \
    hapi cursor --hapi-starting-mode remote --started-by runner \
    --existing-session-id '$FULL_SID' --permission-mode yolo \
    >'$LOG' 2>&1 </dev/null & sleep 3; echo dispatched" >/dev/null 2>&1 || true
echo "dispatched (agent log on $SSH_TARGET: ~/.hapi/logs/, wrapper: $LOG)"

for _ in $(seq 1 36); do
    state="$(python3 - "$DB" "$FULL_SID" <<'PY'
import json, sqlite3, sys
con = sqlite3.connect(f'file:{sys.argv[1]}?mode=ro', uri=True)
row = con.execute('SELECT active, metadata FROM sessions WHERE id=?', (sys.argv[2],)).fetchone()
md = json.loads(row[1]) if row and row[1] else {}
print(f"{row[0] if row else 0} {md.get('lifecycleState')}")
PY
)"
    if [[ "${state%% *}" == "1" ]]; then
        echo "ACTIVE — lifecycle=${state##* }"
        exit 0
    fi
    sleep 5
done
err "did not become active within 3 minutes; check ~/.hapi/logs on $SSH_TARGET"
exit 1
