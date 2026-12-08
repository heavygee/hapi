# Exit reflection: agent-title-name-once (PR #2831)

> Canon: [`feature-work-lifecycle.md` § Exit reflection](../../tooling/feature-work-lifecycle.md#exit-reflection-gate-a--knowledge-cleanup)

## Shipped as

- PR(s): [#2831](https://github.com/tiann/hapi/pull/2831) — squash `f19bab0f8` on `tiann/hapi:main` (2026-12-08); Fixes [#271](https://github.com/tiann/hapi/issues/271)
- Absorber (if superseded): n/a (fork [#373](https://github.com/heavygee/hapi/pull/373) was dogfood runway only; closed after upstream merge)
- Session: Peer #372 / name_once (`agent-title-name-once` worktrees)

## Non-code residue

- **Dogfood yourself when the operator refuses parking.** Playwright + live `:3006` unlock→`change_title` + spawn-omit shots closed the loop without a second click peer.
- **Effective lock ≠ env prompt override.** Name-once padlock must survive unlock persist + CLI rename paths; summary/spawn "name shot" was a separate hole from the Settings contract.
- **Codex sweep can skip until `workflow_dispatch`.** Waiting on auto PR Review alone stalled #2831; kick the workflow when the chip stays quiet.
- **Accept residual Minors + `cold-review-clean` beats endless polish.** Last two Minors were judgment calls; stop when tip is merge-ready for lane A.
- **#2831 was five-of-five at land** (Meta verified on tip `2669e23b1`): 15 checks green, 0 unresolved non-outdated threads, tip-matched All-stages + Code Reviewed, clean trial merge, `cold-review-clean`. Ready→merged with zero remediation rounds (lane A by @tiann). Contrast archive-workstream PRs that needed many.
- **Soup layer `driver/agent-title-name-once` dropped** same turn as wt/branch cleanup (Gate A). Meta independently confirmed ancestry + content on `upstream/main` (`f19bab0f8`) before clearing archive.

## Promote?

- [x] `none` — name_once contract is upstream; no AGENTS row needed
- [ ] `High-signal index` —
- [ ] `lifecycle / tooling doc` —
- [ ] `tooling issue` —

## Open questions / landmines

- n/a

## Skip

- n/a
