#!/usr/bin/env bash
# Shared shell-command patterns for driver/web/dist and driver/integration guards.
# Sourced by hapi-production-mutation-guard.sh (and test harness).
#
# Return 0 = block command; 1 = do not block on these patterns alone.

_hapi_cmd_is_allowed_driver_dist_tool() {
    local lc="$1"
    if printf '%s' "$lc" | grep -qE 'hapi-driver-build-web|hapi-driver-rollback-web|hapi-verify-web-dist|verify-soup-web-dist|build_web_atomic|dist\.next|dist\.prev'; then
        return 0
    fi
    if printf '%s' "$lc" | grep -qE 'hapi-driver-rebuild' && printf '%s' "$lc" | grep -qF -- '--build-web'; then
        return 0
    fi
    return 1
}

_hapi_driver_dist_injection_match() {
    local c="$1"
    local lc
    lc=$(printf '%s' "$c" | tr '[:upper:]' '[:lower:]')

    # Canonical tools manage dist.next/dist.prev internally — never block those invocations.
    if _hapi_cmd_is_allowed_driver_dist_tool "$lc"; then
        return 1
    fi

    # 2026-06-23 #921: feat/worktree dist copied into driver (rollback of full soup UI).
    if printf '%s' "$lc" | grep -qE 'feat_dist|worktrees/[^[:space:]"'\''`]+/web/dist'; then
        if printf '%s' "$lc" | grep -qE 'driver/web/dist|/hapi/driver/web/dist|coding/hapi/driver/web/dist'; then
            return 0
        fi
    fi

    if printf '%s' "$lc" | grep -qE '(cp|rsync|mv)[[:space:]]' \
        && printf '%s' "$lc" | grep -qE 'driver/web/dist|/hapi/driver/web/dist'; then
        return 0
    fi

    # Raw vite/bun build in driver/web bypasses atomic swap + preflight + verify rollback.
    if printf '%s' "$lc" | grep -qE 'driver/web' \
        && printf '%s' "$lc" | grep -qE '(bun run build|vite build|npm run build)'; then
        return 0
    fi

    return 1
}

_hapi_driver_integration_hand_edit_match() {
    local c="$1"
    local lc
    lc=$(printf '%s' "$c" | tr '[:upper:]' '[:lower:]')

    # Full manifest rebuild (not build-web-only) — #921 partial merge disaster.
    if printf '%s' "$lc" | grep -qE '(^|[[:space:]|&;])hapi-driver-rebuild([[:space:]]|$)'; then
        if ! printf '%s' "$lc" | grep -qF -- '--build-web'; then
            return 0
        fi
    fi

    if _hapi_cmd_is_allowed_driver_dist_tool "$lc"; then
        return 1
    fi

    # 2026-06-24 #962: hand merge/cherry-pick/reset on driver/integration instead of manifest rebuild.
    #
    # Both halves key on the TARGET, not on a substring appearing anywhere in the
    # command. Two precision defects fixed 2026-11-29 after four false positives
    # in one night (reported by the meta PR watcher plus three of my own):
    #
    #   1. `(merge|...)` had no trailing boundary, so it matched inside
    #      `merge-base` — a READ-ONLY command that cannot mutate anything. Three
    #      of the four refusals were plain `git merge-base --is-ancestor` checks,
    #      and one was a `grep` of this very file whose PATTERN contained the
    #      words. Now each verb must end at a space or end-of-string.
    #
    #   2. `driver(/integration)?` made `/integration` OPTIONAL while the trailing
    #      character class accepted `/`, so the predicate matched the entire
    #      `driver/*` branch namespace. A plain `git checkout driver/238-carry` in
    #      an unrelated feature worktree was refused — a legitimate and
    #      well-populated namespace, nothing to do with the soup runtime. Now the
    #      branch form must be `driver/integration` itself.
    #
    # Deliberately still blocked: driver/integration and driver/integration-wip
    # (prefix match, so both), and the driver runtime path. #962 was a hand merge
    # on the live tip, and that remains refused. This narrows WHICH targets match,
    # never which operations.
    if printf '%s' "$lc" | grep -qE 'git[[:space:]]+(-c[[:space:]]+[^[:space:]]+[[:space:]]+)?(-c[[:space:]]+[^[:space:]]+[[:space:]]+)?(merge([[:space:]]|$)|cherry-pick([[:space:]]|$)|rebase([[:space:]]|$)|reset([[:space:]]|$)|checkout[[:space:]]+[^-])' \
        && printf '%s' "$lc" | grep -qE '(^|[[:space:]/"'\''])driver/integration|coding/hapi/driver([[:space:]"'\''`/]|$)'; then
        return 0
    fi

    return 1
}

_hapi_build_preflight_bypass_match() {
    local c="$1"
    local lc
    lc=$(printf '%s' "$c" | tr '[:upper:]' '[:lower:]')

    # 2026-06-28: agent set HAPI_BUILD_MAX_SWAP_USED_PCT=100 to force vite under swap thrash.
    if ! printf '%s' "$lc" | grep -qE 'hapi_build_max_swap_used_pct|hapi_build_min_avail_mem_kib'; then
        return 1
    fi
    if printf '%s' "$lc" | grep -qE 'hapi-driver-build-web|hapi-driver-rebuild|build_web_atomic|driver/web.*vite build|dist\.next'; then
        return 0
    fi
    return 1
}

# Tools whose INVOCATION switches the live stack.
_HAPI_STACK_SWITCH_TOOLS='hapi-driver-db-prep|hapi-use-worktree|hapi-use-driver|hapi-watch-activate-driver'

# Does this command RUN a stack-switch tool, or merely NAME one?
#
# 2026-12-11: `grep -nE 'pgrep' scripts/tooling/hapi-watch-activate-driver.sh`
# was refused as a stack switch. That is a read of a file whose NAME is a tool
# name — and reading the tooling is how this seat diagnoses the tooling. The
# git class was narrowed to targets on 2026-11-29 for exactly this reason; this
# class never was, so it remained the guard's last pure text match. It cost
# rounds of archaeology on the same night hapi-restart-hub's drain detector was
# found doing the same thing to a --wake-prompt.
#
# Narrowed to invocation: a tool counts when its basename is the FIRST word of
# some command in the string, after stripping env assignments and wrappers.
# Indirection (bash -c, eval, xargs, ssh, source) hides the real first word, so
# those keep mention-is-enough rather than being trusted. This narrows WHICH
# invocations match, never which operations.
_hapi_stack_switch_invocation_match() {
    local lc="$1"
    printf '%s' "$lc" | grep -qE "$_HAPI_STACK_SWITCH_TOOLS" || return 1

    # Cannot see the invoked word through indirection — stay conservative.
    if printf '%s' "$lc" | grep -qE '(bash|sh|zsh|ksh)[[:space:]]+-[a-z]*c|eval[[:space:]]|xargs|ssh[[:space:]]|(^|[[:space:]])source[[:space:]]|(^|[[:space:]])\.[[:space:]]'; then
        return 0
    fi

    local segs seg first
    segs="$(printf '%s' "$lc" | tr '\n;&|`(){}' '\n')"
    while IFS= read -r seg; do
        seg="${seg#"${seg%%[![:space:]]*}"}"
        while [[ "$seg" =~ ^([a-z_][a-z0-9_]*=[^[:space:]]*|sudo|env|nohup|time|exec|command|setsid|stdbuf)[[:space:]]+ ]]; do
            seg="${seg#"${BASH_REMATCH[0]}"}"
            seg="${seg#"${seg%%[![:space:]]*}"}"
        done
        first="${seg%%[[:space:]]*}"
        first="${first##*/}"
        if [[ "$first" =~ ^(${_HAPI_STACK_SWITCH_TOOLS})$ ]]; then
            return 0
        fi
    done <<< "$segs"
    return 1
}

_hapi_production_mutation_match() {
    local c="$1"
    local lc
    lc=$(printf '%s' "$c" | tr '[:upper:]' '[:lower:]')

    # WHY the reason variable: a refusal that does not say WHICH rule fired is
    # undiagnosable, and this guard matches the whole command STRING with no
    # notion of "the command being run" vs "text appearing inside it". So a
    # compound command, an echo, a comment, or a loop list that merely mentions
    # a blocked pattern is refused identically to a real mutation.
    #
    # 2026-12-07: a peer was blocked on `git -C <path> checkout driver/boards`,
    # which this matcher ALLOWS when called directly — so the refusal came from
    # somewhere the reason would have identified instantly. I burned several
    # rounds on archaeology instead, and the peer burned two. Callers should
    # print $_HAPI_MUTATION_REASON in the deny message.
    _HAPI_MUTATION_REASON=""

    if _hapi_driver_dist_injection_match "$c"; then
        _HAPI_MUTATION_REASON="driver-dist-injection (cp/rsync/mv into driver/web/dist, or raw build in driver/web)"
        return 0
    fi
    if _hapi_driver_integration_hand_edit_match "$c"; then
        _HAPI_MUTATION_REASON="driver-integration-hand-edit (git mutation on driver/integration, or rebuild without --build-web)"
        return 0
    fi
    if _hapi_build_preflight_bypass_match "$c"; then
        _HAPI_MUTATION_REASON="build-preflight-bypass (swap/memory threshold override on a driver web build)"
        return 0
    fi

    # Stack switch / promotion tooling
    if _hapi_stack_switch_invocation_match "$lc"; then
        _HAPI_MUTATION_REASON="stack-switch-tooling (db-prep / use-worktree / use-driver / watch-activate — invoked)"
        return 0
    fi
    # These two are dangerous as text wherever they appear: an --activate flag
    # and the confirmation env var are not filenames, so mention-is-enough
    # costs no legitimate reads.
    if printf '%s' "$lc" | grep -qE 'hapi-driver-rebuild.*--activate|hapi_stack_switch_yes=1'; then
        _HAPI_MUTATION_REASON="stack-switch-tooling (--activate / HAPI_STACK_SWITCH_YES)"
        return 0
    fi

    # Manual hub / port hijack
    if printf '%s' "$lc" | grep -qE 'nohup.*(bun run|src/index\.ts)|manual-hub|>>.*manual-hub'; then
        _HAPI_MUTATION_REASON="manual-hub (nohup bun run / src/index.ts / manual-hub)"
        return 0
    fi

    # Kill production listener / hub processes
    if printf '%s' "$lc" | grep -qE '(^|[[:space:];|&])(kill|pkill|fuser)[[:space:]].*(3006|hapi-hub|/hub/|src/index\.ts)'; then
        _HAPI_MUTATION_REASON="kill-production-listener (kill/pkill/fuser near 3006 / hapi-hub / hub src)"
        return 0
    fi
    if printf '%s' "$lc" | grep -qE 'kill[[:space:]]+[0-9]+' && printf '%s' "$lc" | grep -qE '3006|hapi-hub|manual-hub|cross-flavor'; then
        _HAPI_MUTATION_REASON="kill-pid-near-hub (kill <pid> alongside 3006 / hapi-hub / manual-hub)"
        return 0
    fi

    # systemd destruction (catch non-sudo paths too — rare but cheap)
    if printf '%s' "$lc" | grep -qE 'systemctl[[:space:]]+(stop|restart|kill|disable|mask)[[:space:]]+hapi-(hub|runner|runner-watchdog)'; then
        return 0
    fi

    # Driver tree destruction / sneak promote
    if printf '%s' "$lc" | grep -qE 'git reset --hard.*(driver|hapi/driver)|embeddedassets.*driver|cp -r.*embeddedassets'; then
        return 0
    fi

    # Shared DB surgery
    if printf '%s' "$lc" | grep -qE '(\.hapi/hapi\.db|hapi\.db\.bak)|sqlite3.*hapi\.db.*(drop|delete|update|insert)'; then
        return 0
    fi

    return 1
}
