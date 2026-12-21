#!/usr/bin/env bash
# hapi-soup-stale-layer-guard — the #406 guard: composes #405's per-layer
# footprint with #402's per-symbol presence check, PLUS a signature compare
# that neither half catches on its own.
#
# WHY THIS EXISTS (heavygee/hapi#406, part of the absorb-pain programme —
# see docs/tooling/absorb-pain-map.md §3.5)
#   #405 (hapi-soup-layer-footprint.sh) answers "which files does this layer
#   own." hapi-soup-excision-check.sh answers "which exported symbols on
#   origin/main are missing from the tip." Composed — for each file in a
#   layer's TRUE footprint, which of origin/main's exported symbols survive
#   in the tip — you get ATTRIBUTION: not "60 symbols missing" but "THIS
#   layer owns THIS missing symbol." That composition is this script.
#
#   A blob-equality check ("does the tip's copy match the layer's stale copy
#   or main's new one") was prototyped and REJECTED — on cli/src/modules/
#   spawnPeer/spawnPeer.ts the tip's blob matches NEITHER parent, because the
#   merge produced genuinely blended content (most of main came through, only
#   the helpers were dropped). Blob equality reads a 3-way-merged file as
#   "fine." Symbol presence catches it.
#
#   SIGNATURE MISMATCH — the gap symbol presence alone does not close.
#   Measured 2026-12-21 on web/src/components/NewSession/preferences.ts,
#   resolvePreferredLaunchSettings:
#     origin/main:  (agent, preferred,            hubPermissionMode?) : ResolvedLaunchSettings
#     SERVING tip:  (agent, preferred, legacyYolo, hubPermissionMode?) : PreferredLaunchSettings
#   The symbol name exists on BOTH sides — a presence check passes. But
#   `legacyYolo` is inserted as a POSITIONAL parameter before
#   `hubPermissionMode`, and the return type narrowed. Each side type-checks
#   alone; a future merge that brings main's call sites onto the tip's
#   signature binds a PermissionMode string into a boolean|null slot,
#   silently. No existing check sees this — hence this script's third pass:
#   for every symbol present on both sides, compare parameter COUNT and
#   normalized return-type text; flag a mismatch even though nothing is
#   "missing."
#
#   COSMETIC-ALIAS HEURISTIC — not every missing symbol is a loss. Measured
#   same day on hub/src/sync/rpcGateway.ts: origin/main's
#   `RpcListPiSessionsResponse` is `export type X = Y` where Y is itself an
#   exported, present, in-use symbol on the tip. That is a renamed alias, not
#   a dropped capability. A guard that cries wolf on alias losses gets
#   switched off, and then it isn't there for the real class. So: if a
#   missing symbol's origin/main definition is a direct single-identifier
#   type alias AND that right-hand identifier is present in the tip tree,
#   classify it COSMETIC, out of the confirmed count, but still reported.
#
# WHAT THIS SCRIPT DOES NOT DO (state the hole, don't let green imply it)
#   Symbol + signature presence is not BEHAVIOUR. #402's own shape was a
#   `resolve()` call moved BEFORE machine resolution — had the three helpers
#   survived under the same names with the same signatures and the call
#   order still wrong, every pass in this script would read clean. That
#   blind spot belongs to #407's behaviour probes, not here.
#
# Usage:
#   hapi-soup-stale-layer-guard.sh --layer <branch> [--tip <ref>] [--base <ref>] [--json]
#
# Exit: 0 ran (check JSON/text for findings — this does NOT fail closed on a
#       finding; it is a report, #406's design can wire a threshold later) ·
#       1 usage/resolve error · 2 self-test failed
set -uo pipefail

TIP="${HAPI_GUARD_TIP:-driver/integration}"
BASE="${HAPI_GUARD_BASE:-origin/main}"
LAYER=""
AS_JSON=0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --layer) LAYER="${2:?}"; shift 2 ;;
        --tip) TIP="${2:?}"; shift 2 ;;
        --base) BASE="${2:?}"; shift 2 ;;
        --json) AS_JSON=1; shift ;;
        -h|--help) sed -n '1,45p' "$0"; exit 0 ;;
        *) echo "hapi-soup-stale-layer-guard: unknown arg: $1" >&2; exit 1 ;;
    esac
done

[ -n "$LAYER" ] || { echo "hapi-soup-stale-layer-guard: --layer required" >&2; exit 1; }

FOOTPRINT_JSON=$("$SCRIPT_DIR/hapi-soup-layer-footprint.sh" --layer "$LAYER" --tip "$TIP" --json 2>/dev/null)
[ -n "$FOOTPRINT_JSON" ] || {
    echo "hapi-soup-stale-layer-guard: footprint tool failed for $LAYER" >&2; exit 1; }

export HAPI_GUARD_TIP="$TIP" HAPI_GUARD_BASE="$BASE" HAPI_GUARD_LAYER="$LAYER" \
       HAPI_GUARD_FOOTPRINT_JSON="$FOOTPRINT_JSON" HAPI_GUARD_AS_JSON="$AS_JSON"

python3 - <<'PY'
import os, re, subprocess, sys, json

TIP = os.environ['HAPI_GUARD_TIP']
BASE = os.environ['HAPI_GUARD_BASE']
LAYER = os.environ['HAPI_GUARD_LAYER']
AS_JSON = os.environ['HAPI_GUARD_AS_JSON'] == '1'
footprint = json.loads(os.environ['HAPI_GUARD_FOOTPRINT_JSON'])

def git(*a):
    return subprocess.run(['git', *a], capture_output=True, text=True).stdout

EXPORT = re.compile(
    r'^export\s+(?:async\s+)?(?:function|const|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)',
    re.M)
TYPE_ALIAS = re.compile(
    r'^export\s+type\s+[A-Za-z_$][\w$]*\s*=\s*([A-Za-z_$][\w$]*)\s*$', re.M)
FUNC_DECL = re.compile(
    r'export\s+(?:async\s+)?function\s+' + r'(?P<name>NAME_PLACEHOLDER)' + r'\s*(?:<[^>]*>)?\s*\(')

def strip_noise(src):
    """Blank out comment and string-literal CONTENT (keep length/newlines) so
    stray parens/commas inside a comment or string can't fool the balanced-
    paren scanner. Bug found on web/src/components/NewSession/index.tsx: a
    JSDoc comment inside a destructured param type ("...Codex duplicate-merge
    redirect...which `onSuccess` also covers...") was read as literal
    parameter names ('Codex', 'or', 'which'), reporting a false signature
    mismatch for NewSession(). Comments are not code; never scan them as code.
    """
    out = []
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c == '/' and i + 1 < n and src[i + 1] == '*':
            end = src.find('*/', i + 2)
            end = n if end == -1 else end + 2
            out.append(''.join(ch if ch == '\n' else ' ' for ch in src[i:end]))
            i = end
            continue
        if c == '/' and i + 1 < n and src[i + 1] == '/':
            end = src.find('\n', i)
            end = n if end == -1 else end
            out.append(' ' * (end - i))
            i = end
            continue
        if c in ('"', "'", '`'):
            quote = c
            j = i + 1
            while j < n and src[j] != quote:
                j += 2 if src[j] == '\\' else 1
            j = min(j + 1, n)
            inner = src[i + 1:j - 1] if j - 1 > i else ''
            out.append(quote + ''.join(ch if ch == '\n' else ' ' for ch in inner) + (quote if j - 1 > i else ''))
            i = j
            continue
        out.append(c)
        i += 1
    return ''.join(out)

def balanced_span(src, open_pos, open_ch='(', close_ch=')'):
    """From src[open_pos] == open_ch, return (start, end) of the matching close, end exclusive."""
    depth = 0
    for i in range(open_pos, len(src)):
        if src[i] == open_ch:
            depth += 1
        elif src[i] == close_ch:
            depth -= 1
            if depth == 0:
                return open_pos, i + 1
    return open_pos, len(src)

def extract_function_signature(src, name):
    """Best-effort: first `export function NAME(` in src -> (param_count, params_text, return_type_text) or None."""
    src = strip_noise(src)
    pattern = re.compile(r'export\s+(?:async\s+)?function\s+' + re.escape(name) + r'\s*(?:<[^>]*>)?\s*\(')
    m = pattern.search(src)
    if not m:
        return None
    open_paren = src.index('(', m.end() - 1)
    _, close = balanced_span(src, open_paren)
    params_text = src[open_paren + 1:close - 1]
    # split params at depth-0 commas
    depth = 0
    parts = []
    cur = ''
    for ch in params_text:
        if ch in '([{<':
            depth += 1
        elif ch in ')]}>':
            depth -= 1
        if ch == ',' and depth == 0:
            parts.append(cur.strip())
            cur = ''
        else:
            cur += ch
    if cur.strip():
        parts.append(cur.strip())
    param_count = len([p for p in parts if p])
    param_names = [re.match(r'[A-Za-z_$][\w$]*', p).group(0) if re.match(r'[A-Za-z_$][\w$]*', p) else p
                   for p in parts if p]
    # return type: text from close-paren to the first depth-0 `{`
    rest = src[close:]
    depth2 = 0
    ret_chars = []
    for ch in rest:
        if ch == '{' and depth2 == 0:
            break
        if ch in '([<':
            depth2 += 1
        elif ch in ')]>':
            depth2 -= 1
        ret_chars.append(ch)
    return_type = ''.join(ret_chars).lstrip(':').strip()
    return_type = re.sub(r'\s+', ' ', return_type)
    param_decls = [p for p in parts if p]
    return {'paramCount': param_count, 'paramNames': param_names, 'returnType': return_type,
            'paramDecls': param_decls}

def param_type_text(decl):
    """From a raw parameter declaration ('includeLocalPermissions?: boolean = false'),
    return the normalized type annotation text, or None if there isn't one (e.g. a bare
    destructured object with no type, or a param with no annotation at all)."""
    depth = 0
    cut = len(decl)
    for i, ch in enumerate(decl):
        if ch in '([{<':
            depth += 1
        elif ch in ')]}>':
            depth -= 1
        elif ch == '=' and depth == 0:
            cut = i
            break
    decl = decl[:cut]
    depth = 0
    colon = None
    for i, ch in enumerate(decl):
        if ch in '([{<':
            depth += 1
        elif ch in ')]}>':
            depth -= 1
        elif ch == ':' and depth == 0:
            colon = i
            break
    if colon is None:
        return None
    return re.sub(r'\s+', ' ', decl[colon + 1:]).strip()

SIMPLE_IDENTIFIER = re.compile(r'^[A-Za-z_$][\w$]*$')

def positional_type_analysis(main_sig, tip_sig):
    """For a confirmed signature mismatch, walk BOTH param lists position-by-position
    (not by name) and flag positions where the name changed but the TYPE is identical
    AND the old name was genuinely DISPLACED (still exists elsewhere in the other
    side's list), not just renamed in place.

    THE DANGEROUS SHAPE (cbd1073e, buildHookSettings): includePreToolUse (boolean) is
    inserted at the exact slot includeLocalPermissions (boolean) used to occupy, and
    includeLocalPermissions still exists — just moved to the end. A positional call
    written against one side type-checks against the other side too: same type,
    wrong meaning, no compiler error, ever.

    TWO FALSE POSITIVES CAUGHT BUILDING THIS, both real, both on the first sweep:
    1. errorBodyForMessage(body, contentType) -> (bodyText, contentType, maxLen): name
       differs at position 0 (body/bodyText), type matches (string/string) — looked
       "silent" under the naive rule. But 'body' does not exist ANYWHERE in the tip's
       param list: it was renamed in place, not displaced by a different parameter.
       Same role, same slot, just a new name. Not a hazard. Added the displacement
       check: only dangerous if the OLD name still exists elsewhere in the NEW list
       (proving something else now sits where it used to be) or vice versa.
    2. MessageActions({ align, copyText, ..., messageElementId, ... }: Props) -> adds
       a `messageId` field inside the SAME single destructured object param. paramCount
       is 1 on both sides; the "name" at position 0 is the whole destructuring block,
       which differs textually, so it tripped the same-type/different-name rule even
       though destructured props are matched BY FIELD NAME, not by position — there is
       no positional risk here at all. Added: skip any position where either side's
       "name" is not a bare identifier (starts with `{`/`[` -> destructuring pattern).

    Contrast resolvePreferredLaunchSettings: the shifted slot holds PermissionMode on
    one side and boolean|null on the other — a merge that brings one side's call
    pattern onto the other's order is a TYPE ERROR there, caught at compile time.
    """
    rows = []
    n = min(len(main_sig['paramNames']), len(tip_sig['paramNames']))
    for i in range(n):
        mn, tn = main_sig['paramNames'][i], tip_sig['paramNames'][i]
        if mn == tn:
            continue
        if not (SIMPLE_IDENTIFIER.match(mn) and SIMPLE_IDENTIFIER.match(tn)):
            continue   # destructured param — name-based, not positional; no risk here
        displaced = (mn in tip_sig['paramNames'][:i] + tip_sig['paramNames'][i + 1:] or
                     tn in main_sig['paramNames'][:i] + main_sig['paramNames'][i + 1:])
        mt = param_type_text(main_sig['paramDecls'][i])
        tt = param_type_text(tip_sig['paramDecls'][i])
        silent = displaced and mt is not None and tt is not None and mt == tt
        rows.append({'position': i, 'mainName': mn, 'tipName': tn,
                     'mainType': mt, 'tipType': tt, 'displaced': displaced,
                     'silentTypeMatch': silent})
    return rows

# ---- SELF-TEST ---------------------------------------------------------
def run_self_test():
    probe_main = "export function probeFn(a: string, b?: number): boolean { return true }\n"
    probe_tip_same = "export function probeFn(a: string, b?: number): boolean { return true }\n"
    probe_tip_diff = "export function probeFn(a: string, extra: boolean, b?: number): string { return 'x' }\n"

    sig_main = extract_function_signature(probe_main, 'probeFn')
    sig_same = extract_function_signature(probe_tip_same, 'probeFn')
    sig_diff = extract_function_signature(probe_tip_diff, 'probeFn')

    if sig_main is None or sig_same is None or sig_diff is None:
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — signature extractor found nothing "
              "in a synthetic positive control. Refusing to run.", file=sys.stderr)
        sys.exit(2)
    if sig_main == sig_diff:
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — extractor could not tell apart "
              "a 2-param/boolean-return function from a 3-param/string-return one. "
              f"main={sig_main} diff={sig_diff}", file=sys.stderr)
        sys.exit(2)
    if sig_main != sig_same:
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — extractor reported two IDENTICAL "
              f"signatures as different. main={sig_main} same={sig_same}", file=sys.stderr)
        sys.exit(2)

    alias_src = "export type AliasName = RealName\n"
    alias_m = TYPE_ALIAS.search(alias_src)
    if not alias_m or alias_m.group(1) != 'RealName':
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — alias-detection regex did not "
              "fire on a synthetic positive control. Refusing to run.", file=sys.stderr)
        sys.exit(2)

    # Relocation must require an EXPORTED declaration, not any textual
    # occurrence. Bug found live on spawnHappyCLI.ts: a private, non-exported
    # same-named helper in an unrelated file made a genuinely excised export
    # read as "relocated." Prove the exported-names set tells them apart.
    exported_elsewhere = "export function relocatedProbe() { return 1 }\n"
    private_elsewhere = "function relocatedProbe() { return 1 }\n"
    if 'relocatedProbe' not in set(EXPORT.findall(exported_elsewhere)):
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — exported-name set missed an "
              "actually-exported synthetic symbol. Refusing to run.", file=sys.stderr)
        sys.exit(2)
    if 'relocatedProbe' in set(EXPORT.findall(private_elsewhere)):
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — exported-name set counted a "
              "PRIVATE (non-exported) synthetic symbol as exported. This is exactly the bug "
              "that made isCrossPlatformAbsolutePath read as relocated when it was excised.",
              file=sys.stderr)
        sys.exit(2)

    # strip_noise must neutralize a comment's stray parens/commas. Bug found
    # live on NewSession(): a JSDoc comment inside a destructured param type
    # was read as literal parameter names ('Codex', 'or', 'which').
    noisy = "export function noisyProbe(a: string, /* a note (X, Y, Z) about things */ b: number): void {}\n"
    noisy_sig = extract_function_signature(noisy, 'noisyProbe')
    if noisy_sig is None or noisy_sig['paramCount'] != 2:
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — a comment containing parens/commas "
              f"corrupted the parameter count: {noisy_sig}. Refusing to run.", file=sys.stderr)
        sys.exit(2)

    # Positional type-compat: the silent/detectable/benign-rename/destructured split.
    # Each fixture below is modeled on a REAL case this script misjudged on the first
    # sweep, not a hypothetical.

    # 1. TRUE DISPLACEMENT (buildHookSettings shape) — the old name reappears
    # elsewhere in the new list, proving something else now occupies its slot.
    disp_main = "export function dispProbe(a: string, includeLocalPermissions?: boolean, c?: string): void {}\n"
    disp_tip = "export function dispProbe(a: string, includePreToolUse?: boolean, c?: string, includeLocalPermissions?: boolean): void {}\n"
    dpm = extract_function_signature(disp_main, 'dispProbe')
    dpt = extract_function_signature(disp_tip, 'dispProbe')
    disp_rows = positional_type_analysis(dpm, dpt)
    if not any(r['silentTypeMatch'] for r in disp_rows):
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — missed a true-displacement silent "
              f"case (the buildHookSettings shape). rows={disp_rows}", file=sys.stderr)
        sys.exit(2)

    # 2. BENIGN RENAME (errorBodyForMessage shape) — name changes but the OLD name
    # does not exist anywhere else in the new list. Same role, new label, not a hazard.
    # Caught this as a false positive on driver/1607-project-group-menu et al. before
    # adding the displacement check.
    ren_main = "export function renProbe(body: string, contentType: string): void {}\n"
    ren_tip = "export function renProbe(bodyText: string, contentType: string, maxLen = 300): void {}\n"
    rnm = extract_function_signature(ren_main, 'renProbe')
    rnt = extract_function_signature(ren_tip, 'renProbe')
    ren_rows = positional_type_analysis(rnm, rnt)
    if any(r['silentTypeMatch'] for r in ren_rows):
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — flagged a benign in-place rename "
              f"(errorBodyForMessage shape) as a silent hazard. rows={ren_rows}", file=sys.stderr)
        sys.exit(2)

    # 3. DESTRUCTURED PARAM (MessageActions shape) — single object param, fields
    # added inside it. paramCount is 1 on both sides; there is no positional risk
    # at all because destructured props are matched by field name, not position.
    # Caught this as a false positive on driver/384-bridge-2891 before adding the
    # simple-identifier guard.
    destr_main = "export function destrProbe({ align, onBranch }: Props): void {}\n"
    destr_tip = "export function destrProbe({ align, messageId, onBranch }: Props): void {}\n"
    dm2 = extract_function_signature(destr_main, 'destrProbe')
    dt2 = extract_function_signature(destr_tip, 'destrProbe')
    destr_rows = positional_type_analysis(dm2, dt2)
    if destr_rows:
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — flagged a destructured single-param "
              f"component (MessageActions shape) as having positional risk. rows={destr_rows}",
              file=sys.stderr)
        sys.exit(2)

    # 4. TYPE-DETECTABLE (resolvePreferredLaunchSettings shape) — displaced AND
    # type-incompatible, so it would surface as a compile error, not silently.
    detect_main = "export function detectProbe(a: string, mode?: string, b?: string): void {}\n"
    detect_tip = "export function detectProbe(a: string, legacy?: boolean, b?: string, mode?: string): void {}\n"
    dm = extract_function_signature(detect_main, 'detectProbe')
    dt = extract_function_signature(detect_tip, 'detectProbe')
    drows = positional_type_analysis(dm, dt)
    if any(r['silentTypeMatch'] for r in drows):
        print("hapi-soup-stale-layer-guard: SELF-TEST FAILED — positional analysis called a "
              f"string-vs-boolean displaced position 'silent'. rows={drows}", file=sys.stderr)
        sys.exit(2)

    print("self-test: signature extractor distinguishes same vs different; alias regex fires; "
          "exported-only relocation check rejects private same-named helpers; comment noise "
          "does not corrupt param counts; positional analysis separates true displacement from "
          "benign rename and ignores destructured params — probe proven", file=sys.stderr)

run_self_test()

method = footprint['method']
base = footprint['base']
files = footprint['files']

missing_confirmed = {}   # file -> [symbols]
missing_cosmetic = {}    # file -> [symbols]
signature_mismatches = {}  # file -> [{symbol, main, tip}]
files_checked = 0
symbols_checked = 0

# EXPORTED names only, not "this text occurs somewhere." Bug found on
# cli/src/modules/spawnPeer/spawnPeer.ts: origin/main's exported
# isCrossPlatformAbsolutePath reads as "relocated" because
# cli/src/utils/spawnHappyCLI.ts has an UNRELATED, non-exported, private
# helper with the same name — a coincidence, not a capability move. Nothing
# outside that file can import a non-exported name under it, so a plain
# substring match is not evidence of relocation.
#
# ONE `git cat-file --batch` call, not one `git show` per file. The repo has
# 3178 .ts/.tsx files on the tip; a per-file `git show` subprocess loop timed
# out past 2 minutes on a single layer. Byte-exact slicing (not text=True)
# because git's reported object size is in bytes and a naive str-decode
# first would misalign on any file with multi-byte (non-ASCII) characters.
tip_exported_cache = None
def tip_exported_names():
    global tip_exported_cache
    if tip_exported_cache is not None:
        return tip_exported_cache
    ls = subprocess.run(['git', 'ls-tree', '-r', TIP], capture_output=True, text=True).stdout
    blobs = []
    for line in ls.split('\n'):
        if not line or '\t' not in line:
            continue
        meta, path = line.split('\t', 1)
        if path.endswith(('.ts', '.tsx')):
            blobs.append(meta.split()[2])
    names = set()
    if blobs:
        proc = subprocess.run(['git', 'cat-file', '--batch'],
                               input=('\n'.join(blobs) + '\n').encode(), capture_output=True)
        data = proc.stdout
        pos = 0
        for _ in blobs:
            nl = data.index(b'\n', pos)
            _, _, size_s = data[pos:nl].decode().split()
            size = int(size_s)
            content_start = nl + 1
            content = data[content_start:content_start + size].decode('utf-8', errors='replace')
            names.update(EXPORT.findall(content))
            pos = content_start + size + 1
    tip_exported_cache = names
    return tip_exported_cache

for path in files:
    if not path.endswith(('.ts', '.tsx')):
        continue
    base_src = git('show', f'{BASE}:{path}')
    if not base_src:
        continue
    tip_src = git('show', f'{TIP}:{path}')
    if not tip_src:
        continue   # whole-file excision is #405/#406's sibling check (hapi-soup-excision-check), not here
    files_checked += 1
    syms = sorted(set(EXPORT.findall(base_src)))
    symbols_checked += len(syms)
    for s in syms:
        present_in_file = re.search(r'\b' + re.escape(s) + r'\b', tip_src) is not None
        if not present_in_file:
            if s in tip_exported_names():
                continue   # relocated (still exported somewhere), not excised
            # Missing. Check cosmetic-alias heuristic: is BASE's definition of s a
            # direct single-identifier type alias whose target survives on TIP?
            alias_target = None
            for am in TYPE_ALIAS.finditer(base_src):
                decl_line_start = base_src.rfind('\n', 0, am.start()) + 1
                decl = base_src[decl_line_start:am.end()]
                if re.search(r'^export\s+type\s+' + re.escape(s) + r'\b', decl):
                    alias_target = am.group(1)
                    break
            if alias_target and alias_target in tip_exported_names():
                missing_cosmetic.setdefault(path, []).append(s)
            else:
                missing_confirmed.setdefault(path, []).append(s)
            continue
        # Present on both — signature compare, functions only.
        main_sig = extract_function_signature(base_src, s)
        tip_sig = extract_function_signature(tip_src, s)
        # Scope: param COUNT/ORDER and return type only — not inline type changes at a
        # stable name (e.g. an object param's type gaining a field with the same name
        # at the same position). That's a real change but not THIS hazard: no name
        # moved, so there is no positional rebinding risk. Comparing full paramDecls
        # (raw text, used only for positional_type_analysis's type lookup) flagged
        # paintDisplayLinks/NewSession here on pure type-annotation growth with
        # identical names/order — out of scope, would have been noise in every sweep.
        sig_changed = (main_sig is not None and tip_sig is not None and
                       (main_sig['paramCount'], main_sig['paramNames'], main_sig['returnType']) !=
                       (tip_sig['paramCount'], tip_sig['paramNames'], tip_sig['returnType']))
        if sig_changed:
            positional = positional_type_analysis(main_sig, tip_sig)
            silent = any(r['silentTypeMatch'] for r in positional)
            signature_mismatches.setdefault(path, []).append({
                'symbol': s, 'main': main_sig, 'tip': tip_sig,
                'positionalAnalysis': positional, 'silent': silent,
            })

silent_mismatches = sum(1 for items in signature_mismatches.values() for it in items if it['silent'])
detectable_mismatches = sum(len(v) for v in signature_mismatches.values()) - silent_mismatches

result = {
    'layer': LAYER, 'tip': TIP, 'base_ref': BASE, 'footprintMethod': method,
    'footprintBase': base, 'filesChecked': files_checked, 'symbolsChecked': symbols_checked,
    'confirmedMissing': missing_confirmed, 'cosmeticAliasMissing': missing_cosmetic,
    'signatureMismatches': signature_mismatches,
    'confirmedMissingCount': sum(len(v) for v in missing_confirmed.values()),
    'cosmeticMissingCount': sum(len(v) for v in missing_cosmetic.values()),
    'signatureMismatchCount': sum(len(v) for v in signature_mismatches.values()),
    'silentSignatureMismatchCount': silent_mismatches,
    'detectableSignatureMismatchCount': detectable_mismatches,
}

if AS_JSON:
    print(json.dumps(result, indent=2))
else:
    print(f"stale-layer-guard: layer={LAYER} footprint_method={method} base={base}")
    print(f"  files checked: {files_checked}  symbols checked: {symbols_checked}")
    if result['confirmedMissingCount']:
        print(f"  CONFIRMED MISSING: {result['confirmedMissingCount']} symbol(s)")
        for f, syms in missing_confirmed.items():
            print(f"    {f}: {', '.join(syms)}")
    if result['cosmeticMissingCount']:
        print(f"  cosmetic (alias rename, target survives): {result['cosmeticMissingCount']} symbol(s)")
        for f, syms in missing_cosmetic.items():
            print(f"    {f}: {', '.join(syms)}")
    if result['signatureMismatchCount']:
        print(f"  SIGNATURE MISMATCH: {result['signatureMismatchCount']} "
              f"({silent_mismatches} SILENT type-compatible, {detectable_mismatches} type-detectable)")
        for f, items in signature_mismatches.items():
            for it in items:
                tag = "SILENT" if it['silent'] else "detectable"
                print(f"    {f}: {it['symbol']}  [{tag}]")
                print(f"      main: paramCount={it['main']['paramCount']} params={it['main']['paramNames']} return={it['main']['returnType']!r}")
                print(f"      tip:  paramCount={it['tip']['paramCount']} params={it['tip']['paramNames']} return={it['tip']['returnType']!r}")
                for r in it['positionalAnalysis']:
                    if r['silentTypeMatch']:
                        flag = "SILENT: same type, DISPLACED (old name still exists elsewhere -- true swap)"
                    elif not r['displaced']:
                        flag = "benign: old name renamed in place, not displaced -- same role, new label"
                    else:
                        flag = "type differs at a displaced position (would surface as a compile error on merge)"
                    print(f"        position {r['position']}: main={r['mainName']!r}:{r['mainType']!r} "
                          f"tip={r['tipName']!r}:{r['tipType']!r}  -- {flag}")
    if not (result['confirmedMissingCount'] or result['cosmeticMissingCount'] or result['signatureMismatchCount']):
        print("  clean: no missing symbols, no signature mismatches")
PY
