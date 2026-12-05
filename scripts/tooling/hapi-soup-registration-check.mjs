#!/usr/bin/env node
/**
 * Registration-site check: every `registerX(...)` CALL that fork main makes
 * from a given file must still be made from that file in the composed tip.
 *
 * WHY THIS EXISTS, and why it is not covered by the checks we already had.
 *
 * A tip-forward absorb dropped `registerWorkspaceFileHandlers(...)` from
 * `cli/src/api/apiMachine.ts`. Nothing conflicted. Nothing failed:
 *
 *   - it TYPECHECKS, because removing a call removes the only reference
 *   - the TESTS pass, because workspaceFileHandlers.test.ts calls the function
 *     directly and never goes through apiMachine
 *   - soup-base-completeness passes, because no FILE went missing
 *   - the layer sentinel passes, because the symbol is still exported
 *   - `--auto` passes, because the identifier still exists in the tree
 *
 * The feature is simply never registered at runtime. Producer present,
 * consumer gone — the same shape as `link_pr` vanishing for weeks, and as the
 * display_links redaction this soup lost in the 0.37.0 absorb.
 *
 * WHY THE OBVIOUS INVARIANT IS THE WRONG ONE. "Every register* symbol on main
 * is present on the tip" does NOT catch this: measured on the real defect,
 * that check reported 0 missing, because the function's own definition file
 * and its four tests still mention it. Presence of a SYMBOL is not presence of
 * a CALL. The invariant has to be per (symbol, file) call site.
 *
 * Signal measured on the live tree when written: 65 call sites on fork main,
 * exactly 1 reported missing — the real defect — and no false positives.
 *
 * Usage:
 *   hapi-soup-registration-check.mjs --tree <path> [--base <ref>] [--allow <file>]
 *
 * Exit 0 clean, 1 on a missing registration, 2 on a tool failure (which is NOT
 * a finding — a check that cannot run must not read as a pass).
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
const ALLOW = flag('--allow')
const SCAN_DIRS = ['cli/src', 'hub/src']
const CALL_RE = /^\s*(register[A-Z]\w*)\(/

if (!TREE) {
    console.error('hapi-soup-registration-check: --tree <path> is required (tool failure, not a finding)')
    process.exit(2)
}

const isTest = (p) => /\.test\.tsx?$/.test(p)

/** Call sites the BASE makes, as "symbol\tpath". */
function baseCallSites() {
    let out
    try {
        out = execFileSync('git', ['-C', TREE, 'grep', '-nE', '^\\s*register[A-Z]\\w*\\(', BASE, '--', ...SCAN_DIRS], { encoding: 'utf8' })
    } catch (err) {
        if (err.status === 1) return new Set()   // git grep: no matches
        console.error(`hapi-soup-registration-check: cannot read base ${BASE} (tool failure, not a finding): ${err.message}`)
        process.exit(2)
    }
    const sites = new Set()
    for (const line of out.split('\n')) {
        const parts = line.split(':')
        if (parts.length < 4) continue
        const path = parts[1]
        if (isTest(path)) continue
        const m = CALL_RE.exec(parts.slice(3).join(':'))
        if (m) sites.add(`${m[1]}\t${path}`)
    }
    return sites
}

/** Call sites the composed TREE makes. */
function treeCallSites() {
    let out
    try {
        out = execFileSync('git', ['-C', TREE, 'grep', '-nE', '^\\s*register[A-Z]\\w*\\(', '--', ...SCAN_DIRS], { encoding: 'utf8' })
    } catch (err) {
        if (err.status === 1) return new Set()
        console.error(`hapi-soup-registration-check: cannot scan tree (tool failure, not a finding): ${err.message}`)
        process.exit(2)
    }
    const sites = new Set()
    for (const line of out.split('\n')) {
        const parts = line.split(':')
        if (parts.length < 3) continue
        const path = parts[0]
        if (isTest(path)) continue
        const m = CALL_RE.exec(parts.slice(2).join(':'))
        if (m) sites.add(`${m[1]}\t${path}`)
    }
    return sites
}

const allow = new Set()
const allowFile = ALLOW ?? join(TREE, 'config/soup-registration-allow.txt')
if (existsSync(allowFile)) {
    for (const raw of readFileSync(allowFile, 'utf8').split('\n')) {
        const line = raw.trim()
        if (line && !line.startsWith('#')) allow.add(line.replace(/\s+/, '\t'))
    }
}

const base = baseCallSites()
const tree = treeCallSites()

if (base.size === 0) {
    console.error('hapi-soup-registration-check: base produced ZERO call sites — refusing to pass vacuously (tool failure, not a finding)')
    process.exit(2)
}

const missing = [...base].filter((s) => !tree.has(s) && !allow.has(s)).sort()

if (missing.length === 0) {
    console.log(`registration sites: ${base.size} checked against ${BASE}, 0 missing`)
    process.exit(0)
}

console.error(`ERROR: ${missing.length} registration call site(s) on ${BASE} are NOT made in the composed tip:`)
for (const s of missing) {
    const [sym, path] = s.split('\t')
    console.error(`  ${sym}  ${path}`)
}
console.error('')
console.error('This compiles, typechecks and passes tests — the feature is simply never registered.')
console.error('Restore the call, or add "<symbol> <path>" to config/soup-registration-allow.txt WITH A REASON.')
process.exit(1)
