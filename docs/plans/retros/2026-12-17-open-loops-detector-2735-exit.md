# Exit reflection: open-loops-detector (#2735)

> Cap: bullets only; Meta ignores >~40 lines unless operator asks.
> Canon: [`feature-work-lifecycle.md` § Exit reflection](../../tooling/feature-work-lifecycle.md#exit-reflection-gate-a--knowledge-cleanup)

## Shipped as

- PR(s): tiann/hapi#2735 (squash merge `7d74c632c`, 2026-12-17) — `GET /api/work-graph/open-loops` over elevated `AGENT_NOTIFY_SUMMARY` work_ads
- Absorber (if superseded): n/a
- Session: [open-loops-detector](/sessions/4b31ddde-5123-4882-b5cf-24cd959939b3)

## Non-code residue

- Pre-merge: local absorb of `upstream/main` (121 behind), typecheck + 35 hub tests on **merged tree**, then `reset --hard` to tip and squash-merge untouched — keeps tip-matched review **and** proves the landable artefact
- Dogfood path ≠ lane-B laneb path: elapsed `dogfooded` **is** the merge grant; do not wait for a second TTY laneb (operator settled 2026-12-17; canon amended)
- Bare `dogfooded since <ISO>` is insufficient paper trail — substantive receipt (live counts, invariants, empty-namespace negative control, soup tip match) belongs in a PR **comment**, not the body (`inputId`)
- Wake-on-terminal countdown babysit went zombie at window exit (~90h overdue merge) — background watcher ≠ notifier; clear the dead meter, do not rely on it alone
- Sibling #2734 (unanswered peer-delivery loops): live DB ~93% of `sentFrom=peer` rows already carry `sourceSessionId`; read-only query can cover attributed majority — do not park whole issue on a blanket "producer first" claim

## Promote?

- [x] `lifecycle / tooling doc` — `docs/tooling/feature-work-lifecycle.md` (or dogfood merge section in `docs/operator/AGENTS.md`): when tip is far behind main, **merged-tree local verify** (absorb + typecheck/tests, discard, merge PR tip) before dogfood/self-merge; do not treat trial-merge exit 0 as build proof
- [ ] optional second: High-signal index row for "elapsed dogfooded = grant (no second laneb)" only if Meta's 2026-12-17 AGENTS amend is not already indexed

## Open questions / landmines

- #2734 still OPEN / `loe:s` — re-scope with discovery; attributed peer rows are already queryable
- Soup remat / fork-main sync (main was 1 behind at brief time) is Meta/operator — not this peer
- Fleet still needs remat before `:3006` serves the upstream-landed blob without the dropped layer

## Skip

- n/a (reflection written)
