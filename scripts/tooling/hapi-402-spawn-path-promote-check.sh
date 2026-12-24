#!/usr/bin/env bash
# hapi-402-spawn-path-promote-check — fail closed if composed soup lost the
# cross-host spawn-peer path helper (heavygee/hapi#402).
#
# WHY: git's three-way merge of cli/src/modules/spawnPeer/spawnPeer.ts drops
# origin/main's isCrossPlatformAbsolutePath / resolve-after-crossHost helpers
# even with an empty rerere cache for that file. The #402 layer currently
# restores them only because it is last in the manifest. A reorder or a later
# spawnPeer layer would silently ship the original defect: Linux→C:\ --dir
# rewritten against the caller cwd. Observing that needs a cross-host spawn to
# a foreign-OS runner, so the loss is invisible after promote.
#
# One grep. Independent of layer order. Does not require understanding the merge.
#
# Usage:
#   hapi-402-spawn-path-promote-check.sh <composed-tree>
#
# Exit: 0 helper present · 1 missing · 2 usage
set -euo pipefail

TREE="${1:-}"
if [[ -z "$TREE" || ! -d "$TREE" ]]; then
    echo "hapi-402-spawn-path-promote-check: usage: $0 <composed-tree>" >&2
    exit 2
fi

FILE="$TREE/cli/src/modules/spawnPeer/spawnPeer.ts"
SYM="isCrossPlatformAbsolutePath"

if [[ ! -f "$FILE" ]]; then
    echo "hapi-402-spawn-path-promote-check: MISSING $FILE" >&2
    echo "         composed tree has no spawnPeer.ts — #402 helper cannot be present" >&2
    exit 1
fi

if ! grep -q -- "$SYM" "$FILE"; then
    echo "hapi-402-spawn-path-promote-check: MISSING $SYM in $FILE" >&2
    echo "         composed soup dropped origin/main's cross-host spawn-peer path helper (#402)." >&2
    echo "         Do not promote. Re-apply driver/402-soup-spawn-path last, or restore the helper." >&2
    exit 1
fi

echo "hapi-402-spawn-path-promote-check: ok  $SYM in cli/src/modules/spawnPeer/spawnPeer.ts"
