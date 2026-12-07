#!/usr/bin/env bash
# flaky-quarantine-gate.sh <repo-root>
#
# Shared `bun run test` replacement for BOTH the local remat gate
# (hapi-driver-rebuild.sh) and CI (.github/workflows/test.yml) — the SAME
# script, so the two gates cannot drift onto different interpretations of
# config/flaky-quarantine.yaml. See docs/tooling/flaky-quarantine.md.
#
# Only `cli` is quarantine-aware today — that is where the two seed entries
# (heavygee/hapi#273's iOS siblings are a separate `ios:` id space checked by
# ios/scripts/test-transcript.sh; #274 is the cli-side entry here) live.
# hub/web/shared/relay are NOT quarantine-aware — all four stay fully blocking.
# web additionally gets a vitest --maxWorkers cap (see run_vitest_capped below);
# that is contention control, not quarantine, and excuses no failing test.
# Extending quarantine awareness to another package is the same
# vitest-json-reporter + adapter + check sequence repeated for that package.
set -euo pipefail

REPO_ROOT="${1:?usage: flaky-quarantine-gate.sh <repo-root>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Honor an inherited $BUN (hapi-driver-rebuild.sh resolves "${BUN:-$HOME/.bun/bin/bun}"
# but does not export it — callers must pass it through explicitly, e.g.
# `BUN="$BUN" bash flaky-quarantine-gate.sh ...`). Falling back to bare `bun`
# only works when it happens to be on PATH, which the caller's own fallback
# does not guarantee (cold review, 2026-10-15).
BUN="${BUN:-bun}"

run_plain() {
    echo "Running $1 tests..."
    (cd "$REPO_ROOT/$1" && "$BUN" run test)
}

# web is vitest, like cli, so it inherited the same one-worker-per-CPU default —
# 8 on the remat box, competing with the hub and runner its own tests talk to. It
# was the only vitest package WITHOUT the cap cli has carried since 2026-12-05,
# and with 509 files it is the biggest worker pool in the repo.
#
# Measured 2026-12-07 while absorbing a 130-file layer: two consecutive remats
# rolled back a GOOD tip on ONE failing test each, a DIFFERENT one each time and
# both timing-sensitive — the exact signature documented for cli below.
#   run 1: web  src/lib/shiki-loader.test.ts                     (1 of 5807)
#   run 2: cli  cursorMcpOverlay.test.ts
#               "serializes concurrent exclude lease update"      (1 of 7010)
# Both passed on a re-run of the identical tip with no code change, and
# shiki-loader also passed in isolation. Quarantining either would be
# whack-a-mole: the next roll lands on a third test, and an entry would excuse a
# test that is not actually broken.
#
# Same percentage form and same default as cli so this travels across core
# counts. Passed via `bun run test --` rather than `bun x vitest` so the
# package's own test script remains the single definition of how web is tested.
run_vitest_capped() {
    local pkg="$1" workers="$2"
    echo "Running $pkg tests (--maxWorkers=$workers)..."
    (cd "$REPO_ROOT/$pkg" && "$BUN" run test -- --maxWorkers="$workers")
}

# 50% was not enough. Lowered to 25% after a third rollback, this one with TWO
# failures in one run (shiki-loader again + ToolGroupCard), i.e. worse rather than
# better — so the first cap was real but undersized. Confirmed applied, not
# ignored: the log shows `Running web tests (--maxWorkers=50%)` and
# `$ vitest run "--maxWorkers=50%"`.
#
# The measurement that explains it: at the moment of that run the box showed
# loadavg 5.72 / 10.00 / 9.20 on 8 cores, and the top CPU consumers were FOUR
# concurrent `claude` agent sessions plus their bun children — not vitest. So the
# dominant contention is the rest of the fleet working on the same host, which no
# worker cap can fix; the cap only stops the remat from adding 8 more workers to an
# already-saturated box.
#
# This is therefore a mitigation, not a cure. The structural fix is to run the
# suite phase when the host is quiet — the patient-drain WORKING signal in
# hapi-restart-hub already knows how to wait for other agents to go idle, and the
# remat's test phase could use the same signal instead of competing. That is a
# design change with its own semantics (a remat that waits on peers can stall
# indefinitely), so it wants deciding rather than patching. See
# docs/tooling/driver-soup.md § deferred web swap for the related gate gap.
WEB_MAX_WORKERS="${HAPI_WEB_TEST_MAX_WORKERS:-25%}"

run_plain hub
run_vitest_capped web "$WEB_MAX_WORKERS"
run_plain shared
run_plain relay

# Whole-registry health (ceiling + schema + issue-open-ness) is its OWN gate,
# run once, clearly attributed — NOT folded into the package-scoped `check`
# below. Without this split, an unrelated package's entry going bad (e.g. an
# `ios:` issue getting closed) would fail THIS cli-only run for a reason that
# has nothing to do with cli, which is exactly the cross-package coupling the
# --package flag on `check` exists to avoid. The ceiling itself is
# deliberately whole-registry (not per-package) — see flaky-quarantine.mjs.
echo "Validating quarantine registry (whole-file: ceiling + schema + issue-open)..."
if ! "$BUN" "$HERE/flaky-quarantine.mjs" validate --registry "$REPO_ROOT/config/flaky-quarantine.yaml"; then
    echo "ERROR: config/flaky-quarantine.yaml itself is invalid or over ceiling — fix the registry before any gate can trust it." >&2
    exit 1
fi

echo "Running cli tests (quarantine-aware)..."
CLI_JSON="$(mktemp -t flaky-quarantine-cli-XXXXXX.json)"
cleanup() { rm -f "$CLI_JSON" "${NORMALIZED:-}"; }
trap cleanup EXIT

# Cap the worker pool. vitest defaults to one worker per CPU, which on the
# remat box means 8 workers competing with the hub and runner this suite's own
# tests need to reach. Three consecutive remats (2026-12-05) rolled back a GOOD
# tip on 1 failing cli test out of 6941 — a DIFFERENT test each time, which is
# the signature of load, not a defect:
#   claudeImportGraph.test.ts   "Machine … is not registered on the hub"
#   linkPr.test.ts              "Test timed out in 5000ms"
#   opencodeRemoteLauncher.test "finalizes a rejected ACK-loss journal …"
# Each passed in isolation on the same tree with no code change. Quarantining
# them one at a time is whack-a-mole: the registry excused the first two and the
# third still blocked, correctly, because it is a different test. See #365.
#
# Percentage rather than a fixed count so this travels to boxes with different
# core counts. Raise via the env var if a machine has headroom (CI has no hub to
# starve); lowering it further is the lever if rollbacks persist.
#
# NOTE the `set +e` below is safe where hapi-local-ci's was not: these commands
# are `&&`-joined, so a failure short-circuits and becomes the subshell's own
# status. A newline-separated list here would silently report only the last
# command's result. See docs/tooling/local-ci.md § errexit.
# Lowered 50% -> 25% on 2026-12-07, matching web, after cli became the failing
# package twice more while web (already at 25%) passed 510/510 both times:
#   cursorMcpOverlay.test.ts        "serializes concurrent exclude lease update"
#   opencodeStorageScanner.test.ts  "keeps old structural markers…"  (15.5s run)
# Both timing-sensitive, both 1-of-7000, each a DIFFERENT test — the same load
# signature described above, now the FIFTH distinct test across five runs. The
# asymmetry was the tell: once web dropped to 25% the failures moved to the
# package still at 50%, which is what you would expect if the cause is host
# saturation rather than any individual test.
CLI_MAX_WORKERS="${HAPI_CLI_TEST_MAX_WORKERS:-25%}"
echo "  cli vitest --maxWorkers=$CLI_MAX_WORKERS (override: HAPI_CLI_TEST_MAX_WORKERS)"
set +e
(cd "$REPO_ROOT/cli" && "$BUN" run tools:unpack && "$BUN" x vitest run --maxWorkers="$CLI_MAX_WORKERS" --reporter=default --reporter=json --outputFile.json="$CLI_JSON")
VITEST_RC=$?
set -e

if [[ ! -s "$CLI_JSON" ]]; then
    echo "ERROR: cli test run produced no JSON report (a setup step likely failed before vitest ran, exit $VITEST_RC) — hard failure, not quarantine-eligible" >&2
    exit 1
fi

NORMALIZED="$(mktemp -t flaky-quarantine-results-XXXXXX.json)"
"$BUN" "$HERE/flaky-quarantine.mjs" from-vitest-json "$CLI_JSON" --package cli >"$NORMALIZED"
# --runner-exit-code: a JSON report CAN exist (vitest wrote it) while vitest
# itself still exited non-zero with zero attributable per-test failures — a
# collection/import error or zero tests discovered. Without passing this
# through, that failure mode would silently normalize to an empty results
# list and the gate would report a clean pass (cold review, 2026-10-15).
"$BUN" "$HERE/flaky-quarantine.mjs" check --results "$NORMALIZED" --package cli --registry "$REPO_ROOT/config/flaky-quarantine.yaml" --runner-exit-code "$VITEST_RC"
