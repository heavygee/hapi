#!/usr/bin/env bash
# driver-remat-auto-restart.sh — post-remat patient hub+runner restart.
#
# Soup remat updates driver/ on disk only; live hub/runner processes keep old
# code until hapi-restart-hub runs. Lifecycle canon always listed that as a
# manual step — this lib makes it the default after a successful promote when
# hub/, cli/, or shared/ changed.
#
# Split-deploy cliff (2026-09-11): when --build-web runs in the same remat as
# a hub change, hapi-driver-rebuild sets HAPI_WEB_SWAP_DEFER=1 so dist.next is
# built but not published until hapi-restart-hub finishes (see
# build-web-atomic.sh build_web_finish_deferred_swap). Prevents web gates that
# depend on new hub API fields from going live while the old hub still serves.
#
# Opt out: HAPI_DRIVER_NO_RESTART=1
#
# Job-run trap (heavygee/hapi#205): wrapping remat in `hapi job run` then
# exec'ing hapi-restart-hub kills the job supervisor (runner yank) and leaves
# a stale running meter. If we are inside that supervisor, skip in-tree
# restart; rebuild exits 0 so the job can complete. Operator/agent restarts
# hub after the wrap exits. Detect: HAPI_INSIDE_JOB_RUN=1 or ancestor argv
# `job` then `run`.

# driver_remat_touched_hub_cli_shared <repo> <from_sha> <to_sha>
# Exit 0 when SHIPPED hub/cli/shared code differs between the two commits.
#
# Test files and docs are excluded deliberately (2026-12-08). They are not loaded
# by the running hub or by a spawned CLI, so they cannot change runtime behaviour
# — but a bare path match on hub/ cli/ shared/ counted them, and the consequences
# compounded three ways:
#   1. a patient restart that DRAINS live WORKING sessions, for nothing
#   2. HAPI_WEB_SWAP_DEFER=1, which SKIPS web/dist verify + both session smokes
#      rather than deferring them
#   3. the skipped gate is verify-soup-web-dist — the one that detects the stale
#      dist the defer itself creates, so the loop disables its own detector
# Measured case: aba8d20f0 -> 276ce2de4 advanced ONE hub file,
# hub/src/upgrade/soupArtifact.test.ts, and triggered all three. The drain then
# ran 1936s without converging, because on this estate a drain that needs every
# session idle at one poll is close to unreachable.
# Test files change in most remats, which is why the under-reporting was the
# common case rather than an edge case.
driver_remat_touched_hub_cli_shared() {
    local repo="$1" from="$2" to="$3"
    [[ -n "$repo" && -n "$from" && -n "$to" ]] || return 1
    [[ "$from" != "$to" ]] || return 1
    git -C "$repo" diff --name-only "$from" "$to" -- \
        hub/ cli/ shared/ \
        ':(exclude)**/*.test.ts' \
        ':(exclude)**/*.test.tsx' \
        ':(exclude)**/*.spec.ts' \
        ':(exclude)**/*.spec.tsx' \
        ':(exclude)**/__tests__/**' \
        ':(exclude)**/*.md' \
        2>/dev/null | grep -q .
}

# driver_remat_hub_schema_version <repo> <ref>
# Prints hub SCHEMA_VERSION integer from hub/src/store/index.ts at ref (empty if absent).
driver_remat_hub_schema_version() {
    local repo="$1" ref="$2"
    git -C "$repo" show "$ref:hub/src/store/index.ts" 2>/dev/null \
        | sed -n 's/^const SCHEMA_VERSION: number = \([0-9][0-9]*\).*/\1/p' \
        | head -1
}

# driver_remat_hub_schema_bumped <repo> <from_sha> <to_sha>
# Exit 0 when hub schema version increased (migration requires hub restart).
driver_remat_hub_schema_bumped() {
    local repo="$1" from="$2" to="$3"
    local from_v to_v
    from_v="$(driver_remat_hub_schema_version "$repo" "$from")"
    to_v="$(driver_remat_hub_schema_version "$repo" "$to")"
    [[ -n "$from_v" && -n "$to_v" ]] || return 1
    [[ "$to_v" -gt "$from_v" ]]
}

# driver_remat_needs_hub_restart <repo> <from_sha> <to_sha>
# Exit 0 when post-remat patient restart is required (runtime code or schema migration).
driver_remat_needs_hub_restart() {
    local repo="$1" from="$2" to="$3"
    driver_remat_touched_hub_cli_shared "$repo" "$from" "$to" \
        || driver_remat_hub_schema_bumped "$repo" "$from" "$to"
}

# driver_remat_live_db_schema_lag <driver_repo>
# Exit 0 when live hub DB user_version trails driver tree SCHEMA_VERSION.
# Catches idempotent re-promotes (prev_tip==new_tip) after a prior skip left hub stale.
driver_remat_live_db_schema_lag() {
    local repo="$1"
    local db="${HAPI_HUB_DB:-/var/lib/hapi/hapi.db}"
    local driver_v db_v
    driver_v="$(driver_remat_hub_schema_version "$repo" HEAD)"
    [[ -n "$driver_v" ]] || return 1
    [[ -f "$db" ]] || return 1
    db_v="$(sqlite3 "$db" 'PRAGMA user_version;' 2>/dev/null)" || return 1
    [[ -n "$db_v" ]] || return 1
    [[ "$driver_v" -gt "$db_v" ]]
}

# driver_remat_argv_is_job_run <cmdline-file>
# Exit 0 when null-separated argv contains consecutive `job` `run`.
driver_remat_argv_is_job_run() {
    local file="$1"
    [[ -r "$file" ]] || return 1
    local -a argv=()
    mapfile -d '' -t argv <"$file"
    local i
    for ((i = 0; i < ${#argv[@]} - 1; i++)); do
        if [[ "${argv[i]}" == "job" && "${argv[i + 1]}" == "run" ]]; then
            return 0
        fi
    done
    return 1
}

# driver_remat_proc_ppid <pid>
# Print parent pid from $HAPI_PROC_ROOT/pid/stat (default /proc).
driver_remat_proc_ppid() {
    local pid="$1"
    local root="${HAPI_PROC_ROOT:-/proc}"
    local stat="$root/$pid/stat"
    [[ -r "$stat" ]] || return 1
    local line rest
    line="$(<"$stat")"
    rest="${line##*)}"
    # After comm: state ppid ...
    # shellcheck disable=SC2086
    set -- $rest
    [[ -n "${2:-}" ]] || return 1
    printf '%s\n' "$2"
}

# driver_remat_inside_job_run
# Exit 0 when this process is under `hapi job run` (env stamp or /proc walk).
driver_remat_inside_job_run() {
    if [[ "${HAPI_INSIDE_JOB_RUN:-}" == "1" ]]; then
        return 0
    fi
    local root="${HAPI_PROC_ROOT:-/proc}"
    local pid="${HAPI_JOB_RUN_WALK_PID:-$$}"
    local hops=0 next
    while [[ "$hops" -lt 32 && -n "$pid" && "$pid" != "0" && "$pid" != "1" ]]; do
        if driver_remat_argv_is_job_run "$root/$pid/cmdline"; then
            return 0
        fi
        next="$(driver_remat_proc_ppid "$pid")" || break
        [[ "$next" == "$pid" ]] && break
        pid="$next"
        hops=$((hops + 1))
    done
    return 1
}

# driver_remat_resolve_restart_hub — print path to hapi-restart-hub.
driver_remat_resolve_restart_hub() {
    local primary="${HAPI_PRIMARY:-$HOME/coding/hapi}"
    if [[ -x "$HOME/.local/bin/hapi-restart-hub" ]]; then
        printf '%s\n' "$HOME/.local/bin/hapi-restart-hub"
        return 0
    fi
    if [[ -x "$primary/scripts/tooling/hapi-restart-hub.sh" ]]; then
        printf '%s\n' "$primary/scripts/tooling/hapi-restart-hub.sh"
        return 0
    fi
    return 1
}

# driver_remat_release_rebuild_lock — end rebuild status + release flock before switch.
driver_remat_release_rebuild_lock() {
    local driver="${1:?}"
    if [[ "${HAPI_SKIP_DRIVER_LOCK:-}" == "1" ]]; then
        return 0
    fi
    # shellcheck source=driver-status.sh
    source "$(dirname "${BASH_SOURCE[0]}")/driver-status.sh"
    driver_status_end rebuild 0 \
        head_sha="$(git -C "$driver" rev-parse --short HEAD 2>/dev/null || echo unknown)" \
        head_subject="$(git -C "$driver" log -1 --format=%s 2>/dev/null || echo unknown)"
    trap - EXIT
    eval "exec ${_HAPI_LOCK_FD_REBUILD}>&-"
}

# driver_remat_auto_restart_hub <driver> <prev_tip> <new_tip>
# Patient restart when hub/cli/shared changed. Propagates restart exit code.
driver_remat_auto_restart_hub() {
    local driver="$1" prev_tip="$2" new_tip="$3"
    if [[ "${HAPI_DRIVER_NO_RESTART:-}" == "1" ]]; then
        echo "post-remat: HAPI_DRIVER_NO_RESTART=1 — skipping hapi-restart-hub" >&2
        return 0
    fi
    if ! driver_remat_needs_hub_restart "$driver" "$prev_tip" "$new_tip" \
        && ! driver_remat_live_db_schema_lag "$driver"; then
        echo "post-remat: hub/cli/shared unchanged — skipping hapi-restart-hub (web-only: hard-reload dogfood)" >&2
        return 0
    fi
    if driver_remat_hub_schema_bumped "$driver" "$prev_tip" "$new_tip"; then
        local from_v to_v
        from_v="$(driver_remat_hub_schema_version "$driver" "$prev_tip")"
        to_v="$(driver_remat_hub_schema_version "$driver" "$new_tip")"
        echo "post-remat: hub SCHEMA_VERSION $from_v → $to_v — hub restart required (DB migration)" >&2
    elif driver_remat_live_db_schema_lag "$driver"; then
        local driver_v db_v
        driver_v="$(driver_remat_hub_schema_version "$driver" HEAD)"
        db_v="$(sqlite3 "${HAPI_HUB_DB:-/var/lib/hapi/hapi.db}" 'PRAGMA user_version;' 2>/dev/null)"
        echo "post-remat: live DB v$db_v behind driver SCHEMA_VERSION $driver_v — hub restart required" >&2
    fi
    if driver_remat_inside_job_run; then
        echo "post-remat: inside hapi job run — refusing in-tree hapi-restart-hub" >&2
        echo "post-remat: exec restart would kill the job supervisor (stale running meter)." >&2
        echo "post-remat: promote is on disk. After this job exits, run: hapi-restart-hub" >&2
        return 0
    fi
    local restart_bin
    if ! restart_bin="$(driver_remat_resolve_restart_hub)"; then
        echo "ERROR: post-remat needs hapi-restart-hub but none found on PATH" >&2
        return 1
    fi
    echo ""
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  POST-REMAT: hub/cli/shared changed — patient hapi-restart-hub"
    echo "  (drains WORKING sessions, then restarts hub + runner)"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    driver_remat_release_rebuild_lock "$driver"
    # exec replaces this shell — release lease before handoff (EXIT trap cleared above).
    if declare -F driver_remat_lease_teardown >/dev/null 2>&1; then
        driver_remat_lease_teardown
    fi
    # Soup-kitchen tip lane (#382): arm post-restart force push. Bare restarts
    # without this env do not fan out (seal is a separate spoken act).
    export HAPI_FLEET_PUSH_AFTER_RESTART=1
    exec "$restart_bin"
}
