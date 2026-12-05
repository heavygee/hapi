#!/usr/bin/env node
/**
 * Dependency-key parity: every dependency declared in a `package.json` on fork
 * main must still be declared there in the composed tip.
 *
 * WHY. A tip-forward absorb on #360 dropped `mdast-util-gfm` and
 * `micromark-extension-gfm` from `shared/package.json` while
 * `shared/src/messages.ts` went on importing them. Nothing conflicted. The
 * failure surfaced far from the cause, as `Cannot find package` → Vite resolve
 * failure → "Hub did not become ready", which reads like a flake.
 *
 * Same shape as the registration-call-site gate next door: a tip-forward drops
 * content from a file BOTH sides edited, and nothing fails loudly. Checks of
 * this family are a `git show`, a sort and a set difference, so the cost of
 * having one per proven-recurring class is close to zero.
 *
 * DIRECTIONAL, deliberately: `main \ tip` is a defect, `tip \ main` is new
 * work. Comparing dependency *versions* is NOT attempted — legitimate soup
 * pins would make it noisy, and a wrong version fails loudly anyway, unlike
 * an absent one.
 *
 * GATED ON THE MERGE BASE, which is not optional. A dependency main gained
 * AFTER the tip was cut is legitimately absent from the tip — the tip has not
 * absorbed it yet and is not guilty. Flagging those makes the gate fail honest
 * promotes, and a gate that does that gets switched off. So a key must be
 * present on the base AND at merge-base(base, tip) before its absence counts.
 * Caught in practice on the first live run: it reported `typescript` against a
 * tip cut twenty minutes before that dependency was added to main.
 *
 * Scope note: the original report validated `shared/package.json` only. This
 * iterates every package.json present on the base (8 on fork main when
 * written), which is the same directional logic over more inputs.
 *
 * Usage:
 *   hapi-soup-dependency-parity-check.mjs --tree <path> [--base <ref>]
 *                                         [--tip <ref>] [--allow <file>]
 *
 * With --tip, the tip side is read from that ref instead of the working tree,
 * which is how the controls in the .test.sh are driven.
 *
 * Exit 0 clean, 1 on a dropped dependency, 2 on a tool failure (which is NOT a
 * finding — a check that cannot run must not read as a pass).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const flag = (name, dflt = null) => {
    const i = args.indexOf(name)
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt
}

const TREE = flag('--tree')
const BASE = flag('--base', 'main')
const TIP = flag('--tip')
const ALLOW = flag('--allow')
const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

if (!TREE) {
    console.error('hapi-soup-dependency-parity-check: --tree <path> is required (tool failure, not a finding)')
    process.exit(2)
}

const die = (msg) => {
    console.error(`hapi-soup-dependency-parity-check: ${msg} (tool failure, not a finding)`)
    process.exit(2)
}

const git = (...a) => execFileSync('git', ['-C', TREE, ...a], { encoding: 'utf8' })

/** package.json paths declared on the base, excluding vendored trees. */
function basePackageFiles() {
    let out
    try {
        out = git('ls-tree', '-r', '--name-only', BASE)
    } catch (err) {
        die(`cannot list base ${BASE}: ${err.message}`)
    }
    return out
        .split('\n')
        .filter((p) => /(^|\/)package\.json$/.test(p) && !p.includes('node_modules/'))
        .sort()
}

/** Dependency keys in one package.json, as a Set of "section:name". Null if absent. */
function depKeys(path, ref) {
    let raw
    if (ref) {
        try {
            raw = git('show', `${ref}:${path}`)
        } catch {
            return null // absent on that side
        }
    } else {
        const abs = join(TREE, path)
        if (!existsSync(abs)) return null
        raw = readFileSync(abs, 'utf8')
    }
    let parsed
    try {
        parsed = JSON.parse(raw)
    } catch (err) {
        // Unparseable package.json is a real problem, but not THIS check's
        // finding, and guessing at its deps would be worse than refusing.
        die(`${path} on ${ref ?? 'the tree'} is not valid JSON: ${err.message}`)
    }
    const keys = new Set()
    for (const section of SECTIONS) {
        for (const name of Object.keys(parsed[section] ?? {})) keys.add(`${section}:${name}`)
    }
    return keys
}

const allow = new Set()
const allowFile = ALLOW ?? join(TREE, 'config/soup-dependency-allow.txt')
if (existsSync(allowFile)) {
    for (const raw of readFileSync(allowFile, 'utf8').split('\n')) {
        const line = raw.trim()
        if (line && !line.startsWith('#')) allow.add(line.replace(/\s+/g, ' '))
    }
}

const files = basePackageFiles()
if (files.length === 0) die(`base ${BASE} declares no package.json — refusing to pass vacuously`)

// Anything the base gained after the tip diverged is not the tip's fault.
let MERGE_BASE
try {
    MERGE_BASE = git('merge-base', BASE, TIP ?? 'HEAD').trim()
} catch (err) {
    die(`cannot find merge-base of ${BASE} and ${TIP ?? 'HEAD'}: ${err.message}`)
}

const missingFiles = []
const dropped = []
let checked = 0

for (const path of files) {
    const base = depKeys(path, BASE)
    if (!base) continue
    const atMergeBase = depKeys(path, MERGE_BASE) ?? new Set()
    const tip = depKeys(path, TIP)
    if (!tip) {
        // A package.json that vanished entirely is base-completeness's finding,
        // not ours; report it once rather than as every dep it declared.
        missingFiles.push(path)
        continue
    }
    for (const key of base) {
        if (!atMergeBase.has(key)) continue // base gained it after the tip was cut
        checked++
        if (tip.has(key)) continue
        if (allow.has(`${path} ${key}`)) continue
        dropped.push(`${path}  ${key}`)
    }
}

if (dropped.length === 0 && missingFiles.length === 0) {
    console.log(`dependency keys: ${checked} across ${files.length} package.json checked against ${BASE}, 0 dropped`)
    process.exit(0)
}

if (missingFiles.length > 0) {
    console.error(`ERROR: ${missingFiles.length} package.json on ${BASE} absent from the composed tip:`)
    for (const p of missingFiles) console.error(`  ${p}`)
}
if (dropped.length > 0) {
    console.error(`ERROR: ${dropped.length} dependency declaration(s) on ${BASE} are missing from the composed tip:`)
    for (const d of dropped.sort()) console.error(`  ${d}`)
    console.error('')
    console.error('Imports of these still resolve from a stale node_modules, so this often')
    console.error('surfaces only on a clean install, as "Cannot find package" or a hub that')
    console.error('never becomes ready.')
    console.error('Restore the declaration, or add "<path> <section>:<name>" to')
    console.error('config/soup-dependency-allow.txt WITH A REASON.')
}
process.exit(1)
