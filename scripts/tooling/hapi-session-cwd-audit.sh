#!/usr/bin/env bash
# hapi-session-cwd-audit — assert every live session's cwd still exists.
#
# WHY THIS EXISTS (2026-12-15)
#   A session's `metadata.path` is the directory HAPI launches the agent in.
#   Nothing keeps it honest. When a git worktree is removed — a documented
#   post-merge cleanup step (feature-work-lifecycle.md § Clean worktree +
#   branch) — every session still pointing at it is silently orphaned.
#
#   It does not fail loudly. On resume, `approvedNewDirectoryCreation` defaults
#   to TRUE in the runner and the hub never sends the field, so a missing cwd is
#   CREATED rather than refused: the agent launches in a brand-new empty
#   non-git directory with no repo, no branch, no history. The Cursor overlays
#   then write `.cursor/mcp.json` + `rules/*.mdc` into it, leaving a directory
#   containing exactly `.cursor` — the "husk". The session looks like it works
#   and is inert.
#
#   On 2026-12-15 this audit's first run found 335 such sessions across two
#   hosts: 299 whose cwd was gone outright and 36 husks. 334 were repaired with
#   hapi-session-cwd-repair.mjs. The husk mechanism had been noted in
#   meta-wave.sh since August and mis-attributed to "Cursor/IDE" — HAPI creates
#   it, which is why nobody fixed the producer.
#
# THE RULE THIS TOOL ENFORCES
#   Removing a worktree is a SESSION migration, not just a git operation. Any
#   `git worktree remove` orphans every session whose `metadata.path` is under
#   it. Re-point or archive those sessions in the SAME cleanup turn. The
#   lifecycle doc's "leave a husk until Meta archives" contract has no gate
#   behind it; this audit is that gate.
#
#   Companion rule for schema changes: docs/adr/0003-session-metadata-schema-
#   changes-are-migrations.md. Same failure shape — a silent, unbounded
#   discovery delay ending with the operator clicking a dead session.
#
# SCOPE
#   Checks sessions on THIS machine only (matched by metadata.machineId ->
#   machines.metadata.host). A session homed on another host is reported as
#   `skipped: other host` — run the audit there, or pass --host to override.
#   Deleted sessions are ignored. Archived sessions are checked but reported
#   separately, since they are not resumable until unarchived.
#
# Usage:
#   hapi-session-cwd-audit [--quiet] [--json FILE] [--db PATH] [--host NAME]
#                          [--stat-via SSH_TARGET] [--include-archived]
#                          [--self-check-only]
#
#   --host NAME        audit the sessions homed on NAME instead of this host.
#   --stat-via TARGET  stat those paths over `ssh TARGET` instead of locally.
#                      The hub DB is read here; only the filesystem check is
#                      remote. Required whenever --host is not this machine,
#                      since a path that is missing here may exist there.
#
# Exit: 0 every checked cwd exists · 1 drift found · 2 usage/infra error
set -euo pipefail

err() { echo "hapi-session-cwd-audit: $*" >&2; }
die() { err "$*"; exit 2; }

QUIET=0
JSON_OUT=""
DB="${HAPI_HUB_DB:-/var/lib/hapi/hapi.db}"
HOST_OVERRIDE="${HAPI_AUDIT_HOST:-}"
STAT_VIA=""
INCLUDE_ARCHIVED=0
SELF_CHECK_ONLY=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --quiet) QUIET=1; shift ;;
        --json) JSON_OUT="${2:-}"; [[ -n "$JSON_OUT" ]] || die "--json needs a path"; shift 2 ;;
        --db) DB="${2:-}"; [[ -n "$DB" ]] || die "--db needs a path"; shift 2 ;;
        --host) HOST_OVERRIDE="${2:-}"; [[ -n "$HOST_OVERRIDE" ]] || die "--host needs a name"; shift 2 ;;
        --stat-via) STAT_VIA="${2:-}"; [[ -n "$STAT_VIA" ]] || die "--stat-via needs an ssh target"; shift 2 ;;
        --include-archived) INCLUDE_ARCHIVED=1; shift ;;
        --self-check-only) SELF_CHECK_ONLY=1; shift ;;
        -h|--help) sed -n '1,45p' "$0"; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done

[[ -f "$DB" ]] || die "hub DB not found: $DB (pass --db)"
command -v python3 >/dev/null 2>&1 || die "python3 is required"

# mode=ro, never immutable=1. The hub holds this DB in WAL mode; immutable=1
# tells SQLite the file never changes, so it reads only the main database file
# and silently serves a PRE-WAL snapshot. That cost a wrong answer on
# 2026-12-15: a just-repaired row still read as broken.
exec_audit() {
    HAPI_CWD_AUDIT_DB="$DB" \
    HAPI_CWD_AUDIT_HOST="$HOST_OVERRIDE" \
    HAPI_CWD_AUDIT_INCLUDE_ARCHIVED="$INCLUDE_ARCHIVED" \
    HAPI_CWD_AUDIT_JSON="$JSON_OUT" \
    HAPI_CWD_AUDIT_QUIET="$QUIET" \
    HAPI_CWD_AUDIT_FIXTURE="${HAPI_CWD_AUDIT_FIXTURE:-}" \
    HAPI_CWD_AUDIT_STAT_VIA="$STAT_VIA" \
    python3 - <<'PY'
import json, os, shlex, socket, sqlite3, subprocess, sys

# One classifier, two transports. Each path resolves to exactly one of
# MISSING (no directory) / HUSK (directory, not in any git work tree) / OK.
# Asking git rather than testing for `.git` matters: a session cwd is
# legitimately a SUBDIRECTORY of a repo, which has no `.git` of its own.
CLASSIFY_SH = r'''
while IFS= read -r p; do
    [ -n "$p" ] || continue
    if [ ! -d "$p" ]; then printf 'MISSING\t%s\n' "$p"
    elif git -C "$p" rev-parse --is-inside-work-tree >/dev/null 2>&1; then printf 'OK\t%s\n' "$p"
    else printf 'HUSK\t%s\n' "$p"; fi
done
'''

def classify(paths, stat_via):
    """path -> MISSING | HUSK | OK. Paths arrive on stdin; the script is an argument."""
    if not paths:
        return {}
    if stat_via:
        cmd = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', stat_via,
               'bash -c ' + shlex.quote(CLASSIFY_SH)]
    else:
        cmd = ['bash', '-c', CLASSIFY_SH]
    try:
        r = subprocess.run(cmd, input='\n'.join(paths) + '\n',
                           capture_output=True, text=True, timeout=900)
    except Exception as exc:
        print(f'hapi-session-cwd-audit: classification failed: {exc}', file=sys.stderr)
        sys.exit(2)
    out = {}
    for line in r.stdout.splitlines():
        status, _, p = line.partition('\t')
        if p:
            out[p] = status
    missing = [p for p in paths if p not in out]
    if missing:
        print(f'hapi-session-cwd-audit: {len(missing)} path(s) returned no verdict'
              f' (transport problem?); refusing to report clean', file=sys.stderr)
        if r.stderr.strip():
            print(f'  stderr: {r.stderr.strip()[:300]}', file=sys.stderr)
        sys.exit(2)
    return out

db = os.environ['HAPI_CWD_AUDIT_DB']
host_override = os.environ.get('HAPI_CWD_AUDIT_HOST') or ''
include_archived = os.environ.get('HAPI_CWD_AUDIT_INCLUDE_ARCHIVED') == '1'
json_out = os.environ.get('HAPI_CWD_AUDIT_JSON') or ''
quiet = os.environ.get('HAPI_CWD_AUDIT_QUIET') == '1'
fixture = os.environ.get('HAPI_CWD_AUDIT_FIXTURE') or ''
stat_via = os.environ.get('HAPI_CWD_AUDIT_STAT_VIA') or ''

this_host = host_override or socket.gethostname()

con = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
cur = con.cursor()

hosts = {}
for mid, mmd in cur.execute('SELECT id, metadata FROM machines'):
    h = mid
    if mmd:
        try:
            h = (json.loads(mmd) or {}).get('host') or mid
        except Exception:
            pass
    hosts[mid] = h

deleted = {r[0] for r in cur.execute('SELECT id FROM deleted_sessions')}

rows = []
for sid, col_mid, md in cur.execute('SELECT id, machine_id, metadata FROM sessions'):
    if sid in deleted or not md:
        continue
    try:
        m = json.loads(md) or {}
    except Exception:
        continue
    path = m.get('path')
    if not isinstance(path, str) or not path:
        continue
    mid = m.get('machineId') or col_mid
    rows.append({
        'id': sid,
        'path': path,
        'host': hosts.get(mid) or '<unknown>',
        'flavor': m.get('flavor'),
        'lifecycle': m.get('lifecycleState'),
        'worktree': m.get('worktree') or None,
    })

# A deliberately-broken row, injected only by --self-check. A validator that
# cannot fail would have reported a clean estate throughout the 335-session
# outage, so prove it can before trusting a clean result.
if fixture:
    rows.append({
        'id': 'SELF-CHECK-FIXTURE', 'path': fixture, 'host': this_host,
        'flavor': 'cursor', 'lifecycle': 'idle',
        'worktree': {'basePath': '/nonexistent', 'branch': 'x', 'worktreePath': fixture},
    })

in_scope, skipped = [], 0
for r in rows:
    if r['host'] != this_host:
        skipped += 1
        continue
    if r['lifecycle'] == 'archived' and not include_archived:
        skipped += 1
        continue
    in_scope.append(r)

def derive_root(path):
    """Strip worktree nesting: the FIRST boundary wins.

    /work/coding/hapi/worktrees/A-worktrees/B      -> /work/coding/hapi
    /work/coding/quest-audio-relay-worktrees/A     -> /work/coding/quest-audio-relay
    /home/heavygee/coding/heavygrees-ears-wt-194-x -> /home/heavygee/coding/heavygrees-ears

    A repo genuinely named `foo-wt-bar` would be mis-derived here, which is
    safe: every candidate is classified before it is offered, so a wrong guess
    yields no suggestion rather than a bad re-point.
    """
    best = None
    for marker in ('/worktrees/', '-worktrees/', '-wt-'):
        i = path.find(marker)
        if i > 0 and (best is None or i < best):
            best = i
    return path[:best] if best else None

# Candidate repair targets are classified too. Suggesting a path that is ALSO
# gone just moves the defect; 10 sessions hit exactly that on 2026-12-15 where
# basePath was itself a removed worktree.
candidates = set()
for r in in_scope:
    wt = r['worktree'] or {}
    if wt.get('basePath'):
        candidates.add(wt['basePath'])
    root = derive_root(r['path'])
    if root:
        candidates.add(root)

verdicts = classify(sorted({r['path'] for r in in_scope} | candidates), stat_via)

findings = []
for r in in_scope:
    v = verdicts.get(r['path'])
    if v == 'MISSING':
        r['defect'] = 'cwd missing'
    elif v == 'HUSK' and r['worktree']:
        # A worktree-born session whose cwd is in no git work tree is the husk:
        # the directory was recreated by a doomed resume, not by git.
        r['defect'] = 'husk (dir exists, not a git work tree) - worktree was removed'
    else:
        continue
    wt = r['worktree'] or {}
    # Prefer the recorded basePath; fall back to the derived repo root. Only
    # offer a target that is itself a live work tree.
    r['suggestedPath'] = next(
        (c for c in (wt.get('basePath'), derive_root(r['path']))
         if c and verdicts.get(c) == 'OK'),
        None,
    )
    findings.append(r)
checked = len(in_scope)

report = {
    'host': this_host,
    'db': db,
    'checked': checked,
    'skipped': skipped,
    'findings': findings,
}
if json_out:
    with open(json_out, 'w') as fh:
        json.dump(report, fh, indent=1)

if not quiet or findings:
    print(f'host={this_host} checked={checked} skipped={skipped} broken={len(findings)}')
    for f in findings[:40]:
        print(f"  {f['id'][:8]}  {f['lifecycle'] or '-':9s} {f['flavor'] or '-':6s} {f['defect']}")
        print(f"            path: {f['path']}")
        if f.get('suggestedPath'):
            print(f"            fix : re-point to {f['suggestedPath']}")
    if len(findings) > 40:
        print(f'  ... and {len(findings) - 40} more (use --json for the full list)')
    if findings:
        print('  repair: scripts/tooling/hapi-session-cwd-repair.mjs (writes via the hub, path-only)')

sys.exit(1 if findings else 0)
PY
}

# Self-check: the audit must flag a cwd that certainly does not exist.
FIXTURE_PATH="/nonexistent/hapi-session-cwd-audit-self-check-$$"
if HAPI_CWD_AUDIT_FIXTURE="$FIXTURE_PATH" HAPI_CWD_AUDIT_QUIET=1 exec_audit >/dev/null 2>&1; then
    die "SELF-CHECK FAILED: audit reported clean while a known-missing cwd was injected. Refusing to report."
fi
[[ "$QUIET" == "1" ]] || echo "hapi-session-cwd-audit: self-check ok (known-bad row is detected)"

if [[ "$SELF_CHECK_ONLY" == "1" ]]; then
    exit 0
fi

exec_audit
