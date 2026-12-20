# Exit reflection: github-credential-settings (tiann/hapi#2973)

## Shipped as

- PR(s): tiann/hapi#2973 (merged `d618dfdec4`, by @tiann), 23 review rounds
- Absorber (if superseded): n/a — merged directly
- Session: /sessions/adb37c1a-75b8-4886-85b0-d0143e527abb

## Non-code residue

- **The review's own stopping condition was unreachable, and that cost 25 rounds before anyone checked.** "Ship when a verdict comes back clean" assumed a bot-driven review converges to silence; it never did across 25 bodied verdicts (severity converged to zero Majors, volume never did). The orchestrator caught this only after Meta surfaced the trend data. Worth a standing rule for any long-review-cycle PR: define the exit on diminishing-returns + whatever actually gates landing (merge-path size caps, labels), not on "a round with nothing left to find."
- **The handoff doc existed working-tree-only for 8 rounds (12-19) before anyone checked it was actually committed** — "continuously updated" and "actually persisted" are different claims, and a peer's `ls -l` check confirmed existence, not persistence.
- **Test-design trap taxonomy, assembled over 2 rounds: mask rule (a recovery mechanism satisfies the assertion regardless of the fix), realism trap (making a mock MORE faithful reintroduces the mask, since reality contains the recovery), over-broad observation (spying on a channel wider than the thing under test).** All three share one symptom — the test passes for a reason other than the fix — and all three are caught by the same backstop: revert the fix and confirm genuine red.
- **Sibling-site sweep rule, needed 3 times in one module:** after fixing how one call classifies/handles something, enumerate every OTHER call touching the same service/pattern and check each against the same predicate, rather than trusting it "looks similar."
- **Degenerate-argument check:** a callee that accepts a parameter with a dedicated branch for it is itself evidence that parameter is load-bearing — passing `null`/a default for it needs the callee's contract read, not assumed. Caught my own fix for one finding quietly reintroducing that same finding.
- **The fourth verdict-currency check** (count reviews matching the tip commit OID; if >1, know why rather than treating count>1 as automatically suspicious or automatically fine) was independently discovered by both the coding peer and the Meta PR-watcher peer the same night, converged on the same correction.
- **A long-lived, round-appended PR body/handoff doc silently accumulates stale "current" claims a later round corrects** — a coherence pass ("does any entry contradict a later one") found 4 in the PR body alone on the first such pass, past round 10.

## Promote?

- [x] `lifecycle / tooling doc` — `docs/tooling/pr-review-loop.md`: add a line under whatever section covers long babysit/review cycles — "if a PR's review stopping condition is 'wait for a clean verdict,' check early (by round ~10) whether severity is converging while volume isn't; if so, the exit is a diminishing-returns judgment call for the orchestrator/operator, tied to whatever actually gates landing (size cap, labels, fleet seal) — not a wait for a round that may never come."

## Open questions / landmines

- The fork's dogfood-proof worktree/branch pattern (a parallel PR on heavygee/hapi tracking the same feature pre-merge) worked well for staging real-use testing, but needs an explicit close-on-upstream-merge step — PR #392 was still open and pointing at the same branch about to be deleted; closing it wasn't in the documented cleanup sequence anywhere, just inferred from git hygiene. Worth adding to the "after upstream merge" doc explicitly if this pattern recurs.
- Driver layer was HELD UNCOMPOSED the entire time (never actually entered live `:3006` soup) — so this PR never got real dogfood mileage before merging. Not a landmine for THIS PR (it merged fine), but worth noting the planned dogfood-before-merge sequencing didn't actually happen here; the feature will get its first live exposure post-merge, via the normal upstream sync.
