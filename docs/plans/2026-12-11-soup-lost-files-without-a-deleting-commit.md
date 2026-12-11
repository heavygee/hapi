# The soup is missing 22 files that fork main has, with no commit that deleted them

Found 2026-12-11 while resolving the #2520 upstream adoption. Measured, not inferred.

## The finding

22 files present on fork `main` are **absent from the live driver tip**
(`2c7e235c7`). None of them is declared in `config/soup-excised.yaml` (4 entries,
no overlap). 8 are production code, 14 are tests.

The decisive part: **the commits that created these files are ancestors of the
tip.** The soup absorbed the work and then lost the files.

```
chatShortcuts.ts        added 6c8636d1f  13 days ago   creating commit IS an ancestor of the tip
sessionGroups.ts        added 10e582fce   9 days ago   creating commit IS an ancestor of the tip
SessionFilesPanel.tsx   added 8ffc5bc34  13 days ago   creating commit IS an ancestor of the tip
```

So this is not "not yet absorbed". A merge discarded them, and because a merge
records the deletion as the resolved state, every later merge honours it as
intentional. `git log --full-history --no-merges --diff-filter=D -- <path>`
finds **no deleting commit** — only merges touch these paths.

## Why no gate caught it

- 14 of the 22 are tests. **A test that does not exist cannot fail.**
- Sentinels catch deletion of a *declared* marker. None of these had one.
- The excision registry is the sanctioned way to record a deliberate removal, and
  it was bypassed — not maliciously, just silently.
- Nothing compares the tip's file set against fork main's.

## Confirmed absent by content, under any path

Verified with controls (a known soup-only string and a known-both string):

| feature | refs on fork main | refs in the tip |
|---|---|---|
| `chatShortcuts` | 11 | 0 |
| `useChatShortcuts` | 9 | 0 |
| `sessionGroups` | 3 | 0 |
| `SessionFilesPanel` | 18 | 0 |
| `codexPatch` | 6 | 0 |

The served bundle agrees: zero hits for four of the five.

`DissolveGroupDialog` was the interesting one — the component file was gone while
`SessionActionMenu.tsx` still carried an `onDissolveGroup` prop. That prop is
optional and the menu item only renders when a caller passes it, so the
affordance was inert rather than lying. That is the better of the two failure
modes, and it is luck, not design.

## The loss is wider than the 22 files

Restoring the files alone is not enough: the same silent drops stripped call
sites out of roughly **13 surviving files**.

```
chatShortcuts        missing from: ComposerButtons.tsx, HappyComposer.tsx, SessionChat.tsx,
                                   composerDictateShortcut.ts, settingsTransfer.ts (+ tests)
SessionFilesPanel    missing from: SessionChat.tsx, router.tsx, routes/sessions/files.tsx
codexPatch           missing from: knownTools.tsx, views/CodexPatchView.tsx
```

A producer restored without its consumers is inert code, not a working feature.

## What the adoption merge already fixed

`sessionGroups.ts` and `DissolveGroupDialog.tsx` are **restored** in
`ae74ac3e9`, because upstream's group-leader rendering imports them and the
merge could not compile otherwise. That also required re-exporting
`isArchivable` from `ProjectGroupRow.tsx` and grafting back
`disambiguateProjectGroupTitles`, `bucketRunningGroups`,
`SessionGroupRowSummary`, `sameGroupSummary` and the member-list state — every
one of which had been dropped from a surviving file.

The fork's own stub in `SessionList.tsx` said the group-leader feature "hasn't
been absorbed into this tree". It had been, then it was lost, and the stub
outlived the loss.

## Deliberately NOT in that merge

The other 20 files. Two reasons, both about keeping a 40-file adoption
verifiable:

1. The wiring gap above means the files alone change nothing.
2. 14 of them are fork tests written against components the adoption **replaces**
   with upstream's versions, so they would fail for reasons unrelated to the
   adoption and would block the soup for every peer.

## Proposed gate

Name it for the actionable fact, not the mechanism: **"the tip is missing a file
fork main has"**. A mechanism name ("merge-drop detector") pre-selects one cause
and goes blind to the rest.

```
comm -13 <(git ls-tree -r --name-only <tip> | sort) \
         <(git ls-tree -r --name-only origin/main | sort)
```
minus everything declared in `config/soup-excised.yaml`.

Prevalence and specificity are both measured, which is the bar a gate has to
clear before it earns a place:

- **Prevalence:** 22 files, 5 features, 9–13 days, zero gates noticing.
- **Specificity:** the intended state is "the tip is a superset of fork main,
  modulo declared excisions". Today's count is 22 with none declared, so the
  check discriminates rather than firing on the normal state.
- **Scope:** file presence only. It cannot see stripped call sites inside a
  surviving file, which is the harder half of this same defect and needs its own
  instrument.

## Method note worth keeping

Three probes lied during this investigation before giving a true answer:

- `git merge-tree` emits conflict markers as **diff lines** (`+<<<<<<<`), so an
  anchored `^<<<<<<<` grep reports a conflicted merge as clean. A synthetic
  guaranteed-conflict control exposed it.
- `git diff --no-index` with process substitution reported "1 hunk" for every
  file, including ones differing in 45 places.
- `grep` on `hub/src/sync/workGraphNotifyIngest.ts` returns nothing at all: the
  file contains 4 deliberate NUL bytes (upstream uses `\0` as a composite-key
  separator and documents it), so grep classifies it binary and skips silently.
  Use `grep -a`.

Every one of those failed in the direction of "nothing here", which is the
direction that ends an investigation early.

via [HAPI](https://hapi.run)
