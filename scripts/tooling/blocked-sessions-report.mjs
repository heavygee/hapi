#!/usr/bin/env node
/**
 * Report every session the hub's own "Blocked" UI group would currently
 * show, with full fidelity to the live classifier — not a text-search
 * approximation.
 *
 * Why this exists: a hub-wide blocked-session census (2026-11-26,
 * docs/plans/2026-11-26-blocked-signal-close-the-loop.md) first tried to
 * reconstruct "blocked" by grepping transcript text for AGENT_NOTIFY_SUMMARY
 * status strings. That undercounted badly (30 found vs. 80 the operator saw
 * live) because the real UI unions seven reasons — blocked/stalled/
 * needs_decision/needs_review/failed (from AGENT_NOTIFY_SUMMARY) plus two
 * *live* reasons that aren't notify-based at all (a pending permission or
 * input prompt) — over a status vocabulary wider than the documented
 * AGENT_NOTIFY_SUMMARY contract. This script calls the hub's real
 * `GET /api/sessions` endpoint and applies the actual classification logic
 * instead of re-deriving it from a different, incomplete signal.
 *
 * The classifier below is a FAITHFUL COPY of:
 *   - driver/shared/src/notifyAttention.ts  (BLOCKING_NOTIFY_STATUSES,
 *     NOTIFY_BLOCK_REASON, getNotifyBlockReason, BLOCKED_NOTIFY_STALE_MS)
 *   - driver/web/src/lib/sessionAttention.ts (getPendingBlockedReason,
 *     getSessionBlockedState)
 * As of this writing those files are dogfooded on the driver runtime only
 * and not yet merged to `main` (tiann/hapi#1717), so this script can't
 * import them directly across worktrees. If/when they land on `main`,
 * replace the inlined copy below with a real import so this can't drift
 * from the UI's actual behavior again.
 *
 * Usage:
 *   HAPI_API_URL=http://127.0.0.1:3006 CLI_API_TOKEN=... node scripts/tooling/blocked-sessions-report.mjs [--json] [--reason=needs_decision] [--stale-only] [--loud-only]
 *
 * Both env vars are already set in a normal hapi-driver shell (`hapi auth status`
 * confirms CLI_API_TOKEN; HAPI_API_URL defaults to http://127.0.0.1:3006).
 */

const BASE = process.env.HAPI_API_URL ?? 'http://127.0.0.1:3006';
const TOKEN = process.env.CLI_API_TOKEN;

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const staleOnly = args.includes('--stale-only');
const loudOnly = args.includes('--loud-only');
const reasonFilter = args.find((a) => a.startsWith('--reason='))?.split('=')[1] ?? null;

if (!TOKEN) {
    console.error('CLI_API_TOKEN is not set. Run `hapi auth status` to check, `hapi auth login` to fix.');
    process.exit(1);
}

// ---- driver/shared/src/notifyAttention.ts (faithful copy) ----
const BLOCKING_NOTIFY_STATUSES = [
    'blocked', 'stalled', 'needs_decision', 'needs_review', 'awaiting_review',
    'failed', 'error', 'pending', 'waiting', 'needs_input', 'blocked_on_operator'
];
const NOTIFY_BLOCK_REASON = {
    blocked: 'blocked', pending: 'blocked', waiting: 'blocked', needs_input: 'blocked', blocked_on_operator: 'blocked',
    stalled: 'stalled', needs_decision: 'needs_decision', needs_review: 'needs_review', awaiting_review: 'needs_review',
    failed: 'failed', error: 'failed'
};
function normalizeNotifyStatus(status) {
    return (status ?? '').toString().trim().toLowerCase();
}
function getNotifyBlockReason(status) {
    const normalized = normalizeNotifyStatus(status);
    if (normalized === '' || !BLOCKING_NOTIFY_STATUSES.includes(normalized)) return null;
    return NOTIFY_BLOCK_REASON[normalized] ?? 'blocked';
}
const BLOCKED_NOTIFY_STALE_MS = 24 * 60 * 60 * 1000;

// ---- driver/web/src/lib/sessionAttention.ts (faithful copy) ----
function getPendingBlockedReason(summary) {
    const kinds = Array.isArray(summary.pendingRequestKinds) ? summary.pendingRequestKinds : [];
    if (kinds.includes('input')) return 'question';
    if (kinds.includes('permission')) return 'permission';
    return (summary.pendingRequestsCount ?? 0) > 0 ? 'permission' : null;
}
function getSessionBlockedState(summary, now) {
    if (summary.thinking) return null;
    const ackAt = summary.blockedAck?.at ?? null;
    const pendingReason = getPendingBlockedReason(summary);
    if (pendingReason !== null) {
        const wantedKind = pendingReason === 'question' ? 'input' : 'permission';
        const all = summary.pendingRequests ?? [];
        const matching = all.filter((r) => r.kind === wantedKind);
        const pool = matching.length > 0 ? matching : all;
        const unacked = ackAt === null ? pool : pool.filter((r) => r.since > ackAt);
        const oldestUnacked = unacked[0];
        const at = oldestUnacked?.since ?? (pool.length === 0 ? summary.updatedAt : null);
        if (at !== null && (ackAt === null || at > ackAt)) {
            return { reason: pendingReason, at, note: oldestUnacked?.tool ?? null, stale: now - at > BLOCKED_NOTIFY_STALE_MS };
        }
    }
    const notify = summary.lastNotify;
    const notifyReason = notify ? getNotifyBlockReason(notify.status) : null;
    if (!notify || notifyReason === null || (ackAt !== null && notify.at <= ackAt)) return null;
    return { reason: notifyReason, at: notify.at, note: notify.note ?? null, stale: now - notify.at > BLOCKED_NOTIFY_STALE_MS };
}

async function main() {
    const authRes = await fetch(`${BASE}/api/auth`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessToken: TOKEN })
    });
    if (!authRes.ok) {
        console.error(`Auth exchange failed: ${authRes.status} ${await authRes.text()}`);
        process.exit(1);
    }
    const { token: jwt } = await authRes.json();

    // Deliberately no `limit` param: the route only clamps to 500 when one
    // is present (Math.min(500, ...)); omitting it returns every session in
    // the namespace. Passing `limit=500` here would silently truncate again.
    const sRes = await fetch(`${BASE}/api/sessions?order=updatedAt`, {
        headers: { Authorization: `Bearer ${jwt}` }
    });
    if (!sRes.ok) {
        console.error(`Session fetch failed: ${sRes.status} ${await sRes.text()}`);
        process.exit(1);
    }
    const { sessions } = await sRes.json();

    const now = Date.now();
    let results = sessions
        .map((s) => {
            const state = getSessionBlockedState(s, now);
            if (!state) return null;
            return {
                id: s.id,
                title: s.metadata?.name ?? '',
                cwd: s.metadata?.path ?? '',
                flavor: s.metadata?.flavor ?? '',
                machineId: s.metadata?.machineId ?? '',
                active: s.active,
                lifecycle: s.metadata?.lifecycleState ?? '',
                reason: state.reason,
                at: state.at,
                ageHours: Math.round((now - state.at) / 3_600_000),
                stale: state.stale,
                note: state.note
            };
        })
        .filter(Boolean);

    if (reasonFilter) results = results.filter((r) => r.reason === reasonFilter);
    if (staleOnly) results = results.filter((r) => r.stale);
    if (loudOnly) results = results.filter((r) => !r.stale);

    if (asJson) {
        console.log(JSON.stringify({ totalSessionsScanned: sessions.length, totalBlocked: results.length, results }, null, 2));
        return;
    }

    const byReason = {};
    for (const r of results) byReason[r.reason] = (byReason[r.reason] ?? 0) + 1;

    console.log(`Scanned ${sessions.length} sessions (oldest: ${new Date(Math.min(...sessions.map((s) => s.updatedAt))).toISOString()})`);
    console.log(`Currently blocked: ${results.length}`);
    console.log(`By reason: ${JSON.stringify(byReason)}`);
    const staleCount = results.filter((r) => r.stale).length;
    console.log(`Stale (>24h, muted but still counted): ${staleCount}  Loud (<=24h): ${results.length - staleCount}`);
    console.log('');
    for (const r of results.sort((a, b) => a.at - b.at)) {
        console.log(
            `${r.id.slice(0, 8)} | ${r.reason.padEnd(14)} | ${(r.stale ? 'stale' : 'loud ')} | `
            + `${String(r.ageHours).padStart(5)}h | ${r.active ? 'active' : 'INACT '} | ${(r.lifecycle || '').padEnd(9)} | `
            + `${(r.flavor || '').padEnd(7)} | ${r.title}`
        );
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
