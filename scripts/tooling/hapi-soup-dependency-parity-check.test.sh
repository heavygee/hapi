#!/usr/bin/env bash
# Smoke-test the dependency-key parity gate (operator-local).
#
# Case 3 is the one that keeps this gate switched on: the soup tip legitimately
# ADDS dependencies (every layer may), so only `base \ tip` may fail. A gate
# that fails honest promotes gets disabled, and then it protects nothing.
#
# Case 6 matters for a different reason: a check that cannot run must not read
# as a pass. Same rule as the registration gate next door.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHECK="$ROOT/scripts/tooling/hapi-soup-dependency-parity-check.mjs"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# A fixture repo with `base` standing in for fork main and `tip` for the
# composed soup tip.
new_fixture() {
    local d="$TMP/$1"
    rm -rf "$d"; mkdir -p "$d/shared" "$d/web" "$d/config"
    git -C "$d" init -q
    git -C "$d" config user.email t@example.com
    git -C "$d" config user.name t
    cat > "$d/package.json" <<'EOF'
{ "name": "root", "dependencies": { "zod": "^4" } }
EOF
    cat > "$d/shared/package.json" <<'EOF'
{ "name": "shared",
  "dependencies": { "mdast-util-gfm": "^3", "micromark-extension-gfm": "^4" },
  "devDependencies": { "typescript": "^5" } }
EOF
    cat > "$d/web/package.json" <<'EOF'
{ "name": "web", "dependencies": { "@elevenlabs/client": "0.13.0" } }
EOF
    git -C "$d" add -A && git -C "$d" commit -qm base
    git -C "$d" branch -M base
    git -C "$d" checkout -q -b tip
    echo "$d"
}

run_check() {
    node "$CHECK" --tree "$1" --base base --tip tip --allow "${2:-/nonexistent}" 2>&1
}

expect_pass() {
    local d="$1" label="$2" allow="${3:-}"
    local out rc=0
    out="$(run_check "$d" "$allow")" || rc=$?
    [[ $rc -eq 0 ]] || { echo "FAIL expected pass: $label (rc=$rc)" >&2; echo "$out" >&2; exit 1; }
}

expect_fail() {
    local d="$1" label="$2" needle="$3"
    local out rc=0
    out="$(run_check "$d")" || rc=$?
    [[ $rc -eq 1 ]] || { echo "FAIL expected rc=1: $label (rc=$rc)" >&2; echo "$out" >&2; exit 1; }
    grep -q "$needle" <<<"$out" || {
        echo "FAIL wrong reason: $label (want /$needle/)" >&2; echo "$out" >&2; exit 1; }
}

# 1. Tip identical to base.
d="$(new_fixture identical)"
git -C "$d" commit -q --allow-empty -m tip
expect_pass "$d" "identical tip"

# 2. The real #360 defect: tip-forward drops two deps from shared.
d="$(new_fixture dropped)"
cat > "$d/shared/package.json" <<'EOF'
{ "name": "shared", "devDependencies": { "typescript": "^5" } }
EOF
git -C "$d" commit -qam "tip drops gfm deps"
expect_fail "$d" "dropped deps" 'dependencies:mdast-util-gfm'
expect_fail "$d" "dropped deps names both" 'dependencies:micromark-extension-gfm'

# 3. Tip ADDS deps (a layer's new work) — must not fail.
d="$(new_fixture added)"
cat > "$d/web/package.json" <<'EOF'
{ "name": "web", "dependencies": { "@elevenlabs/client": "0.13.0", "three": "^0.180" } }
EOF
git -C "$d" commit -qam "tip adds three"
expect_pass "$d" "tip adds a dependency"

# 4. A version change is deliberately NOT a finding (soup pins are legitimate).
d="$(new_fixture repinned)"
cat > "$d/web/package.json" <<'EOF'
{ "name": "web", "dependencies": { "@elevenlabs/client": "0.14.0" } }
EOF
git -C "$d" commit -qam "tip repins"
expect_pass "$d" "tip repins a version"

# 5. A whole package.json missing is reported once, not per dependency.
d="$(new_fixture gone)"
rm "$d/shared/package.json"
git -C "$d" commit -qam "tip loses shared/package.json"
expect_fail "$d" "package.json absent" 'absent from the composed tip'
out="$(run_check "$d" || true)"
grep -q 'dependencies:mdast-util-gfm' <<<"$out" && {
    echo "FAIL: an absent package.json should not also list each of its deps" >&2
    echo "$out" >&2; exit 1; }

# 6. devDependencies count too (that is how the shared typescript gap reads).
d="$(new_fixture devdep)"
cat > "$d/shared/package.json" <<'EOF'
{ "name": "shared",
  "dependencies": { "mdast-util-gfm": "^3", "micromark-extension-gfm": "^4" } }
EOF
git -C "$d" commit -qam "tip drops typescript"
expect_fail "$d" "dropped devDependency" 'devDependencies:typescript'

# 7. Allow-list suppresses a known, reasoned drop.
d="$(new_fixture allowed)"
cat > "$d/shared/package.json" <<'EOF'
{ "name": "shared",
  "dependencies": { "micromark-extension-gfm": "^4" },
  "devDependencies": { "typescript": "^5" } }
EOF
git -C "$d" commit -qam "tip drops one dep"
printf '# reason required\nshared/package.json dependencies:mdast-util-gfm\n' > "$TMP/allow.txt"
expect_pass "$d" "allow-listed drop" "$TMP/allow.txt"

# 8. A base with no package.json at all must be a TOOL FAILURE, not a pass.
d="$TMP/empty"; mkdir -p "$d"
git -C "$d" init -q
git -C "$d" config user.email t@example.com
git -C "$d" config user.name t
echo hi > "$d/README.md"
git -C "$d" add -A && git -C "$d" commit -qm base
git -C "$d" branch -M base
git -C "$d" checkout -q -b tip
rc=0
out="$(node "$CHECK" --tree "$d" --base base --tip tip 2>&1)" || rc=$?
[[ $rc -eq 2 ]] || { echo "FAIL: empty base should exit 2, got $rc" >&2; echo "$out" >&2; exit 1; }
grep -q 'refusing to pass vacuously' <<<"$out" || {
    echo "FAIL: empty base should say why" >&2; echo "$out" >&2; exit 1; }

# 9. The base gains a dependency AFTER the tip was cut. The tip has not
#    absorbed it yet and is not guilty. This fired on the first live run of
#    this gate, against a tip cut before `typescript` was added to main.
d="$(new_fixture base_moved_ahead)"
git -C "$d" commit -q --allow-empty -m "tip diverges"
git -C "$d" checkout -q base
cat > "$d/web/package.json" <<'EOF'
{ "name": "web", "dependencies": { "@elevenlabs/client": "0.13.0", "brand-new-dep": "^1" } }
EOF
git -C "$d" commit -qam "base gains a dep after the tip was cut"
git -C "$d" checkout -q tip
expect_pass "$d" "base gained a dep after the tip was cut"
out="$(run_check "$d")"
grep -q 'brand-new-dep' <<<"$out" && {
    echo "FAIL: a dep the base gained post-divergence must not be reported" >&2
    echo "$out" >&2; exit 1; }

echo "PASS hapi-soup-dependency-parity-check: 9 cases"
