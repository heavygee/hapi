#!/usr/bin/env bash
# hapi-local-ci.sh — local Test-equivalent CI for heavygee/hapi when GitHub
# Actions will not dispatch (billing / GitHub-controlled disable).
#
# Runs on oos-linux against a throwaway work dir, then posts a commit status
# via the GitHub Statuses API (context: oos-linux/test). That path still works
# when workflow_dispatch returns 422 "Actions has been disabled".
#
# Usage:
#   hapi-local-ci.sh                  # poll main tip; run if missing status
#   hapi-local-ci.sh --prs            # also open PRs updated in last N days
#   hapi-local-ci.sh --sha <sha>      # force one SHA
#   hapi-local-ci.sh --once           # single poll pass (for systemd/cron)
#   hapi-local-ci.sh --dry-run        # print candidates only
#
# Env:
#   HAPI_LOCAL_CI_REPO   default heavygee/hapi
#   HAPI_LOCAL_CI_ROOT   default /work/hapi-local-ci
#   HAPI_LOCAL_CI_STATE  default ~/.local/state/hapi-local-ci
#   HAPI_LOCAL_CI_SKIP_E2E=1   skip playwright e2e (faster smoke)
#   HAPI_LOCAL_CI_PR_DAYS      default 3 (with --prs)
#
# Host pin: estate gh-app-identity (ahead of /usr/bin/gh) defaults any
# unresolved-host `gh api` call to Lockhouse GHE (lhs.ghe.com). This bridge
# is heavygee/hapi on github.com — force GH_HOST so systemd/cron (no git
# cwd) and any box with that wrapper hit the right API. See local-ci.md.
set -euo pipefail

export GH_HOST=github.com

# Match the estate's own runner environment. Automatic version handoff (a runner
# replacing itself when the hub reports a newer CLI) is disabled estate-wide by
# deliberate policy — set in ~/.config/systemd/user/hapi-runner.service, in
# hapi-runner-oos.service.d/{10-resilience,soup-handoff}.conf ("soup hosts must
# not chase hub"), in hapi-runner-stars.service, in
# hapi-hub-oos.service.d/50-soup-primary-layer-b.conf, and prescribed 3x in
# docs/operator/runner-systemd.md.
#
# runner.integration.test.ts is the test FOR that behaviour, so on this box it
# failed deterministically: it asserts the handoff version and instead received
# 0.37.3, the live estate CLI version, because a production runner is alive to
# answer. Not a flake — reproducible on an unedited tip.
#
# The test ships `it.skipIf(process.env.HAPI_DISABLE_VERSION_HANDOFF === '1')`
# (runner.integration.test.ts:917) for exactly this case, and the suite already
# sets the same variable for its own spawned child at :278 — the outer process
# simply never got it. Supported knob, documented in docs/guide/configuration.md
# and cli/README.md; not a waiver.
#
# COVERAGE COST, stated rather than hidden: fork CI no longer exercises the
# version-handoff path at all. That is a real loss and it is already this
# estate's posture everywhere. The loss stays auditable because skipIf reports a
# skipped count rather than vanishing. If that path ever needs coverage again it
# wants a dedicated quiet box with no live runner, not this harness.
export HAPI_DISABLE_VERSION_HANDOFF=1

REPO="${HAPI_LOCAL_CI_REPO:-heavygee/hapi}"
ROOT="${HAPI_LOCAL_CI_ROOT:-/work/hapi-local-ci}"
STATE="${HAPI_LOCAL_CI_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/hapi-local-ci}"
CONTEXT="oos-linux/test"
WORKDIR="$ROOT/work"
LOGDIR="$ROOT/logs"
FORCE_SHA=""
ONCE=0
DRY=0
WITH_PRS=0
PR_DAYS="${HAPI_LOCAL_CI_PR_DAYS:-3}"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --sha) FORCE_SHA="${2:?}"; shift 2 ;;
        --once) ONCE=1; shift ;;
        --dry-run) DRY=1; shift ;;
        --prs) WITH_PRS=1; shift ;;
        -h|--help)
            sed -n '2,22p' "$0"
            exit 0
            ;;
        *) echo "unknown arg: $1" >&2; exit 2 ;;
    esac
done

mkdir -p "$STATE" "$LOGDIR" "$ROOT"
# Postmortem 2026-12-01: test temp homes must land under TMPDIR (set to a
# non-root partition by the systemd unit), not fall back to /tmp on root.
# mkdir -p is a no-op if it already exists, so this is safe when TMPDIR is
# unset too (defaults to /tmp, same as before).
mkdir -p "${TMPDIR:-/tmp}"
LOCK="$ROOT/hapi-local-ci.lock"
# Stale pending older than this many seconds is ignored (crashed runner).
PENDING_MAX_AGE="${HAPI_LOCAL_CI_PENDING_MAX_AGE:-7200}"

need_gh() {
    command -v gh >/dev/null || { echo "gh required" >&2; exit 1; }
    command -v bun >/dev/null || { echo "bun required" >&2; exit 1; }
    command -v jq >/dev/null || { echo "jq required" >&2; exit 1; }
}

# Prints: state\tcreated_at_epoch (or empty)
status_row() {
    local sha="$1"
    gh api "repos/$REPO/commits/$sha/statuses" 2>/dev/null \
        | jq -r --arg ctx "$CONTEXT" '
            [.[] | select(.context == $ctx)]
            | sort_by(.created_at) | reverse
            | .[0]
            | if . == null then empty
              else "\(.state)\t\(.created_at | fromdateiso8601)"
              end
          ' \
        || true
}

status_for() {
    local sha="$1"
    local row state created now age
    row="$(status_row "$sha")"
    [[ -z "$row" ]] && { echo ""; return; }
    state="${row%%$'\t'*}"
    created="${row#*$'\t'}"
    if [[ "$state" == "pending" ]]; then
        now="$(date +%s)"
        age=$((now - created))
        if (( age > PENDING_MAX_AGE )); then
            echo ""  # treat as missing
            return
        fi
    fi
    echo "$state"
}

post_status() {
    local sha="$1" state="$2" desc="$3" target="${4:-}"
    # GitHub caps a commit-status description at 140 chars. Truncate rather
    # than let the API reject it — a failed post_status under errexit would
    # kill the daemon loop and leave the SHA permanently pending.
    desc="${desc:0:140}"
    local args=(-f state="$state" -f context="$CONTEXT" -f description="$desc")
    [[ -n "$target" ]] && args+=(-f target_url="$target")
    gh api -X POST "repos/$REPO/statuses/$sha" "${args[@]}" >/dev/null
}

candidates() {
    if [[ -n "$FORCE_SHA" ]]; then
        echo "$FORCE_SHA"
        return
    fi
    {
        gh api "repos/$REPO/commits/main" --jq .sha
        if [[ "$WITH_PRS" == "1" ]]; then
            # Only recently touched PR heads — full open list is a multi-hour backlog.
            gh api "repos/$REPO/pulls?state=open&per_page=30&sort=updated&direction=desc" \
                | jq -r --argjson days "$PR_DAYS" '
                    .[]
                    | select((now - (.updated_at | fromdateiso8601)) < ($days * 86400))
                    | .head.sha
                '
        fi
    } | awk 'NF && !seen[$0]++'
}

run_sha() {
    local sha="$1"
    local log="$LOGDIR/${sha}.log"
    local stepfile="$LOGDIR/${sha}.step"
    local clone_url="https://github.com/${REPO}.git"

    echo "[hapi-local-ci] running $sha → $log"
    post_status "$sha" pending "oos-linux local Test running…"

    rm -rf "$WORKDIR"
    mkdir -p "$WORKDIR"
    : >"$stepfile"
    # Shallow clone then fetch exact SHA (works for PR heads).
    git clone --filter=blob:none --depth=1 "$clone_url" "$WORKDIR" >>"$log" 2>&1
    (
        # `set -e` MUST be re-asserted inside this subshell. errexit is NOT in
        # effect here otherwise: process_sha needs the exit code rather than an
        # abort, and EVERY way of capturing it (`set +e` around the call, or
        # `run_sha || rc=$?`) disables errexit for the call — which a subshell
        # inherits. Both shapes were measured; both left it off.
        #
        # Without this line the suites below all keep running after one fails,
        # and the subshell's status is just the status of its LAST command. So
        # a typecheck or e2e failure still posted a GREEN oos-linux/test, which
        # is the fork's only gate. See docs/tooling/local-ci.md § errexit.
        set -e
        cd "$WORKDIR"
        # Named so a failure can say WHICH suite failed, not just "failed".
        # Writes outside the subshell's log redirect so process_sha can read it.
        step() { echo "$1" >"$stepfile"; echo "[hapi-local-ci] step: $1"; }

        step "git checkout"
        git fetch --depth=1 origin "$sha" >>"$log" 2>&1
        git checkout --detach "$sha" >>"$log" 2>&1

        step "bun install"
        bun install --frozen-lockfile
        step "typecheck"
        bun typecheck
        step "pr-review"
        node --test .github/scripts/pr-review.test.cjs

        if [[ "${HAPI_LOCAL_CI_SKIP_E2E:-0}" != "1" ]]; then
            step "e2e"
            bunx playwright install --with-deps chromium
            docker pull mcr.microsoft.com/powershell:latest
            bun run test:e2e -- \
                terminal-wrap-fidelity.spec.ts \
                composer-copy.spec.ts \
                session-list-scroll.spec.ts \
                cold-initial-tail.spec.ts \
                scrollbar-auto-hide.spec.ts
        fi

        step "unit suites"
        bun run test
        # codexMcpProxy.test.ts was deleted upstream in 175b768ff (dead Codex
        # launcher stack). Do not re-add a named filter here — vitest exits 1
        # on "No test files found", which is how every tip after the set -e
        # fix (a72152ff7) went red at this step despite clean unit suites.
        step "cli integration"
        bun run test:cli:integration
        step "complete"
    ) >>"$log" 2>&1
}

process_sha() {
    local sha="$1"
    local cur
    cur="$(status_for "$sha")"
    # --sha forces a rerun even when success/pending.
    if [[ -z "$FORCE_SHA" && ( "$cur" == "success" || "$cur" == "pending" ) ]]; then
        echo "[hapi-local-ci] skip $sha (status=$cur)"
        return 0
    fi
    if [[ "$DRY" == "1" ]]; then
        echo "[hapi-local-ci] would run $sha (current=$cur)"
        return 0
    fi

    # Defer while a driver remat holds the stack. Both workloads run full
    # typechecks and suites on the same 8-CPU box, and those suites contact the
    # hub and runner that live on it — so overlapping them starves the services
    # their own tests depend on. Measured 2026-12-05: three consecutive remats
    # rolled back a GOOD tip on a different single cli test each time, and
    # separately three concurrent `tsc --noEmit` (two from this bridge's
    # workdir, one from driver/relay) put the box at load 10.4 while peer
    # messaging failed on a 10s token-exchange timeout. See #365.
    #
    # The bridge defers rather than the remat because the asymmetry is clear:
    # a remat is owner-driven and holds a lease, while this runs on a timer and
    # loses nothing by waiting a tick. Deliberately BEFORE any post_status —
    # leaving a `pending` behind would make a deferred SHA look like a run that
    # hung, and `pending` suppresses the retry on the next tick.
    if [[ "${HAPI_LOCAL_CI_IGNORE_DRIVER_BUSY:-0}" != "1" ]] \
        && command -v hapi-driver-status >/dev/null 2>&1; then
        # `|| driver_rc=$?` is required: hapi-driver-status signals BUSY with a
        # non-zero exit (75), and this script runs under `set -e`, so a bare
        # call would abort process_sha before it could defer or post anything.
        # Note this is the shape that is WRONG for run_sha above — there the
        # `||` would suppress errexit inside its subshell and mask a failing
        # suite. Here it is right, because this is a simple command with no
        # subshell whose internal failures need to propagate.
        local driver_rc=0
        hapi-driver-status --quiet >/dev/null 2>&1 || driver_rc=$?
        # 0 idle, 75 busy, 2 stale. Stale must NOT defer forever.
        if [[ $driver_rc -eq 75 ]]; then
            echo "[hapi-local-ci] defer $sha (driver remat busy; retrying next tick)"
            return 0
        fi
    fi

    # Do NOT "tidy" this into `run_sha "$sha" || rc=$?`. errexit suppression on
    # the left of `||` OVERRIDES the `set -e` inside run_sha's subshell, so that
    # shape silently restores the masked-failure bug with the guard line still
    # in place. Measured; see docs/tooling/local-ci.md § errexit, row 3.
    # hapi-local-ci.test.sh fails on that mutation.
    local rc=0
    set +e
    run_sha "$sha"
    rc=$?
    set -e

    if [[ $rc -eq 0 ]]; then
        post_status "$sha" success "oos-linux local Test passed"
        echo "[hapi-local-ci] PASS $sha"
        echo "$sha $(date -u +%Y-%m-%dT%H:%M:%SZ) success" >>"$STATE/history.log"
    else
        local failed_at
        failed_at="$(head -n1 "$LOGDIR/${sha}.step" 2>/dev/null || true)"
        post_status "$sha" failure \
            "oos-linux local Test failed${failed_at:+ at: $failed_at} (see $LOGDIR/${sha}.log)"
        echo "[hapi-local-ci] FAIL $sha (rc=$rc${failed_at:+, at: $failed_at})"
        echo "$sha $(date -u +%Y-%m-%dT%H:%M:%SZ) failure" >>"$STATE/history.log"
    fi
    return 0
}

main() {
    need_gh
    exec 9>"$LOCK"
    if ! flock -n 9; then
        echo "[hapi-local-ci] another run holds $LOCK — exit"
        return 0
    fi

    local sha
    while read -r sha; do
        [[ -z "$sha" ]] && continue
        process_sha "$sha"
    done < <(candidates)

    if [[ "$ONCE" == "1" || -n "$FORCE_SHA" ]]; then
        return 0
    fi
    # Interactive / long-poll mode: sleep and loop (keep the flock).
    while true; do
        sleep "${HAPI_LOCAL_CI_INTERVAL:-120}"
        while read -r sha; do
            [[ -z "$sha" ]] && continue
            process_sha "$sha"
        done < <(candidates)
    done
}

main "$@"
