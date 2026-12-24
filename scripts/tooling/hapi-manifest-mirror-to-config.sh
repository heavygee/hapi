#!/usr/bin/env bash
# One-way mirror: repo config/driver-manifest.yaml → ~/.config/hapi/driver-manifest.yaml
# The repo file is the recipe; ~/.config is a generated runtime copy (not the editor of truth).
set -euo pipefail

# Resolve through symlinks: ~/.local/bin/hapi-manifest-mirror-to-config is a
# symlink into this repo, and BASH_SOURCE[0] is the SYMLINK path when invoked by
# the installed name. Without readlink -f, SCRIPT_DIR becomes ~/.local/bin and
# the source below fails with "lib/hapi-manifest-path.sh: No such file or
# directory" — the script only worked when called by its real path. Found
# 2026-12-22 when a sanctioned remirror step could not run at all.
SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
# shellcheck source=lib/hapi-manifest-path.sh
source "$SCRIPT_DIR/lib/hapi-manifest-path.sh"

PRIMARY="${HAPI_PRIMARY:-$HOME/coding/hapi}"
SRC="$PRIMARY/config/driver-manifest.yaml"
DEST="${HOME}/.config/hapi/driver-manifest.yaml"

if [[ ! -f "$SRC" ]]; then
    echo "ERROR: repo manifest missing: $SRC" >&2
    exit 1
fi

mkdir -p "$(dirname "$DEST")"
if [[ -f "$DEST" ]]; then
    cp -a "$DEST" "${DEST}.bak.$(date -u +%Y%m%dT%H%M%SZ)"
fi
cp "$SRC" "$DEST"
echo "Mirrored recipe → $DEST"
echo "  source: $SRC"
echo "  layers: $(grep -c '^  - branch:' "$DEST" || echo 0) active"
