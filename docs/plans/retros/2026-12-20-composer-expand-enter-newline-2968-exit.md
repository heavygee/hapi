# Exit reflection: composer-expand-enter-newline (#2968)

> Cap: bullets only; Meta ignores >~40 lines unless operator asks.
> Canon: [`feature-work-lifecycle.md` § Exit reflection](../../tooling/feature-work-lifecycle.md#exit-reflection-gate-a--knowledge-cleanup)

## Shipped as

- PR(s): [tiann/hapi#2968](https://github.com/tiann/hapi/pull/2968) (Fixes [#1403](https://github.com/tiann/hapi/issues/1403); merge `a03762b74`, 2026-12-20)
- Absorber (if superseded): n/a
- Session: [Peer #1403: composer expand Enter newline](/sessions/f34d2f74-ac15-46be-9e23-f61fea7280af)

## Non-code residue

- Rebase of a composed `feat/*` layer for the upstream PR broke remat (add/add on `HappyComposer.expandEnter.test.tsx`). Manifest tracks the **branch name**; rebase moves lineage. Hold on soup-base thin `driver/1403-...` while the PR keeps its own rebased tip.
- Empty re-thin (0 files vs parent) looked like a layer because it descended from the soup tip. Tip-forward hides the hole; from-base recompose would drop the feature. Content thin `9011417f0` + `resolveComposerEnterKeyAction` sentinel was the real hold. Do not re-cite the empty SHA: it composed into nothing, so deleting the layer branch orphans it.
- `hapi-pr-status` first printed CLEAN on stale `cold-review-clean` while tip `ae8d0fa26` was ahead of Reviewed `282fead02`. Tip-matched wave landed ~20 min later on the schedule queue. Do not treat label-only CLEAN as bot-dimension evidence.
- Wait the scheduled Codex wave; empty tip churn is the expensive way to re-fire review. Meta polling (not the peer's "I'll ping when it lands") is what closed the gap.
- Force-pushing a soup thin backwards can fail the operator-leak scanner because the push RANGE crosses soup commits with private hostnames. Fresh ref name at the same SHA is the workaround.
- Dogfood on `:3006` (expanded Enter=newline, collapsed Enter=send) earned `dogfooded` + 48h; merge waited the window.

## Promote?

- [ ] `none`
- [ ] `High-signal index`
- [x] `lifecycle / tooling doc` - `docs/tooling/driver-soup.md`: one-liner that rebasing a composed layer's **named** branch for an upstream PR breaks soup lineage; keep PR tip and soup thin as two refs.
- [ ] `tooling issue`

## Open questions / landmines

- `hapi-pr-status` can still print CLEAN when the label exists but tip is ahead of Reviewed commit, if tip-matching is computed and not gated (Meta filed the narrower bug).
- `#2968` landed as squash `a03762b74` (one parent). Head ancestry is the wrong land check; merge-commit + product files is the right one.

## Skip

n/a
