# Exit reflection: session-list-open-tick-restore (PR #3049)

## Shipped as

- PR(s): [tiann/hapi#3049](https://github.com/tiann/hapi/pull/3049) — merged, squash `01510db5f`
- Absorber (if superseded): n/a — not superseded; fork absorb still pending
- Session: this worktree (`open-tick-upstream`, branch `feat/session-list-open-tick-restore`)

## Non-code residue

- Fork soup layer `driver/open-tick-restore` (`a88be8997`) disabled in `driver-manifest.yaml` by the tooling seat (cbd1073e) — handled there, not here.
- Worktree + branch intentionally **left in place** per the tooling seat's explicit hold ("costs nothing, want the record while absorb is pending") — not an oversight; do not remove until upstream's version is confirmed serving.
- The bot review's own stale-text finding (round 5) caught the PR body quoting a fix that a later round had already changed — the body needed 4 rewrites to stay truthful across 10 review rounds. Treat the PR description as part of the diff being reviewed, not a one-time artifact.
- The tooling seat independently re-verified my "fork layer never composed" claim at the served bundle (not just source), caught their own broken `grep | head` probe along the way (masked a real zero as a false positive), and corrected it before relaying — worth noting as a model of checking a peer's claim rather than repeating it.

## Promote?

- [x] `none` — the one durable pattern (dispatching `codex-pr-review.yml` with `pr_number` to escape the capped contended sweep) is already captured in `docs/tooling/pr-review-loop.md`; nothing new to add there from this PR.

## Open questions / landmines

- The removed hover-tooltip hint (5 straight review rounds: pointer-events, overlay scrollbars, hardcoded position, font-scale sizing, wheel-scroll propagation) is a reusable shape: a small interactive affordance layered onto a non-interactive visual element can need disproportionately more correctness surface than its value justifies. If a future PR wants to re-add hover help to this mark, `sessionListOpenTickGuard.test.ts` has a negative-lock assertion that will fail on purpose — that's deliberate, not a bug to silence.
- Worktree/branch removal is Meta's to re-check later, gated on the tooling seat's absorb landing — don't let a generic cleanup sweep delete it early.
