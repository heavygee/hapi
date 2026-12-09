#!/usr/bin/env bash
# Unit tests for driver-remat-exit.sh refuse contract.
set -euo pipefail

LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=driver-remat-exit.sh
source "$LIB/driver-remat-exit.sh"

err="$(mktemp)"
trap 'rm -f "$err"' EXIT

set +e
driver_remat_refuse currency_ahead "local main 3 ahead of origin/main" 2>"$err"
rc=$?
set -e

[[ "$rc" -eq 75 ]] || { echo "FAIL: expected return 75, got $rc" >&2; exit 1; }
grep -q 'REMAT_EXIT=75 reason=currency_ahead' "$err" \
    || { echo "FAIL: missing REMAT_EXIT machine line" >&2; cat "$err" >&2; exit 1; }
grep -q 'detail=local main 3 ahead of origin/main' "$err" \
    || { echo "FAIL: missing detail=" >&2; cat "$err" >&2; exit 1; }
echo "OK: driver_remat_refuse returns 75 with machine line"

# compose-base refuse code
# shellcheck source=driver-remat-compose-base.sh
source "$LIB/driver-remat-compose-base.sh"
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"; rm -f "$err"' EXIT
git -C "$tmpdir" init -q
git -C "$tmpdir" config user.email t@t
git -C "$tmpdir" config user.name t
echo a >"$tmpdir/f" && git -C "$tmpdir" add f && git -C "$tmpdir" commit -q -m a
git -C "$tmpdir" branch -M main
old="$(git -C "$tmpdir" rev-parse HEAD)"
echo b >"$tmpdir/f" && git -C "$tmpdir" commit -q -am b
git -C "$tmpdir" update-ref refs/remotes/origin/main "$old"

set +e
driver_remat_validate_compose_base "$tmpdir" origin/main >/dev/null 2>"$err"
rc=$?
set -e
[[ "$rc" -eq 75 ]] || { echo "FAIL: compose-base ahead expected 75, got $rc" >&2; cat "$err" >&2; exit 1; }
grep -q 'REMAT_EXIT=75 reason=currency_ahead' "$err" \
    || { echo "FAIL: compose-base missing REMAT_EXIT" >&2; cat "$err" >&2; exit 1; }
echo "OK: compose-base currency_ahead → 75"

# preflight refuse code
# shellcheck source=build-web-preflight.sh
source "$LIB/build-web-preflight.sh"
export HAPI_BUILD_PREFLIGHT_SKIP_DROP_CACHES=1
export HAPI_BUILD_TEST_MEM_AVAILABLE_KIB=$((3 * 1024 * 1024))
export HAPI_BUILD_TEST_SWAP_USED_PCT=99
export HAPI_BUILD_TEST_SWAP_TOTAL_KIB=$((14 * 1024 * 1024))
set +e
build_web_preflight >/dev/null 2>"$err"
rc=$?
set -e
[[ "$rc" -eq 75 ]] || { echo "FAIL: preflight expected 75, got $rc" >&2; cat "$err" >&2; exit 1; }
grep -q 'REMAT_EXIT=75 reason=memory_pressure' "$err" \
    || { echo "FAIL: preflight missing REMAT_EXIT" >&2; cat "$err" >&2; exit 1; }
echo "OK: build_web_preflight memory_pressure → 75"

echo "driver-remat-exit.test.sh: all passed"
