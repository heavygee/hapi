#!/usr/bin/env bash
# hapi-cursor-link-session-stores — make crashed Cursor sessions resumable again
# by linking each session's ACP store into the directory cursor-agent looks in.
#
# THE SYMPTOM
#   Restart returns {"error":"operation has timed out","code":"resume_failed"}.
#   The child log shows:
#     [cursor-acp] session/load failed … code:-32602
#       data:{"message":"Session \"<cursorSessionId>\" not found"}
#
# WHAT THE INVALID PARAM ACTUALLY IS (2026-12-19)
#   HAPI sends four params to `session/load` (AcpSdkBackend.ts loadSession):
#   `sessionId`, `cwd`, `mcpServers`, optional `_meta`. JSON-RPC -32602 names
#   `sessionId`. It is rejected because **cursor-agent on this host resolves
#   session ids against `<cwd>/.cursor/acp-sessions/`, not the central
#   `~/.cursor/acp-sessions/`** where the history lives. Same id, wrong place.
#
#   Proof: a session spawned fresh on proxmox persisted its store to
#   `<project>/.cursor/acp-sessions/<id>/`, never to `~/.cursor/acp-sessions/`.
#   A host with no project-local store dirs (prometheus-automation, 2558 central
#   entries) resumes fine; proxmox, which had project-local dirs, never once
#   succeeded in 6,066 logs going back to May.
#
#   `cwd` was ruled out properly: pointing a session at the exact cwd recorded in
#   its own ACP `meta.json`, and confirming the runner spawned there, still
#   produced the same error. It is the lookup location, not the cwd value.
#
# THE FIX
#   Symlink the central store into the project-local location. A symlink is
#   enough — verified by resuming a real 240-message session through one — so
#   this costs no disk. Copying also works but puts the data back on the disk
#   the overflow migration was trying to free (15 GB across 340 sessions here).
#
#   This only restores RESUMABILITY. It does not start anything; the operator
#   clicks restart as normal.
#
# Usage:
#   hapi-cursor-link-session-stores.sh --host <ssh-target> [--apply]
#                                      [--db PATH] [--session ID]
#
# Exit: 0 ok · 1 some sessions could not be linked · 2 usage/infra
set -uo pipefail

err() { echo "hapi-cursor-link-session-stores: $*" >&2; }
die() { err "$*"; exit 2; }

HOST=""
APPLY=0
ONE=""
DB="${HAPI_HUB_DB:-/var/lib/hapi/hapi.db}"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --host) HOST="${2:-}"; [[ -n "$HOST" ]] || die "--host needs a target"; shift 2 ;;
        --apply) APPLY=1; shift ;;
        --session) ONE="${2:-}"; shift 2 ;;
        --db) DB="${2:-}"; shift 2 ;;
        -h|--help) sed -n '1,45p' "$0"; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done
[[ -n "$HOST" ]] || die "need --host (the machine whose sessions to link)"
[[ -f "$DB" ]] || die "hub DB not found: $DB"

# mode=ro, never immutable=1 (that ignores the WAL and serves a stale snapshot).
PAIRS="$(python3 - "$DB" "$HOST" "$ONE" <<'PY'
import json, sqlite3, sys
db, host, one = sys.argv[1], sys.argv[2], sys.argv[3]
con = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
hosts = {}
for mid, mmd in con.execute('SELECT id, metadata FROM machines'):
    try:
        hosts[mid] = (json.loads(mmd) or {}).get('host') or mid
    except Exception:
        hosts[mid] = mid
deleted = {r[0] for r in con.execute('SELECT id FROM deleted_sessions')}
for sid, cmid, md in con.execute('SELECT id, machine_id, metadata FROM sessions'):
    if sid in deleted or not md:
        continue
    if one and not sid.startswith(one):
        continue
    try:
        m = json.loads(md)
    except Exception:
        continue
    if m.get('flavor') != 'cursor':
        continue
    cid, path = m.get('cursorSessionId'), m.get('path')
    if not cid or not path:
        continue
    if hosts.get(m.get('machineId') or cmid) != host:
        continue
    print(f'{cid}\t{path}')
PY
)"
count="$(printf '%s\n' "$PAIRS" | grep -c . || true)"
echo "sessions with a resume token on $HOST: $count"
[[ "$count" -gt 0 ]] || { echo "nothing to do"; exit 0; }
if [[ "$APPLY" != "1" ]]; then
    echo "(dry run — pass --apply to create the links)"
    exit 0
fi

# BOTH DIRECTIONS. Shipped one-way first and needed the other within hours:
#   central -> project : so cursor-agent can resolve the id (it looks in the cwd)
#   project -> central : so HAPI's own existence probe can see it
#                        (cursorChatStoreStatus.ts only looks under $HOME, and
#                         reports "Cursor chat data is no longer available on the
#                         recorded machine" about a store that is right there)
printf '%s\n' "$PAIRS" | ssh -o BatchMode=yes -o ConnectTimeout=60 "$HOST" "bash -c '
c2p=0; p2c=0; nostore=0; nocwd=0; kept=0
while IFS=\"\$(printf \"\\t\")\" read -r cid path; do
  [ -n \"\$cid\" ] || continue
  cen=\$HOME/.cursor/acp-sessions/\$cid
  [ -d \"\$path\" ] || { nocwd=\$((nocwd+1)); continue; }
  proj=\$path/.cursor/acp-sessions/\$cid
  if [ -e \"\$cen/store.db\" ]; then
    # central has the data -> expose it project-locally
    if [ -e \"\$proj\" ] && [ ! -L \"\$proj\" ]; then kept=\$((kept+1)); continue; fi
    mkdir -p \"\$path/.cursor/acp-sessions\" 2>/dev/null || true
    ln -sfn \"\$cen\" \"\$proj\" 2>/dev/null && c2p=\$((c2p+1)) || nocwd=\$((nocwd+1))
  elif [ -e \"\$proj/store.db\" ] && [ ! -L \"\$proj\" ]; then
    # project has the data -> expose it centrally for the hub probe
    ln -sfn \"\$proj\" \"\$cen\" 2>/dev/null && p2c=\$((p2c+1)) || nostore=\$((nostore+1))
  else
    nostore=\$((nostore+1))
  fi
done
echo \"  linked central->project: \$c2p\"
echo \"  linked project->central: \$p2c\"
echo \"  no store either side:    \$nostore\"
echo \"  cwd missing:             \$nocwd\"
echo \"  real store kept as-is:   \$kept\"
'"
