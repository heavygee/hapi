# Triage: the 13 failing assertions in `hapi-meta-daily.test.sh`

**Date:** 2026-12-11
**Scope:** the 13 cases that have been invisible since the suite was skipped on 2026-10-01
(workflow comment corrected in `583e26597`; the "hang" was a `timeout 60` misread of a
~26-minute suite).
**Verdict:** all 13 are **test stale** — specifically *fixture* stale. Not one expectation
was wrong; every assertion still describes behaviour the code is supposed to have and still
has. What rotted is the fixture's ability to put the daily into the state under test.

## Root cause: the suite lost its grip on provenance

Three deliberate, issue-cited changes moved the `🔧 MERGED` decision off the manifest the
test can inject:

| Commit | Date | What changed |
|---|---|---|
| `ce96affb5` | 2026-11-04 | `mw_broom_latch` — a Gate-A-clean merged PR brooms to 🧹 when the only outstanding reasons are `not_archived` / `no_branch` (#1598) |
| `c85ade368` | 2026-11-20 | `mw_merged_nothing_owed` / `mw_manifest_pr_cited` — a merged PR **never cited** in the manifest is 🧹 watch-only, not sticky 🔧 (tiann/hapi#2526) |
| `3511ed20a` | 2026-11-20 | cite/provenance reads `hapi_manifest_provenance_path` = `$HAPI_PRIMARY/config/driver-manifest.yaml`, and **deliberately ignores `HAPI_META_MANIFEST`** (#2376 inverse) |

The suite injects `HAPI_META_MANIFEST=$WORK/manifest.yaml`, which after `3511ed20a` is
*composition* only. Provenance came from `$HAPI_PRIMARY/config/driver-manifest.yaml`, and
`HAPI_PRIMARY` defaults to `$HOME/coding/hapi` — so **the suite was reading the operator's
live 139 KB driver manifest** (and live `worktrees/`) as its fixture. That manifest does not
cite `#300`, so the merged PR the whole 🔧 half of the suite is built on silently became
🧹 "nothing owed".

The consequence is the 13 failures: four feature areas, one lost input.

It also made the suite's verdict depend on the host. Where
`~/coding/hapi/config/driver-manifest.yaml` is absent, the daily falls back to the
`HAPI_META_MANIFEST` override (`hapi-meta-daily.sh:947-951`) and the 13 pass. The suite was
red on the runner host and would have been green on a box without an estate checkout.

**It is not why the suite takes 26 minutes.** I initially thought it was and was wrong: the
first comparison I drew was between runs under different fleet load. Controlled, same-load
A/B on a 58-check subset: leaky 11m40 wall / 2m59 user → hermetic 9m06 wall / 2m00 user. So
the live-manifest read cost about a third of the CPU, not an order of magnitude. The full
suite after the fix: **22m39 wall, 5m10 user + 1m47 sys**. ~7 minutes of CPU stretched over
22 minutes by contention — ~60 sequential invocations of a jq-heavy bash script on a busy
8-core box. The length is structural, not a leak.

## Per-case classification

All **test stale**. Grouped by the commit that changed the behaviour.

### `ce96affb5` (2026-11-04) — 7 wave cases
`wave no-ping: state ready or collecting` · `wave no-ping: defer awaiting_ping_window in
queue` · `wave ping: unlocks Meta tooling session` · `wave ping: state dispatched` ·
`wave busy: stay ready` · `wave busy: defer rebuild_busy` · `wave no-tooling-id: stay ready`

Section 18 emptied the manifest, intending "no active layers → members clean → wave ready".
Post-`ce96affb5` that is no longer the wave-member state: an uncited (or branch-unknown)
merged PR brooms to 🧹 and never joins a wave, so `mw_advance_wave` saw zero members and
returned `idle` / `no_owned_merged` for every case.

The real wave-member state is: merged, **cited** in the recipe, layer DROPPED, worktree gone
(Gate A clean), **branch still alive** — i.e. branch delete + archive are what the unlock
dispatches. Fixture now says exactly that.

Bisect-verified: `ce96affb5~1` → 15/15 pass, `ce96affb5` → 7 fail, identical set at HEAD.

### `3511ed20a` (2026-11-20) — 4 ping / emit-window cases
`run1: pinged #300 merged (cccccccc)` · `run2: window-rouse re-pings 🔧 #300` ·
`emit window: sticky work POSTs` · `emit window: payload uses window reason key`

The main fixture keeps #300 sticky with `# PR #300 still in soup — Gate A dirty` above an
active `- branch:` layer. Correct content, wrong file: after `3511ed20a` the cite is read
from the repo recipe. Pointing `HAPI_PRIMARY` at a temp tree whose recipe *is* the fixture
turns all four green with no other change.

### `c85ade368` (2026-11-20) — 2 blockedUpstream cases
`blockedUpstream: mixed blocked+🔧 still pinged (cleanup)` ·
`blockedUpstream: second window still rouses blocked+🔧`

Section 26's manifest carried `- branch: feat/shipped-thing` with **no `#300` cite comment**.
A bare layer line is not attributable to the PR, so #300 was Gate-A clean and uncited →
🧹 nothing-owed → no cleanup ping. The section's own comment claimed "Gate A dirty", so the
intent is unambiguous; the fixture just never said it in a way the matcher reads.

## Fix

`scripts/tooling/hapi-meta-daily.test.sh` only — 29 insertions, 4 deletions, no production code.

1. **Hermetic `$HAPI_PRIMARY`** (`$WORK/primary`): recipe symlinked to the fixture manifest,
   and a real git repo holding `feat/shipped-thing` so Gate A can be asked about the branch.
2. **Section 18 manifest** → a DROPPED cite of #300 with the layer commented out, plus
   `headRef` in the batch mock. That is the wave-member state.
3. **Section 26 manifest** → the `#300` cite comment its own comment already promised.
4. **Tightened one assertion.** `wave no-ping: defer awaiting_ping_window` matched
   `awaiting_ping_window|WAVE CLEAR`; the second alternative is the section header, printed
   unconditionally. Renaming the defer reason in the lib did not fail the test. Now it does.

## Red/green and mutation testing

Progressive red → green on a 58-check subset harness, each step fixing a distinct subset:

| Harness | Fails |
|---|---|
| baseline (as skipped) | 13 — byte-identical to the reported set |
| + hermetic `HAPI_PRIMARY` | 9 (the 4 ping/emit cases go green) |
| + section 18 DROPPED cite + headRef, section 26 cite | 7 (blockedUpstream pair green) |
| + real git repo holding the branch | **0** |

Mutation tests against a throwaway copy of `scripts/tooling` (5 of 5 caught, each by a
distinct subset — i.e. the green is powered, not vacuous):

| Mutation | Caught by |
|---|---|
| `defer="awaiting_ping_window"` renamed | 1 case (only after the tightening above) |
| `--no-ping` dispatches anyway | 3 wave cases |
| `rebuild_busy` ignored | 3 wave cases |
| `mw_merged_nothing_owed` ignores the cite | 7 wave cases |
| `mw_broom_latch` always brooms | 7 wave cases |
| manifest layer never active (Gate A always clean) | all 4 ping/emit + both blockedUpstream |

## Observations not fixed (no mandate; flagged deliberately)

- **`mw_wave_member_clean`'s sibling fails open.** `mw_branch_absent` (lib/meta-wave.sh:437)
  returns "absent" (= clean) when `git` fails for any reason — not a repo, bad path, git
  missing — while the same function fails *closed* on an empty branch, and its caller's
  contract is "fail closed on any dirty bit or unknown branch". In production `git_dir` is
  always a real repo so it does not bite; it is a latent fail-open in a fail-closed gate.
- **`wave hold: not dispatched` and `wave hold: wave idle or empty members` were passing
  vacuously** for the same two months. They assert an unacked 🛑 hold keeps a merged PR out
  of the wave — but *nothing* was entering the wave, so they proved nothing. They are
  meaningful again as of this change, and still pass.
- **Wave reachability narrowed.** Post-`ce96affb5` a wave can only form while the PR head
  branch still exists; once it is deleted the member brooms to 🧹 and the batch unlock never
  fires for it. That is the common real case (merged PR branches usually survive) and the
  change is documented, so it is almost certainly intended — but it was previously untested
  and is worth a conscious confirmation.
- **`hapi-meta-daily.sh:96`** describes the suite as "a 26-minute suite with 13 pre-existing
  failures, skipped in CI" as live fact. Needs a past-tense touch once the skip lifts.

## Verification

Full suite on the fixed tree: **171 passed, 0 failed** (22m39 wall). Siblings unaffected and
still green: `lib/meta-wave.test.sh` 105/105 in 5.2s.

## Recommendation: where the suite should run

**Do not un-skip it in `soup-redeploy.yml`.** The 22 minutes is structural, not a leak, so
the original reasoning holds: it would add ~20 minutes to every soup redeploy. Raising
`timeout 60` to ~30x in the hot path is the wrong shape even though it would work.

Proposed instead:

1. **Scheduled run, daily, off-peak** — one workflow (or a `hapi-meta-daily.test.sh`-only
   job) on a cron at a quiet hour, `timeout 2700` (2x the observed 22m39, since the wall
   time is contention-dominated and will vary with fleet load). Daily rather than per-push:
   the daily script changes most days, and a 24h detection window on a tool that pings the
   whole fleet is proportionate.
2. **Keep the fast siblings in the per-redeploy gate**, where they already are and already
   pass inside `timeout 60`: `lib/meta-wave.test.sh` (105 checks, 5s) covers the Gate A /
   broom / wave predicates, and `hapi-meta-daily-queue.test.sh` (14 cases, sub-second)
   covers ✅ queue routing. Between them they would have caught most of what the slow suite
   catches.
3. **Next step, not done here: extract the merged-chip decision.** The one thing only the
   slow suite can reach is the `🔧 → 🧹` chain inline in the daily's session loop
   (`hapi-meta-daily.sh:1011-1070`): `mw_member_complete` → `mw_merged_nothing_owed` →
   `mw_broom_latch`. A pure `meta_merged_chip_for <provenance> <path> <pr> <lifecycle>
   <git_dir> <headRef> <related> <hints> <prev_emoji>` printing `emoji\taction` would make
   all six non-wave cases here testable in a second, the way `meta_ok_queue_for` did for
   queue routing. I deliberately did not reimplement that chain as a test-only helper — a
   parallel model of the decision would drift from the real one and then certify the wrong
   thing, which is the failure mode this whole triage was about.

## Addendum: `--section`, landed on the PR watcher's ruling

The triage above needed ~20 runs. At full length that is most of a day, so it was actually
done against hand-extracted subsets in `/tmp` — the wave block alone, the sticky-🔧 chain
alone. Those were the one artefact of this work that was not in-repo, and the watcher ruled
they had to land before the session closed: *"a harness is a learning in executable form, and
prose is not a substitute for it. The person who needs this is whoever gets paged by the
first red scheduled run, and they will need it before they understand the suite."*

`hapi-meta-daily.test.sh --section <substr>[,<substr>…]` re-emits the preamble plus each
matching `# ==== N. title ====` block into a temp script and runs that. `--list-sections`
prints the 27 blocks. Matching is a case-insensitive substring of the marker line rather than
the printed number, deliberately: the file has **two** sections numbered 12, so numeric
addressing is ambiguous.

**The honesty constraint matters more than the speed.** Most of blocks 1-17 inherit state and
mocks from their predecessors, so running one alone can fail with nothing wrong. Only blocks
verified green in isolation are listed in `SECTION_STANDALONE`; every other selection prints
a warning naming the risk before it runs. A subset harness that emits silent false reds is
worse than no harness — a red that reads as noise is precisely how the "known hang" label
survived two months.

Verified green standalone, each run on its own: wave-clear 15/0, blockedUpstream 11/0,
Sparling 10/0, Empty metadata 5/0, Display-title 5/0, operator hold 11/0, fork chip 37/0.
Controls: a dependent section warns, an unmatched spec exits 2 without running anything, a
standalone section emits no warning.

One trap found while building it, and it is the reason the warning text exists: the generated
copy lives in `/tmp`, so its own `BASH_SOURCE` pointed `DIR`/`SCRIPT` at a daily that was not
there. Every mock was still intact, so the suite ran and produced confident sub-second reds —
5 passed, 10 failed on a block that is actually 15/0. The paths are now pinned to the
checkout. That failure mode is exactly what a subset runner must not do quietly.

## Decisions respected

- Skip left in place; `soup-redeploy.yml` untouched.
- Workflow comment from `583e26597` not re-edited.
- No 30x timeout raise in the hot path. On the watcher's correction: `timeout 2700` is 1.67x
  the observed worst (1616s), not 4x the fast run (641s). A timeout catches a hang; it is not
  a performance budget, and tightening it here would re-create the misread this triage
  disproved.
