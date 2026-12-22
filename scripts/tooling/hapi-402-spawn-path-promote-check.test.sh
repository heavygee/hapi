#!/usr/bin/env bash
# hapi-402-spawn-path-promote-check — every check must be able to go red.
#
# The composed soup drops origin/main's cross-host spawn-peer helpers on every
# auto-merge of cli/src/modules/spawnPeer/spawnPeer.ts. Survival currently
# depends on driver/402-soup-spawn-path remaining last. This gate greps the
# composed tree and must fail closed when the helper is gone, regardless of
# layer order.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
S="$DIR/hapi-402-spawn-path-promote-check.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); }; bad(){ FAIL=$((FAIL+1)); echo "FAIL: $1" >&2; }

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
TREE="$WORK/tree"
mkdir -p "$TREE/cli/src/modules/spawnPeer"

write_spawn() { printf '%s\n' "$1" > "$TREE/cli/src/modules/spawnPeer/spawnPeer.ts"; }

run() { bash "$S" "$TREE" 2>&1; }

# 1. helper present -> pass
write_spawn 'export function isCrossPlatformAbsolutePath(value: string): boolean { return true }'
if out="$(run)"; then rc=0; else rc=$?; fi
[[ "$rc" == "0" ]] && ok || bad "present helper should exit 0 (got $rc): $out"

# 2. helper absent (the live soup defect) -> red
write_spawn 'const directory = resolvePath(options.cwd, rawDirectory)'
if out="$(run)"; then bad "missing helper must exit non-zero: $out"; else ok; fi
printf '%s' "$out" | grep -q "isCrossPlatformAbsolutePath" && ok || bad "missing helper did not name the symbol: $out"

# 3. file gone -> red (merge deleted spawnPeer.ts)
rm -f "$TREE/cli/src/modules/spawnPeer/spawnPeer.ts"
if out="$(run)"; then bad "missing spawnPeer.ts must exit non-zero: $out"; else ok; fi

# 4. no tree argument -> usage error
if bash "$S" >/dev/null 2>&1; then bad "missing tree arg must not pass"; else ok; fi
if bash "$S" >/dev/null 2>&1; then rc=0; else rc=$?; fi
[[ "$rc" == "2" ]] && ok || bad "missing tree arg should exit 2 (got $rc)"

# 5. rebuild wires the check BEFORE promote (fail closed, live tip unchanged)
REBUILD="$DIR/hapi-driver-rebuild.sh"
if grep -q 'hapi-402-spawn-path-promote-check.sh' "$REBUILD"; then ok; else bad "rebuild does not invoke the #402 promote check"; fi
# The call must sit above the promote, not in the post-promote --verify block.
check_line="$(grep -n 'hapi-402-spawn-path-promote-check.sh' "$REBUILD" | head -1 | cut -d: -f1)"
promote_line="$(grep -n 'Promoting live tip' "$REBUILD" | head -1 | cut -d: -f1)"
if [[ -n "$check_line" && -n "$promote_line" && "$check_line" -lt "$promote_line" ]]; then
    ok
else
    bad "402 check line $check_line is not before promote line $promote_line"
fi

echo "hapi-402-spawn-path-promote-check: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
