# Exit reflection: session-jobs-silent-run (PR #2664)

> Canon: [`feature-work-lifecycle.md` § Exit reflection](../../tooling/feature-work-lifecycle.md#exit-reflection-gate-a--knowledge-cleanup)

## Shipped as

- PR(s): [#2664](https://github.com/tiann/hapi/pull/2664) — squash `a0e8d19a6` on `tiann/hapi:main` (2026-11-30); tip granted `7e586bf6e`
- Absorber (if superseded): n/a
- Session: this babysit seat (prepare-only for Meta; chip linked to #2664)
- Follow-ups filed: [#2670](https://github.com/tiann/hapi/issues/2670) attempt-ID fence; [#2674](https://github.com/tiann/hapi/issues/2674) cleanup-failed warning; [#2675](https://github.com/tiann/hapi/issues/2675) general npm argv dump; [#2676](https://github.com/tiann/hapi/issues/2676) attach detail preserve; [#2677](https://github.com/tiann/hapi/issues/2677) Windows liveness probe

## Non-code residue

- **Narrow the claim, don't widen the code.** Approach-rejected → Pass after scoping #2663 to detach confirm + attach + stale-warning and naming residual races as out-of-scope (#2670). Transferable when review fights the approach, not the pixels.
- **Vitest green ≠ typecheck green.** Hub migration / typecheck failures hid behind focused unit runs more than once; run the suite CI actually gates before claiming tip-ready.
- **Batch "resolve" can rubber-stamp.** A resolver that marks threads fixed without tip evidence will re-raise on the next review. Caught and reported unprompted; treat resolve as a claim that needs OID-matched proof.
- **`edited` re-fires pr-review; thread resolve does not.** `codex-pr-review.yml` listens to `pull_request_target` types including `edited`, not review-thread events. Early night we attributed a Needs-changes flip to resolves; the SCHEMA_VERSION body edit was the real trigger. Gate 3 and gate 4 are not mutually destructive.
- **Clean verdict is (SHA, context), not SHA alone.** Body edits change context. Once Ready: no title/body edits, no pushes until grant consumes — single-use SHA-bound Lane B.
- **SCHEMA_VERSION collision is a merge-order hazard.** #2664 claimed 37; #2520 independently claimed 37+. PR-body note made the handover planned; #2520 must renumber above 37 on new main.
- **No soup layer to drop.** Prepare-only upstream babysit never added `fix/session-jobs-silent-run-detach` to `config/driver-manifest.yaml` (verified by search). Worktree kept for possible #2670.

## Promote?

- [x] `lifecycle / tooling doc` — Meta/lifecycle note: pr-review re-fires on PR `edited` (title/body), **not** on thread resolve; do not treat resolve as destroying a tip-matched All-stages verdict
- [ ] `High-signal index` —
- [ ] `tooling issue` — (gate pagination `reviewThreads(first:100)` already routed by Meta)
- [ ] `none` —

## Open questions / landmines

- #2670 is the natural next owner for this seat if scheduled; do not tear the worktree for disk pressure without tooling-seat call.
- #2520 renumber above SCHEMA 37 — Meta already notified that session.

## Skip

- n/a
