# Exit reflection: hub-teardown-timer-leak (#2971)

> Canon: [`feature-work-lifecycle.md` § Exit reflection](../../tooling/feature-work-lifecycle.md#exit-reflection-gate-a--knowledge-cleanup)

## Shipped as

- PR(s): [tiann/hapi#2971](https://github.com/tiann/hapi/pull/2971) (Fixes [#2970](https://github.com/tiann/hapi/issues/2970); merge `a5a101792`)
- Absorber: n/a
- Session: [PR #2971: hub teardown timer leak](/sessions/aa9fd381-0bed-4285-901b-d0a4c2975dac)

## Non-code residue

- Derive upstream scope from `upstream/main`, not the soup tip. SessionHandlers looked clean on soup (fork already added `stop()`) and was still leaky upstream.
- Soup-only SyncEngine files with **no** `close()` are a timer leak, not the aborting closed-DB flake. Do not "stop()-before-close" files that never close.
- Forced repro (engine + `store.close()` without `stop()`) is the causal proof. This host's pre-fix baseline was already green, so full-suite tables were stability evidence, not red/green.
- Bot review caught `codexDesktop.test.ts` (22 real engines closed the store with the tick live). First-pass greps that only listed `new SyncEngine` without `.stop()` missed files that already `stop()` in some fixtures.
- Caught `[session-job-wake] … closed database` warns were that same mechanism; they went 22 → 0 after the Codex Desktop fix. Distinct from `Unhandled error between tests`.
- Chip/action string `full green - self-merge eligible (low-impact/dogfooded) (auto_tests_only)` came from `pr-merge-policy.sh` `pmp_action_for_lane`, not dogfood-countdown `ready`. Green ≠ merge auth; Lane B needs a grant or dogfood+48h.
- Meta's flake-fix bar: several same-SHA runs with a **stable executed total** (this tip: four runs, all `Ran 2696 across 207`). Pass count alone is worthless when files die partway.

## Promote?

- [x] `none` — no durable follow-up
- [ ] `High-signal index`
- [ ] `lifecycle / tooling doc`
- [ ] `tooling issue`

## Open questions / landmines

- Soup-only never-closed SyncEngine test files still leak timers; separate from #2971.
- Blocker-resolution in-flight sweep after `stop()` is a composed-layer hazard (parent owns the thin).
- `pr-merge-policy` still emits lane-B-shaped copy for `auto_tests_only` PRs that have neither grant nor dogfood window.

## Skip

n/a
