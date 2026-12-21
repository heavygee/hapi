# Exit reflection: search-peers-2739 (PR #2739)

> Cap: bullets only; Meta ignores >~40 lines unless operator asks.
> Canon: [`feature-work-lifecycle.md` § Exit reflection](../../tooling/feature-work-lifecycle.md#exit-reflection-gate-a--knowledge-cleanup)

## Shipped as

- PR(s): [tiann/hapi#2739](https://github.com/tiann/hapi/pull/2739) (squash `ef4e50dc1`, 2026-12-20) — Fixes #1710; re-cut of closed #2010
- Absorber (if superseded): n/a
- Session: [Peer #2010: search_peers re-cut](/sessions/19bfefca-f779-406b-867b-88281b6a9784); parent [upstream peer-tools backlog](/sessions/6384e438-bae4-4e31-b45c-00202e6b85d7)

## Non-code residue

- Fat upstream PR tip vs fork main (26c/49f) is not a soup tip. Dogfood used thin `driver/search-peers-2739` @ `72f1121f2` (POST `/sessions/search` already on `:3006`); do not promote the recut branch itself.
- `dogfooded` is a promote into lane B (`docs/operator/AGENTS.md`). `too_many_files` only explains why #2739 *started* in lane A. After stamp + 48h, countdown is the grant — no second `hapi-laneb-authorise`, no tiann wait. Two seats reading the conservative half stalled #2735 ~90h.
- GitHub `mergeable` cache lagged a keep-both re-merge with #2741 (`display_links`). Local `git merge-tree --write-tree` vs `upstream/main` was the check that matched reality.
- Tip-matched Codex Minors that landed: UTF-16 truncate (CLI dense rows) and Greek `ς→σ` fold in `sessionSearchMatch.ts` only. Tip28 fuller NFC fold stayed deferred (Turkish `İ` / `ß` length risks).
- Parent ran live ranked-inventory + stamp; leaf prepared-only. Duplicate countdown jobs (`dogfood-2739` / `dogfood-2739-countdown`) were fine; the leaf meter went stale (dead heartbeat) and had to be cleared before archive.
- False-MERGED product-file check must use the real path (`hub/src/web/routes/sessionSearchMatch.ts`). Squash means the PR tip is not an ancestor of `upstream/main`; merge commit + landed files are.

## Promote?

- [x] `none` — lane-B / dogfood two-path already recorded on #2741 exit; no new durable follow-up
- [ ] `High-signal index`
- [ ] `lifecycle / tooling doc`
- [ ] `tooling issue`

## Open questions / landmines

- Tip28 NFC / fuller case-fold still unshipped.
- Soup leftovers after drop: `driver/search-peers`, `feat/search-peers` (closed #2010), plus thin/soup worktrees if a later peer does not reap them with Gate A.
- False-MERGED brief path must name a file the PR actually added; a missing guessed path looks like a failed land.

## Skip

n/a
