# `mw_broom_latch` forgives `not_archived`, and archive is then never dispatched

Raised 2026-12-11 by the Meta PR watcher as "branch-absence collapses two
actions into one predicate". The gap is real. The locus is different, and two
intermediate theories — theirs and mine — were wrong, so the path is written
out here rather than summarised.

## The claim, and why it needed checking

> `ce96affb5` narrowed wave reachability so a wave can only form while the PR
> head branch still exists — delete the branch and the member brooms to 🧹, so
> the batch unlock never fires. The unlock dispatches **two** things: branch
> delete and archive. If the branch is already gone, branch-delete is moot but
> archive is still owed.

Archive is the last step of the cleanup chain the PR watcher is accountable
for, so a silently forfeited archive lands on their seat.

## Two wrong theories first

**`mw_member_complete` does not broom on branch-absence alone.** It requires
`lifecycle == archived` *and* branch absent *and* `wave_member_clean` *and* a
non-empty branch. An unarchived member returns `not_archived` and exit 1. So
completion cannot forfeit archive — archive precedes completion.

**`mw_merged_nothing_owed` is not a hole either**, which was my theory on
reading it: it checks only "not cited" + "clean", with no archive condition.
But its first line is `mw_manifest_pr_cited && return 1`, and its only
production caller (`hapi-meta-daily.sh:1080`) is the watch-only / third-party
path — a PR never cited in the soup manifest, where the inline comment is
explicit: *"nothing to drop, no peer to archive."* The omission is correct for
that path. Reading the call site is what killed this theory; the function body
alone looked like a defect.

## The actual gap

`lib/meta-wave.sh`, `mw_broom_latch`:

```sh
[[ "$prev" == "🧹" ]] && return 0          # latch: already broomed once
...
for tok in "${toks[@]}"; do
    case "$tok" in layer|worktree|branch) return 1 ;; esac   # soup dirt owed
done
for tok in "${toks[@]}"; do
    case "$tok" in not_archived|no_branch) return 0 ;; esac  # <-- here
done
```

The second loop brooms to 🧹 when the only outstanding reasons are
`not_archived` or `no_branch`, and it is reached when `prev` is **not** 🧹 —
i.e. on a member that was never broomed before, so no archive has happened.

Therefore: branch deleted by hand + session not archived ⇒ reasons are
`not_archived` alone ⇒ latch brooms to 🧹 ⇒ the babysit ends ⇒ **archive is
never dispatched.** The watcher's conclusion holds; the mechanism is the latch,
not `mw_branch_absent`.

## Why those two tokens are not alike

`no_branch` and `not_archived` sit in one bucket, and they are opposites:

- `no_branch` — the headRef is unknown/gone. There is **nothing left to
  delete**. An absence of work.
- `not_archived` — the session has **not** been archived. That is **outstanding
  work**, and the only thing that performs it is the dispatch this broom
  cancels.

Treating outstanding work as equivalent to absent work is the same shape as the
other defects found the same night: one predicate standing in for two distinct
facts, failing in the quiet direction. See
`2026-12-11-text-vs-target-guard-sweep.md`.

## Why it is not fixed here

The latch exists to stop a real regression: *"resume must not demote complete →
merged solely because lifecycle left archived"* (`e4d152f3`, 2026-08-11), with
the hitchhike-demotion recovery added for #1598 (2026-11-04). Deleting
`not_archived` from that list re-breaks both, and this code runs unattended on
the hourly daily with branch-delete and session-archive downstream.

So it wants daylight and a red/green, not a 00:30 edit. The shape of the fix,
for whoever takes it:

1. `no_branch` stays forgivable. `not_archived` does not, **unless** there is
   genuinely no session to archive — which is a different question from
   "lifecycle is not currently `archived`", and needs its own predicate rather
   than being inferred.
2. The `prev == 🧹` latch at the top already covers the resume case it was
   built for, because a member that reached 🧹 once has had its archive
   dispatched. The second loop is what over-reaches.
3. A red/green must include the #1598 hitchhike-demotion case, or the fix for
   this gap silently reintroduces that one.

Related and also deferred: extracting the 🔧 → 🧹 chain at
`hapi-meta-daily.sh:1011-1070` into `meta_merged_chip_for … → emoji\taction`,
so this logic is reachable without the 22-minute suite. The triage session
declined to write a test-only reimplementation of the chain on the grounds that
a parallel model drifts and then certifies the wrong thing — which is exactly
what this whole episode was. That is the right call, and the extraction is the
honest alternative.

via [HAPI](https://hapi.run)
