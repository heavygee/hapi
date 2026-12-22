# Exit reflection: archive-metadata-chokepoint (#2839)

> Cap: bullets only; Meta ignores >~40 lines unless operator asks.
> Canon: [`feature-work-lifecycle.md` § Exit reflection](../../tooling/feature-work-lifecycle.md#exit-reflection-gate-a--knowledge-cleanup)

## Shipped as

- PR(s): tiann/hapi#2839 (squash merge `b21dfaae8`, 2026-12-11) — REST create/adopt strip of forged `lifecycleState=archived`
- Absorber (if superseded): n/a
- Session: [archive-peer-2020 / #2839 babysit](/sessions/c99aab2b-2481-45f5-9762-968fdfe549bb) (cwd = `archive-peer-2020` worktree; implementer wt was sibling `archive-metadata-chokepoint`)

## Non-code residue

- Final scope was Meta-authorized **REST strip only**; Hub exit-evidence / sole-writer claims moved to #2845
- Two Approach “exit proof” prescriptions rejected (`cli-death-observed`, `hub-observed-disconnect-after-shutdown`) — transport/death ≠ process exit
- Valuable root cause banked in #2845: `stopRunnerSession` returns a **bare status** and cannot identify the generation it stopped; Hub-side exit proof needs a contract change
- Sibling implementer worktree + `fix/archive-metadata-chokepoint-2838` already deleted before this 🔧 ping; #2839 never had its own soup layer (lands via fork-main sync)
- Do **not** drop `feat/archive-peer-2020` — different product (#2020 / archive_peer); manifest disposition already records this (2026-12-11)
- #2740 stays parked on #2845

## Promote?

- [x] `none` — durable follow-up already filed as [#2845](https://github.com/tiann/hapi/issues/2845); no AGENTS/lifecycle paste owed from this babysit

## Open questions / landmines

- Next remat/sync must pick up `archivedLifecycleStrip` from upstream/main onto soup tip (manifest notes 0 hits on live tip until fork-main sync)
- Gate A for this session ≠ rmtree `archive-peer-2020` — that wt still carries unlanded `archive_peer`

## Skip

- n/a (reflection written)
