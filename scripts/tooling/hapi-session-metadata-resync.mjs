#!/usr/bin/env node
// hapi-session-metadata-resync — recover a session the hub serves as `metadata: null`.
//
// WHEN YOU NEED THIS
//   `MetadataSchema` fails WHOLESALE: one unparseable field makes the hub discard
//   the session's entire metadata and serve `metadata: null`, which makes the
//   session permanently unresumable. See ADR-003. It has happened twice from
//   schema tightenings (98 sessions, 2026-11-24) and once from a bad write by me
//   (2026-12-18) — writing `archivedBy: null` when the schema is
//   `z.string().optional()`, which accepts `undefined` but NOT `null`.
//
//   `null` is the explicit-clear sentinel ONLY for the carry-forward tiers in
//   hub/src/store/sessions.ts (PARSE_IDENTITY_FIELDS, ROUTING_FIELDS,
//   SIMPLE_RESUME_TOKENS, ALERT_STATE_FIELDS, HUB_OWNED_METADATA_FIELDS). For any
//   other key, `null` is persisted literally and fails the schema. Omitting a
//   carry-forward key means "keep the old value", not "delete it".
//
// RECOVERY PROCEDURE
//   1. Restore the row's metadata in sqlite from a backup, with metadata_version
//      bumped ABOVE the version the hub currently serves.
//   2. Run this script with the good metadata JSON. It pushes that metadata
//      through the hub's own /cli `update-metadata` so the hub's in-memory cache
//      stops serving null. A DB write alone is NOT enough — the hub answers from
//      cache and can write the stale copy back over the repair.
//
// Usage: hapi-session-metadata-resync.mjs <session-id> <metadata-json-file>
// Exit: 0 hub serves metadata again · 1 still null · 2 infra
import { readFileSync } from 'node:fs'
import { io } from 'socket.io-client'

const SID = process.argv[2]
const MD = JSON.parse(readFileSync(process.argv[3], 'utf8'))
const settings = JSON.parse(readFileSync('/var/lib/hapi/settings.json', 'utf8'))
const HUB = `http://${settings.listenHost || '127.0.0.1'}:${settings.listenPort || 3005}`
const TOKEN = settings.cliApiToken

const auth = await fetch(`${HUB}/api/auth`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken: `${TOKEN}:default` })
}).then((r) => r.json())
const JWT = auth.token ?? auth.accessToken ?? auth.jwt

const view = async () => {
    const d = await fetch(`${HUB}/api/sessions/${SID}`, { headers: { Authorization: `Bearer ${JWT}` } }).then((r) => r.json())
    const s = d.session ?? d
    const md = typeof s.metadata === 'string' ? JSON.parse(s.metadata) : s.metadata
    return { version: s.metadataVersion, md }
}

const before = await view()
console.log(`hub serves: v${before.version} metadata=${before.md ? 'present' : 'NULL'}`)

const socket = io(`${HUB}/cli`, { auth: { token: `${TOKEN}:default` }, transports: ['websocket'], reconnection: false })
await new Promise((res, rej) => { socket.on('connect', res); socket.on('connect_error', rej) })

for (const expected of [before.version, before.version + 1, before.version - 1]) {
    const ack = await new Promise((res) => {
        socket.emit('update-metadata', { sid: SID, expectedVersion: expected, metadata: MD }, res)
        setTimeout(() => res({ result: 'timeout' }), 20000)
    })
    console.log(`  expectedVersion=${expected} -> ${ack?.result} v${ack?.version ?? '?'}`)
    if (ack?.result === 'success') break
}
socket.close()

await new Promise((r) => setTimeout(r, 2000))
const after = await view()
console.log(`after: v${after.version} metadata=${after.md ? 'present' : 'NULL'}`)
if (after.md) {
    console.log(`  path=${after.md.path}`)
    console.log(`  lifecycle=${after.md.lifecycleState} cursorSessionId=${after.md.cursorSessionId}`)
}
process.exit(after.md ? 0 : 1)
