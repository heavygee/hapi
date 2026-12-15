#!/usr/bin/env bash
# meta-wave.sh — pure helpers for Meta daily wave-clear unlock (gate A).
#
# Gate A: owned 🔧 sessions only. A member is clean when:
#   1. no active soup layer attributable to that PR in the manifest text
#   2. no live worktree *for that PR* — either:
#        - a Worktree:/branch token declared in PR comment blocks still on disk, or
#        - session metadata.path under worktrees/ that is attributable to the PR
#      Stale session paths pointing at unrelated live checkouts must NOT keep
#      Gate A dirty after the layer is DROPPED (2026-08-11 #1413 ping loop).
#      While the layer is still active, any live session worktree still dirties
#      (fail-closed legacy).
# Orphans (merged PR, no HAPI session) never enter the wave and never block.
#
# Attribution footguns (w-241-2007 / 2026-10-12):
#   1) Soup layer comments often cite the *issue* (#2006) or an ancestor
#      (#1724 / #209), not the merged PR (#2007 / #241). Callers MUST pass
#      relatedRefs (closingIssues + title "(#N)") and branchHints (headRef +
#      driver|feat|fix|chore|soup/… tokens from the PR body) into
#      mw_wave_member_clean so Gate A still sees the live `- branch:` line.
#   2) Incomplete drop: comment says DROPPED #N but the `- branch:` line for
#      that layer is still uncommented. That must stay Gate A dirty — a DROPPED
#      prose marker alone never clears soup.
#
# Sourced by hapi-meta-daily.sh. Unit tests: lib/meta-wave.test.sh
# NO network. Callers inject manifest text + worktree existence checks.
# Optional: HAPI_META_WORKTREES_ROOT — override …/worktrees dir for declared names.

# Quiet grep against a string. NEVER `printf '%s' "$text" | grep -q` under
# `set -o pipefail` (meta-daily): on match, grep -q closes the pipe early →
# printf SIGPIPE → pipeline status 141 → false negative. That made owned
# DROPPED cites look uncited and sticky-🔧'd #2376 as watch-only (2026-11-20).
_mw_str_grep_iq() {
    local pattern="$1" text="$2"
    grep -Eiq -- "$pattern" <<<"$text"
}
_mw_str_grep_eq() {
    local pattern="$1" text="$2"
    grep -Eq -- "$pattern" <<<"$text"
}
_mw_str_grep_fxq() {
    local fixed="$1" text="$2"
    grep -Fxq -- "$fixed" <<<"$text"
}

# Subject branch refs inside a DROPPED/Was comment block (newline-separated).
# Only `Was:` and `- branch:` lines — NOT every feat|driver|soup/ token in prose.
# Parent stack notes ("stacked on driver/1996-… above") must not keep a DROPPED
# child's Gate A dirty while the parent layer is still live (#2376 hourly 🔧
# loop, 2026-11-20).
_mw_block_drop_subject_branches() {
    local block="$1"
    {
        printf '%s' "$block" | grep -Eio 'Was:[[:space:]]*[^[:space:]@]+' \
            | sed -E 's/^[Ww]as:[[:space:]]*//' || true
        printf '%s' "$block" | grep -Eio '\-[[:space:]]*branch:[[:space:]]*[^[:space:]]+' \
            | sed -E 's/.*branch:[[:space:]]*//' || true
    } | sed '/^$/d' | sort -u
}

# Compat alias — callers historically scraped every driver/… token; that over-matched.
_mw_block_named_branches() {
    _mw_block_drop_subject_branches "$@"
}

# Exit 0 if a DROPPED comment for this PR still has a matching live `- branch:` line
# (incomplete drop — prose said DROPPED but soup layer remains).
mw_manifest_incomplete_drop_active() {
    local text="$1" pr="$2"
    [[ -n "$pr" && "$pr" =~ ^[0-9]+$ ]] || return 1
    local block="" line stripped branch
    while IFS= read -r line || [[ -n "$line" ]]; do
        stripped="${line#"${line%%[![:space:]]*}"}"
        if [[ -z "$stripped" ]]; then
            if _mw_block_mentions_pr "$block" "$pr" && _mw_block_dropped_pr "$block" "$pr"; then
                while IFS= read -r branch; do
                    [[ -z "$branch" ]] && continue
                    if mw_manifest_branch_layer_active "$text" "$branch"; then
                        return 0
                    fi
                done < <(_mw_block_drop_subject_branches "$block")
            fi
            block=""
            continue
        fi
        if [[ "$stripped" == \#* ]]; then
            block+="$stripped"$'\n'
            continue
        fi
        # Active layer line ends the comment block — still evaluate incomplete drop
        # against the whole-file branch list (layer may be this line or elsewhere).
        if [[ "$stripped" =~ ^-[[:space:]]*(branch|pr|integrate): ]]; then
            if _mw_block_mentions_pr "$block" "$pr" && _mw_block_dropped_pr "$block" "$pr"; then
                while IFS= read -r branch; do
                    [[ -z "$branch" ]] && continue
                    if mw_manifest_branch_layer_active "$text" "$branch"; then
                        return 0
                    fi
                done < <(_mw_block_drop_subject_branches "$block")
            fi
            block=""
            continue
        fi
        if [[ "$stripped" != \#* ]]; then
            if _mw_block_mentions_pr "$block" "$pr" && _mw_block_dropped_pr "$block" "$pr"; then
                while IFS= read -r branch; do
                    [[ -z "$branch" ]] && continue
                    if mw_manifest_branch_layer_active "$text" "$branch"; then
                        return 0
                    fi
                done < <(_mw_block_drop_subject_branches "$block")
            fi
            block=""
        fi
    done <<<"$text"
    if _mw_block_mentions_pr "$block" "$pr" && _mw_block_dropped_pr "$block" "$pr"; then
        while IFS= read -r branch; do
            [[ -z "$branch" ]] && continue
            if mw_manifest_branch_layer_active "$text" "$branch"; then
                return 0
            fi
        done < <(_mw_block_drop_subject_branches "$block")
    fi
    return 1
}

# mw_manifest_pr_layer_active <manifest_text> <pr_number>
# Exit 0 if an active (uncommented) layer is attributable to PR; 1 if clean.
mw_manifest_pr_layer_active() {
    local text="$1" pr="$2"
    [[ -n "$pr" && "$pr" =~ ^[0-9]+$ ]] || return 1

    # Active `- pr: N` layer
    if _mw_str_grep_iq "^[[:space:]]*-[[:space:]]*pr:[[:space:]]*${pr}[[:space:]]*$" "$text"; then
        return 0
    fi

    # Incomplete drop: DROPPED #N prose but named `- branch:` still uncommented.
    if mw_manifest_incomplete_drop_active "$text" "$pr"; then
        return 0
    fi

    # Walk lines: accumulate a comment "block", then test the next active layer line.
    local block="" line stripped
    while IFS= read -r line || [[ -n "$line" ]]; do
        stripped="${line#"${line%%[![:space:]]*}"}"
        if [[ -z "$stripped" ]]; then
            block=""
            continue
        fi
        if [[ "$stripped" == \#* ]]; then
            block+="$stripped"$'\n'
            continue
        fi
        if [[ "$stripped" =~ ^-[[:space:]]*(branch|pr|integrate): ]]; then
            if _mw_block_mentions_pr "$block" "$pr" && ! _mw_block_dropped_pr "$block" "$pr"; then
                return 0
            fi
            block=""
            continue
        fi
        # Other non-comment content (e.g. base:) resets the block.
        if [[ "$stripped" != \#* ]]; then
            block=""
        fi
    done <<<"$text"
    return 1
}

# Comment block mentions this PR as an owned/subject ref — not an incidental
# compound like "Post-#1195/#896 detect rebase" on someone else's layer.
_mw_block_mentions_pr() {
    local block="$1" pr="$2"
    # PR #N / hapi#N / bare #N not immediately after digit, /, or hyphen
    _mw_str_grep_iq "(PR[[:space:]]*#|hapi#|(^|[^0-9/#-])#)${pr}\\b" "$block"
}

# Comment block already marks this PR as DROPPED (layer should be commented out).
_mw_block_dropped_pr() {
    local block="$1" pr="$2"
    # Accept: DROPPED … #N | #N … DROPPED | MERGED as #N | MERGED as PR #N
    # | MERGED as tiann/hapi#N (owner/repo#N)
    _mw_str_grep_iq \
        "DROPPED.*#${pr}\\b|#${pr}\\b.*DROPPED|MERGED[[:space:]]+(UPSTREAM[[:space:]]+)?as[[:space:]]+(PR[[:space:]]*)?#${pr}\\b|MERGED[[:space:]]+(UPSTREAM[[:space:]]+)?as[[:space:]]+[[:alnum:]._-]+/[[:alnum:]._-]+#${pr}\\b" \
        "$block"
}

# mw_worktree_present <path> — exit 0 if a real checkout exists under …/worktrees/
# Empty / non-worktree paths → absent (exit 1) = clean for gate A.
# A husk (`.cursor/` only) may reappear after `git worktree remove`; those must
# not keep gate A dirty — require a `.git` file/dir (gitlink or repo).
#
# NOT the IDE. HAPI creates the husk itself, and this comment blamed
# "Cursor/IDE" from August until 2026-12-15, which is why the producer went
# unfixed. Resuming a session whose cwd was removed does not fail: the runner
# defaults `approvedNewDirectoryCreation` to true and the hub never sends the
# field, so the cwd is `mkdir -p`'d and the agent launches in an empty non-git
# directory; the Cursor MCP + notify-rule overlays then write `.cursor/mcp.json`
# and `.cursor/rules/*.mdc` into it. Reproduced directly against the driver
# build: installCursorMcpOverlay() on a non-existent path leaves a directory
# containing exactly `.cursor`. That matched 16 of 17 husks in this estate.
# Detection: scripts/tooling/hapi-session-cwd-audit.sh. Filed via upstream
# issue/pr discovery (/sessions/04c8e16c-4cf3-40f2-a76b-944bfc7e7da8).
mw_worktree_present() {
    local path="$1"
    [[ -n "$path" ]] || return 1
    [[ "$path" == */worktrees/* || "$path" == */worktrees ]] || return 1
    [[ -d "$path" ]] || return 1
    [[ -e "$path/.git" ]]
}

# Collect comment text for every block that mentions this PR (DROPPED or live).
# Includes the following active layer line when present (branch name tokens).
_mw_pr_related_text() {
    local text="$1" pr="$2"
    local block="" line stripped out=""
    while IFS= read -r line || [[ -n "$line" ]]; do
        stripped="${line#"${line%%[![:space:]]*}"}"
        if [[ -z "$stripped" ]]; then
            if _mw_block_mentions_pr "$block" "$pr"; then
                out+="$block"$'\n'
            fi
            block=""
            continue
        fi
        if [[ "$stripped" == \#* ]]; then
            block+="$stripped"$'\n'
            continue
        fi
        if [[ "$stripped" =~ ^-[[:space:]]*(branch|pr|integrate): ]]; then
            if _mw_block_mentions_pr "$block" "$pr"; then
                out+="$block"$'\n'"$stripped"$'\n'
            fi
            block=""
            continue
        fi
        if [[ "$stripped" != \#* ]]; then
            if _mw_block_mentions_pr "$block" "$pr"; then
                out+="$block"$'\n'
            fi
            block=""
        fi
    done <<<"$text"
    if _mw_block_mentions_pr "$block" "$pr"; then
        out+="$block"$'\n'
    fi
    printf '%s' "$out"
}

# Newline-separated worktree basenames attributable to this PR.
# Sources: Worktree: lines; - branch: foo/bar → bar; (was driver/foo) → foo.
mw_pr_worktree_basenames() {
    local text="$1" pr="$2"
    local related name
    related="$(_mw_pr_related_text "$text" "$pr")"
    [[ -n "$related" ]] || return 0
    {
        # Worktree: path or bare name (strip ~ and …/worktrees/)
        printf '%s' "$related" | grep -Eio 'Worktree:[[:space:]]*[^[:space:]#]+' \
            | sed -E 's/^[Ww]orktree:[[:space:]]*//; s|.*/worktrees/||; s|.*/||'
        # - branch: feat/foo or driver/foo
        printf '%s' "$related" | grep -Eio '\-[[:space:]]*branch:[[:space:]]*[^[:space:]]+' \
            | sed -E 's/.*branch:[[:space:]]*//; s|.*/||'
        # DROPPED … feat/foo or (was driver/foo)
        printf '%s' "$related" | grep -Eio '(feat|fix|chore|driver)/[A-Za-z0-9._-]+' \
            | sed -E 's|.*/||'
    } | sed '/^$/d' | sort -u
}

# Resolve a basename to an absolute path under the estate worktrees root.
_mw_resolve_worktree_basename() {
    local base="$1"
    local root="${HAPI_META_WORKTREES_ROOT:-}"
    if [[ -z "$root" ]]; then
        root="${HAPI_PRIMARY:-$HOME/coding/hapi}/worktrees"
    fi
    printf '%s/%s' "${root%/}" "$base"
}

# Exit 0 if session path's worktree basename is attributable to this PR.
mw_path_attributable_to_pr() {
    local manifest="$1" path="$2" pr="$3"
    local base names
    [[ -n "$path" ]] || return 1
    base="$(basename "$path")"
    [[ -n "$base" && "$base" != "/" && "$base" != "." ]] || return 1
    names="$(mw_pr_worktree_basenames "$manifest" "$pr")"
    [[ -n "$names" ]] || return 1
    _mw_str_grep_fxq "$base" "$names"
}

# Exit 0 if any PR-declared worktree basename still has a live checkout.
mw_declared_worktree_present_for_pr() {
    local manifest="$1" pr="$2"
    local base resolved
    while IFS= read -r base; do
        [[ -z "$base" ]] && continue
        resolved="$(_mw_resolve_worktree_basename "$base")"
        if mw_worktree_present "$resolved"; then
            return 0
        fi
    done < <(mw_pr_worktree_basenames "$manifest" "$pr")
    return 1
}

# mw_manifest_branch_layer_active <manifest_text> <branch>
# Exit 0 if an uncommented `- branch: <branch>` line exists (exact ref match).
mw_manifest_branch_layer_active() {
    local text="$1" branch="$2"
    [[ -n "$branch" && "$branch" != HEAD ]] || return 1
    # Escape nothing exotic — soup refs are [A-Za-z0-9._/-]+; fail closed on oddballs.
    [[ "$branch" =~ ^[A-Za-z0-9._/-]+$ ]] || return 1
    _mw_str_grep_eq "^[[:space:]]*-[[:space:]]*branch:[[:space:]]*${branch}[[:space:]]*$" "$text"
}

# mw_extract_title_paren_issues <title> — newline-separated issue numbers from "(#N)".
mw_extract_title_paren_issues() {
    local title="$1"
    [[ -n "$title" ]] || return 0
    printf '%s' "$title" | grep -oE '\(#[0-9]+\)' | tr -d '(#)' | sort -nu
}

# mw_extract_branch_hints_from_text <text> — soup-ish branch refs in prose/body.
mw_extract_branch_hints_from_text() {
    local text="$1"
    [[ -n "$text" ]] || return 0
    printf '%s' "$text" | grep -oE '(driver|feat|fix|chore|soup)/[A-Za-z0-9._-]+' | sort -u
}

# Union basenames from branch hints (driver/foo → foo).
_mw_hint_basenames() {
    local hints="$1" h
    for h in $hints; do
        [[ -z "$h" ]] && continue
        printf '%s\n' "${h##*/}"
    done | sed '/^$/d' | sort -u
}

# Exit 0 if any hint basename still has a live worktree checkout.
mw_declared_worktree_present_for_hints() {
    local hints="$1"
    local base resolved
    while IFS= read -r base; do
        [[ -z "$base" ]] && continue
        resolved="$(_mw_resolve_worktree_basename "$base")"
        if mw_worktree_present "$resolved"; then
            return 0
        fi
    done < <(_mw_hint_basenames "$hints")
    return 1
}

# Layer dirty for primary PR + related issue/PR numbers + exact branch hints.
mw_manifest_layer_active_for_member() {
    local manifest="$1" pr="$2" related="${3:-}" hints="${4:-}"
    local ref h
    if mw_manifest_pr_layer_active "$manifest" "$pr"; then
        return 0
    fi
    for ref in $related; do
        [[ "$ref" =~ ^[0-9]+$ ]] || continue
        [[ "$ref" == "$pr" ]] && continue
        if mw_manifest_pr_layer_active "$manifest" "$ref"; then
            return 0
        fi
    done
    for h in $hints; do
        if mw_manifest_branch_layer_active "$manifest" "$h"; then
            return 0
        fi
    done
    return 1
}

# Should session path / declared wts count as worktree-dirty for Gate A?
# Optional related issue/PR nums + branch hints widen attribution (issue≠PR footgun).
mw_worktree_dirty_for_pr() {
    local manifest="$1" path="$2" pr="$3" related="${4:-}" hints="${5:-}"
    local ref
    if mw_declared_worktree_present_for_pr "$manifest" "$pr"; then
        return 0
    fi
    for ref in $related; do
        [[ "$ref" =~ ^[0-9]+$ ]] || continue
        [[ "$ref" == "$pr" ]] && continue
        if mw_declared_worktree_present_for_pr "$manifest" "$ref"; then
            return 0
        fi
    done
    if mw_declared_worktree_present_for_hints "$hints"; then
        return 0
    fi
    if ! mw_worktree_present "$path"; then
        return 1
    fi
    if mw_path_attributable_to_pr "$manifest" "$path" "$pr"; then
        return 0
    fi
    for ref in $related; do
        [[ "$ref" =~ ^[0-9]+$ ]] || continue
        if mw_path_attributable_to_pr "$manifest" "$path" "$ref"; then
            return 0
        fi
    done
    local base hint_bases
    base="$(basename "$path")"
    hint_bases="$(_mw_hint_basenames "$hints")"
    if [[ -n "$base" && -n "$hint_bases" ]] && _mw_str_grep_fxq "$base" "$hint_bases"; then
        return 0
    fi
    # Fail-closed while soup layer still active: any live session worktree counts.
    if mw_manifest_layer_active_for_member "$manifest" "$pr" "$related" "$hints"; then
        return 0
    fi
    # Layer DROPPED/absent + session path not attributable → ignore stale path.
    return 1
}

# mw_wave_member_clean <manifest_text> <session_path> <pr_number> [related_nums] [branch_hints]
# related_nums: space-separated closing-issue / title "(#N)" refs (issue≠PR footgun).
# branch_hints: space-separated headRef + body driver|feat|… tokens.
# Exit 0 if clean; 1 if still dirty. Prints: clean|layer|worktree|layer+worktree
mw_wave_member_clean() {
    local manifest="$1" path="$2" pr="$3" related="${4:-}" hints="${5:-}"
    local layer=0 wt=0
    if mw_manifest_layer_active_for_member "$manifest" "$pr" "$related" "$hints"; then
        layer=1
    fi
    if mw_worktree_dirty_for_pr "$manifest" "$path" "$pr" "$related" "$hints"; then
        wt=1
    fi
    if [[ "$layer" -eq 0 && "$wt" -eq 0 ]]; then
        echo "clean"
        return 0
    fi
    if [[ "$layer" -eq 1 && "$wt" -eq 1 ]]; then
        echo "layer+worktree"
    elif [[ "$layer" -eq 1 ]]; then
        echo "layer"
    else
        echo "worktree"
    fi
    return 1
}

# mw_branch_absent <git_dir> <branch>
# Exit 0 only when git ANSWERED and neither refs/heads/<branch> nor
# refs/remotes/origin/<branch> exists.
# Empty branch → fail closed (exit 1) — unknown headRef must not promote to complete.
#
# "git could not be asked" is NOT absence. Until 2026-12-11 this used bare
# `if show-ref; then present; fi` and fell through to absent=clean on any
# failure, which is a fail-open inside a caller contract that fails closed on
# every other unknown. What it gates makes that serious: a clean answer here
# brooms a member to 🧹 "nothing owed", and the wave unlock dispatches branch
# delete and session archive. So an unreadable repo could authorise destructive
# cleanup.
#
# The trigger is not hypothetical in this fleet. Worktrees are created and
# removed constantly — 194 right now — and if one disappears while the hourly
# daily is mid-run, every git query against it fails. Concurrent worktree
# cleanup is this seat's own lane, so the failure mode is me racing the daily.
# Raised by the Meta PR watcher, who declined to accept "latent, harmless".
#
# Measured, because the two codes mean different things and both are non-zero:
#   valid repo, ref missing  → 1     genuine absence
#   removed dir / not a repo → 128   could not ask
# Note `rev-parse --git-dir` is NOT a usable precheck: it returned 0 against a
# deleted directory under test, because discovery walks upward.
mw_branch_absent() {
    local git_dir="${1:?}" branch="${2:-}" rc
    [[ -n "$branch" ]] || return 1
    [[ "$branch" != HEAD ]] || return 1

    # `if` guards each call so a non-zero exit cannot trip the caller's set -e.
    if git -C "$git_dir" show-ref --verify --quiet "refs/heads/${branch}" 2>/dev/null; then
        return 1
    else
        rc=$?
    fi
    [[ "$rc" -eq 1 ]] || return 1

    if git -C "$git_dir" show-ref --verify --quiet "refs/remotes/origin/${branch}" 2>/dev/null; then
        return 1
    else
        rc=$?
    fi
    [[ "$rc" -eq 1 ]] || return 1

    return 0
}

# mw_member_complete <manifest_text> <session_path> <pr_number> <lifecycle_state> <git_dir> <head_branch> [related_nums] [branch_hints]
# Estate "complete" (🧹): merged cleanup done — layer DROPPED/absent, no worktree,
# branch gone, session archived. Fail closed on any dirty bit or unknown branch.
# Prints: complete|not_archived|no_branch|layer|worktree|branch|layer+… (reason codes)
# Exit 0 only when complete.
mw_member_complete() {
    local manifest="$1" path="$2" pr="$3" lifecycle="${4:-}" git_dir="${5:-}" branch="${6:-}"
    local related="${7:-}" hints="${8:-}"
    local reasons=()

    if [[ "$lifecycle" != "archived" ]]; then
        reasons+=("not_archived")
    fi
    if [[ -z "$branch" ]]; then
        reasons+=("no_branch")
    fi

    # headRef is always a branch hint (exact `- branch:` match when soup kept the PR head name).
    if [[ -n "$branch" ]]; then
        hints="${hints:+$hints }$branch"
    fi

    local clean_reason
    clean_reason="$(mw_wave_member_clean "$manifest" "$path" "$pr" "$related" "$hints")" || true
    if [[ "$clean_reason" != "clean" ]]; then
        reasons+=("$clean_reason")
    fi

    if [[ -n "$branch" ]]; then
        if [[ -z "$git_dir" ]] || ! mw_branch_absent "$git_dir" "$branch"; then
            reasons+=("branch")
        fi
    fi

    if [[ ${#reasons[@]} -eq 0 ]]; then
        echo "complete"
        return 0
    fi
    local IFS=+
    echo "${reasons[*]}"
    return 1
}

# mw_manifest_pr_cited <manifest_text> <pr_number>
# Exit 0 if the PR number appears as an estate subject anywhere in the manifest
# (active `- pr: N`, or `#N` / `hapi#N` / `PR #N` in comments — including DROPPED).
# Exit 1 if never cited: third-party / evidence-only watch, no soup ownership ever
# (tiann/hapi#2526 sticky-🔧 after merge, 2026-11-20).
mw_manifest_pr_cited() {
    local text="$1" pr="$2"
    [[ -n "$pr" && "$pr" =~ ^[0-9]+$ ]] || return 1
    if _mw_str_grep_iq "^[[:space:]]*-[[:space:]]*pr:[[:space:]]*${pr}[[:space:]]*$" "$text"; then
        return 0
    fi
    # Same subject matcher as _mw_block_mentions_pr (avoid incidental 25260 etc.).
    if _mw_str_grep_iq "(PR[[:space:]]*#|hapi#|(^|[^0-9/#-])#)${pr}\\b" "$text"; then
        return 0
    fi
    return 1
}

# mw_merged_nothing_owed <cite_manifest> <session_path> <pr_number> [related] [hints] [composition_manifest]
# Exit 0 when a merged PR owes no estate cleanup: never cited in the *provenance*
# recipe AND Gate A clean on the *composition* manifest (active layers).
# cite_manifest = repo config/driver-manifest.yaml (DROPPED notes live here).
# composition_manifest = optional; defaults to cite_manifest. When Meta points
# HAPI_META_MANIFEST at a stale ~/.config mirror, pass that as composition only —
# cite must stay on the repo recipe or owned DROPPED PRs look watch-only
# (#2376 inverse under the dance, 2026-11-20).
mw_merged_nothing_owed() {
    local cite_m="$1" path="$2" pr="$3" related="${4:-}" hints="${5:-}"
    local comp_m="${6:-$1}"
    mw_manifest_pr_cited "$cite_m" "$pr" && return 1
    local clean_reason
    clean_reason="$(mw_wave_member_clean "$comp_m" "$path" "$pr" "$related" "$hints")" || true
    [[ "$clean_reason" == "clean" ]] || return 1
    return 0
}

# mw_overlay_merged_watch_only <cite_manifest> <path> <pr> <emoji> <action> [related] [hints] [composition_manifest]
# Align batch/table consumers with meta-daily: pec_decide_emoji's MERGED brief is
# the owned-cleanup default; when nothing is owed, rewrite to 🧹 (sticky false via
# emoji). Prints "<emoji>\t<action>".
mw_overlay_merged_watch_only() {
    local cite_m="$1" path="$2" pr="$3" emoji="$4" action="$5"
    local related="${6:-}" hints="${7:-}" comp_m="${8:-$1}"
    if [[ "$emoji" == "🔧" ]] && mw_merged_nothing_owed "$cite_m" "$path" "$pr" "$related" "$hints" "$comp_m"; then
        printf '%s\t%s' "🧹" "MERGED — nothing owed (watch-only / third-party; no soup layer ever)"
        return 0
    fi
    printf '%s\t%s' "$emoji" "$action"
}

# mw_broom_latch <prev_emoji> <complete_reason>
# When Gate A is already clean, decide whether the chip should be 🧹 even though
# mw_member_complete failed (typically not_archived after ping-peer resume).
# prev_emoji==🧹 holds a good latch; recovery also fires when the *only* complete
# failures are archival/headRef bookkeeping — otherwise a hitchhike demotion to 🔧
# can never recover (dogfood #1598, 2026-11-04). Exit 0 = latch to broom.
mw_broom_latch() {
    local prev="${1:-}" reason="${2:-}"
    [[ "$prev" == "🧹" ]] && return 0
    [[ -z "$reason" || "$reason" == "complete" ]] && return 1
    # Soup dirt still owed — do not broom. Tokenize on '+' so `no_branch`
    # (headRef missing) is not mistaken for live `branch` still present.
    local tok
    local -a toks=()
    IFS='+' read -r -a toks <<< "$reason"
    for tok in "${toks[@]}"; do
        case "$tok" in
            layer|worktree|branch) return 1 ;;
        esac
    done
    for tok in "${toks[@]}"; do
        case "$tok" in
            not_archived|no_branch) return 0 ;;
        esac
    done
    return 1
}

# mw_wave_id_from_prs <pr pr pr...> — stable id for a member set
# Dedupes PR numbers: two sessions both chipping #1821 must not become
# w-1821-1821 (oscillates vs w-1821 → hourly re-unlock forever).
mw_wave_id_from_prs() {
    if [[ $# -eq 0 ]]; then
        echo "w-empty"
        return 0
    fi
    local sorted
    sorted="$(printf '%s\n' "$@" | sort -n | uniq | paste -sd- -)"
    echo "w-${sorted}"
}

# mw_advance_wave <prev_wave_json> <members_json> <now_epoch> <collect_secs> <rebuild_busy_01> [allow_dispatch_01]
# members_json: [{"pr":N,"sid":"...","clean":true|false,"path":"..."}, ...]
#   (owned only — caller must exclude orphans)
# allow_dispatch: 1 on ping-enabled Meta runs; 0 on --no-ping refresh (stay ready).
# Prints JSON:
#   { wave:{...}, unlock:true|false, emit_collect:true|false, emit_ready:true|false,
#     defer_reason:""|"rebuild_busy"|"dirty_members"|... }
mw_advance_wave() {
    local prev="${1:-null}" members="$2" now="$3" collect_secs="${4:-1800}" busy="${5:-0}" allow_dispatch="${6:-1}"
    [[ -n "$prev" && "$prev" != "null" ]] || prev='{"status":"idle"}'
    [[ -n "$members" ]] || members='[]'

    local count dirty_count clean_count
    count="$(printf '%s' "$members" | jq 'length')"
    dirty_count="$(printf '%s' "$members" | jq '[.[] | select(.clean != true)] | length')"
    clean_count="$(printf '%s' "$members" | jq '[.[] | select(.clean == true)] | length')"

    local prev_status prev_id prev_started prev_deadline
    prev_status="$(printf '%s' "$prev" | jq -r '.status // "idle"')"
    prev_id="$(printf '%s' "$prev" | jq -r '.id // ""')"
    prev_started="$(printf '%s' "$prev" | jq -r '.collect_started_at // empty')"
    prev_deadline="$(printf '%s' "$prev" | jq -r '.collect_deadline_at // empty')"

    # Empty members: do NOT wipe a dispatched wave. Hub list blips that drop
    # archived 🔧 sessions for one tick used to save w-empty/idle, then the next
    # hour re-unlocked the same PR set (w-1821 spam Oct 2026). Keep the latch.
    if [[ "$count" -eq 0 ]]; then
        if [[ "$prev_status" == "dispatched" && -n "$prev_id" && "$prev_id" != "w-empty" ]]; then
            jq -cn \
                --arg id "$prev_id" \
                --arg started "${prev_started:-}" \
                --arg deadline "${prev_deadline:-}" \
                '{
                    wave: {
                        id: $id,
                        members: [],
                        collect_started_at: (if $started == "" then null else ($started | tonumber) end),
                        collect_deadline_at: (if $deadline == "" then null else ($deadline | tonumber) end),
                        status: "dispatched"
                    },
                    unlock: false,
                    emit_collect: false,
                    emit_ready: false,
                    defer_reason: "already_dispatched"
                }'
            return 0
        fi
        jq -cn '{
            wave: {id: "w-empty", members: [], collect_started_at: null, collect_deadline_at: null, status: "idle"},
            unlock: false, emit_collect: false, emit_ready: false, defer_reason: "no_owned_merged"
        }'
        return 0
    fi

    local prs_args=()
    local pr
    while IFS= read -r pr; do
        [[ -n "$pr" ]] && prs_args+=("$pr")
    done < <(printf '%s' "$members" | jq -r '.[].pr')
    local wid
    wid="$(mw_wave_id_from_prs "${prs_args[@]}")"

    # New member set → fresh wave (unless empty handled above).
    # Exception: a dispatched latch must survive PR-row duplication that only
    # changes multiplicity (w-1821 ↔ w-1821-1821 before uniq). Compare unique ids.
    if [[ "$prev_id" != "$wid" ]]; then
        # If previous id sorts to the same unique PR set, treat as same wave.
        local prev_norm wid_norm
        prev_norm="$(mw_wave_id_from_prs $(echo "${prev_id#w-}" | tr '-' ' '))"
        wid_norm="$wid"
        if [[ "$prev_norm" == "$wid_norm" && "$prev_status" == "dispatched" ]]; then
            prev_id="$wid"
        else
            prev_status="idle"
            prev_started=""
            prev_deadline=""
        fi
    fi

    # Terminal: this wave id already unlocked once. Never re-unlock — even if
    # a member flickers dirty (orphan dir / not_archived blip) and returns to
    # all-clean. Incident 2026-08-10: hourly Meta re-unlocked w-1372…1467 at
    # 13/14/15 because dispatched → collecting → ready → unlock.
    if [[ "$prev_status" == "dispatched" && "$prev_id" == "$wid" ]]; then
        jq -cn \
            --arg id "$wid" \
            --argjson members "$members" \
            --arg started "${prev_started:-}" \
            --arg deadline "${prev_deadline:-}" \
            '{
                wave: {
                    id: $id,
                    members: $members,
                    collect_started_at: (if $started == "" then null else ($started | tonumber) end),
                    collect_deadline_at: (if $deadline == "" then null else ($deadline | tonumber) end),
                    status: "dispatched"
                },
                unlock: false,
                emit_collect: false,
                emit_ready: false,
                defer_reason: "already_dispatched"
            }'
        return 0
    fi

    local status="idle" started="" deadline="" unlock=false emit_collect=false emit_ready=false defer=""

    if [[ "$dirty_count" -gt 0 && "$clean_count" -eq 0 ]]; then
        status="idle"
        defer="dirty_members"
    elif [[ "$dirty_count" -eq 0 ]]; then
        # All owned members clean → ready (early), or stay/dispatch.
        if [[ "$prev_status" == "ready" && "$prev_id" == "$wid" ]]; then
            status="ready"
            started="${prev_started:-$now}"
            deadline="${prev_deadline:-$((now + collect_secs))}"
        else
            status="ready"
            started="${prev_started:-$now}"
            deadline="${prev_deadline:-$((now + collect_secs))}"
            emit_ready=true
        fi
    else
        # Mixed: some clean, some dirty → collecting
        status="collecting"
        if [[ "$prev_status" == "collecting" && "$prev_id" == "$wid" ]]; then
            started="${prev_started:-$now}"
            deadline="${prev_deadline:-$((now + collect_secs))}"
        else
            started="$now"
            deadline=$((now + collect_secs))
            emit_collect=true
        fi
        defer="dirty_members"
        # Deadline alone never unlocks while dirty remain (plan).
    fi

    if [[ "$status" == "ready" ]]; then
        if [[ "$busy" -eq 1 ]]; then
            unlock=false
            defer="rebuild_busy"
            # emit_ready only on first transition into ready (set above).
        elif [[ "$allow_dispatch" -ne 1 ]]; then
            unlock=false
            defer="awaiting_ping_window"
        else
            unlock=true
            status="dispatched"
            defer=""
        fi
    fi

    jq -cn \
        --arg id "$wid" \
        --argjson members "$members" \
        --arg status "$status" \
        --argjson unlock "$unlock" \
        --argjson emit_collect "$emit_collect" \
        --argjson emit_ready "$emit_ready" \
        --arg defer "$defer" \
        --arg started "${started:-}" \
        --arg deadline "${deadline:-}" \
        '{
            wave: {
                id: $id,
                members: $members,
                collect_started_at: (if $started == "" then null else ($started | tonumber) end),
                collect_deadline_at: (if $deadline == "" then null else ($deadline | tonumber) end),
                status: $status
            },
            unlock: $unlock,
            emit_collect: $emit_collect,
            emit_ready: $emit_ready,
            defer_reason: $defer
        }'
}

# mw_build_wave_event_body — inbox/channel event for collect or ready.
# Flags: --repo --wave-id --prs-csv --kind collect|ready --session-id --date
mw_build_wave_event_body() {
    local repo="" wave_id="" prs_csv="" kind="collect" session_id="" date=""
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --repo) repo="$2"; shift 2 ;;
            --wave-id) wave_id="$2"; shift 2 ;;
            --prs-csv) prs_csv="$2"; shift 2 ;;
            --kind) kind="$2"; shift 2 ;;
            --session-id) session_id="$2"; shift 2 ;;
            --date) date="$2"; shift 2 ;;
            *) echo "mw_build_wave_event_body: unknown arg $1" >&2; return 2 ;;
        esac
    done
    [[ -n "$repo" && -n "$wave_id" && -n "$date" ]] \
        || { echo "mw_build_wave_event_body: missing required fields" >&2; return 2; }

    local event_type="needs_decision" summary number=0
    number="$(printf '%s' "$prs_csv" | tr ',' '\n' | grep -E '^[0-9]+$' | head -1 || echo 0)"
    [[ -n "$number" && "$number" != "0" ]] || number=0

    case "$kind" in
        collect)
            summary="Soup rebuild collect window open — wave ${wave_id} (PRs ${prs_csv:-?}); waiting for remaining owned cleanups"
            ;;
        ready)
            summary="WAVE CLEAR — rematerialize soup once for wave ${wave_id} (PRs ${prs_csv:-?}). hapi-driver-status --quiet then hapi-sync-fork-main + hapi-driver-rebuild --build-web --verify"
            ;;
        *) summary="Soup wave ${wave_id} (${kind})" ;;
    esac

    local fp dedupe idempo
    fp="wave:${wave_id}:${kind}"
    dedupe="soup-rebuild:${repo}:${wave_id}:${kind}:${date}"
    idempo="soup-rebuild:${repo}:${wave_id}:${kind}:${date}"
    [[ -n "$session_id" ]] && idempo="${idempo}:sess:${session_id}"

    jq -cn \
        --arg sourceRef "soup-wave:${repo}" \
        --arg eventType "$event_type" \
        --arg summary "$summary" \
        --arg sessionId "$session_id" \
        --arg repo "$repo" \
        --argjson number "$number" \
        --arg waveId "$wave_id" \
        --arg prs "$prs_csv" \
        --arg kind "$kind" \
        --arg dedupe "$dedupe" \
        --arg idempo "$idempo" \
        --arg url "https://github.com/${repo}" \
        '{
            sourceKind: "channel",
            sourceRef: $sourceRef,
            eventType: $eventType,
            attentionCandidate: 1,
            operatorActionRequired: 1,
            summary: $summary,
            relatedSessionId: (if $sessionId == "" then null else $sessionId end),
            artifactRefs: (if $number == 0 then [] else [{
                kind: "github_pr",
                url: ("https://github.com/\($repo)/pull/\($number)"),
                repo: $repo,
                number: $number,
                target_id: "upstream",
                control: "theirs",
                github_state: "merged",
                source: "external"
            }] end),
            payload: { waveId: $waveId, prs: $prs, kind: $kind },
            tags: ["soup-rebuild", "wave-clear", $kind],
            dedupeKey: $dedupe,
            idempotencyKey: $idempo,
            provenance: "soup-wave@meta-daily",
            severity: 3
        }'
}

# mw_driver_stack_busy — exit 0 if rebuild/switch in progress (quiet=75).
# Uses HAPI_META_DRIVER_STATUS_BIN or hapi-driver-status on PATH.
# Missing binary / missing status file → not busy (exit 1) so unlock can proceed
# on fresh machines; the rematerialize script still takes the flock.
mw_driver_stack_busy() {
    local bin="${HAPI_META_DRIVER_STATUS_BIN:-}"
    if [[ -z "$bin" ]]; then
        bin="$(command -v hapi-driver-status 2>/dev/null || true)"
    fi
    if [[ -z "$bin" || ! -x "$bin" ]]; then
        return 1
    fi
    local rc=0
    "$bin" --quiet >/dev/null 2>&1 || rc=$?
    [[ "$rc" -eq 75 ]]
}
