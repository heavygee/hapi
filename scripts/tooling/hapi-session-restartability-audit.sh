#!/usr/bin/env bash
# hapi-session-restartability-audit — answer "which sessions can I NOT restart, and why?"
#
# WHY THIS EXISTS (2026-12-19)
#   Over five days the operator kept discovering dead sessions one at a time by
#   clicking them. Every time, the answer required re-deriving the same checks by
#   hand. This is that derivation, once, for the whole estate.
#
# WHAT BLOCKS A RESTART (each is a real case seen this week)
#   NO_CWD       working directory no longer exists        -> hapi-session-cwd-repair.mjs
#   NO_TOKEN     no native resume id recorded              -> nothing to resume
#   NO_STORE     resume id recorded, agent data gone:
#                  cursor -> no store.db centrally OR project-locally
#                  claude -> ~/.claude/projects/*/<id>.jsonl rotated away
#                            (the hub REFUSES these: "Claude session transcript
#                             is no longer available on the recorded machine")
#   HOST_DOWN    machine retired or offline                -> only if it returns
#   META_NULL    metadata unparseable/absent               -> hapi-session-metadata-resync.mjs
#
#   Not detectable from here: a session with token + store + live cwd that
#   cursor-agent still refuses with `session/load -> -32602 "not found"`.
#   ~2% of cursor resumes (34 of 1357 historically). Cause unknown; the only
#   test is an actual resume.
#
# TRAPS BAKED IN (each cost a wrong answer this week)
#   - sqlite opened `mode=ro`, NEVER `immutable=1` — immutable ignores the WAL
#     and serves a stale pre-WAL snapshot of a live DB.
#   - every emitted field is non-empty (placeholder `-`): with IFS=$'\t', an
#     empty field shifts the remaining columns and silently turns a healthy
#     session into a NO_CWD. That faked 15 failures before I caught it.
#   - cursor stores are checked in BOTH the central and project-local trees;
#     cursor-agent uses either depending on the session.
#
# Usage:
#   hapi-session-restartability-audit.sh [--host NAME --stat-via SSH] [--json FILE]
#                                        [--only-broken] [--db PATH]
#   With no --host it audits sessions homed on this machine.
#
# Exit: 0 nothing blocked · 1 blocked sessions found · 2 usage/infra
set -uo pipefail

err() { echo "hapi-session-restartability-audit: $*" >&2; }
die() { err "$*"; exit 2; }

DB="${HAPI_HUB_DB:-/var/lib/hapi/hapi.db}"
HOST_OVERRIDE="${HAPI_AUDIT_HOST:-}"
STAT_VIA=""
JSON_OUT=""
ONLY_BROKEN=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --host) HOST_OVERRIDE="${2:-}"; shift 2 ;;
        --stat-via) STAT_VIA="${2:-}"; shift 2 ;;
        --json) JSON_OUT="${2:-}"; shift 2 ;;
        --only-broken) ONLY_BROKEN=1; shift ;;
        --db) DB="${2:-}"; shift 2 ;;
        -h|--help) sed -n '1,40p' "$0"; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done
[[ -f "$DB" ]] || die "hub DB not found: $DB"
HOST="${HOST_OVERRIDE:-$(hostname)}"

# ---- 1. pull candidates from the hub DB (mode=ro: see header) --------------
CAND="$(python3 - "$DB" "$HOST" <<'PY'
import json, sqlite3, sys
db, host = sys.argv[1], sys.argv[2]
con = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
machines, live = {}, {}
for mid, mmd, act in con.execute('SELECT id, metadata, active FROM machines'):
    h = mid
    if mmd:
        try: h = (json.loads(mmd) or {}).get('host') or mid
        except Exception: pass
    machines[mid] = h
    live[h] = live.get(h, 0) + (act or 0)
deleted = {r[0] for r in con.execute('SELECT id FROM deleted_sessions')}
for sid, cmid, md in con.execute('SELECT id, machine_id, metadata FROM sessions'):
    if sid in deleted:
        continue
    if not md:
        print(f'{sid}\tMETA_NULL\t-\t-\t-'); continue
    try: m = json.loads(md)
    except Exception:
        print(f'{sid}\tMETA_NULL\t-\t-\t-'); continue
    mid = m.get('machineId') or cmid
    h = machines.get(mid)
    if h is None:
        print(f'{sid}\tHOST_DOWN\t-\t-\t-'); continue
    if h != host:
        continue
    if not live.get(h):
        print(f'{sid}\tHOST_DOWN\t-\t-\t-'); continue
    fl = m.get('flavor') or '-'
    tok = m.get('cursorSessionId') or m.get('claudeSessionId') or m.get('codexSessionId') or '-'
    p = m.get('path') or '-'
    # every field non-empty on purpose — see header
    print(f'{sid}\tCHECK\t{fl}\t{tok}\t{p}')
PY
)" || die "DB read failed"

# ---- 2. filesystem checks, local or over ssh ------------------------------
CHECK_SH='
while IFS=$'\''\t'\'' read -r sid verdict fl tok path; do
    [ -n "$sid" ] || continue
    if [ "$verdict" != "CHECK" ]; then printf "%s\t%s\t%s\t%s\n" "$sid" "$verdict" "$fl" "$path"; continue; fi
    [ "$tok" = "-" ] && tok=""
    if [ "$path" = "-" ] || [ ! -d "$path" ]; then printf "%s\tNO_CWD\t%s\t%s\n" "$sid" "$fl" "$path"; continue; fi
    case "$fl" in
      cursor)
        if [ -z "$tok" ]; then printf "%s\tNO_TOKEN\t%s\t%s\n" "$sid" "$fl" "$path"
        elif [ -e "$HOME/.cursor/acp-sessions/$tok/store.db" ] || [ -e "$path/.cursor/acp-sessions/$tok/store.db" ]; then
             printf "%s\tOK\t%s\t%s\n" "$sid" "$fl" "$path"
        else printf "%s\tNO_STORE\t%s\t%s\n" "$sid" "$fl" "$path"; fi ;;
      claude)
        if [ -z "$tok" ]; then printf "%s\tNO_TOKEN\t%s\t%s\n" "$sid" "$fl" "$path"
        elif ls "$HOME"/.claude/projects/*/"$tok".jsonl >/dev/null 2>&1; then
             printf "%s\tOK\t%s\t%s\n" "$sid" "$fl" "$path"
        else printf "%s\tNO_STORE\t%s\t%s\n" "$sid" "$fl" "$path"; fi ;;
      *) printf "%s\tOK\t%s\t%s\n" "$sid" "$fl" "$path" ;;
    esac
done
'
if [[ -n "$STAT_VIA" ]]; then
    RES="$(printf '%s\n' "$CAND" | ssh -o BatchMode=yes -o ConnectTimeout=30 "$STAT_VIA" "bash -c $(printf '%q' "$CHECK_SH")")" \
        || die "remote check failed on $STAT_VIA"
else
    RES="$(printf '%s\n' "$CAND" | bash -c "$CHECK_SH")" || die "local check failed"
fi

# ---- 3. report -----------------------------------------------------------
python3 - "$HOST" "$JSON_OUT" "$ONLY_BROKEN" <<PY
import collections, json, sys
host, json_out, only_broken = sys.argv[1], sys.argv[2], sys.argv[3] == '1'
rows = []
for line in """$RES""".splitlines():
    p = line.split('\t')
    if len(p) >= 4:
        rows.append({'id': p[0], 'verdict': p[1], 'flavor': p[2], 'path': p[3]})
tally = collections.Counter(r['verdict'] for r in rows)
blocked = [r for r in rows if r['verdict'] != 'OK']
print(f'host={host}  sessions={len(rows)}  restartable={tally.get("OK",0)}  blocked={len(blocked)}')
for v, n in tally.most_common():
    if v != 'OK':
        byfl = collections.Counter(r['flavor'] for r in blocked if r['verdict'] == v)
        print(f'  {v:10s} {n:5d}   {dict(byfl)}')
if blocked and not only_broken:
    print('\n  sample (first 15):')
    for r in blocked[:15]:
        print(f"    {r['id'][:8]}  {r['verdict']:9s} {r['flavor']:7s} {r['path']}")
if json_out:
    json.dump(rows, open(json_out, 'w'), indent=1)
    print(f'\nfull results: {json_out}')
sys.exit(1 if blocked else 0)
PY
