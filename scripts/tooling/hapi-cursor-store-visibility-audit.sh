#!/usr/bin/env bash
# hapi-cursor-store-visibility-audit — will Cursor FIND the conversation store
# at the config dir HAPI is going to point it at?
#
# WHY THIS EXISTS (2026-12-21)
#   Cursor resolves its ENTIRE config root from one env var:
#       CURSOR_CONFIG_DIR ?? ($XDG_CONFIG_HOME/cursor) ?? ~/.cursor
#   (cursor-agent bundle, cursor-config/dist/paths.js). That root holds
#   `acp-sessions/<cursorSessionId>/store.db` — the conversation itself.
#
#   The soup sets CURSOR_CONFIG_DIR to the PROJECT dir so `agent mcp enable`
#   reads the same mcp.json HAPI just wrote:
#       cli/src/cursor/cursorAcpRemoteLauncher.ts  mcpConfigDir: join(session.path,'.cursor')
#       cli/src/cursor/utils/cursorMcpOverlay.ts   syncCursorConfigDirEnv() -> process.env.CURSOR_CONFIG_DIR
#   Cursor obeys it for everything, so the session store relocates too. Any
#   session whose store was written to the USER-level dir is then invisible.
#
#   Cursor's session/load gates on exactly one fact and reports it misleadingly:
#       if (resumeChatId && !existsSync(cfgDir/acp-sessions/<id>/store.db))
#           throw new SessionNotFoundError(resumeChatId)   // -> JSON-RPC -32602
#   so the operator sees `Session "<id>" not found` for a conversation that is
#   sitting on disk, intact. It is indistinguishable from real data loss, and
#   it is the SAME STRING the workspace-trust refusal produces (heavygee/hapi#401,
#   tiann/hapi#3013) — which is why that fingerprint must never be used to
#   assign a cause. Check the store path; do not match the message.
#
# WHAT IT CANNOT TELL YOU
#   A STRANDED verdict says Cursor will not find the store where it is going to
#   look. It does NOT prove the conversation is healthy: this tool never opens
#   store.db. Proof of recovery is a resume that reaches agent-ready.
#
# THE FIX INVERTS THIS BREAKAGE — COUNT THE PROJECT-ONLY SESSIONS FIRST
#   Once the caller stops exporting the project dir, Cursor goes back to the
#   user-level root. Sessions whose store is USER-LEVEL work again (the point).
#   Sessions created WHILE the relocation was live wrote their store
#   PROJECT-LOCAL ONLY, and those break when the fix lands — same defect, other
#   direction. So the question before deploying is one number: how many stores
#   exist project-local and NOT user-level.
#
#   Measured 2026-12-21, and it is near zero wherever the bidirectional linking
#   has already run: prometheus-automation 2 of 508, proxmox 1 of 346, Teemo 1
#   of 29 (since aliased). I first reported "~30 at risk" here from a one-level
#   glob that counted DIRECTORIES and called them SESSIONS — overstating a
#   hazard costs the same credibility as missing one, so measure, don't glob.
#
#   THOSE FOUR ARE NOT EMPTY. This header previously called them "4 KB empty
#   stubs" and said to accept them as loss. Wrong: a 4,096-byte store.db is ONE
#   SQLITE PAGE, and the content sits in store.db-wal (247 KB / 255 KB / 330 KB
#   / 1.31 MB respectively, 10 blob rows each, ~96 KB of blob data). All four
#   hold real conversation and all four are now copied to the user root.
#
#   SO: NEVER JUDGE A STORE BY store.db's SIZE OR EXISTENCE.
#     - content  -> open `file:<db>?mode=ro` (honours the WAL; `immutable=1`
#                   does NOT — it serves a stale pre-WAL snapshot) and COUNT(*)
#     - footprint-> `du -sh` the directory, or sum db + -wal + -shm
#     - move/copy-> take the WHOLE DIRECTORY (`cp -a`): store.db, -wal, -shm,
#                   meta.json. Copying store.db alone yields a file that opens
#                   cleanly, reports a valid schema, and contains NOTHING. It
#                   passes an existence check and passes "is it valid SQLite".
#                   Prefer cp over mv so a live resume cannot break.
#   The error was only visible from OUTSIDE the probe: a peer measured the same
#   stores as 288K (directory) against my 4,096 (file). Neither number was
#   usable until that disagreement was explained. Cross-check beats care.
#
#   MEASURE IT WITH INODES, NOT WITH A SYMLINK TEST. The PER-SESSION DIRECTORY
#   is the link; `.cursor` and `acp-sessions` are real dirs. So `-L store.db`
#   reports nothing linked, a directory test on `acp-sessions` reports nothing
#   linked, and the obvious deploy check returns a confident "no project-local
#   stores, safe to ship" on a host where every store is project-visible.
#   Compare inodes between the two roots, and apply the store.db predicate to
#   BOTH sides: this host has 2571 user-level dirs but only 731 with a store.
#
# THE REAL FIX IS NOT THE LINK
#   --apply junctions/symlinks the user-level store into the project dir. That
#   unblocks today and is reversible, but it ENTRENCHES the relocation. Fixing
#   the soup to stop exporting the project dir as Cursor's whole config root
#   makes every link here redundant (harmless, but redundant). Tracker: the
#   discovery session owns where that fix lands.
#
# Usage:
#   hapi-cursor-store-visibility-audit.sh --host NAME [--stat-via SSH] [--apply] [--db PATH]
#
# Verdicts (first word of each row, named for what to DO):
#   OK_PROJECT   store already visible at the project dir       -> nothing
#   STRANDED     store is user-level only                       -> --apply links it
#   REFUSED_VCS  stranded, but project .cursor is NOT gitignored -> --use-git-exclude
#
# --use-git-exclude
#   Clears REFUSED_VCS by writing `.cursor/acp-sessions/` into
#   `.git/info/exclude` instead of `.gitignore`. That file is per-clone and is
#   NEVER committed, so a repo we do not own gains no tracked diff and no commit
#   for a HAPI-side workaround. Use it rather than editing someone's .gitignore.
#
#   IT MUST BE `.cursor/acp-sessions/`, NOT `.cursor/`. The hapi repo TRACKS 12
#   files under `.cursor/` (the rules). Ignoring the whole directory there would
#   not remove the tracked files, but it would silently hide any NEW rule file
#   from `git status` — a quiet trap, in a repo we very much do own. Two hapi
#   worktree sessions stayed REFUSED_VCS on 2026-12-21 with the broad pattern,
#   and that refusal was CORRECT behaviour, not a tool failure. Narrowing to the
#   store subdirectory clears them and is strictly safer everywhere else too.
#   CWD_GONE     launch dir no longer exists                    -> cwd repair first
#   NO_STORE     no store in either location                     -> genuinely unrecoverable
#   NO_TOKEN     session has no cursorSessionId                  -> never had a thread
#
# Exit: 0 ok · 2 usage/infra
set -uo pipefail
err() { echo "hapi-cursor-store-visibility-audit: $*" >&2; }
die() { err "$*"; exit 2; }

DB="${HAPI_HUB_DB:-/var/lib/hapi/hapi.db}"
HOST=""; STAT_VIA=""; APPLY=0; GIT_EXCLUDE=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --host) HOST="${2:-}"; shift 2 ;;
        --stat-via) STAT_VIA="${2:-}"; shift 2 ;;
        --apply) APPLY=1; shift ;;
        --use-git-exclude) GIT_EXCLUDE=1; shift ;;
        --db) DB="${2:-}"; shift 2 ;;
        -h|--help) sed -n '1,60p' "$0"; exit 0 ;;
        *) die "unknown argument: $1" ;;
    esac
done
[[ -n "$HOST" ]] || HOST="$(hostname)"
[[ -f "$DB" ]] || die "hub DB not found: $DB"

# mode=ro, never immutable=1 — immutable ignores the WAL and serves a stale
# pre-WAL snapshot, which once made a just-repaired row read as still broken.
PLAN="$(python3 - "$DB" "$HOST" <<'PY'
import json, sqlite3, sys
db, host = sys.argv[1], sys.argv[2]
con = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
hosts, plat = {}, {}
for mid, mmd in con.execute('SELECT id, metadata FROM machines'):
    h, p = mid, ''
    if mmd:
        try:
            j = json.loads(mmd) or {}
            h = j.get('host') or mid
            p = j.get('platform') or ''
        except Exception:
            pass
    hosts[mid], plat[mid] = h, p
deleted = {r[0] for r in con.execute('SELECT id FROM deleted_sessions')}
rows = []
for sid, cmid, md in con.execute('SELECT id, machine_id, metadata FROM sessions'):
    if sid in deleted or not md:
        continue
    try:
        m = json.loads(md)
    except Exception:
        continue
    if m.get('flavor') != 'cursor':
        continue
    mid = m.get('machineId') or cmid
    if hosts.get(mid) != host:
        continue
    # Every field non-empty: with IFS=tab an empty field shifts every column
    # after it, which once invented 15 false NO_CWD verdicts.
    rows.append('\t'.join([
        sid,
        m.get('cursorSessionId') or '-',
        m.get('path') or '-',
        (m.get('name') or '-').replace('\t', ' '),
        plat.get(mid) or '-',
    ]))
print('\n'.join(rows))
PY
)"
n="$(printf '%s\n' "$PLAN" | grep -c . || true)"
echo "cursor sessions on $HOST: $n"
[[ "$n" -gt 0 ]] || { echo 'nothing to do'; exit 0; }

PLATFORM="$(printf '%s\n' "$PLAN" | head -1 | cut -f5)"

if [[ "$PLATFORM" == "win32" ]]; then
    # PowerShell leg. Junctions need no admin; symlinks would.
    PS_BODY='
$ErrorActionPreference = "SilentlyContinue"
$apply = __APPLY__
$central = Join-Path $env:USERPROFILE ".cursor\acp-sessions"
foreach ($line in (Get-Content $env:HAPI_AUDIT_PLAN)) {
    if (-not $line.Trim()) { continue }
    $f = $line -split "`t"
    $sid = $f[0]; $cs = $f[1]; $p = $f[2]; $nm = $f[3]
    if ($cs -eq "-" -or $p -eq "-") { Write-Output ("NO_TOKEN`t" + $sid + "`t" + $nm); continue }
    if (-not (Test-Path $p)) { Write-Output ("CWD_GONE`t" + $sid + "`t" + $nm); continue }
    $projRoot = Join-Path $p ".cursor\acp-sessions"
    $link = Join-Path $projRoot $cs
    $projStore = Join-Path $link "store.db"
    $centStore = Join-Path (Join-Path $central $cs) "store.db"
    if (Test-Path $projStore) { Write-Output ("OK_PROJECT`t" + $sid + "`t" + $nm); continue }
    if (-not (Test-Path $centStore)) { Write-Output ("NO_STORE`t" + $sid + "`t" + $nm); continue }
    # Refuse to write into a tree that would commit the link.
    Push-Location $p
    git rev-parse --is-inside-work-tree 2>$null | Out-Null
    $inRepo = ($LASTEXITCODE -eq 0)
    $ignored = $false
    if ($inRepo) { git check-ignore -q ".cursor/acp-sessions" 2>$null; $ignored = ($LASTEXITCODE -eq 0) }
    Pop-Location
    if ($inRepo -and -not $ignored) {
        if (-not (__GITEXCLUDE__ -and $apply)) { Write-Output ("REFUSED_VCS`t" + $sid + "`t" + $nm); continue }
        Push-Location $p
        $gitDir = (git rev-parse --git-dir 2>$null)
        Pop-Location
        if (-not $gitDir) { Write-Output ("REFUSED_VCS`t" + $sid + "`t" + $nm); continue }
        if (-not [IO.Path]::IsPathRooted($gitDir)) { $gitDir = Join-Path $p $gitDir }
        $info = Join-Path $gitDir "info"
        New-Item -ItemType Directory -Path $info -Force | Out-Null
        $ex = Join-Path $info "exclude"
        $have = $false
        if (Test-Path $ex) { $have = (Select-String -Path $ex -Pattern "^\.cursor/acp-sessions/$" -Quiet) }
        if (-not $have) { Add-Content -Path $ex -Value ".cursor/" }
        Push-Location $p
        git check-ignore -q ".cursor/acp-sessions" 2>$null
        $nowIgnored = ($LASTEXITCODE -eq 0)
        Pop-Location
        if (-not $nowIgnored) { Write-Output ("REFUSED_VCS`t" + $sid + "`t" + $nm); continue }
        Write-Output ("EXCLUDED`t" + $sid + "`t" + $nm)
    }
    if (-not $apply) { Write-Output ("STRANDED`t" + $sid + "`t" + $nm); continue }
    New-Item -ItemType Directory -Path $projRoot -Force | Out-Null
    New-Item -ItemType Junction -Path $link -Target (Join-Path $central $cs) | Out-Null
    if (Test-Path $projStore) { Write-Output ("LINKED`t" + $sid + "`t" + $nm) }
    else { Write-Output ("LINK_FAILED`t" + $sid + "`t" + $nm) }
}
'
    PS_BODY="${PS_BODY//__APPLY__/$([[ "$APPLY" == "1" ]] && echo '$true' || echo '$false')}"
    PS_BODY="${PS_BODY//__GITEXCLUDE__/$([[ "$GIT_EXCLUDE" == "1" ]] && echo '$true' || echo '$false')}"
    [[ -n "$STAT_VIA" ]] || die "win32 host requires --stat-via (no local PowerShell)"
    # Ship both halves as FILES. Piping a plan on stdin while also feeding the
    # script body on stdin cannot work (the heredoc wins), and quoting a
    # multi-line PowerShell body through ssh -> cmd.exe -> powershell mangles
    # every quote it touches. Files sidestep both.
    tmp_ps="$(mktemp)"; tmp_plan="$(mktemp)"
    trap 'rm -f "$tmp_ps" "$tmp_plan"' EXIT
    printf '%s\n' "$PS_BODY" > "$tmp_ps"
    printf '%s\n' "$PLAN" > "$tmp_plan"
    remote_ps="C:/Users/HeavyGee/.hapi-store-audit.ps1"
    remote_plan="C:/Users/HeavyGee/.hapi-store-audit.tsv"
    scp -o BatchMode=yes -o ConnectTimeout=60 "$tmp_ps" "$STAT_VIA:$remote_ps" >/dev/null \
        || die "could not copy audit script to $STAT_VIA"
    scp -o BatchMode=yes -o ConnectTimeout=60 "$tmp_plan" "$STAT_VIA:$remote_plan" >/dev/null \
        || die "could not copy plan to $STAT_VIA"
    VERDICTS="$(ssh -o BatchMode=yes -o ConnectTimeout=60 "$STAT_VIA" \
        "powershell -NoProfile -ExecutionPolicy Bypass -Command \"\$env:HAPI_AUDIT_PLAN='${remote_plan//\//\\}'; & '${remote_ps//\//\\}'\"")"
    rc=$?
else
    SH_BODY='
apply='"$APPLY"'
gitexclude='"$GIT_EXCLUDE"'
central="$HOME/.cursor/acp-sessions"
while IFS="'"$(printf '\t')"'" read -r sid cs p nm plat; do
    [ -n "$sid" ] || continue
    if [ "$cs" = "-" ] || [ "$p" = "-" ]; then printf "NO_TOKEN\t%s\t%s\n" "$sid" "$nm"; continue; fi
    if [ ! -d "$p" ]; then printf "CWD_GONE\t%s\t%s\n" "$sid" "$nm"; continue; fi
    link="$p/.cursor/acp-sessions/$cs"
    if [ -e "$link/store.db" ]; then printf "OK_PROJECT\t%s\t%s\n" "$sid" "$nm"; continue; fi
    if [ ! -e "$central/$cs/store.db" ]; then printf "NO_STORE\t%s\t%s\n" "$sid" "$nm"; continue; fi
    if git -C "$p" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
       && ! git -C "$p" check-ignore -q .cursor/acp-sessions 2>/dev/null; then
        if [ "$gitexclude" != "1" ] || [ "$apply" != "1" ]; then
            printf "REFUSED_VCS\t%s\t%s\n" "$sid" "$nm"; continue
        fi
        gd="$(git -C "$p" rev-parse --git-dir 2>/dev/null)"
        case "$gd" in /*) : ;; *) gd="$p/$gd" ;; esac
        mkdir -p "$gd/info" 2>/dev/null
        grep -qx '\.cursor/acp-sessions/' "$gd/info/exclude" 2>/dev/null || printf '.cursor/acp-sessions/\n' >> "$gd/info/exclude"
        if ! git -C "$p" check-ignore -q .cursor/acp-sessions 2>/dev/null; then
            printf "REFUSED_VCS\t%s\t%s\n" "$sid" "$nm"; continue
        fi
        printf "EXCLUDED\t%s\t%s\n" "$sid" "$nm"
    fi
    if [ "$apply" != "1" ]; then printf "STRANDED\t%s\t%s\n" "$sid" "$nm"; continue; fi
    mkdir -p "$p/.cursor/acp-sessions" 2>/dev/null
    ln -s "$central/$cs" "$link" 2>/dev/null
    if [ -e "$link/store.db" ]; then printf "LINKED\t%s\t%s\n" "$sid" "$nm"
    else printf "LINK_FAILED\t%s\t%s\n" "$sid" "$nm"; fi
done
'
    if [[ -n "$STAT_VIA" ]]; then
        VERDICTS="$(printf '%s\n' "$PLAN" | ssh -o BatchMode=yes -o ConnectTimeout=60 "$STAT_VIA" "bash -c $(printf '%q' "$SH_BODY")")"
        rc=$?
    else
        VERDICTS="$(printf '%s\n' "$PLAN" | bash -c "$SH_BODY")"
        rc=$?
    fi
fi

printf '%s\n' "$VERDICTS"

# SELF-TEST: this probe must not be able to report a clean sweep it never took.
# Every session in the plan has to come back with exactly one verdict. Without
# this, a remote leg that dies half way prints a short list of OK_PROJECT rows
# and reads as a pass — the false-clean-at-exit-0 shape that produced four
# separate wrong answers on this estate on 2026-12-21 (a `find` on a symlinked
# start path, a regex missing re.MULTILINE, a watchdog whose every fire exited
# 2 into /dev/null, and sizing a store.db while its content sat in the -wal).
# Count DISTINCT SESSION IDS, not rows. With --use-git-exclude a single session
# legitimately emits two rows (EXCLUDED then LINKED), so a row count reports
# "11 of 9" and cries INCOMPLETE on a perfectly complete run. A check that fires
# falsely is as useless as one that stays silent wrongly — it just teaches the
# reader to ignore it. The invariant is coverage: every planned session came
# back with at least one verdict.
emitted="$(printf '%s\n' "$VERDICTS" | awk -F'\t' 'NF>=2 && $2!="" {print $2}' | sort -u | grep -c . || true)"
if [[ "$rc" -ne 0 ]]; then
    err "remote leg exited $rc — verdicts below are INCOMPLETE, do not read as a pass"
    exit 2
fi
if [[ "$emitted" -ne "$n" ]]; then
    err "examined $emitted of $n sessions — INCOMPLETE. A missing row is not an OK row."
    err "re-run before trusting any count; do NOT treat this as 'no problems found'."
    exit 2
fi
echo "self-test: $emitted/$n sessions examined"

[[ "$APPLY" == "1" ]] || echo '(audit only — pass --apply to link stranded stores)'
