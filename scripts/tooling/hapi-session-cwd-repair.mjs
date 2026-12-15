#!/usr/bin/env node
// hapi-session-cwd-repair — re-point sessions whose cwd no longer exists.
//
// WHY A SCRIPT AND NOT A SQL UPDATE
//   A direct `UPDATE sessions SET metadata=...` is INVISIBLE to the running
//   hub. Verified 2026-12-15: after writing the DB directly, GET
//   /api/sessions/<id> still served the old path at the old metadataVersion,
//   because the hub answers from its in-memory cache and can later write that
//   stale copy back over the repair. Every write here goes through the hub's
//   own `/cli` socket `update-metadata`, so cache, DB and all connected
//   clients agree.
//
// SAFETY CONTRACT
//   - PATH ONLY. Every other metadata key is read back from the hub and
//     re-sent verbatim, including `worktree` (so the branch reference is never
//     lost), `lifecycleState` and `archivedBy`.
//   - Each write is VERIFIED after the fact: path changed, lifecycleState and
//     archivedBy unchanged. Any drift aborts the whole run rather than
//     continuing to write.
//   - Optimistic concurrency: expectedVersion comes from the hub's own view;
//     a concurrent writer yields `version-mismatch` and that session is
//     skipped, not forced.
//
// EXPECTED SIDE EFFECT (not a bug)
//   Repairing an `idle` session flips it to `running` for up to the idle
//   timeout (default 12h). The hub's keepalive reconciler takes
//   `Math.max(newestMessageAt, session.updatedAt)` as "agent progress"
//   (sessionCache.ts getAgentProgressAt), and any metadata write touches
//   updatedAt. The next idle sweep marks it idle again. `archived` is never
//   touched by that reconciler.
//
// Usage:
//   hapi-session-cwd-repair.mjs --from-audit <audit.json> [--apply] [--limit N]
//   hapi-session-cwd-repair.mjs --jobs <jobs.json>        [--apply] [--limit N]
//
//   --from-audit  consumes hapi-session-cwd-audit.sh --json output and repairs
//                 every finding that carries a suggestedPath.
//   --jobs        explicit [{ "id": "...", "targetPath": "..." }, ...]
//   Without --apply nothing is written (dry run).
//
// Exit: 0 clean (or dry run) · 1 some sessions could not be repaired · 2 infra
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
}

const APPLY = flag('--apply')
const LIMIT = value('--limit') ? Number(value('--limit')) : Infinity
const auditFile = value('--from-audit')
const jobsFile = value('--jobs')
const SETTINGS = process.env.HAPI_SETTINGS ?? '/var/lib/hapi/settings.json'

if (!auditFile && !jobsFile) {
    console.error('hapi-session-cwd-repair: need --from-audit <file> or --jobs <file>')
    process.exit(2)
}

// socket.io-client lives in the driver's cli package, not at the repo root.
const driver = process.env.HAPI_DRIVER ?? `${process.env.HOME}/coding/hapi/driver`
let io
try {
    io = createRequire(`${driver}/cli/package.json`)('socket.io-client').io
} catch (e) {
    console.error(`hapi-session-cwd-repair: cannot load socket.io-client from ${driver}/cli (set HAPI_DRIVER)`)
    process.exit(2)
}

let jobs
if (auditFile) {
    const audit = JSON.parse(readFileSync(auditFile, 'utf8'))
    jobs = (audit.findings ?? [])
        .filter((f) => f.suggestedPath)
        .map((f) => ({ id: f.id, targetPath: f.suggestedPath }))
    const unfixable = (audit.findings ?? []).filter((f) => !f.suggestedPath)
    if (unfixable.length) {
        console.log(`note: ${unfixable.length} finding(s) have no worktree.basePath to re-point to:`)
        for (const f of unfixable.slice(0, 10)) console.log(`  ${f.id.slice(0, 8)}  ${f.path}`)
    }
} else {
    jobs = JSON.parse(readFileSync(jobsFile, 'utf8'))
}
if (Number.isFinite(LIMIT)) jobs = jobs.slice(0, LIMIT)
if (!jobs.length) {
    console.log('nothing to repair')
    process.exit(0)
}

const settings = JSON.parse(readFileSync(SETTINGS, 'utf8'))
const HUB = `http://${settings.listenHost || '127.0.0.1'}:${settings.listenPort || 3005}`
const TOKEN = settings.cliApiToken
if (!TOKEN) {
    console.error(`hapi-session-cwd-repair: no cliApiToken in ${SETTINGS}`)
    process.exit(2)
}
const NS = process.env.HAPI_NAMESPACE ?? 'default'

const auth = await fetch(`${HUB}/api/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken: `${TOKEN}:${NS}` }),
}).then((r) => r.json()).catch(() => ({}))
const JWT = auth.token ?? auth.accessToken ?? auth.jwt
if (!JWT) {
    console.error(`hapi-session-cwd-repair: auth failed against ${HUB}`)
    process.exit(2)
}

async function hubView(id) {
    const r = await fetch(`${HUB}/api/sessions/${id}`, { headers: { Authorization: `Bearer ${JWT}` } })
    if (!r.ok) return null
    const d = await r.json()
    const s = d.session ?? d
    const md = typeof s.metadata === 'string' ? JSON.parse(s.metadata) : s.metadata
    return md ? { version: s.metadataVersion, md } : null
}

const socket = io(`${HUB}/cli`, {
    auth: { token: `${TOKEN}:${NS}` },
    transports: ['websocket'],
    reconnection: false,
})
await new Promise((res, rej) => {
    socket.on('connect', res)
    socket.on('connect_error', rej)
    setTimeout(() => rej(new Error('socket connect timeout')), 15000)
}).catch((e) => {
    console.error(`hapi-session-cwd-repair: ${e.message}`)
    process.exit(2)
})
console.log(`connected ${HUB}/cli | jobs=${jobs.length} | apply=${APPLY}`)

const emit = (payload) => new Promise((res) => {
    let settled = false
    socket.emit('update-metadata', payload, (ack) => { settled = true; res(ack) })
    setTimeout(() => { if (!settled) res({ result: 'timeout' }) }, 20000)
})

const tally = {}
const bump = (k) => { tally[k] = (tally[k] || 0) + 1 }
const problems = []
const applied = []

for (const job of jobs) {
    const view = await hubView(job.id)
    if (!view) { bump('no_hub_view'); problems.push([job.id, 'no hub view']); continue }
    if (view.md.path === job.targetPath) { bump('already_ok'); continue }
    if (!APPLY) { bump('would_update'); continue }

    const beforeLifecycle = view.md.lifecycleState ?? null
    const beforeArchivedBy = view.md.archivedBy ?? null

    const ack = await emit({
        sid: job.id,
        expectedVersion: view.version,
        metadata: { ...view.md, path: job.targetPath },
    })
    const result = ack?.result ?? 'no-ack'
    bump(result)
    if (result !== 'success') { problems.push([job.id, result, ack?.reason ?? '']); continue }

    const after = await hubView(job.id)
    const okPath = after?.md.path === job.targetPath
    const okLife = (after?.md.lifecycleState ?? null) === beforeLifecycle
    const okArch = (after?.md.archivedBy ?? null) === beforeArchivedBy
    if (!okPath || !okLife || !okArch) {
        bump('verify_failed')
        problems.push([job.id, 'VERIFY FAILED',
            `path=${after?.md.path} lifecycle=${beforeLifecycle}->${after?.md.lifecycleState} archivedBy=${beforeArchivedBy}->${after?.md.archivedBy}`])
        console.error('ABORTING: post-write verification failed on', job.id)
        break
    }
    applied.push({ id: job.id, from: view.md.path, to: job.targetPath, lifecycle: beforeLifecycle })
}

console.log('tally:', JSON.stringify(tally))
if (applied.length) {
    const log = `/tmp/hapi-session-cwd-repair-applied-${process.pid}.json`
    writeFileSync(log, JSON.stringify(applied, null, 1))
    console.log(`applied ${applied.length} re-points, logged to ${log}`)
}
if (problems.length) {
    console.log(`problems (${problems.length}):`)
    for (const p of problems.slice(0, 15)) console.log('  ', p.join(' | '))
    if (problems.length > 15) console.log(`   ... and ${problems.length - 15} more`)
}
socket.close()
process.exit(problems.length ? 1 : 0)
