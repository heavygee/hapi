# Files absent from the soup tip — what was actually wrong, and what I got wrong

Written 2026-12-11 during the #2520 adoption. **Substantially corrected the same
night**, before anyone acted on it. The original version of this file claimed a
systemic silent-loss defect and proposed building a gate. Both claims were wrong.
The corrected finding is narrower and real.

## What I got wrong, and how

I measured 22 files present on fork `main` and absent from the live driver tip,
checked `config/soup-excised.yaml` (4 entries, no overlap), and concluded **"none
of these is a declared excision"**.

The authoritative registry for this class is a different file:
**`config/soup-base-completeness-allow.txt`** (23 entries). **13 of my 22 are
listed there**, under a reasoned deferral block: upstream web features held out
because adopting them against the fork-shaped `web/src` breaks the build — which
that file states was *measured, not assumed*.

So the alarming version of the finding — five features silently lost, nothing
declared — was an artefact of checking one registry and reading absence as
evidence. Same shape as trusting a grep that cannot match: I confirmed absence
in the place I looked and inferred absence everywhere.

The class was **already instrumented too.** `hapi-soup-base-completeness-check`
runs as a remat gate; it is what refused this very promote and named the files
to restore. The allowlist header already documents the exact failure mode I
thought I had discovered:

> the paired-vanish check exists because the 2026-11-19 absorb reported EXIT=0
> while missing 209 upstream files — every lost implementation had its test
> leave with it, so the suite stayed green.

I proposed building a gate that was already built, already running, and already
doing its job.

## What was genuinely wrong

**Six files**, none allowlisted, dropped by a resolution rather than deliberately
deleted. The gate named them and refused the promote until they came back:

```
hub/src/config/settingsLockDir.test.ts
hub/src/store/migration-v26-ladder.test.ts
hub/src/store/migration-v40.test.ts
hub/src/sync/sessionCache.hubGeneration.test.ts
web/src/components/UnblockReasonDialog.test.tsx
web/src/lib/sessionPatch.test.ts
```

Restored from `origin/main` in `1ffbb811d`. All six pass on this tree (hub 5
tests, web 16). My worry that restored tests would fail against
upstream-replaced components did not apply: they come from `origin/main`, which
already contains #2520, so test and component are the same vintage.

## The finding that survives, correctly scoped

The deferral block carries its own exit condition, and it is now met:

> **EXIT CONDITION:** delete this whole block the moment upstream grouping is
> adopted against the fork's SessionList. These files are not abandoned — they
> are upstream and will arrive again on every sync until adopted. If this block
> is still here after grouping lands, **someone forgot to remove it and the gate
> is silently permitting a real loss.**

The #2520 adoption (`ae74ac3e9`) adopts exactly that grouping against the fork's
`SessionList.tsx` — `layoutSessionGroups`, `collectGroupMembers`,
`renderGroupMembers`, `isMemberListOpen`, the member-list state, and
`bucketRunningGroups`. `sessionGroups.ts` and `DissolveGroupDialog.tsx` are back
in the tree because the merge could not compile without them.

So these entries now meet their stated exit condition and should be pruned,
their files restored:

```
web/src/lib/sessionGroups.ts            (already restored — adoption needs it)
web/src/lib/sessionGroups.test.ts
web/src/components/SessionList.groups.test.tsx   (already restored)
web/src/components/DissolveGroupButton.tsx
```

Deliberately **not** bundled into this promote: pruning an allowlist entry is a
claim that a deferral has ended, and each one deserves its own check rather than
riding along inside a 40-file adoption.

The non-grouping entries in that block — `chatShortcuts`, `useChatShortcuts`,
`shortcuts.tsx`, `SessionFilesPanel.tsx`, `codexPatch.ts`, the `SessionChat.*`
tests — are a separate deferral and stay. They are genuinely absent from the
dogfooded soup, by decision, and that is worth the operator knowing as a
decision rather than as a defect.

## What the adoption did fix

`sessionGroups.ts` and `DissolveGroupDialog.tsx` are restored, `isArchivable` is
exported again from `ProjectGroupRow.tsx`, and
`disambiguateProjectGroupTitles`, `bucketRunningGroups`,
`SessionGroupRowSummary`, `sameGroupSummary` and the member-list state are
grafted back — every one of which had been stripped out of a *surviving* file.
That is the harder half of this defect class: a file that still exists but lost
its exports, which no file-presence check can see.

The fork's own stub in `SessionList.tsx` said the group-leader feature "hasn't
been absorbed into this tree". It now has been.

## Method notes worth keeping

Four probes lied during this investigation, and **every one failed in the
direction of "nothing here"** — the direction that ends an investigation early:

1. `git merge-tree` emits conflict markers as **diff lines** (`+<<<<<<<`), so an
   anchored `^<<<<<<<` grep reports a conflicted merge as clean. A synthetic
   guaranteed-conflict control exposed it. (The PR watcher then measured a
   further case: with `--write-tree`, conflicts surface as *stage entries plus
   the word CONFLICT* and **no markers in any form** — so the exit code is the
   only reliable signal.)
2. `git diff --no-index` with process substitution reported "1 hunk" for every
   file, including ones differing in 45 places.
3. `grep` on `hub/src/sync/workGraphNotifyIngest.ts` returns nothing at all: the
   file carries 4 deliberate NUL bytes (upstream uses `\0` as a composite-key
   separator and documents it), so grep classifies it binary and skips silently.
   Use `grep -a`.
4. **Checking one registry and concluding "not declared".** The cheapest of the
   four to avoid: ask what else could record this decision before reporting that
   nothing does.

via [HAPI](https://hapi.run)
