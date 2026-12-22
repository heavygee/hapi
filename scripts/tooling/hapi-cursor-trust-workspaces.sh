#!/usr/bin/env bash
# hapi-cursor-trust-workspaces — plant Cursor workspace-trust markers for every
# session cwd on a machine, BEFORE cursor-agent is upgraded past 2026.12.14.
#
# WHY THIS EXISTS (2026-12-20)
#   Cursor builds from **2026.12.14** onward refuse to open a project folder
#   unless it carries a trust marker. The refusal happens *before* Cursor looks
#   for the conversation, and surfaces through HAPI as:
#       session/load -> -32602 Invalid params {"Session \"<id>\" not found"}
#   i.e. it is indistinguishable from a missing conversation. The data is fine.
#
#   This cost three days of misdiagnosis on this estate. The tell is the host
#   split: a machine on cursor < 2026.12.14 resumes fine while a machine on
#   >= 2026.12.14 fails every time, with identical sessions and stores.
#
# THAT ERROR STRING HAS A SECOND, UNRELATED CAUSE — CHECK VERSION FIRST
#   `-32602 … Session "<id>" not found` is ALSO what Cursor emits when the
#   store simply is not under the config dir it was pointed at, because
#   session/load gates on `existsSync(cfgDir/acp-sessions/<id>/store.db)` and
#   rewraps the miss as invalidParams. The soup exports the PROJECT `.cursor`
#   as CURSOR_CONFIG_DIR, which relocates Cursor's whole config root, so every
#   session whose store is user-level reports "not found" with the data intact.
#   Found on Teemo 2026-12-21: 25 of 29 sessions, on cursor 2026.10.22 — a
#   build with no trust gate at all. Upstream: tiann/hapi#3027.
#
#   So the string alone identifies NOTHING. Discriminate before acting:
#     cursor-agent --version  >= 2026.12.14  -> trust is possible; this script
#     cursor-agent --version  <  2026.12.14  -> trust is EXCLUDED BY VERSION
#   and in either case confirm with
#     hapi-cursor-store-visibility-audit.sh --host NAME [--stat-via SSH]
#   which checks where the store actually is. Version excludes a cause; a
#   matching message never establishes one.
#
#   Credit: diagnosed on the gift hub by the JessicaN DM mouth session; the
#   marker format here matches server-setup's ninjacow-gift-hapi-resume-heal.sh
#   (PR 588) so the two stay interchangeable.
#
# THE TIMEBOMB THIS DEFUSES
#   A machine still on an older cursor-agent has untrusted workspaces that work
#   today and will ALL fail the moment fleet auto-upgrade crosses 2026.12.14.
#   Run this BEFORE upgrading, not after.
#
# THIS SCRIPT IS ONLY HALF THE FIX — SECOND PRECONDITION BEFORE ANY RE-UPGRADE
#   Markers cover RESUME INTO AN EXISTING cwd. They cannot cover a worktree the
#   hub mints at spawn time, because the directory does not exist when you plant
#   markers. Freshly minted worktrees need the ACP server started with --trust,
#   which is an argv change in the product, not a marker:
#       cli/src/cursor/utils/cursorAcpBackend.ts  buildCursorAcpArgs()
#       cli/src/cursor/utils/acpVerifyProbe.ts    (session/load is gated too)
#
#   >>> DO NOT RE-UPGRADE cursor-agent PAST 2026.12.14 UNTIL THE SERVING TREE
#   >>> CARRIES --trust. Verify, do not assume:
#         grep -c -- "'--trust'" \
#           /work/coding/hapi/driver/cli/src/cursor/utils/cursorAcpBackend.ts
#       1 = safe to upgrade.   0 = every new Cursor ACP spawn on this host will
#       die as a 30s "operation has timed out" and then be archived — which is
#       exactly how this went unreported the first time, on 2026-12-20 at 01:21Z.
#
#   Status when this note was written (2026-12-20 ~02:5xZ): fix exists on
#   fix/cursor-acp-workspace-trust @ f334fa728 and upstream as tiann/hapi#3013,
#   but is NOT in the manifest and NOT in origin/main, so the serving tree does
#   not have it. cursor-agent on this host is rolled back to 2026.11.22-e9042b2,
#   which is why spawns work right now. Tracker: heavygee/hapi#401.
#
#   Note the asymmetry that makes this worth writing down here rather than only
#   in the issue: nothing breaks at the moment the fix is skipped. It breaks at
#   the moment someone upgrades — so the precondition has to live where the
#   upgrade happens, not where the fix was discussed.
#
# Marker: ~/.cursor/projects/<slug>/.workspace-trusted
#   slug = cwd with leading/trailing '/' stripped, then '/' and '_' -> '-'
#   body = {"trustedAt": "<iso8601>Z", "workspacePath": "<cwd>", "trustMethod": "cli-flag"}
#
# Usage:
#   hapi-cursor-trust-workspaces.sh --host NAME [--stat-via SSH] [--apply] [--db PATH]
#
# Exit: 0 ok · 2 usage/infra
set -uo pipefail
err() { echo "hapi-cursor-trust-workspaces: $*" >&2; }
die() { err "$*"; exit 2; }

DB="${HAPI_HUB_DB:-/var/lib/hapi/hapi.db}"
HOST=""; STAT_VIA=""; APPLY=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --host) HOST="${2:-}"; shift 2 ;;
        --stat-via) STAT_VIA="${2:-}"; shift 2 ;;
        --apply) APPLY=1; shift ;;
        --db) DB="${2:-}"; shift 2 ;;
        -h|--help) sed -n '1,33p' "$0"; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done
[[ -n "$HOST" ]] || HOST="$(hostname)"
[[ -f "$DB" ]] || die "hub DB not found: $DB"

# Distinct cursor session cwds for this host. mode=ro, never immutable=1.
PATHS="$(python3 - "$DB" "$HOST" <<'PY'
import json, sqlite3, sys
db, host = sys.argv[1], sys.argv[2]
con = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
hosts = {}
for mid, mmd in con.execute('SELECT id, metadata FROM machines'):
    h = mid
    if mmd:
        try: h = (json.loads(mmd) or {}).get('host') or mid
        except Exception: pass
    hosts[mid] = h
deleted = {r[0] for r in con.execute('SELECT id FROM deleted_sessions')}
seen = set()
for sid, cmid, md in con.execute('SELECT id, machine_id, metadata FROM sessions'):
    if sid in deleted or not md: continue
    try: m = json.loads(md)
    except Exception: continue
    if m.get('flavor') != 'cursor': continue
    p = m.get('path')
    if not p or p in seen: continue
    if hosts.get(m.get('machineId') or cmid) != host: continue
    seen.add(p)
    print(p)
PY
)"
n="$(printf '%s\n' "$PATHS" | grep -c . || true)"
echo "cursor session cwds on $HOST: $n"
[[ "$n" -gt 0 ]] || { echo 'nothing to do'; exit 0; }

PLANT='
missing=0; planted=0; gone=0; had=0
while IFS= read -r p; do
  [ -n "$p" ] || continue
  [ -d "$p" ] || { gone=$((gone+1)); continue; }
  slug=$(printf "%s" "$p" | sed "s#^/##; s#/\$##; s#/#-#g; s#_#-#g")
  marker="$HOME/.cursor/projects/$slug/.workspace-trusted"
  if [ -f "$marker" ]; then had=$((had+1)); continue; fi
  missing=$((missing+1))
  if [ "__APPLY__" = "1" ]; then
    mkdir -p "$(dirname "$marker")" 2>/dev/null || true
    now=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
    printf "{\n  \"trustedAt\": \"%s\",\n  \"workspacePath\": \"%s\",\n  \"trustMethod\": \"cli-flag\"\n}\n" "$now" "$p" > "$marker" && planted=$((planted+1))
  fi
done
echo "  already trusted: $had"
echo "  untrusted:       $missing"
echo "  planted:         $planted"
echo "  cwd gone:        $gone"
'
PLANT="${PLANT//__APPLY__/$APPLY}"

if [[ -n "$STAT_VIA" ]]; then
    printf '%s\n' "$PATHS" | ssh -o BatchMode=yes -o ConnectTimeout=60 "$STAT_VIA" "bash -c $(printf '%q' "$PLANT")"
else
    printf '%s\n' "$PATHS" | bash -c "$PLANT"
fi
[[ "$APPLY" == "1" ]] || echo '(dry run — pass --apply to plant markers)'
