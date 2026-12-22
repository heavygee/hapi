#!/usr/bin/env bash
# Tests for hapi-session-cwd-audit.sh — every check is driven RED before it is
# trusted green. A validator that cannot fail would have reported a clean
# estate throughout the 335-session outage of 2026-12-15.
#
# Usage: hapi-session-cwd-audit.test.sh
# Exit: 0 all pass · 1 a test failed
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AUDIT="$HERE/hapi-session-cwd-audit.sh"
[[ -x "$AUDIT" || -f "$AUDIT" ]] || { echo "missing $AUDIT"; exit 1; }

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; }
eq()  { if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1 (want '$3', got '$2')"; fi }

TMP="$(mktemp -d /tmp/cwdaudit-test.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
HOSTNAME_FIXTURE="test-host"

# ---------------------------------------------------------------- fixture DB
# Mirrors the real schema's relevant columns only; the audit reads
# sessions(id, machine_id, metadata), machines(id, metadata), deleted_sessions(id).
make_db() {
    local db="$1"; shift
    python3 - "$db" "$@" <<'PY'
import json, sqlite3, sys
db, *rows = sys.argv[1:]
con = sqlite3.connect(db)
con.execute('CREATE TABLE sessions (id TEXT PRIMARY KEY, machine_id TEXT, metadata TEXT)')
con.execute('CREATE TABLE machines (id TEXT PRIMARY KEY, metadata TEXT)')
con.execute('CREATE TABLE deleted_sessions (id TEXT PRIMARY KEY)')
con.execute("INSERT INTO machines VALUES ('m1', ?)", (json.dumps({'host': 'test-host'}),))
con.execute("INSERT INTO machines VALUES ('m2', ?)", (json.dumps({'host': 'other-host'}),))
for spec in rows:
    sid, machine, path, lifecycle, worktree_base, deleted = spec.split('|')
    md = {'path': path, 'flavor': 'cursor', 'machineId': machine}
    if lifecycle:
        md['lifecycleState'] = lifecycle
    if worktree_base:
        md['worktree'] = {'basePath': worktree_base, 'branch': 'b', 'worktreePath': path}
    con.execute('INSERT INTO sessions VALUES (?,?,?)', (sid, machine, json.dumps(md)))
    if deleted == 'deleted':
        con.execute('INSERT INTO deleted_sessions VALUES (?)', (sid,))
con.commit()
PY
}

run_audit() {
    HAPI_AUDIT_HOST="$HOSTNAME_FIXTURE" bash "$AUDIT" --host "$HOSTNAME_FIXTURE" "$@" 2>&1
}

# Real repo + real worktree, so OK/HUSK are not simulated.
REPO="$TMP/repo"
git init -q "$REPO" 2>/dev/null
git -C "$REPO" config user.email t@t; git -C "$REPO" config user.name t
echo hi > "$REPO/f"; git -C "$REPO" add -A >/dev/null; git -C "$REPO" commit -qm init
mkdir -p "$REPO/sub"                      # a legitimate SUBDIRECTORY of a repo
git -C "$REPO" worktree add -q -b wt "$TMP/repo-worktrees/live" >/dev/null 2>&1
mkdir -p "$TMP/repo-worktrees/husk/.cursor"   # the husk signature
GONE="$TMP/repo-worktrees/gone"               # never created

echo "== detection =="

DB="$TMP/a.db"
make_db "$DB" "s-missing|m1|$GONE||$REPO|"
out="$(run_audit --db "$DB" --json "$TMP/a.json")"; rc=$?
eq "missing cwd is flagged" "$rc" "1"
eq "missing cwd defect text" "$(python3 -c "import json;print(json.load(open('$TMP/a.json'))['findings'][0]['defect'])")" "cwd missing"

DB="$TMP/b.db"
make_db "$DB" "s-husk|m1|$TMP/repo-worktrees/husk||$REPO|"
run_audit --db "$DB" --json "$TMP/b.json" >/dev/null; rc=$?
eq "husk is flagged" "$rc" "1"
case "$(python3 -c "import json;print(json.load(open('$TMP/b.json'))['findings'][0]['defect'])")" in
    husk*) ok "husk defect text" ;;
    *)     bad "husk defect text" ;;
esac

echo "== false positives (these must NOT fire) =="

DB="$TMP/c.db"
make_db "$DB" "s-live|m1|$TMP/repo-worktrees/live||$REPO|"
run_audit --db "$DB" >/dev/null; rc=$?
eq "a live worktree is clean" "$rc" "0"

# The bug this test exists for: a session cwd that is a SUBDIRECTORY of a repo
# has no `.git` of its own. Testing for `.git` called 6 healthy sessions husks.
DB="$TMP/d.db"
make_db "$DB" "s-sub|m1|$REPO/sub||$REPO|"
run_audit --db "$DB" >/dev/null; rc=$?
eq "repo subdirectory is clean (not a husk)" "$rc" "0"

# A husk with no worktree metadata is someone's ordinary non-git directory.
DB="$TMP/e.db"
make_db "$DB" "s-plain|m1|$TMP/repo-worktrees/husk|||"
run_audit --db "$DB" >/dev/null; rc=$?
eq "non-git dir without worktree metadata is clean" "$rc" "0"

echo "== scoping =="

DB="$TMP/f.db"
make_db "$DB" "s-elsewhere|m2|$GONE||$REPO|"
out="$(run_audit --db "$DB" --json "$TMP/f.json")"
eq "other host is skipped, not flagged" \
   "$(python3 -c "import json;d=json.load(open('$TMP/f.json'));print(len(d['findings']),d['checked'])")" "0 0"

DB="$TMP/g.db"
make_db "$DB" "s-deleted|m1|$GONE||$REPO|deleted"
run_audit --db "$DB" >/dev/null; rc=$?
eq "deleted session is ignored" "$rc" "0"

DB="$TMP/h.db"
make_db "$DB" "s-arch|m1|$GONE|archived|$REPO|"
run_audit --db "$DB" >/dev/null; rc=$?
eq "archived is skipped by default" "$rc" "0"
run_audit --db "$DB" --include-archived >/dev/null; rc=$?
eq "archived is checked with --include-archived" "$rc" "1"

echo "== repair target validation =="

DB="$TMP/i.db"
make_db "$DB" "s-good|m1|$GONE||$REPO|"
run_audit --db "$DB" --json "$TMP/i.json" >/dev/null
eq "valid basePath is suggested" \
   "$(python3 -c "import json;print(json.load(open('$TMP/i.json'))['findings'][0]['suggestedPath'])")" "$REPO"

# Suggesting a target that is also gone just moves the defect. Use a path with
# NO worktree boundary so the derived-root fallback cannot rescue it — that
# fallback is tested separately below and is why basePath being dead is often
# survivable.
DB="$TMP/j.db"
make_db "$DB" "s-deadbase|m1|$TMP/plain-gone||$TMP/also-gone|"
run_audit --db "$DB" --json "$TMP/j.json" >/dev/null
eq "dead basePath with no derivable root is NOT suggested" \
   "$(python3 -c "import json;print(json.load(open('$TMP/j.json'))['findings'][0]['suggestedPath'])")" "None"

# ...but a dead basePath IS survivable when the path yields a live root.
DB="$TMP/j2.db"
make_db "$DB" "s-deadbase2|m1|$GONE||$TMP/also-gone|"
run_audit --db "$DB" --json "$TMP/j2.json" >/dev/null
eq "dead basePath falls back to the derived root" \
   "$(python3 -c "import json;print(json.load(open('$TMP/j2.json'))['findings'][0]['suggestedPath'])")" "$REPO"

# No worktree metadata at all: the root is derived from the path instead.
DB="$TMP/k.db"
make_db "$DB" "s-derive|m1|$REPO-worktrees/vanished|||"
run_audit --db "$DB" --json "$TMP/k.json" >/dev/null
eq "root derived from -worktrees/ path" \
   "$(python3 -c "import json;print(json.load(open('$TMP/k.json'))['findings'][0]['suggestedPath'])")" "$REPO"

DB="$TMP/l.db"
make_db "$DB" "s-derive2|m1|$REPO/worktrees/vanished|||"
run_audit --db "$DB" --json "$TMP/l.json" >/dev/null
eq "root derived from /worktrees/ path" \
   "$(python3 -c "import json;print(json.load(open('$TMP/l.json'))['findings'][0]['suggestedPath'])")" "$REPO"

DB="$TMP/m.db"
make_db "$DB" "s-derive3|m1|$REPO-wt-some-feature|||"
run_audit --db "$DB" --json "$TMP/m.json" >/dev/null
eq "root derived from -wt- path" \
   "$(python3 -c "import json;print(json.load(open('$TMP/m.json'))['findings'][0]['suggestedPath'])")" "$REPO"

# Nested worktree-of-a-worktree: the FIRST boundary wins, not the last.
DB="$TMP/n.db"
make_db "$DB" "s-nested|m1|$REPO-worktrees/a-worktrees/b|||"
run_audit --db "$DB" --json "$TMP/n.json" >/dev/null
eq "nested worktree derives the ROOT repo" \
   "$(python3 -c "import json;print(json.load(open('$TMP/n.json'))['findings'][0]['suggestedPath'])")" "$REPO"

echo "== the audit's own self-check =="

# Prove the self-check can fail: point it at a DB it cannot read.
out="$(bash "$AUDIT" --db "$TMP/nonexistent.db" 2>&1)"; rc=$?
eq "unreadable DB is an infra error, not 'clean'" "$rc" "2"

out="$(run_audit --db "$TMP/a.db" --self-check-only 2>&1)"; rc=$?
eq "--self-check-only passes on a healthy harness" "$rc" "0"
case "$out" in
    *"self-check ok"*) ok "self-check announces itself" ;;
    *)                 bad "self-check announces itself" ;;
esac

# An unreachable --stat-via must abort, never report clean.
out="$(run_audit --db "$TMP/a.db" --stat-via nonexistent-host-xyz 2>&1)"; rc=$?
eq "unreachable --stat-via is an infra error" "$rc" "2"

echo
echo "passed=$PASS failed=$FAIL"
[[ "$FAIL" -eq 0 ]]
