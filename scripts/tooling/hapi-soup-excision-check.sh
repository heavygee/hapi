#!/usr/bin/env bash
# hapi-soup-excision-check — fail closed when a composed soup tip is MISSING
# exported symbols that exist on origin/main (which, per the standing absorb
# rule, already contains upstream/main).
#
# WHY THIS EXISTS (2026-12-21, heavygee/hapi#402)
#   Cross-host spawn-peer shipped broken on the published soup generation
#   hapi-soup-v2026.12.20-78b87c5 while the fix was present in BOTH
#   upstream/main and origin/main. Upstream fixed it on 2026-11-02 in
#   tiann/hapi#1922; the soup served a build with the fix excised.
#
#   Mechanism, traced:
#     * Two manifest layers own cli/src/modules/spawnPeer/spawnPeer.ts
#       (driver/1931-spawn-machine-delta, driver/1922-parent-stamp-delta) and
#       both are frozen at 2026-10-10 — three weeks BEFORE the upstream fix.
#     * Every remat merges origin/main AND those layers, so the layers' stale
#       copy of the file conflicts with main's newer one.
#     * Merge c0c1a3a95 (2026-12-02) resolved that conflict toward the layer:
#         parent e29d3947d (soup tip)    isCrossPlatformAbsolutePath = 0
#         parent 0cae08e23 (origin/main) isCrossPlatformAbsolutePath = 2
#         result  c0c1a3a95                                          = 0
#     * rerere (enabled, 1295 cached resolutions) then REPLAYED that discard on
#       every later remat. No conflict ever surfaced again.
#
#   Why nothing caught it:
#     * No conflict marker — rerere auto-resolved it, silently.
#     * `git log -S` does not surface merge-discarded content (needs
#       --full-history); the fix commit IS an ancestor of driver HEAD and `-S`
#       shows only the add, never a removal.
#     * hapi-sentinel-check asserts the LAYER's sentinel is present. It never
#       asks whether MAIN's content survived.
#     * hapi-soup-base-completeness-check catches impl+test pairs vanishing
#       together, not one file quietly reverting to an older copy.
#     * tsc is clean: the code compiles perfectly well without the helpers.
#
#   The general shape: A STALE LAYER THAT OWNS A FILE SILENTLY REVERTS UPSTREAM
#   FIXES TO THAT FILE, AND rerere MAKES THE REVERSION PERMANENT AND INVISIBLE.
#   Being behind never conflicts (see driver-soup.md § ALWAYS ABSORB THE GROWTH);
#   this is that failure with a cache attached.
#
# WHAT IT CHECKS
#   For every .ts/.tsx under cli/src, hub/src, shared/src, web/src that exists
#   on BOTH refs: every `export function|const|class|type|interface|enum NAME`
#   on origin/main must appear somewhere in the soup's copy of that same file.
#   A name that moved to another file still passes (we match file-scoped, then
#   fall back to a tree-wide search) — the target is EXCISION, not relocation.
#
# SELF-TEST (why this script cannot report a false zero)
#   The first census written for #402 reported "0 missing symbols" across 2400
#   files because its regex lacked re.MULTILINE — `^export` anchored to the
#   start of the whole file and matched nothing. A clean report was
#   indistinguishable from a broken probe. So this check PROVES ITSELF on a
#   known-missing symbol before trusting any result, and exits 2 if the probe
#   is blind. Never remove that.
#
# Usage:
#   hapi-soup-excision-check [--tip <ref>] [--base <ref>] [--json] [--quiet]
#
# Exit: 0 no excisions · 1 excisions found (FAIL CLOSED) · 2 probe broken/usage
set -uo pipefail

TIP="${HAPI_EXCISION_TIP:-driver/integration}"
BASE="${HAPI_EXCISION_BASE:-origin/main}"
ALLOW="${HAPI_EXCISION_ALLOW:-config/soup-excision-allow.txt}"
JSON=0; QUIET=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --tip) TIP="${2:?}"; shift 2 ;;
        --base) BASE="${2:?}"; shift 2 ;;
        --allow) ALLOW="${2:?}"; shift 2 ;;
        --json) JSON=1; shift ;;
        --quiet) QUIET=1; shift ;;
        -h|--help) sed -n '1,60p' "$0"; exit 0 ;;
        *) echo "hapi-soup-excision-check: unknown arg: $1" >&2; exit 2 ;;
    esac
done

for r in "$TIP" "$BASE"; do
    git rev-parse --verify -q "$r" >/dev/null 2>&1 || {
        echo "hapi-soup-excision-check: cannot resolve ref: $r" >&2; exit 2; }
done

export HAPI_EXCISION_TIP="$TIP" HAPI_EXCISION_BASE="$BASE" \
       HAPI_EXCISION_ALLOW="$ALLOW" HAPI_EXCISION_JSON="$JSON" \
       HAPI_EXCISION_QUIET="$QUIET"

python3 - <<'PY'
import os, re, subprocess, sys, json

TIP  = os.environ['HAPI_EXCISION_TIP']
BASE = os.environ['HAPI_EXCISION_BASE']
ALLOW= os.environ['HAPI_EXCISION_ALLOW']
AS_JSON = os.environ['HAPI_EXCISION_JSON'] == '1'
QUIET   = os.environ['HAPI_EXCISION_QUIET'] == '1'

def git(*a):
    return subprocess.run(['git', *a], capture_output=True, text=True).stdout

# re.M is load-bearing: without it `^export` anchors to the start of the whole
# blob and the probe silently finds nothing. See the SELF-TEST note above.
EXPORT = re.compile(
    r'^export\s+(?:async\s+)?(?:function|const|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)',
    re.M)

# ---- SELF-TEST: prove the probe fires before trusting any zero -------------
PROBE_SRC = "export function __excisionProbe(x: string): boolean { return !!x }\n"
if not EXPORT.findall(PROBE_SRC):
    print("hapi-soup-excision-check: PROBE BROKEN — the export regex matched "
          "nothing in a synthetic positive control. A clean report would be "
          "meaningless. Refusing to run.", file=sys.stderr)
    sys.exit(2)

allow = set()
try:
    with open(ALLOW) as fh:
        for line in fh:
            line = line.split('#', 1)[0].strip()
            if line:
                allow.add(line)
except FileNotFoundError:
    pass

PREFIXES = ('cli/src/', 'hub/src/', 'shared/src/', 'web/src/')
files = [f for f in git('ls-tree', '-r', '--name-only', BASE).split('\n')
         if f.endswith(('.ts', '.tsx')) and not f.endswith('.d.ts')
         and f.startswith(PREFIXES)]

tip_tree = None   # lazy whole-tree text, only built if a file-scoped miss occurs
def tree_text():
    global tip_tree
    if tip_tree is None:
        parts = []
        for f in git('ls-tree', '-r', '--name-only', TIP).split('\n'):
            if f.endswith(('.ts', '.tsx')) and f.startswith(PREFIXES):
                parts.append(git('show', f'{TIP}:{f}'))
        tip_tree = '\n'.join(parts)
    return tip_tree

# ---- CLASS 2: WHOLE FILES ---------------------------------------------------
# The first version of this check compared only files present on BOTH refs and
# skipped anything missing outright, calling it "a different class". That was the
# bigger class: on a FULLY ABSORBED tip it hid 5 production files, including an
# entire keyboard-shortcuts feature (chatShortcuts.ts, useChatShortcuts.ts and
# its settings/shortcuts.tsx page) plus SessionFilesPanel.tsx and
# ToolCard/codexPatch.ts. A symbol census cannot see a file that is not there.
tip_files = set(f for f in git('ls-tree', '-r', '--name-only', TIP).split('\n') if f)
base_files = set(f for f in git('ls-tree', '-r', '--name-only', BASE).split('\n') if f)
missing_files = sorted(
    f for f in (base_files - tip_files)
    if f not in allow and not f.startswith('docs/')
)

missing = {}
compared = 0
checked_syms = 0
for f in files:
    base_src = git('show', f'{BASE}:{f}')
    if not base_src:
        continue
    tip_src = git('show', f'{TIP}:{f}')
    if not tip_src:
        continue          # counted above as a whole-file excision
    compared += 1
    syms = set(EXPORT.findall(base_src))
    checked_syms += len(syms)
    gone = []
    for s in sorted(syms):
        if f'{f}:{s}' in allow or s in allow:
            continue
        if re.search(r'\b' + re.escape(s) + r'\b', tip_src):
            continue
        # Relocation is not excision: accept a tree-wide hit.
        if re.search(r'\b' + re.escape(s) + r'\b', tree_text()):
            continue
        gone.append(s)
    if gone:
        missing[f] = gone

total = sum(len(v) for v in missing.values())
prod_missing_files = [f for f in missing_files
                      if not f.endswith(('.test.ts', '.test.tsx'))]

if AS_JSON:
    print(json.dumps({'tip': TIP, 'base': BASE, 'filesCompared': compared,
                      'symbolsChecked': checked_syms,
                      'filesWithExcisions': len(missing),
                      'symbolsMissing': total, 'missing': missing,
                      'filesMissing': missing_files,
                      'productionFilesMissing': prod_missing_files}, indent=2))
elif not QUIET:
    print(f"excision-check: tip={TIP} base={BASE}")
    print(f"  files compared: {compared}   exported symbols checked: {checked_syms}")
    if missing_files:
        print(f"  MISSING FILES: {len(missing_files)} present on {BASE}, absent from {TIP} "
              f"({len(prod_missing_files)} non-test)")
        for f in missing_files:
            print(f"    {f}{'' if f.endswith(('.test.ts','.test.tsx')) else '   <- PRODUCTION'}")
    if total == 0 and not missing_files:
        print("  no excisions — every exported symbol and file on the base is present in the soup")
    elif total:
        print(f"  EXCISIONS: {len(missing)} file(s), {total} symbol(s) present on "
              f"{BASE} but ABSENT from {TIP}")
        for f, syms in missing.items():
            print(f"    {f}: {', '.join(syms)}")
        print("  A stale layer that owns a file reverts fixes to it; rerere then")
        print("  replays the discard. Re-thin the owning layer onto current main,")
        print("  or drop it if upstream now carries its content.")
elif total or missing_files:
    print(f"excision-check: {len(missing)} file(s) with {total} symbol(s) excised, "
          f"{len(missing_files)} whole file(s) missing from {TIP}")

sys.exit(1 if (total or missing_files) else 0)
PY
