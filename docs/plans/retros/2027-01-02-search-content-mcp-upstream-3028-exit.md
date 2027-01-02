# Exit reflection: search-content-mcp-upstream (tiann/hapi#3028)

## Shipped as

- PR(s): tiann/hapi#3028 (merged fd371c5d6, 2027-01-02T15:39:03Z); spun off tiann/hapi#3249 (test-message clarity, open)
- Absorber (if superseded): n/a
- Session: 22daa4d8-2489-41d8-b5f4-e290d954cd79 ("tooling pain killer")

## Non-code residue

- Seven review rounds total across the session, all via the standard reply-cite-fix-commit → resolveReviewThread loop; no new process needed.
- A genuine Major appeared a week into "banked": tiann/hapi#3029 (pinned default-tool-count test) merged while this branch was idle and had never absorbed it, so GitHub's merge-ref computation failed a test this branch's own files didn't contain — looked like noise, was real. Root-caused by reading the finding, not the summary.
- That recurrence (same test, third time paying the same archaeology cost — once on the fork, once on #3028, see commit history) became its own small upstream PR (#3249) rather than just a private lesson.
- Mid-fix, a `git checkout --` used for a revert-arm restore wiped an uncommitted real fix along with the temporary break. Caught immediately via a positive-control grep (searched for the new text, found nothing) rather than assuming the restore worked. Redid from memory, re-verified via Edit-based reverts after that.
- `hapi-mirror-hygiene-guard.sh`'s `_under_worktree()` has a real gap: it recognizes `~/coding/hapi/worktrees/*` and the hyphenated-sibling real-path spelling, but not the nested layout's real-path spelling (`/work/coding/hapi/worktrees/*`) — `bun install` is denied there even though it's a legitimate worktree. Worked around by using the `~/coding` spelling; did not touch the script.
- Link-pr hygiene slip: spinning off #3249 silently took the session's "primary" PR-link slot from #3028 (still open at the time). Meta watcher caught it by reading `externalRefs` directly rather than trusting my claim that #3028 was still linked. Re-linked #3028 primary / #3249 secondary once flagged.

## Promote?

- [x] `tooling issue` — heavygee/hapi#437: "hapi-mirror-hygiene-guard.sh: `_under_worktree()` misses the nested layout's real-path spelling". Why: same bug class the script's own comments say was already fixed for the hyphenated-sibling layout (2026-12-20, #336); this is the same gap in the other of the two recognized layouts.

## Open questions / landmines

- #3249 still open (rebased cleanly onto #3028 post-merge, CI pending) — low-impact shape, needs a lane-B grant or the dogfooded+48h path. Not urgent; message-only change with no behavior impact.
- Worktree `~/coding/hapi/worktrees/search-content-upstream` (branch `feat/search-content-mcp-upstream`, fully merged) and `~/coding/hapi/worktrees/tool-budget-test-hint` (branch `fix/tool-budget-test-failure-hint`, #3249 still open) — only the first is safe to remove now.
