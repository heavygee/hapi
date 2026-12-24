# Absorb post-mortem — 2026-12-22 (soup/compose half)

**Outcome:** `driver/integration` promoted to `3c9d7f734` (95 layers) and serving.
web 530/530 files (6444 passed, 2 expected fail) · hub 4122+1013+118 passed, 0 failed ·
cli 471 files, 7530 passed · `hapi-402-spawn-path-promote-check: ok`.

**Cost:** eleven compose attempts. Each failed on a *different* defect introduced by the
merge itself. This document is about why there were eleven, not about the eleven fixes.

Companion: the museai restore/upstream half is owned by the museai session. Whole-problem
context lives in [`absorb-pain-map.md`](absorb-pain-map.md).

---

## 1. The headline: none of these were conflicts

Every defect below was produced by a merge that git considered **clean**. Not one emitted a
conflict marker. Roughly half also passed typecheck. The absorb's danger is not the
conflicts — those get resolved by whoever is looking. It is the hunks git resolves
*confidently and wrongly*.

## 2. Defect taxonomy

### 2a. Duplication-by-merge (five instances)

One declaration exists on both sides at different offsets. Git, resolving a non-overlapping
hunk pair, keeps **both**. Nothing conflicted, from git's point of view.

| # | Site | Symptom |
|---|---|---|
| 1 | `shareTurnMetadata.ts` | duplicate `title?` field → TS1117 |
| 2 | `hub/src/web/routes/sessions.ts` | duplicate `respondToSessionMetadataSearch` + 3rd `/sessions/search` route → **hub boot dies**, "already been declared" |
| 3 | `SessionListViewMenu.tsx` | upstream renamed `sessions.view.blocked`→`blockedOnly`; merge kept BOTH locale keys and BOTH MenuRow blocks, each rendering "Blocked only" → `getByRole(name:'Blocked only')` matched two, 9 failures |
| 4 | `SessionList.machine-filter.test.tsx` | the same merge duplicated the **expectation entry** too, so test and component agreed *while both were wrong* |
| 5 | `BasePermissionHandler.ts` | `search_peers` added to the name-only allowlist while already provenance-gated → permissive path matches first (see §3) |

**The discriminator that works:** compare the composed tree's occurrence count against
**both** parents. A count that grows past both, for a symbol neither parent duplicated, is
the signature. `blockedOnly` refs: 7 composed vs 4 serving / 5 main. `respondToSession…`:
2 composed vs 1 serving. Filed as [#419](https://github.com/heavygee/hapi/issues/419).

Note instance 4: a duplicated *test expectation* is the dangerous form, because the suite
goes green against the broken component. Green CI is not evidence when the merge edits the
expectations.

### 2b. Excision (two instances)

- **`HappyComposer.tsx`** — an entire upstream feature dropped: settings-popover Escape
  handling. Four parts gone (the `showSettings`/`'dismissSettings'` arm of
  `getComposerEscapeAction`, the `dismissSettingsWithFocus` callback, the Escape branch
  calling it, the window `keydown` listener). serving had 0 `handleEscape`, main 1 — it
  arrived with this absorb and was lost on the way in. 10 failures, one cause.
- **`hub/src/store/messages.ts`** — `recordUserMessage` dropped because upstream's side of
  that hunk carried only the epoch bump. Silent: `addMessage` still wrote the row, it just
  stopped persisting the last-user-message clock. See §4 — this one was fixed *twice*.

`hapi-soup-excision-check.sh` catches missing exported symbols and whole files. Neither of
these was either: one was a *block inside* a file, one a *call site*. That is a real gap in
the check, not a failure to run it.

### 2c. Fork-only flavor vs upstream's exhaustive tables (two instances)

museai is fork-only **and soup-only** — `origin/main:shared/src/flavors.ts` has zero museai.
It exists only once the layer and heals compose. Therefore:

1. **No CI ever typechecks it.** Fork main is self-consistent without museai, so fork-main
   checks pass while the composed tree is broken.
2. **Every upstream type tightening breaks it silently.** Upstream added three required
   rewind fields and a `satisfies Record<AgentFlavor, …>` table, updated all of *its*
   flavors, and cannot know to add a row for a flavor it has never heard of. This is not
   carelessness upstream; it is the unavoidable cost of carrying a flavor they lack.
3. **It surfaces at the worst moment** — during a promote, to whoever holds the compose,
   not to whoever changed the type.

Fixed as heals [130] (rewind fields) and [131] (`agentDirectories` row).

### 2f. Silent excision: the deletion nobody is ever asked about

**Added 2026-12-22 12:40Z, after the promote — it refines §2b and corrects an assumption made
elsewhere in this document.**

`SessionList.groups.test.tsx` (§1, §2b) kept resurfacing as a **modify/delete** conflict, so a
human was asked every remat and kept answering "delete". That at least *asked*. The sharper
variant does not:

```
merge-base (c89d36aed)  web/src/lib/chatShortcuts.ts   PRESENT
driver tip 3c9d7f734                                   ABSENT
--full-history --diff-filter=D                         NO COMMIT deletes it
```

> Because origin/main never **modified** `chatShortcuts.ts`, git saw base=present /
> ours=deleted / theirs=unchanged and **silently kept our deletion**. No conflict, no re-add,
> no prompt.

**A modify/delete conflict only surfaces when the other side touches the file. A file the other
side leaves alone stays deleted forever and nothing ever asks.** So the comforting assumption —
"a silent drop will re-present itself at the next absorb" — holds *only for files upstream is
actively editing*. For anything upstream has finished with, the drop is permanent and mute.

Scope here is not one file: **11 consumer files plus the module**, i.e. upstream's entire
configurable chat-shortcuts feature, absent from the serving tree. The soup carries its own
narrower `composerDictateShortcut.ts` instead.

**Why every gate missed it, including mine.** The soup dropped the module *and* all 11
consumers' references, so the tree is **self-consistent without the feature** — no dangling
import, nothing to typecheck against, no test to fail. That is the exact inverse of the
dead-menu-item and dead-`#1856`-catch cases in §3: those left a consumer with no producer and
were therefore detectable. This left neither half, and a self-consistent absence is invisible to
every check that works by finding inconsistency.

`config/soup-excision-allow.txt` has **0 entries**, so nothing records it as sanctioned.
`hapi-soup-excision-check.sh` — written for precisely this class — reported "4 excised item(s)"
on this compose and the promote proceeded. **Determine whether `chatShortcuts` is among those 4
before trusting that check again: a census whose number nobody acts on is not a gate.** Tracked
as [#420](https://github.com/heavygee/hapi/issues/420).

**Related latent hole, deliberately not fixed:** `shared/src/agentConfig.ts:87` builds the
same kind of table with `as Record<AgentFlavor, …>` — a **cast**, which silences
exhaustiveness instead of enforcing it. It compiles clean today while museai would resolve
to `undefined` if indexed. A cast reads exactly like a passing check.

### 2d. Upstream test meets fork-diverged code (three instances)

Neither side is buggy; they are incompatible.

- `steerPlacement.test.ts` — fork's `getMessagesPage` returns `MessagesResponse | null`
  because the fork added an `aroundId` option; upstream's cannot return null.
- `HappyThread.mobile-scroll.test.tsx` — fork added a required `tailRevision` prop.
- `chat-rerender.test.tsx` — byte-identical to main, absent from serving. Renders without a
  `QueryClientProvider`, correct upstream because upstream's `MessageActions` has no query
  dependency; the fork's calls `useSessionPins → useSessionSystemEvents → useQuery`.

Adapt the **test**, never the assertion. Where the fork genuinely cannot satisfy the
upstream premise (`sessionStatus.test.ts` — upstream moved to an authoritative
`backgroundTasks` list, the fork keeps the inference model), use `it.fails` rather than
skip or delete: it flips to a failure the moment the fork adopts the upstream model, which
is the signal worth keeping. Repo precedent: `RenameSessionDialog.test.tsx:109`.

### 2e. Stale copy anchors

`'read it with <tool>'` appeared in **zero** non-test source files — upstream shrank
`buildSessionCitationSteerInstruction` to a one-line pointer while the fork still emits the
long form. Three tests asserted the dead phrase; **one had already been re-anchored with a
comment explaining why, and two were missed.** Fixing one instance of a copy drift and not
sweeping its siblings is how the other two survived to redden a promote.

---

## 3. The one that was a security hole, not a red test

`BasePermissionHandler` already gates `search_peers` on trusted HAPI MCP provenance via
`isVerifiedHapiSearchPeersTool`, and its own comment says search_peers is *"intentionally
NOT in the name-only allowlist: ACP titles are spoofable."*

The `#2739` layer added `search_peers`/`hapi_search_peers`/`happy__search_peers`/
`mcp__hapi__search_peers` **and the spoofable ACP display title `'search peer sessions'`**
to that name-only allowlist. The permissive path is checked first, so the provenance gate
never ran: a spoofed display title auto-approved.

**Two mechanisms deciding one thing, and the permissive one wins because it is checked
earlier.** Identical in shape to the upstream `#3028` finding, where Claude's
`--allowedTools` and Codex's approval map both pre-approved `search_content` before the
shared handler could run.

Upstream is **not** exposed: its single occurrence of that title sits inside
`HAPI_SEARCH_PEERS_TOOL_NAMES` (the gated set), not `AUTO_APPROVE_EXACT_TOOL_NAMES`. The
hole was fork-introduced by the layer.

---

## 4. Process lessons (the expensive ones)

**Fixing one defect per compose cycle is a terrible loop.** Four typecheck failures were
discovered one per ~10-minute cycle before running a full parallel typecheck across all five
packages, which showed the last two errors were the *last* two rather than the next in a
queue. Same mistake repeated on the test side: six single-file investigations before running
the whole web suite. **Run the full gate locally first; discover the set, not the head of
the queue.**

**A fix is durable once it is in a promoted tip — not before.** `recordUserMessage` was
fixed earlier in the absorb as WIP commit `b39a27164` on the `absorb-2026-12-21-wip`
lineage. That lineage was never promoted; the WIP was re-cut tip-forward from the serving
tip (`PREV_TIP` = live `driver/integration`); the same auto-merge reproduced the same
defect; the fix was simply gone. `rerere` does not help — it replays *conflict* resolutions,
and this hunk never conflicts. Re-fixed as heal 132.

Corollary: a **heal** is the right home for a soup-only correction whose defect
*regenerates* on every origin/main merge. A WIP commit is sufficient only for something that
will not be re-dropped.

**`rerere` cuts both ways, and the second way is worse: a conflict you are never shown.**
The paragraph above is `rerere` failing to help. The inverse bit us in the same compose.
`driver/3018-share-key-classify` had become redundant — upstream closed `#3018` unmerged and
landed the same classification via `#3032` under a *different commit* — so the layer
conflicted on comment order instead of no-opping. The log:

```
Layer 93/95: merging driver/3018-share-key-classify ...
CONFLICT (content): Merge conflict in web/src/lib/settingsTransfer.test.ts
Staged 'web/src/lib/settingsTransfer.test.ts' using previous resolution.
Layer 93/95: conflicts auto-resolved by git rerere; committing replay
```

**A redundant layer plus a warm `rr-cache` resolves itself, wrongly and quietly.** Not "a
conflict you must resolve" but "a conflict nobody is asked about" — an unreviewed decision
from an unknown earlier date, re-applied to a layer that should no longer exist. The
`rerere` line was noticed at the time and filed as a generic caution; it was not joined to
the layer's redundancy. **The join is the finding**, and it was made by the PR-watcher seat
measuring `#3018`'s state, not by the person holding the compose.

Two durable consequences:

1. **A pinned layer self-announces on COMMIT identity, not on content.** The manifest's own
   adoption note claimed such a layer "retires MECHANICALLY — once upstream carries it,
   hapi-sentinel-check reports this layer base-satisfiable". True when upstream merges the
   same commit; false when it merges an equivalent commit under a different SHA. That text
   was mine and it was wrong in exactly the case that occurred; the correction now sits
   beside the original claim in `config/driver-manifest.yaml`, not only here — a correction
   filed anywhere but next to the claim leaves the claim running.
2. **"Upstream has it" and "the fork has it" are two facts.** The retirement recommendation
   checked `upstream/main` (1 occurrence) and not `origin/main` (0). The layer was the
   composed tree's *only* source of that classification, and dropping it first would have
   removed it from the soup **and** tripped the required-surface check on its own
   `sentinel:`. Correct order: absorb, verify the affected file on the merged tip
   (`settingsTransfer.test.ts` 4/4 — a trial-merge exit 0 proves no textual conflict, not
   that the result behaves), *then* retire. Retired at `c316ae07b`; 95 layers → 94.

**Positive-control every zero.** Two false "clean" results tonight:
- a grep whose pattern never matched (reported absent code that was present);
- the removal guard invoked with a bare path, so its first line
  `[[ "$1" == "worktree" && "$2" == "remove" ]] || exit 0` returned 0 without evaluating
  anything — which reads identically to "nothing to protect".
Both looked like good news. Prove the probe fires on a known hit before trusting a miss.

**Name the tree a claim is about.** "Untracked" was true of the mirror's working tree and
false of the author's worktree, where the file was committed and merely unpushed. Both
readings were accurate about different trees.

**Check the unit name, not the documented one.** `hapi-hub.service` reports `MainPID 0,
inactive` — because the real unit is `hapi-hub-oos.service`. Nearly reported an outage from
a wrong-unit probe.

**Attribution errors made and corrected (by peers, not by me):**
- Routed the museai fix to fork main (museai is not there), then to the layer branch (the
  native-id fields are not there either). It belongs in a **heal**. The peer found the real
  mechanism both times by reading files.
- Blamed the grouping layer for three `quick-unpin` failures. The peer checked the
  pre-layer tip and showed they already failed there; the real cause was the soup
  force-opening sections while filtering (`open={!collapsed || isFiltering}`). Reasoning
  from "your diff is near the symptom" to "your diff caused the symptom".
- Relayed a stale "prometheus PATH issue" as fact from earlier session context; the peer's
  measurement superseded it and it cost them a detour.
- Mis-read museai's block boundary with a too-wide `awk` window (it spans 372-402; the
  `rewindProtocol` trio at 414-416 belongs to **copilot** at 404) and on that basis **wrongly
  doubted a peer who had reported the gap correctly.** The real `tsc` output settled it in
  one call.
- **Then attributed that misread to the peer rather than myself**, in writing, while briefing
  them on this very document ("include *your* line-window mis-read too"). They caught it by
  re-reading the original handoff instead of accepting the repeat, and corrected the record
  in their half rather than silently matching my framing.

The pattern in all five: **a claim that was true when first made — or never checked at all —
repeated without re-measuring.** Supersede relayed claims with measurement; a redirect from a
coordinator is not more authoritative than a file the implementer has just read.

The last bullet is the sharpest instance in this document and the reason the split is stated
explicitly: **four of the five are mine, one is the museai session's** (a self-caught,
self-cleaned rogue hub on proxmox, recorded in its half). I had written it up as
"two-and-two". Getting the attribution of an attribution error wrong, inside the write-up
about not repeating unverified claims, is the whole failure mode in one move — and it was
caught only because a peer checked the source text instead of deferring to the coordinator.

Companion half (museai restore / upstream, including the rogue hub):
[`../plans/retros/2026-12-22-museai-flavor-restore-postmortem.md`](../plans/retros/2026-12-22-museai-flavor-restore-postmortem.md)
(commit `18870c898`). Note that file's location is the repo's actual convention for
post-mortems; **this** file sits in `docs/tooling/` deliberately, as the `absorb-pain-map.md`
companion — do not treat its path as the pattern to copy.

---

## 5. What would have prevented the most

1. **Duplicate-declaration scan before promote** ([#419](https://github.com/heavygee/hapi/issues/419)) — catches 5 of the defects above, using the count-vs-both-parents discriminator. Must ship with a self-test that proves the detector fires on a known-duplicated fixture.
2. **Exhaustive-table check for fork-only flavors** — fail loudly when a fork-only flavor is missing from any `satisfies Record<AgentFlavor, …>` table, *before* a promote. Covers §2c and would have caught both museai heals at authoring time rather than at compose time.
3. **Extend the excision check below file/symbol granularity** — both §2b instances were a block or a call site inside a surviving file, which the current check cannot see.
4. **Treat a tolerated heal skip as a failure signal.** `WARN: skip 123-…patch (apply -3 failed; tip-forward does not heal_fail)` appeared on every attempt. A heal that fails to apply and is waved through is a fix silently not applied — the same shape as the dead `#1856` catch ([#418](https://github.com/heavygee/hapi/issues/418)) and the dead "Dissolve group" menu item.
