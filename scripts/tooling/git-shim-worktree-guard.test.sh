#!/usr/bin/env bash
# End-to-end test for BOTH worktree guards — THROUGH a real, freshly generated
# `git` wrapper, never by invoking a guard script directly.
#
# WHY THIS EXISTS (heavygee/hapi#412, 2026-12-21/22)
#   Both guards passed every test they ran on themselves (self-test, direct
#   invocation) for however long ~/.local/bin/git carried this bug:
#
#       *) _sub="$_a"; _j=$((_i + 1)); _sub2="${_j:-}"; break ;;
#
#   `_sub2="${_j:-}"` assigns the INDEX NUMBER, not the argument at that
#   index (needs `${!_j:-}`, indirect expansion). Every dispatch test —
#   `[[ "$_sub2" == "add" ]]`, `[[ "$_sub2" == "remove" ]]` — compared a
#   literal "2" against a subcommand name and was always false. The SAME
#   bug, same cause, existed a second time for `-C <dir>` (`_chdir`).
#   Both guards were therefore NEVER INVOKED by `git worktree add|remove`,
#   while their own self-tests (which call the guard script directly, never
#   through `git`) kept reporting green.
#
#   "A guard that is never invoked is indistinguishable from a guard that
#   always passes" (cbd1073e, 2026-12-22) — the worst-consequence instance
#   of the false-clean-at-exit-0 shape this whole session kept finding
#   elsewhere (the #402 excision census, `find` on a symlinked worktree
#   root, a store.db-only "rescue"). A second, independent bug in
#   git-shim-worktree-guard.sh (comparing a realpath'd target against the
#   UNRESOLVED literal `$HOME/coding/` on a host where `~/coding` is itself
#   a symlink to `/work/coding`) was hiding behind the dispatch bug and only
#   surfaced once dispatch was fixed and this guard became reachable at all.
#
#   This test runs the ACTUAL git command through an ACTUAL wrapper built by
#   install-git-wrapper.sh (to a throwaway destination — never the
#   operator's real ~/.local/bin/git) and asserts the wrapper's own exit
#   code AND the real filesystem state. It must never shrink back down to
#   calling a guard script's internal self-test as a substitute for this.
#
# Usage: scripts/tooling/git-shim-worktree-guard.test.sh
# Exit: 0 all checks passed · 1 one or more failed · 2 setup/infra error
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INSTALLER="$REPO_ROOT/scripts/tooling/install-git-wrapper.sh"
[[ -x "$INSTALLER" || -f "$INSTALLER" ]] || { echo "missing $INSTALLER" >&2; exit 2; }

FAIL=0
t() { echo "--- $*"; }
ok() { echo "OK: $*"; }
bad() { echo "FAIL: $*" >&2; FAIL=1; }

WORK="$(mktemp -d)" || exit 2
trap 'rm -rf "$WORK" "$BAD_TARGET" "$GOOD_TARGET" 2>/dev/null' EXIT

WRAPPER="$WORK/git-wrapper"
if ! HAPI_GIT_WRAPPER_DEST="$WRAPPER" bash "$INSTALLER" >"$WORK/install.out" 2>&1; then
    echo "install-git-wrapper.sh failed:" >&2
    cat "$WORK/install.out" >&2
    exit 2
fi
[[ -x "$WRAPPER" ]] || { echo "installer did not produce an executable wrapper" >&2; exit 2; }

# ---- ADD guard, through the wrapper ----------------------------------------
# Deliberately uses THIS repo as the hapi root, not a disposable fake one: the
# guard's non-canonical check is anchored to the REAL, resolved $HOME/coding
# (see git-shim-worktree-guard.sh), not to whatever HAPI_PRIMARY the caller
# passes — a fake root built under /tmp or $HOME (outside $HOME/coding) can
# never reach that comparison at all, which looks exactly like "the guard
# didn't block it" without being a guard bug. Caught running this twice.
t "git worktree add at a non-canonical path must BLOCK through the real wrapper"
BAD_TARGET="$REPO_ROOT/.git-guard-e2e-test-noncanonical-$$"
if "$WRAPPER" -C "$REPO_ROOT" worktree add --detach "$BAD_TARGET" HEAD >"$WORK/add-bad.out" 2>&1; then
    bad "add-guard: wrapper exited 0 for a non-canonical worktree add"
    cat "$WORK/add-bad.out"
elif [[ -d "$BAD_TARGET" ]]; then
    bad "add-guard: wrapper refused (nonzero exit) but the directory exists anyway"
else
    ok "add-guard: non-canonical add refused through the real wrapper, nothing created"
fi

t "git worktree add at the canonical path must still SUCCEED through the real wrapper"
GOOD_TARGET="$REPO_ROOT/worktrees/git-guard-e2e-test-ok-$$"
if "$WRAPPER" -C "$REPO_ROOT" worktree add --detach "$GOOD_TARGET" HEAD >"$WORK/add-ok.out" 2>&1; then
    if [[ -d "$GOOD_TARGET" ]]; then
        ok "add-guard: canonical worktree add succeeds through the wrapper"
    else
        bad "add-guard: canonical add reported success but the directory is missing"
    fi
else
    bad "add-guard: canonical (allowed) worktree add was wrongly refused"
    cat "$WORK/add-ok.out"
fi
"$WRAPPER" -C "$REPO_ROOT" worktree remove --force "$GOOD_TARGET" >/dev/null 2>&1 || true
rm -rf "$GOOD_TARGET" "$BAD_TARGET" 2>/dev/null

# ---- REMOVE guard, through the wrapper -------------------------------------
t "git worktree remove of an unrescued Cursor store must BLOCK through the real wrapper"
PROJ="$WORK/proj"
git init -q -b main "$PROJ"
git -C "$PROJ" -c user.name=t -c user.email=t@t commit --allow-empty -q -m init
printf '.cursor/\n' > "$PROJ/.gitignore"
git -C "$PROJ" -c user.name=t -c user.email=t@t add .gitignore
git -C "$PROJ" -c user.name=t -c user.email=t@t commit -q -m ignore

WT="$WORK/proj-wt"
git -C "$PROJ" worktree add -q "$WT" -b wt-branch >/dev/null 2>&1
mkdir -p "$WT/.cursor/acp-sessions/sess-e2e"
printf 'onepage' > "$WT/.cursor/acp-sessions/sess-e2e/store.db"
head -c 4096 /dev/zero > "$WT/.cursor/acp-sessions/sess-e2e/store.db-wal"

USER_ROOT="$WORK/fake-user-cursor-root"
if HAPI_CURSOR_USER_ROOT="$USER_ROOT" "$WRAPPER" -C "$PROJ" worktree remove "$WT" >"$WORK/rm-bad.out" 2>&1; then
    bad "remove-guard: wrapper exited 0 while removing an unrescued Cursor store"
    cat "$WORK/rm-bad.out"
elif [[ -f "$WT/.cursor/acp-sessions/sess-e2e/store.db-wal" ]]; then
    ok "remove-guard: refused through the real wrapper, store + WAL still on disk"
else
    bad "remove-guard: refused (nonzero exit) but the store is gone anyway — worse than a false pass"
fi

t "after a correct whole-directory rescue copy, the same removal must PASS"
mkdir -p "$USER_ROOT/sess-e2e"
cp -a "$WT/.cursor/acp-sessions/sess-e2e/." "$USER_ROOT/sess-e2e/"
if HAPI_CURSOR_USER_ROOT="$USER_ROOT" "$WRAPPER" -C "$PROJ" worktree remove "$WT" >"$WORK/rm-ok.out" 2>&1; then
    if [[ -d "$WT" ]]; then
        bad "remove-guard: wrapper reported success but the worktree directory still exists"
    else
        ok "remove-guard: rescued-store removal succeeds through the real wrapper"
    fi
else
    bad "remove-guard: still refused after a correct full-directory rescue copy"
    cat "$WORK/rm-ok.out"
fi

t "a STORE.DB-ONLY (hollow, missing WAL) rescue copy must still BLOCK"
WT3="$WORK/proj-wt3"
git -C "$PROJ" worktree add -q "$WT3" -b wt-branch-3 >/dev/null 2>&1
mkdir -p "$WT3/.cursor/acp-sessions/sess-hollow"
printf 'onepage' > "$WT3/.cursor/acp-sessions/sess-hollow/store.db"
head -c 4096 /dev/zero > "$WT3/.cursor/acp-sessions/sess-hollow/store.db-wal"
mkdir -p "$USER_ROOT/sess-hollow"
printf 'onepage' > "$USER_ROOT/sess-hollow/store.db"   # WAL deliberately NOT copied
if HAPI_CURSOR_USER_ROOT="$USER_ROOT" "$WRAPPER" -C "$PROJ" worktree remove "$WT3" >"$WORK/rm-hollow.out" 2>&1; then
    bad "remove-guard: wrapper exited 0 removing a store whose user-root copy is missing its WAL"
    cat "$WORK/rm-hollow.out"
else
    ok "remove-guard: hollow store.db-only copy correctly treated as NOT rescued"
fi

t "a user-root SYMLINK POINTING BACK INTO the target must still BLOCK (#3027 live-rescue shape)"
WT4="$WORK/proj-wt4"
git -C "$PROJ" worktree add -q "$WT4" -b wt-branch-4 >/dev/null 2>&1
mkdir -p "$WT4/.cursor/acp-sessions/sess-live-rescue"
printf 'onepage' > "$WT4/.cursor/acp-sessions/sess-live-rescue/store.db"
head -c 4096 /dev/zero > "$WT4/.cursor/acp-sessions/sess-live-rescue/store.db-wal"
# The only safe rescue for a LIVE writer is a symlink back into the worktree
# (a copy would freeze while the real writer keeps going) — which means the
# user-root "entry exists with enough bytes" check alone would wrongly call
# this rescued. It must resolve the entry and see it lands back inside WT4.
ln -s "$WT4/.cursor/acp-sessions/sess-live-rescue" "$USER_ROOT/sess-live-rescue"
if HAPI_CURSOR_USER_ROOT="$USER_ROOT" "$WRAPPER" -C "$PROJ" worktree remove "$WT4" >"$WORK/rm-selflink.out" 2>&1; then
    bad "remove-guard: wrapper exited 0 removing a store whose only 'rescue' was a symlink back into itself"
    cat "$WORK/rm-selflink.out"
else
    ok "remove-guard: user-root symlink pointing back into the target correctly treated as NOT rescued"
fi

t "the self-link block message must NOT print a blind 'cp -a' recipe onto the live symlink (#3027 copy-recipe trap)"
if grep -q "DO NOT COPY" "$WORK/rm-selflink.out" 2>/dev/null; then
    if grep -qE 'cp -a "[^"]*sess-live-rescue/\." "[^"]*sess-live-rescue/"' "$WORK/rm-selflink.out"; then
        bad "remove-guard: message recommends cp -a directly onto the live self-referential symlink"
        cat "$WORK/rm-selflink.out"
    else
        ok "remove-guard: self-link message warns against copying and avoids the blind recipe"
    fi
else
    bad "remove-guard: self-link case did not produce the expected 'DO NOT COPY' warning"
    cat "$WORK/rm-selflink.out"
fi

t "operator bypass env var must still work"
WT2="$WORK/proj-wt2"
git -C "$PROJ" worktree add -q "$WT2" -b wt-branch-2 >/dev/null 2>&1
mkdir -p "$WT2/.cursor/acp-sessions/sess-bypass"
printf 'onepage' > "$WT2/.cursor/acp-sessions/sess-bypass/store.db"
if HAPI_CURSOR_USER_ROOT="$USER_ROOT" HAPI_SKIP_CURSOR_STORE_GUARD=1 \
        "$WRAPPER" -C "$PROJ" worktree remove "$WT2" >"$WORK/rm-bypass.out" 2>&1; then
    ok "remove-guard: HAPI_SKIP_CURSOR_STORE_GUARD=1 still bypasses as designed"
else
    bad "remove-guard: bypass env var no longer works"
    cat "$WORK/rm-bypass.out"
fi

echo
if [[ "$FAIL" -eq 0 ]]; then
    echo "git-shim-worktree-guard.test.sh: ALL CHECKS PASSED (through the real wrapper)"
    exit 0
else
    echo "git-shim-worktree-guard.test.sh: FAILURES ABOVE" >&2
    exit 1
fi
