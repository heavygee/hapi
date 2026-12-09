#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
# shellcheck source=driver-remat-compose-base.sh
source "$ROOT/scripts/tooling/lib/driver-remat-compose-base.sh"

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
git -C "$tmpdir" init -q
git -C "$tmpdir" config user.email t@t
git -C "$tmpdir" config user.name t
echo a >"$tmpdir/f" && git -C "$tmpdir" add f && git -C "$tmpdir" commit -q -m a
git -C "$tmpdir" branch -M main
old="$(git -C "$tmpdir" rev-parse HEAD)"
echo b >"$tmpdir/f" && git -C "$tmpdir" commit -q -am b
new="$(git -C "$tmpdir" rev-parse HEAD)"
git -C "$tmpdir" update-ref refs/remotes/origin/main "$old"

# Stale: main ahead of origin/main → refuse 75
err="$(mktemp)"
set +e
driver_remat_validate_compose_base "$tmpdir" origin/main >/dev/null 2>"$err"
ahead_rc=$?
set -e
[[ "$ahead_rc" -eq 75 ]] || { echo "FAIL: expected 75 when main ahead, got $ahead_rc" >&2; cat "$err" >&2; exit 1; }
grep -q 'REMAT_EXIT=75 reason=currency_ahead' "$err" \
    || { echo "FAIL: missing REMAT_EXIT on ahead" >&2; cat "$err" >&2; exit 1; }
echo "OK: ahead refuses with 75"

# Fresh: origin/main == main → ok
git -C "$tmpdir" update-ref refs/remotes/origin/main "$new"
out="$(driver_remat_validate_compose_base "$tmpdir" origin/main)"
[[ "$out" == Base:\ origin/main\ @* ]] || { echo "FAIL: got '$out'" >&2; exit 1; }

# Unresolved origin base → refuse 75
git -C "$tmpdir" update-ref -d refs/remotes/origin/main
set +e
driver_remat_validate_compose_base "$tmpdir" origin/main >/dev/null 2>"$err"
miss_rc=$?
set -e
[[ "$miss_rc" -eq 75 ]] || { echo "FAIL: expected 75 for missing origin/main, got $miss_rc" >&2; cat "$err" >&2; exit 1; }
rm -f "$err"

echo "driver-remat-compose-base.test.sh: all passed"
