#!/usr/bin/env bash
# Regression test for the local-CI gate's errexit contract (operator-local).
#
# This gate posts `oos-linux/test` and is the fork's ONLY pre-merge signal
# (Actions dispatch has been dead since ~Oct 8). It therefore has to be red
# when ANY suite fails, not just when the last one does.
#
# It wasn't. `process_sha` captured the exit code with `set +e` around the
# call, the subshell in `run_sha` INHERITED that, so every suite kept running
# after a failure and the subshell's status was merely the status of its last
# command (`test:cli:integration`). A typecheck or e2e failure posted green.
# Four PRs (#353, #346, #309, #300) merged carrying that green.
#
# Case 2 is the one that matters. Case 1 exists so a trivially-always-red
# implementation cannot pass this file — the first harness for this bug posted
# nothing at all in BOTH directions and briefly looked like a confirmation.
#
# This drives process_sha, NOT run_sha, on purpose. The fix needs the subshell's
# `set -e` AND a capture that is not `||` — errexit suppression on the left of
# `||` overrides the inner `set -e`. Testing run_sha alone would pass while the
# call site was silently blind. Verified by mutating the capture style on a copy:
# case 2 then reports `posted success`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${1:-$ROOT/scripts/tooling/hapi-local-ci.sh}"
SHA=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Every external the gate shells out to, stubbed. `bun typecheck` is the only
# one that can fail, under $FAIL_TYPECHECK — it stands in for "an early suite".
new_stubs() {
    local bin="$TMP/bin"
    mkdir -p "$bin"
    cat > "$bin/bun" <<'EOF'
#!/usr/bin/env bash
case "$1" in typecheck) exit ${FAIL_TYPECHECK:-0};; *) exit 0;; esac
EOF
    cat > "$bin/git" <<'EOF'
#!/usr/bin/env bash
case "$1" in clone) mkdir -p "${@: -1}"; exit 0;; *) exit 0;; esac
EOF
    # Record posted commit statuses; answer status READS with nothing, so the
    # gate treats the SHA as unseen.
    cat > "$bin/gh" <<EOF
#!/usr/bin/env bash
if [[ "\$*" == *"-X POST"* ]]; then printf '%s\n' "\$*" >> "$TMP/statuses.txt"; fi
exit 0
EOF
    # MUST be stubbed, not inherited: the real one reports this machine's live
    # remat state, which would make these cases pass or fail depending on
    # whether a rebuild happens to be running.
    cat > "$bin/hapi-driver-status" <<'EOF'
#!/usr/bin/env bash
exit ${DRIVER_STATUS_RC:-0}
EOF
    for n in bunx docker node; do printf '#!/usr/bin/env bash\nexit 0\n' > "$bin/$n"; done
    chmod +x "$bin"/*
}

# Drive the REAL process_sha. Echoes the state of the last status it posted.
run_gate() {
    local fail_typecheck="$1"
    local driver_status_rc="${2:-0}"
    rm -rf "$TMP/root" "$TMP/state"
    mkdir -p "$TMP/root" "$TMP/state"
    : > "$TMP/statuses.txt"
    (
        export PATH="$TMP/bin:$PATH"
        export HAPI_LOCAL_CI_ROOT="$TMP/root"
        export HAPI_LOCAL_CI_STATE="$TMP/state"
        export HAPI_LOCAL_CI_SKIP_E2E=1
        export FAIL_TYPECHECK="$fail_typecheck"
        export DRIVER_STATUS_RC="$driver_status_rc"
        # Source the gate minus its trailing `main "$@"` so we can call one
        # function. `set --` first: `source` passes OUR positional args to it,
        # and its arg parser exits 2 on "unknown arg".
        head -n -1 "$SCRIPT" > "$TMP/lib.sh"
        set --
        # shellcheck disable=SC1090
        source "$TMP/lib.sh"
        FORCE_SHA="$SHA"
        DRY=0
        process_sha "$SHA"
    ) >"$TMP/out.txt" 2>&1
    # `|| true` is required, not defensive: the defer case posts NOTHING, so
    # grep exits 1, and under `set -euo pipefail` that kills this script with
    # no output at all. Cost ten minutes to spot the first time.
    grep -o 'state=[a-z]*' "$TMP/statuses.txt" 2>/dev/null | tail -n1 | cut -d= -f2 || true
}

new_stubs

# Case 1 (control): every suite passes -> green. Guards against always-red.
got="$(run_gate 0)"
[[ "$got" == success ]] || {
    echo "FAIL control: all suites pass should post success, got '${got:-<nothing>}'" >&2
    cat "$TMP/out.txt" >&2; exit 1
}

# Case 2: an EARLY suite fails while later ones would pass -> must be red.
got="$(run_gate 1)"
[[ "$got" == failure ]] || {
    echo "FAIL errexit: typecheck failed but gate posted '${got:-<nothing>}'" >&2
    echo "  a failing early suite must not be masked by a later passing one" >&2
    cat "$TMP/out.txt" >&2; exit 1
}

# The failure description should name the suite, so a red status is actionable
# without opening the log.
grep -q 'at: typecheck' "$TMP/statuses.txt" || {
    echo "FAIL: failure status should name the failing step (want /at: typecheck/)" >&2
    cat "$TMP/statuses.txt" >&2; exit 1
}

# Case 4: a driver remat holds the stack (hapi-driver-status 75) -> defer with
# NO status posted at all. Posting `pending` and then not running would be worse
# than not deferring: `pending` suppresses the retry on the next tick, so the
# SHA would sit unexamined forever.
got="$(run_gate 0 75)"
[[ -z "$got" ]] || {
    echo "FAIL defer: driver busy should post NOTHING, got '$got'" >&2
    cat "$TMP/out.txt" >&2; exit 1
}
grep -q 'defer' "$TMP/out.txt" || {
    echo "FAIL defer: should say it deferred" >&2; cat "$TMP/out.txt" >&2; exit 1; }

# Case 5: a STALE driver lock (exit 2) must NOT defer — otherwise one stale
# lockfile silently stops the fork's only pre-merge gate indefinitely.
got="$(run_gate 0 2)"
[[ "$got" == success ]] || {
    echo "FAIL stale: driver-status 2 (stale) should still run, got '${got:-<nothing>}'" >&2
    cat "$TMP/out.txt" >&2; exit 1
}

echo "PASS hapi-local-ci: errexit red-on-early-failure, suite named, defers to remat, ignores stale lock"
