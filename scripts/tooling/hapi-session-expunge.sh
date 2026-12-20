#!/usr/bin/env bash
# hapi-session-expunge — permanently delete sessions, with the safety rails that
# this estate learned the hard way.
#
# WHY THIS EXISTS (2026-12-19)
#   267 spawn-probe / dogfood / smoke sessions were cluttering the session list
#   and the triage of real failures. Deleting them by hand required four separate
#   safety steps every time. This is those four steps, enforced.
#
# THE FOUR RAILS — none is optional
#   1. VERIFY TWICE. The message count is confirmed against BOTH the hub DB and
#      the hub API before anything is deleted. A count from one source is how you
#      delete something that turned out to have content.
#   2. CHECK SIDE TABLES. session_jobs / session_turns / session_scratchlist /
#      session_receipts are checked too. A 0-message session can still own a
#      running job — one did.
#   3. BACK UP FIRST, always, to $HAPI_HOME/cold/backups. Session row + every
#      message, BLOBs hex-encoded so the dump round-trips.
#   4. DELETE VIA THE HUB API, never sqlite. The hub answers from an in-memory
#      cache and will serve — and re-persist — rows you deleted underneath it.
#      Deleting 839 rows directly took the hub down for 8 minutes on 2026-12-18.
#
#   Also: requests are throttled. A burst is what crashed the hub that day.
#   Anything currently `active` is refused outright.
#
# Usage:
#   hapi-session-expunge.sh --ids FILE [--max-messages N] [--apply] [--db PATH]
#
#   --ids          file of session ids, one per line (e.g. from
#                  hapi-session-restartability-audit.sh --json | jq)
#   --max-messages refuse any id with more than N messages (default 4).
#                  This is a guard, not a filter: a single id over the line
#                  aborts the whole run so you re-examine the list.
#
# Exit: 0 deleted (or dry run) · 1 some deletions failed · 2 usage/guard tripped
set -uo pipefail

err() { echo "hapi-session-expunge: $*" >&2; }
die() { err "$*"; exit 2; }

DB="${HAPI_HUB_DB:-/var/lib/hapi/hapi.db}"
IDS=""
MAXMSG=4
APPLY=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --ids) IDS="${2:-}"; shift 2 ;;
        --max-messages) MAXMSG="${2:-}"; shift 2 ;;
        --apply) APPLY=1; shift ;;
        --db) DB="${2:-}"; shift 2 ;;
        -h|--help) sed -n '1,40p' "$0"; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done
[[ -n "$IDS" && -f "$IDS" ]] || die "need --ids FILE"
[[ -f "$DB" ]] || die "hub DB not found: $DB"

APPLY="$APPLY" MAXMSG="$MAXMSG" IDS="$IDS" DB="$DB" python3 - <<'PY'
import json, os, sqlite3, sys, time, datetime, urllib.request

db, ids_file = os.environ['DB'], os.environ['IDS']
maxmsg, apply_ = int(os.environ['MAXMSG']), os.environ['APPLY'] == '1'
ids = [l.strip() for l in open(ids_file) if l.strip()]
if not ids:
    print('no ids supplied'); sys.exit(0)

settings = json.load(open('/var/lib/hapi/settings.json'))
HUB = f"http://{settings.get('listenHost') or '127.0.0.1'}:{settings.get('listenPort') or 3005}"

def post(p, b, jwt=None):
    r = urllib.request.Request(HUB + p, data=json.dumps(b).encode(),
                               headers={'Content-Type': 'application/json'})
    if jwt: r.add_header('Authorization', f'Bearer {jwt}')
    return json.load(urllib.request.urlopen(r, timeout=30))

jwt = post('/api/auth', {'accessToken': f"{settings['cliApiToken']}:default"}).get('token')
# mode=ro, never immutable=1 (immutable ignores the WAL -> stale snapshot)
con = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
con.row_factory = sqlite3.Row

side = [t for t in ('session_turns', 'session_jobs', 'session_scratchlist', 'session_receipts')
        if 'session_id' in [r[1] for r in con.execute(f'PRAGMA table_info({t})')]]

# ---- rails 1 + 2 ----------------------------------------------------------
problems, verified = [], []
for sid in ids:
    row = con.execute('SELECT * FROM sessions WHERE id=?', (sid,)).fetchone()
    if not row:
        problems.append((sid, 'no such session')); continue
    if row['active']:
        problems.append((sid, 'session is ACTIVE')); continue
    dbn, = con.execute('SELECT COUNT(*) FROM messages WHERE session_id=?', (sid,)).fetchone()
    # Size guard FIRST: the API page caps at 200, so a count comparison on a
    # large session is meaningless and would report a bogus "mismatch".
    if dbn > maxmsg:
        problems.append((sid, f'{dbn} messages > --max-messages {maxmsg}')); continue
    # The endpoint caps `limit` at 200 and 400s above it, so ask for at most
    # that and treat a full page as "capped", not as disagreement.
    PAGE_MAX = 200
    want = min(PAGE_MAX, max(dbn + 1, 1))
    try:
        r = urllib.request.Request(f'{HUB}/api/sessions/{sid}/messages?limit={want}',
                                   headers={'Authorization': f'Bearer {jwt}'})
        d = json.load(urllib.request.urlopen(r, timeout=60))
        apim = d.get('messages') if isinstance(d, dict) else d
        apin = len(apim) if isinstance(apim, list) else -1
    except Exception as e:
        problems.append((sid, f'API check failed: {type(e).__name__}')); continue
    if apin == dbn:
        pass                                   # counts agree outright
    elif apin < dbn and apin == want == PAGE_MAX:
        # The endpoint capped the page. That is not disagreement, but it is not
        # confirmation either — say so rather than silently accepting it.
        print(f'  NOTE    {sid[:8]} API page capped at {apin}; '
              f'DB says {dbn}. Count cross-check inconclusive, proceeding on DB count.')
    else:
        problems.append((sid, f'count mismatch db={dbn} api={apin}')); continue
    extra = {t: n for t in side
             for (n,) in [con.execute(f'SELECT COUNT(*) FROM {t} WHERE session_id=?', (sid,)).fetchone()] if n}
    verified.append((sid, dbn, extra))

print(f'supplied={len(ids)}  verified={len(verified)}  refused={len(problems)}')
for sid, why in problems[:15]:
    print(f'  REFUSED {sid[:8]} {why}')
withjobs = [(s, e) for s, _, e in verified if e]
for s, e in withjobs:
    print(f'  NOTE    {s[:8]} has side-table rows: {e}')
if problems:
    print('\nguard tripped — nothing deleted. Re-examine the list.')
    sys.exit(2)
if not apply_:
    print('\n(dry run — pass --apply)')
    sys.exit(0)

# ---- rail 3 ---------------------------------------------------------------
dump = []
for sid, _, _ in verified:
    row = con.execute('SELECT * FROM sessions WHERE id=?', (sid,)).fetchone()
    msgs = [dict(r) for r in con.execute('SELECT * FROM messages WHERE session_id=?', (sid,))]
    def hexify(d):
        return {k: ({'__hex__': bytes(v).hex()} if isinstance(v, (bytes, bytearray)) else v)
                for k, v in d.items()}
    dump.append({'session': hexify({k: row[k] for k in row.keys()}),
                 'messages': [hexify(m) for m in msgs]})
stamp = datetime.datetime.now().strftime('%Y%m%d%H%M%S')
dest = f'/var/lib/hapi/cold/backups/expunged-{stamp}.json'
os.makedirs(os.path.dirname(dest), exist_ok=True)
json.dump(dump, open(dest, 'w'), indent=1)
print(f'backed up {len(dump)} sessions -> {dest}')

# ---- rail 4 ---------------------------------------------------------------
ok, failed = 0, []
for i, (sid, _, _) in enumerate(verified, 1):
    req = urllib.request.Request(f'{HUB}/api/sessions/{sid}', method='DELETE',
                                 headers={'Authorization': f'Bearer {jwt}'})
    try:
        urllib.request.urlopen(req, timeout=60).read(); ok += 1
    except Exception as e:
        failed.append((sid, type(e).__name__))
    if i % 25 == 0:
        print(f'  {i}/{len(verified)} ...')
    time.sleep(0.15)   # throttle: a burst crashed the hub on 2026-12-18
print(f'deleted {ok}  failed {len(failed)}')
for sid, e in failed[:10]:
    print(f'  {sid[:8]} {e}')
sys.exit(1 if failed else 0)
PY
