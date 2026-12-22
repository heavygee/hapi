#!/usr/bin/env bash
# Worktree-REMOVE guard — refuses `git worktree remove` when the target
# contains a real Cursor conversation store with no surviving copy at the
# user-level Cursor config root.
#
# WHY THIS EXISTS (heavygee/hapi#412, 2026-12-21 — ALREADY COST REAL DATA)
#   The soup exports the PROJECT `.cursor` dir as Cursor's whole config root
#   (CURSOR_CONFIG_DIR), so a session launched in a worktree writes its
#   conversation store to <worktree>/.cursor/acp-sessions/<id>/store.db
#   instead of ~/.cursor/acp-sessions/<id>/store.db. `git worktree remove`
#   then destroys it. No warning, no recovery. On proxmox, worktrees removed
#   2026-12-20 01:48-01:59 cost three Cursor threads: 1011 messages, 405
#   messages, 5 hub messages — hub transcripts survived (text is readable),
#   the resumable thread did not.
#
#   `~/.local/bin/git` already polices `worktree add` (see
#   git-shim-worktree-guard.sh) — it is add-only. Removal had NO chokepoint
#   at all, which is exactly why the loss above was silent. This is that
#   chokepoint.
#
# THREE TRAPS THIS SCRIPT SELF-TESTS AGAINST (quoted from the finder — each
# one already produced a wrong answer the same night this was discovered)
#
#   1. THE PER-SESSION DIRECTORY IS THE SYMLINK, NOT THE FILE. `.cursor` and
#      `acp-sessions` are real dirs even on a host where every store is
#      safely project-visible; only the per-session `<id>/` entry underneath
#      is the symlink (pointing out to the user root). Testing `-L store.db`
#      or testing whether `acp-sessions` itself is linked reports "nothing
#      linked" on every host, which reads as maximally dangerous when it is
#      actually safe. The correct predicate is a three-way intersection:
#      REAL directory (not symlinked) AT the per-session level, INSIDE the
#      doomed worktree path, with NO store.db at the user root. Checked here
#      via `-L` on the per-session entry ITSELF, never on `store.db`.
#   2. A LINK DOES NOT PROTECT ANYTHING. If the real bytes live inside the
#      worktree, a user-root symlink pointing INTO the worktree is a
#      dangling pointer the moment the worktree is removed — it looks
#      "linked" right up until it is gone. This guard's remediation message
#      says "copy the bytes to the user root" (`cp -a`), never "link it."
#      The safety test is "does `<user-root>/<id>/store.db` exist as REAL
#      recoverable content", not "is there a link anywhere."
#   3. `find <symlinked-root>` RETURNS ZERO ROWS AT EXIT 0 without a
#      trailing slash or `-L`, and a path reached via a symlinked alias
#      (e.g. `~/coding` -> `/work/coding`) scans nothing and reads as a
#      clean pass — the exact false-clean shape as the #402 excision census
#      that lacked `re.MULTILINE`. This script resolves the target to its
#      real path with `realpath` BEFORE scanning (never scans through an
#      unresolved alias), and uses `find -mindepth 1 -maxdepth 1` on an
#      already-confirmed-real directory rather than a bare glob or a blind
#      recursive find that could silently cross or miss a symlink boundary.
#      Self-tested below via a fixture reached ONLY through a symlinked alias.
#   4. A SYMLINK AT THE USER ROOT IS ONLY PROTECTION IF IT RESOLVES OUTSIDE
#      THE TARGET (5225a255, 2026-12-22). The original predicate ("does a
#      user-root entry exist with enough bytes") was correct until a LIVE
#      rescue needed a different shape: a running Cursor process holds
#      store.db open, so a COPY freezes while the real writer keeps going
#      (confirmed by #3027's own revert of three such copies). The only safe
#      live rescue is a SYMLINK at the user root pointing BACK INTO the
#      worktree — same inode, writer keeps working. That makes the earlier
#      predicate wrong in the other direction: a size/existence check sees
#      "entry exists, same bytes" and calls it rescued, when removing the
#      target destroys the only copy and leaves that symlink dangling. Fixed
#      by resolving the user-root entry and refusing to count it as
#      protection when its real path falls under the target being removed —
#      a second NAME for the same doomed bytes is not a copy.
#
# Usage (invoked by the git wrapper, flags already stripped by caller):
#   git-shim-worktree-remove-guard.sh worktree remove [-f] <path-or-name>
#   git-shim-worktree-remove-guard.sh --self-test
#
# Exit: 0 safe to proceed (git should still run the real removal) ·
#       1 BLOCKED — an unrescued store would be destroyed ·
#       2 self-test failed, refuses to run at all
#
# Bypass (operator only, use after manually confirming via the audit tool):
#   HAPI_SKIP_CURSOR_STORE_GUARD=1
set -uo pipefail

USER_CURSOR_ROOT="${HAPI_CURSOR_USER_ROOT:-$HOME/.cursor/acp-sessions}"

# store_total_bytes DIR -> sum of store.db + store.db-wal + store.db-shm sizes
# in DIR (0 for any that don't exist). A Cursor store.db is ONE SQLite page
# (4096 bytes) even for a multi-megabyte conversation — THE CONTENT LIVES IN
# THE WAL (heavygee/hapi#412, cbd1073e 2026-12-21: the triage seat sized
# store.db alone and classified four live conversations, one holding 1.3 MB,
# as "empty 4 KB stubs"). Sizing store.db alone here would make this guard
# recommend treating a live store as already-safe the moment a careless `cp`
# (not `cp -a` on the whole directory) copied only the page file. Never size
# just store.db; always sum the whole on-disk set.
store_total_bytes() {
    local dir="$1" total=0 f sz
    for f in "$dir/store.db" "$dir/store.db-wal" "$dir/store.db-shm"; do
        [[ -f "$f" ]] || continue
        sz="$(stat -c%s "$f" 2>/dev/null || stat -f%z "$f" 2>/dev/null || echo 0)"
        total=$((total + sz))
    done
    echo "$total"
}

# is_real_store_dir ENTRY -> 0 if ENTRY is a REAL (non-symlink) directory
# containing store.db. Deliberately tests -L on ENTRY itself, not on
# ENTRY/store.db — see trap 1 above.
is_real_store_dir() {
    local d="$1"
    [[ -e "$d" || -L "$d" ]] || return 1
    [[ -L "$d" ]] && return 1
    [[ -d "$d" ]] || return 1
    [[ -f "$d/store.db" ]] || return 1
    return 0
}

# find_unrescued_stores TARGET_REAL_PATH USER_ROOT_REAL_PATH
# Prints one "<entry-path>\t<id>" line per session whose store is real,
# inside TARGET, and is NOT already safely rescued at USER_ROOT. Caller must
# have already resolved both paths with realpath (trap 3).
#
# "Safely rescued" means the user-root copy's total bytes (store.db + -wal +
# -shm) is >= the source's — not merely "store.db exists at the user root".
# A copy that grabbed only store.db (missing a live WAL) looks identical to
# "already rescued" under an existence-only check while holding zero rows —
# the worst outcome, because it then passes every later check too. A size
# DISAGREEMENT between source and destination is a signal, not noise: it is
# exactly what exposed the triage seat's false-empty misclassification, and
# this guard must treat dst_total < src_total as "not rescued yet", full stop.
find_unrescued_stores() {
    local target="$1" user_root="$2" cursor_dir acp entry id dst dst_real src_total dst_total protected reason
    cursor_dir="$target/.cursor"
    [[ -e "$cursor_dir" ]] || return 0
    [[ -L "$cursor_dir" ]] && return 0          # whole .cursor is a symlink -> safe elsewhere
    acp="$cursor_dir/acp-sessions"
    [[ -d "$acp" ]] || return 0
    [[ -L "$acp" ]] && return 0                 # acp-sessions itself is a symlink -> safe elsewhere
    while IFS= read -r -d '' entry; do
        is_real_store_dir "$entry" || continue
        id="$(basename "$entry")"
        dst="$user_root/$id"
        protected=0
        reason="no_copy"
        if [[ -e "$dst" || -L "$dst" ]]; then
            # A symlink AT the user root is only protection if it resolves
            # OUTSIDE the doomed target. heavygee/hapi#412 (5225a255,
            # 2026-12-22): a live-session rescue made the user-root entry a
            # SYMLINK *back into the worktree* (same inode, required because
            # a running Cursor process must keep writing the one file it has
            # open — a copy would freeze while the real writer moved on, per
            # the #3027 revert). A size/existence check alone sees "an entry
            # exists at the user root, same bytes" and calls it safe, when
            # removing the target destroys the ONLY copy and leaves that
            # symlink dangling. Resolve first; a second NAME for the same
            # doomed bytes is not a copy.
            dst_real="$(realpath -m "$dst" 2>/dev/null)"
            case "$dst_real" in
                "$target"|"$target"/*) reason="self_link" ;;   # points back into what we're about to delete
                *)
                    src_total="$(store_total_bytes "$entry")"
                    dst_total="$(store_total_bytes "$dst")"
                    if [[ "$dst_total" -ge "$src_total" ]]; then
                        protected=1
                    else
                        reason="hollow_copy"
                    fi
                    ;;
            esac
        fi
        [[ "$protected" -eq 1 ]] && continue
        printf '%s\t%s\t%s\n' "$entry" "$id" "$reason"
    done < <(find "$acp" -mindepth 1 -maxdepth 1 -print0 2>/dev/null)
}

run_self_test() {
    local tmp real_target alias_target
    tmp="$(mktemp -d)" || return 2
    trap 'rm -rf "$tmp"' RETURN

    real_target="$tmp/real_root/worktrees/doomed"
    mkdir -p "$real_target/.cursor/acp-sessions"
    mkdir -p "$tmp/fake_user_root"

    # Case A: real store dir, NO user-root copy -> MUST be flagged.
    mkdir -p "$real_target/.cursor/acp-sessions/sess-a"
    echo fake-sqlite-bytes > "$real_target/.cursor/acp-sessions/sess-a/store.db"

    # Case B: real store dir, user-root copy ALREADY exists -> must NOT flag.
    mkdir -p "$real_target/.cursor/acp-sessions/sess-b"
    echo fake-sqlite-bytes > "$real_target/.cursor/acp-sessions/sess-b/store.db"
    mkdir -p "$tmp/fake_user_root/sess-b"
    echo fake-sqlite-bytes > "$tmp/fake_user_root/sess-b/store.db"

    # Case C: per-session dir is a SYMLINK pointing out -> must NOT flag,
    # even though there is no store.db for it under fake_user_root (the
    # trap this guards: a bare "-L store.db" or dir-type test on
    # acp-sessions itself would see nothing special and treat this as
    # Case A by accident if the per-session level isn't tested directly).
    mkdir -p "$tmp/elsewhere/sess-c"
    echo fake-sqlite-bytes > "$tmp/elsewhere/sess-c/store.db"
    ln -s "$tmp/elsewhere/sess-c" "$real_target/.cursor/acp-sessions/sess-c"

    # Case F (cbd1073e 2026-12-21, #412): source has a store.db PLUS a WAL
    # holding the real content; user-root copy has only store.db (the exact
    # mistake a naive `cp store.db` makes). Existence-only would call this
    # "already rescued" and wave the removal through, destroying the WAL --
    # the only place the conversation actually lives. MUST still be flagged.
    mkdir -p "$real_target/.cursor/acp-sessions/sess-f"
    printf 'onepage' > "$real_target/.cursor/acp-sessions/sess-f/store.db"
    head -c 4096 /dev/zero > "$real_target/.cursor/acp-sessions/sess-f/store.db-wal"
    mkdir -p "$tmp/fake_user_root/sess-f"
    printf 'onepage' > "$tmp/fake_user_root/sess-f/store.db"   # WAL deliberately NOT copied

    # Case G (5225a255, 2026-12-22, heavygee/hapi#412): the user-root entry
    # is a SYMLINK POINTING BACK INTO the doomed target -- the live-rescue
    # shape peer #3027 had to use because a copy would freeze mid-write for
    # a session whose ACP process is still running (SQLite follows the
    # renamed/original inode, not the promoted copy). A naive size/existence
    # check sees "entry exists at user root, same bytes (same inode)" and
    # calls it safe; removing the target destroys the ONLY copy and leaves
    # that symlink dangling. MUST still be flagged -- resolving the
    # user-root entry and finding it lands back inside the target is NOT
    # protection, it is a second name for the same doomed bytes.
    mkdir -p "$real_target/.cursor/acp-sessions/sess-g"
    printf 'onepage' > "$real_target/.cursor/acp-sessions/sess-g/store.db"
    head -c 4096 /dev/zero > "$real_target/.cursor/acp-sessions/sess-g/store.db-wal"
    mkdir -p "$tmp/fake_user_root"
    ln -s "$real_target/.cursor/acp-sessions/sess-g" "$tmp/fake_user_root/sess-g"

    found="$(find_unrescued_stores "$real_target" "$tmp/fake_user_root")"
    ids_found="$(printf '%s\n' "$found" | cut -f2 | sort | tr '\n' ',' )"

    if [[ "$ids_found" != "sess-a,sess-f,sess-g," ]]; then
        echo "git-shim-worktree-remove-guard: SELF-TEST FAILED (cases A/B/C/F/G) — expected "\
             "exactly 'sess-a,sess-f,sess-g,' flagged (F = hollow store.db-only copy missing its "\
             "WAL, G = user-root symlink pointing BACK into the target), got '$ids_found'. A "\
             "clean-looking narrow result here would be meaningless; refusing "\
             "to run." >&2
        return 2
    fi

    # Case D (trap 3): reach the SAME real_target only through a symlinked
    # alias, the ~/coding -> /work/coding shape. A find rooted at the alias
    # without resolving first must not silently scan nothing.
    alias_target="$tmp/alias_root"
    ln -s "$tmp/real_root" "$alias_target"
    resolved="$(realpath -m "$alias_target/worktrees/doomed" 2>/dev/null)"
    if [[ "$resolved" != "$real_target" ]]; then
        echo "git-shim-worktree-remove-guard: SELF-TEST FAILED (case D setup) — realpath did not "\
             "resolve the symlinked alias as expected ($resolved != $real_target)." >&2
        return 2
    fi
    found_via_alias="$(find_unrescued_stores "$resolved" "$tmp/fake_user_root")"
    ids_via_alias="$(printf '%s\n' "$found_via_alias" | cut -f2 | sort | tr '\n' ',')"
    if [[ "$ids_via_alias" != "sess-a,sess-f,sess-g," ]]; then
        echo "git-shim-worktree-remove-guard: SELF-TEST FAILED (case D, trap 3) — scanning through "\
             "a symlinked alias path returned '$ids_via_alias' instead of 'sess-a,sess-f,sess-g,'. "\
             "This is the exact false-clean shape (find on an unresolved symlinked root silently "\
             "scans nothing)." >&2
        return 2
    fi

    # Case E (trap 1, whole-.cursor symlink): .cursor itself symlinked out ->
    # nothing underneath should ever be scanned, regardless of what it holds.
    whole_link_target="$tmp/wholelink_worktree"
    mkdir -p "$tmp/wholelink_elsewhere/.cursor/acp-sessions/sess-e"
    echo fake-sqlite-bytes > "$tmp/wholelink_elsewhere/.cursor/acp-sessions/sess-e/store.db"
    mkdir -p "$whole_link_target"
    ln -s "$tmp/wholelink_elsewhere/.cursor" "$whole_link_target/.cursor"
    found_e="$(find_unrescued_stores "$whole_link_target" "$tmp/fake_user_root")"
    if [[ -n "$found_e" ]]; then
        echo "git-shim-worktree-remove-guard: SELF-TEST FAILED (case E) — scanned INTO a worktree "\
             "whose whole .cursor dir is a symlink to elsewhere; found='$found_e'" >&2
        return 2
    fi

    echo "self-test: real-store-no-copy flagged, full-copy-exists not flagged, hollow " \
         "store.db-only copy (missing WAL) still flagged, user-root symlink pointing BACK " \
         "into the target still flagged, symlinked per-session dir not flagged, " \
         "symlinked-alias path still scanned correctly, whole-.cursor-symlink not scanned " \
         "— probe proven" >&2
    return 0
}

if [[ "${1:-}" == "--self-test" ]]; then
    run_self_test
    exit $?
fi

# Always prove the probe before trusting any real-repo result.
run_self_test || exit 2

[[ "${HAPI_SKIP_CURSOR_STORE_GUARD:-}" == "1" ]] && exit 0
[[ "${1:-}" == "worktree" && "${2:-}" == "remove" ]] || exit 0
shift 2

path_arg=""
while [[ "$#" -gt 0 ]]; do
    case "$1" in
        -f|--force) shift ;;
        --*=*|-*) shift ;;
        *) path_arg="$1"; break ;;
    esac
done
[[ -n "$path_arg" ]] || exit 0

REAL_GIT="${REAL_GIT_BIN:-/usr/bin/git}"
abs=""
if [[ -d "$path_arg" ]]; then
    abs="$(realpath -m "$path_arg" 2>/dev/null)"
elif [[ -x "$REAL_GIT" ]]; then
    # Caller passed a worktree NAME, not a path (git itself accepts this) --
    # resolve it the same way git would, against the registered worktree list.
    abs="$("$REAL_GIT" worktree list --porcelain 2>/dev/null \
        | awk -v n="$path_arg" '/^worktree /{p=$2} p && p ~ ("/"n"$"){print p; exit}')"
    [[ -n "$abs" ]] && abs="$(realpath -m "$abs" 2>/dev/null)"
fi
[[ -n "$abs" && -d "$abs" ]] || exit 0   # can't resolve a target -> nothing to protect, let git decide

USER_ROOT_REAL="$(realpath -m "$USER_CURSOR_ROOT" 2>/dev/null)"

FOUND="$(find_unrescued_stores "$abs" "$USER_ROOT_REAL")"
[[ -n "$FOUND" ]] || exit 0

echo "" >&2
echo "git: BLOCKED -- git worktree remove would destroy an unrescued Cursor conversation store" >&2
echo "" >&2
echo "  Target:     $abs" >&2
echo "  User root:  $USER_ROOT_REAL" >&2
echo "" >&2
echo "  heavygee/hapi#412: the soup exports the PROJECT .cursor dir as Cursor's whole config" >&2
echo "  root, so these sessions wrote their conversation store INSIDE this worktree instead of" >&2
echo "  the user root. Removing it destroys the resumable thread permanently (already happened" >&2
echo "  once: proxmox, 2026-12-20, three sessions, 1011+405+5 messages gone for good)." >&2
echo "" >&2

SELF_LINK_FOUND=0
printf '%s\n' "$FOUND" | while IFS=$'\t' read -r entry id reason; do
    [[ "$reason" == "self_link" ]] || continue
    echo "  LIVE SESSION, DO NOT COPY: $id" >&2
    echo "  The user root already has an entry for this session, but it is a SYMLINK pointing" >&2
    echo "  BACK into this worktree (same inode) -- the only safe rescue for a session whose ACP" >&2
    echo "  process is still writing it. A copy would freeze: the process keeps the original" >&2
    echo "  inode, so writes after the copy land on the renamed/removed original while your" >&2
    echo "  promoted copy sits stale (confirmed by heavygee/hapi#412's #3027 revert of exactly" >&2
    echo "  this mistake)." >&2
    echo "" >&2
    echo "  \"The process exited\" means PROCESS ABSENCE -- checked with ps/pgrep for the ACP" >&2
    echo "  pid, not a quiet WAL and not thinking:false. An empty lsof/fuser on this estate is" >&2
    echo "  UNMEASURABLE, not negative: lsof -p <cursor-agent> returns ~5 lines where a live" >&2
    echo "  node process has hundreds, and /proc/<pid>/fd is Permission denied. That misread cost" >&2
    echo "  three live stores a forced revert tonight (5225a255 / #3027, heavygee/hapi#412)." >&2
    echo "" >&2
    echo "  Once the pid is confirmed gone:" >&2
    echo "    mkdir -p \"$USER_ROOT_REAL/$id.real\" && cp -a \"$entry/.\" \"$USER_ROOT_REAL/$id.real/\" &&" >&2
    echo "    rm \"$USER_ROOT_REAL/$id\" && mv \"$USER_ROOT_REAL/$id.real\" \"$USER_ROOT_REAL/$id\"" >&2
    echo "  Then verify by ROW COUNT through sqlite3 (mode=ro, never immutable=1) on BOTH the" >&2
    echo "  worktree's original and the new user-root copy -- not size, not mere existence." >&2
    echo "" >&2
done

if printf '%s\n' "$FOUND" | cut -f3 | grep -qv '^self_link$'; then
    echo "  COPY the bytes to the user root first -- do NOT link, a link into a path about to be" >&2
    echo "  deleted is a dangling pointer the instant this removal completes. COPY THE WHOLE" >&2
    echo "  DIRECTORY, not just store.db -- store.db is ONE SQLITE PAGE (4096 bytes) even for a" >&2
    echo "  multi-megabyte conversation; the actual content lives in store.db-wal. A copy of" >&2
    echo "  store.db alone produces a readable, healthy-LOOKING, EMPTY database that then passes" >&2
    echo "  every later check. The command below copies the directory ('cp -a SRC/. DEST/'), not" >&2
    echo "  the file, on purpose:" >&2
    echo "" >&2
    printf '%s\n' "$FOUND" | while IFS=$'\t' read -r entry id reason; do
        [[ "$reason" == "self_link" ]] && continue
        echo "    mkdir -p \"$USER_ROOT_REAL/$id\" && cp -a \"$entry/.\" \"$USER_ROOT_REAL/$id/\"" >&2
    done
    echo "" >&2
fi
echo "  Then verify with the TOTAL size (store.db + store.db-wal + store.db-shm), not store.db" >&2
echo "  alone, and confirm it reads (sqlite3 \"\$USER_ROOT_REAL/<id>/store.db\" '.tables') before" >&2
echo "  re-running the removal. Audit tool: scripts/tooling/hapi-cursor-store-visibility-audit.sh" >&2
echo "  Bypass (operator only, after manual confirmation): HAPI_SKIP_CURSOR_STORE_GUARD=1" >&2
echo "" >&2
exit 1
