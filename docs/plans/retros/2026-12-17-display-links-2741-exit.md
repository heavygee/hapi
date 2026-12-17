# Exit reflection: display-links-2741 (PR #2741)

> Cap: bullets only; Meta ignores >~40 lines unless operator asks.
> Canon: [`feature-work-lifecycle.md` § Exit reflection](../../tooling/feature-work-lifecycle.md#exit-reflection-gate-a--knowledge-cleanup)

## Shipped as

- PR(s): tiann/hapi#2741 (squash `133b4f53a`, 2026-12-17) — Cursor-only `display_links` MCP for unmangled URLs (re-cut #1564 / Fixes #1516)
- Absorber (if superseded): n/a
- Session: [Peer tools Wave 0/1 parent](/sessions/6384e438-bae4-4e31-b45c-00202e6b85d7) (merger); leaf [Peer #1564: display_links re-cut](/sessions/6a109dcf-9977-4d58-b526-78fb1b41cd76) observe-only through dogfood

## Non-code residue

- **Lane B vs dogfood are two paths:** dogfood label + elapsed countdown **is** the grant (no separate `hapi-laneb-authorise`). Canon had fused them; operator settled after Parent corrected Meta twice. Surviving rule: Meta CLI sweep never merges; seats may merge on a satisfied path. #1096 reframed: green ≠ path; grant or elapsed dogfood is.
- **Merged-tree verify before squash:** tip was ~35 commits behind merge base on a 238-file PR. Textual CLEAN ≠ builds. Parent merged locally, typechecked cli/hub/web, ran per-package suites (319 green), skipped full hub suite with an explicit basis (zero `hub/src` in the merge) that Meta independently confirmed.
- **Dead dogfood poller ≠ notifier:** `dogfood-2741` heartbeat died; window elapsed ~4d without firing. Background waiters fail exactly when the wait is long — Meta found it by polling (now a standing sweep item).
- **Origin-supply / fail-closed guard:** Blocker-class defect nearly "fixed" by a tautology across ~18 tips; independent Sol pass + dogfood paint (a18 on `:3110`) mattered more than bot tip-matched alone (#386 precedent: bot clean, cold found Blocker+Majors).
- **Soup absorb:** upstream PR tip was fat vs fork main (238f/142 hunks). Layer stayed DROPPED; dogfood evidence was isolated stack, not `:3006`. Correct — window > second observation.
- **Wake-prompt false positive:** `--wake-prompt` text containing `hapi-restart-hub` blocked every patient restart (tooling fixed `_hrh_is_drain` by basename). Unrelated to this PR's code but delayed soup dogfood of peer tools.

## Promote?

- [x] `lifecycle / tooling doc` — already amended (lane-B vs dogfood two-path). Optional follow-up: document **merged-tree verify** as a required step for large dogfooded PRs behind main (`feature-work-lifecycle.md` / merge-gate), not just trial-merge exit 0.
- [ ] `High-signal index` — optional one-liner: "dogfood elapsed = merge grant; still verify merged tree when tip is far behind base."
- [ ] `none`

## Open questions / landmines

- Fork still had `origin/feat/display-links-recut-1564` after upstream squash-deleted the PR head — delete fork remote in Gate A or it lingers as NO-TRACKING noise.
- Root `bun run test` `&&`-chains cli-first — never use it to claim package-green on a merge verify.
- Hub suite non-deterministic red on main (`expireInactive` vs `db.close`) — do not treat bare hub fail counts as decayed dogfood without a fixed denominator.

## Skip

- n/a (reflection written)
