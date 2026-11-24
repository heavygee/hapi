# Absorb redo — checkpoint (2026-11-19)

Owner: tooling/meta seat (`cbd1073e`). Remat hold is **set and owned by this
seat**. Live tip `360c9d58` is UNCHANGED and serving — nothing is broken for
users, and nothing has been promoted.

## Why the first absorb is being redone

The 110-commit absorb (`47e506c4f`, promoted-ready tip `a5cf1b95f`) composed a
tip that was **missing 209 of the 293 files upstream had added** — 163 absent
outright, 46 present but zero bytes — plus **61 exported symbols dropped from
`shared/src/apiTypes.ts`**, `getLiveToolWork` off `MessageStore`,
`autoBridgeTransientModelErrors` off `Settings`, and
`DEFAULT_PR_CHIP_DISPLAY`/`mergePrChipDisplayProfile` off `@hapi/protocol`.

The full gate read **EXIT=0** on that tree: hub 2357 pass / 0 fail, web 4776,
shared 670, relay 118, cli 5005, typecheck clean in every package. It passed
because **each lost implementation file had its test file emptied or dropped in
the same resolution pass**. Nothing was left to fail. `tsc` is blind here too:
an empty `.ts` is a legal module, and a dropped file whose only importer also
went missing is just absent.

Two causes, both mine:

1. **"Soup wins overlapping edits" applied to upstream additions.** An addition
   has no overlapping lines, so soup-wins is not a tie-break there — it is
   silent deletion. A plain 3-way merge would have been correct: git keeps both
   sides' non-overlapping additions by itself. The damage came from the bulk
   manual passes layered on top of it.
2. **`rerere` replayed the damage.** `rerere.enabled` was `true` with 291 cached
   resolutions. On the re-merge it silently auto-staged **191 of 258** conflicted
   files from that cache, reproducing the deletions without printing anything
   beyond `Staged <file> using previous resolution`. This is why
   `b97537bd1`-era damage kept resurfacing across later merges.

Not a first offence: `b97537bd1` ("fix(absorb): make the merged tree compile —
180 errors to zero", 2026-11-11) emptied 15 files and created
`web/src/components/ProjectGroupRow.tsx` as empty (additions 0, deletions 0).
The rest were refilled later; that one was not, so the sidebar project-group
right-click / long-press menu (#881, #2357) is **dead on the serving tip today**
with no importers left. Clearing compile errors by deleting content removes the
error and the feature together.

## Guards that now exist (so this cannot ship green again)

- `scripts/tooling/hapi-soup-base-completeness-check.mjs` (+ `.test.sh`, 7 cases)
  — wired into `hapi-driver-rebuild.sh` **before promote, always**, not only
  under `--verify`. Fails on any zero-byte tracked source file (no allowlist —
  there is no legitimate empty `.ts`), any base file absent from the tip, any
  export lost from a cross-package contract file. Absence and symbol checks only
  apply when the base is an **ancestor** of the tip, because a pre-absorb tip is
  legitimately missing everything the base gained since; the first draft failed
  the live tip for exactly that reason and test 3 pins it. Landed `d94bb048e`.
- `scripts/tooling/absorb/resolve-safe-hunks.mjs` (+ `.test.sh`, 4 cases) —
  conservative hunk resolver. Resolves ONLY provable supersets and pure
  reorderings; leaves everything needing judgement conflicted. Tested against
  the brace/comma corruption shape and against malformed regions.

## Hard rules for the remainder of this redo

- **`rerere` stays ON, with a clean cache.** Correcting an earlier call in this
  work: disabling rerere outright was wrong. In full-recipe mode every remat run
  recomposes from the base, so rerere is the *only* thing that carries layer
  resolutions across runs — with it off, each run re-conflicts all 84 layers and
  no progress ever accumulates (observed: a hand-resolved layer 1 was discarded
  by the next run). The hazard was never the mechanism, it was the **contents**.
  So: the poisoned cache is preserved aside at `.git/rr-cache.poisoned-20261119`
  (291 entries — do not restore it), the live cache starts empty, and
  `rerere.autoupdate=false` so replayed resolutions land in the working tree for
  review instead of being staged silently. The completeness gate is what makes
  this safe now: a bad resolution can still be recorded, but it can no longer
  reach a promote.
- **Never empty a file** to clear a compile error, and never delete a file
  present on either side. If a restored file does not compile, its dependencies
  were lost too — fix those, do not delete the file.
- **Upstream additions are always taken.** Soup wins only genuine same-line
  conflicts.
- **A green gate does not clear this work** — the gate was green on the broken
  tree. Completeness gate + typecheck + gate, in that order.
- Taking one side of a file pulls in that side's view of its **dependencies**:
  `cursorAcpRemoteLauncher.ts` looked lossless per-symbol and produced 58 errors
  because upstream's launcher needs upstream's `MessageQueue2`,
  `cursorModelErrorBridge` and classifier. Per-file symbol diffs cannot see
  cross-module coupling.

## State as of this checkpoint

Worktree: `~/coding/hapi/worktrees/driver-remat`, branch `driver/integration-wip`.

- Reset to pre-absorb live tip `360c9d58`, then `git merge origin/main` with
  rerere disabled: **258 conflicted files / 792 hunks**, 1108 files auto-merged
  by true 3-way (correct by construction — do not touch them).
- `resolve-safe-hunks --apply` cleared **258 hunks** (256 superset, 2 reorder),
  emptied nothing. **168 files / 534 hunks remain for judgement.**
- Mid-merge. Nothing committed on the WIP branch yet.

Recovery branches:

| Branch | What it is |
|---|---|
| `soup/broken-absorb-20261119` | the bad tip `a5cf1b95f`, kept as evidence |
| `soup/restore-attempt-20261119` | file-only restore of the 209 (577 tsc errors — proof that restoring files without their deps does not work) |

## Course change: full-recipe, not an absorb redo

The absorb redo was abandoned part-way on purpose. After `resolve-safe-hunks`
cleared the mechanical 258 hunks, the remaining 534 were classified by shape:
57 import blocks, 31 object-field blocks, 13 locale key blocks — and **422
genuine code conflicts**. There is no automation lever for 422 judgement
hunks, and hand-merging them produces exactly the conditions that caused the
original damage: hours of fatigue-prone splices into a tip whose base is
already suspect.

`HAPI_REMAT_MODE=full-recipe` composes the soup from the **manifest base
(fork main) + all 84 layers** instead of merging upstream into the old tip.
That is strictly better here:

- the base *is* `origin/main`, so the tree contains every upstream file by
  construction and the completeness gate can actually pass
- each layer merge is small and scoped, with the existing heal machinery,
  instead of one 422-hunk pile
- nothing inherits `360c9d58`'s accumulated drift — including the empty
  `ProjectGroupRow.tsx` that tip-forward kept carrying

Cost: 84 individual layer merges, some of which will conflict against newer
upstream, and genuinely stale layers will surface as failures rather than
being silently skipped. That is the right trade — a layer that cannot merge
onto current upstream is information, not an obstacle.

Work completed on the abandoned path is kept because it is still correct and
reusable: `shared/src/apiTypes.ts` was resolved properly by symbol arithmetic
(53 fork-only definitions ported onto upstream's carrier, 7 field-level unions
re-adding `sessionCapability`, `sessionStartTimeoutMs`, `tag`/`runnerProof`,
`aroundId` paging, `originator`/`cliVersion`), and
`scripts/tooling/absorb/port-fork-symbols.mjs` generalises that method for any
contract file where picking a side loses exports.

## Open divergence from canon — full-recipe vs tip-forward

**I diverged from documented canon and the predecessor's prescription, and this
needs their ruling.** `tooling-meta-role.md` §3b says plainly *"full-recipe is
worse, not better, for this shape"*, confirmed with the predecessor, and their
2026-11-19 verdict prescribed step 3 as: re-merge `origin/main` into the
**tip-forward** WIP with additions-always-from-main, `union-resolve.py --check`
then apply, hand-union the remainder. I went full-recipe instead.

Measured both, so the choice is not on vibes. `union-resolve.py` over the
tip-forward merge of `origin/main` into `360c9d58` (258 conflicted files,
~792 hunks):

| Verdict | Hunks |
|---|---|
| SUPERSET_THEIRS | 283 |
| SUPERSET_OURS | 67 |
| IMPORT_UNION | 27 |
| ADDITIVE_UNION | 14 |
| **MANUAL** | **401** |

Only **61 of 258 files** come out fully clean. So the sanctioned path still
leaves ~401 hand-judgement hunks — my earlier 422 figure was not an artefact of
using a weaker classifier, which was the obvious suspicion once the predecessor
pointed at `union-resolve.py`.

Argument for staying on full-recipe: the recurring scar is **inherited tip
drift**, and tip-forward preserves it by construction. Two concrete instances
found today — `ProjectGroupRow.tsx` sitting empty in the serving tip since
2026-11-11, and `ensureMessageDeliveryStateColumn` still live in the serving tip
although its layer (`driver/job-complete-wake`) was dropped from the manifest on
2026-11-10, meaning code was executing that no manifest layer supplied. A
full-recipe base is fork main exactly, so the completeness gate passes
structurally rather than by repair, stale layers surface as information (layer 2
is already a drop candidate), and every resolution is cached in rerere as a
durable asset for later remats.

Argument for canon: one merge instead of 84, and tip-forward + `union-resolve`
would have restored `ProjectGroupRow.tsx` mechanically (it classifies
SUPERSET_THEIRS). Several layers are large — `feat/garden-route` alone is 56
files.

Checked the biggest full-recipe risk — a layer retired because the base was
assumed to supply it — on the one case found: fork main **does** carry
`delivery_state` in the messages table, a v24→v25 migration for it, and the same
idempotent tolerate-ahead `ALTER TABLE ... ADD COLUMN` guard, so that drop was
sound and the soup's bespoke function is genuinely superseded.

### Resolved — canon was right, and now I know why

**Corrected myself back to tip-forward.** Layer 7 (`feat/overseer-readonly-entity`)
produced **66 MANUAL hunks across 26 files**, only 1 of 26 files fully
resolvable. That is absorb-scale work inside a single layer, and it exposed the
mechanism §3b never spelled out:

`driver_remat_layer_gate` (`scripts/tooling/lib/driver-remat-layer-gate.sh`)
refuses any layer diverging by more than 20 commits or 40 files, and in
**tip-forward mode only** such a layer is SKIPPED — *"Re-thin onto current soup
tip, then remat again to refresh this layer"*, i.e. the **layer owner's** job.
Full-recipe has no such gate, so it silently converts 84 layer owners' re-thin
work into one seat's hand-merging. That is the real content of "full-recipe is
worse, not better" — not the hunk count, the **work assignment**. §3b point 4
says ping owners when a layer tip is fat or moved; full-recipe makes that
impossible, because every layer must merge for the compose to complete.

The drift objection that drove me to full-recipe is answered by the guard
rather than by the mode: tip-forward + `union-resolve` restores
`ProjectGroupRow.tsx` mechanically (SUPERSET_THEIRS), and the completeness gate
now fails closed on any empty or dropped file that survives. That was the
predecessor's plan from the start — guard first, then tip-forward.

Six layers' worth of resolutions remain cached in rerere. They do not transfer
to the `origin/main` merge (different conflicts), but they are not wasted:
every one of those layers still has to merge after the absorb, and three of
them taught real findings — the mermaid `<render-issue>` prefix, the
serial-stop flake fix, and the Garden chip re-placement, all now heals
(`soup-heals/109`, `110`, `111`) rather than resolutions that a recompose would
discard.

## CURRENT STATE — tip-forward absorb, resume here

Live tip `360c9d58` UNCHANGED and serving. Remat hold owned by `cbd1073e`.
Mode is now **tip-forward** (the default — do not pass `HAPI_REMAT_MODE`).

The remat stopped where it should: `merge conflict merging origin/main into
tip-forward WIP`, **258 files**. That merge is the absorb proper and is this
seat's work; the 84 layers replay afterwards, and fat ones get skipped for
their owners to re-thin.

`union-resolve.py --apply` over all 258 (after the import-merge fix):

| Verdict | Hunks |
|---|---|
| SUPERSET_THEIRS | 283 |
| SUPERSET_OURS | 67 |
| IMPORT_UNION | 23 |
| ADDITIVE_UNION | 14 |
| **MANUAL** | **405** |

**115 files staged clean. 143 files / 405 hunks remain for hand union.** Zero
zero-byte source files after the pass, so the mechanical half hollowed nothing.

`IMPORT_UNION` fell 27→23 and MANUAL rose correspondingly *after* the
specifier-merge fix: four import hunks that the old line-dedupe would have
spliced into duplicate-identifier errors are now correctly refused.

Next: hand-union the 405. Hot files to expect, from the earlier measurement —
`SessionList.tsx` (61), `sessionCache.ts` (22), `syncEngine.ts` (16),
`startHappyServer.ts` (16), `NewSession/index.tsx` (15), `SessionChat.tsx` (13).
§3b hot-file rule applies: keep **both** the call site and the declaration,
prefer the fuller helper module over a partial stub. Then the completeness gate
must pass **before** any typecheck celebration, then layers, then promote, then
`hapi-restart-hub` (patient — live WORKING sessions).

## Deliberate divergence: upstream's agent-state touch gate is NOT adopted

`hub/src/store/sessions.ts` — upstream gates the `updated_at` bump in
`updateSessionAgentState` on `hasNewAgentStateRequest(prior, next)`, so an
agent-state write with no new request stops bumping session activity. That is
plausibly a fix for the fork's own "session-list spinner dance" (hub thinking
flips every 1–2s, noted in the manifest near the harness-wake merge).

**I did not adopt it, deliberately.** Upstream calls it with the prior row, but
the fork's `updateSessionAgentState` delegates to `updateVersionedField` and
never reads prior — there is no `prior` in scope to pass. Wiring it means either
reading the row first or threading it through the generic helper, i.e. a
restructure, and guessing at one inside an absorb is how behaviour gets
silently changed. I dropped the helper rather than leave it defined-and-unused.

Everything else from upstream in that file IS in: `preserveForkSummary`,
`preserveModelErrorHubFields` (hub ack/watermark survive stale CLI rewrites,
keyed on `eventId`), `HUB_OWNED_METADATA_FIELDS`, the `conversationBranch`
regression guard, and `preservePreallocation` — the last now gating the fork's
stub-tag release so a hub-authored PR attach cannot release a tag that
`adoptPreallocatedSession` still needs.

**Follow-up owed:** decide the agent-state touch gate on its own merits, with
the spinner-dance symptom as the test.

## Tool gap: port-fork-symbols only sees EXPORTED definitions

It bit twice in one file. `mergeContributionFields` and
`preserveExternalRefsStatusCache` (fork) and `preserveForkSummary` /
`preserveModelErrorHubFields` / `hasNewAgentStateRequest` (upstream) are all
module-private `function` declarations, so the tool reported "ported 0" and
silently left the carrier missing helpers its own call sites needed. Both
directions had to be spliced by hand.

Worth fixing in the tool: match `^function` as well as `^export …`, and report
*which* names were skipped as unexportable rather than only counting what moved.
Until then, after running it, check that every call site in the carrier resolves.

## Known PRE-EXISTING failure — do not chase it as absorb damage

When the gate finally runs, this one fails and it is **not** mine:

`hub/src/sync/steerDeliveryLifecycle.test.ts` → *keeps pending delivery during
a live reconnect but resolves an expired owner to unknown*.

Investigated 2026-11-20 after `fc47e8d8` hit it on `feat/boards`. It is
**upstream's bug**: `messageService.ts` (which produces the field) and the test
file are byte-identical across `feat/boards`, `origin/main` and `upstream/main`,
and `syncEngine.ts` differs from upstream by one unrelated hunk (+28 lines, a
`flavor === 'claude' && resumeToken` transcript check) touching nothing in the
expiry path. It reproduces on fork `main`.

**Flaky, not deterministic** — same SHA, no change, whole file: 1 fail, then 2,
then 1. opencode fails consistently, claude wobbles. (The reporter's "3/3
deterministic" was the claude case *in isolation*, and isolation changes the
ordering this test is sensitive to.)

Mechanism: `getQueuedState` spreads the field conditionally
(`...(dispatchingLocalIds.length ? { dispatchingLocalIds } : {})`), so it is
omitted when empty — which is why the strict `toEqual` in `expectUnknown`
normally passes. The "unexpected `dispatchingLocalIds`" is therefore a
behaviour report: after `expireInactive()` the pending message stays
`dispatching` instead of resolving to `indeterminate`. The test is right.

Routed to the umbrella (`c89dc806`) as an upstream PR candidate. Counterpart to
the lesson that a green gate proves nothing: a red one that predates the work
is not evidence against it either. Check provenance before resolving.

## The shared/ PR-ref cluster — union, and one trap

`shared/src/externalRefs.ts` (7), `shared/src/schemas.ts` (4) and
`web/src/components/SessionPrChip.tsx` (5) are one problem, not three. Upstream
rewrote PR refs for GHES/custom hosts (`isValidGitHubHost`,
`hostFromGithubPrUrl`, `getGitHubUrlForRepo`), added cached forge snapshots
(`openState` / `checks` / `merge`) and a chip-display profile
(`shared/src/prChipDisplay.ts` — one of the files my broken absorb left at zero
bytes, now correctly restored at 5709 bytes). The fork has the Meta
title-emoji contract (`githubPrStatusFromEmoji`, ADR D8) plus
`status`/`statusCheckedAt`/`statusAction`.

**Both are live, so it is a union, not a side-take.** `GithubPrStatus` is
referenced in 9 files and `statusAction` in 8; upstream's `prChipDisplay` in 14
and `DEFAULT_PR_CHIP_DISPLAY` in 11. Note `githubPrStatusFromEmoji` itself has
only two references — its own definition and `SessionPrChip.test.ts` — so judge
it by the enum's reach, not the function's.

Resolved so far in `externalRefs.ts`: hunk 2 `both` (fork emoji contract +
upstream host-aware `githubPrUrl`), 3/4 `theirs` (`isValidGitHubHost` supersedes
the github.com-only check), 6 `theirs` (host-aware `isSameGithubPrIdentity`).
**Hunks 1, 5 and 7 are left conflicted on purpose:** both sides define
`buildGithubPrExternalRef` with different signatures, and they have to become
one function taking the fork's `status`/`statusAction` *and* upstream's
`openState`/`checks`/`merge`/`host`/`url`. That is a 130-line read, not a splice.

**The trap in `schemas.ts` hunk 3:** upstream narrows
`ExternalRefSchema` to `GithubPrExternalRefSchema` alone, dropping the
`discriminatedUnion` that carries `github_issue`. The fork needs that union —
it backs the `link_issue` MCP tool (`LinkIssueRequest` is in the fork-only
apiTypes set). Taking upstream there silently removes issue links. Keep ours'
union and add upstream's `MAX_EXTERNAL_REFS` / `ExternalRefsSchema`.

`shared/src/messages.ts` (1 hunk) is also deliberately untouched: it is the
AGENT_NOTIFY_SUMMARY matcher. The fork has a `collapseRepeats`-tolerant
`findNotifyTokenStart`; upstream has `eligibleTokenStarts` shared between the
strict matcher and near-miss detection. Competing implementations of the same
concern, in the contract the operator cares most about — read both callers
before choosing.

Done in this cluster: `shared/src/index.ts` (barrel union, five modules),
`shared/src/types.ts` (type-name union keeping `GithubPrStatus`),
`shared/src/runnerCapabilities.ts` (additive both sides — fork
`RunnerSelfUpgrade`/`CliArtifactGeneration`, upstream `UsageQuery`/
`WorkspaceFileAccess`/`LocalSessionImport`).

## SessionList.tsx — analysis done, apply it rather than re-reading

The single hardest file: **41 hunks, all MANUAL**, 117 soup-only symbols against
79 main-only. Both sides carry real features — fork has the blocked-list UX
(`BLOCKED_DIRECTION_GLYPH`, `BlockedJumpPill`), `ProjectGroupHeader`, pinned
sections, dictation and content search; upstream has `CollapsiblePanelOpenContext`,
`LEGACY_LIST_ORDER`, `LowRatePulseDot`, `MACHINE_LOCAL_AGENT_FLAVORS`, search
match modes.

**Do not try to offload this to layer owners.** Checked: nearly every manifest
layer touching this file (`driver/blocked-list-ux`, `driver/search-peers`,
`driver/in-session-content-search`, `driver/a2a-2251-strict-delta`,
`driver/1931-spawn-machine-delta`, ...) is already an **ancestor of the WIP**, so
tip-forward skips them on replay and their code only survives if this resolution
preserves it.

Decisions already reached for the first hunks (reading them again is the
expensive part, not applying them):

| # | Resolution |
|---|---|
| 2 | `both` — ours declares `shouldShowPinnedDivider`, theirs `sessionMatchesSearchMode`; different functions |
| 3 | **custom** — union the props (`api?`, `searchMode?`, `onSearchModeChange?`, `showDateFilter?`, `searchMatchMode?`, `onSearchMatchModeChange?`, `chromeMinPx?`, `maxWidthPx?`) and keep **both** `useState` lines (`datePickerOpen` and `searchMatchModeOpen`). A plain `both` duplicates the `}) { const { t } = useTranslation()` opening |
| 4 | **custom** — theirs' effect close (adds `setSearchMatchModeOpen(false)`) followed by ours' `formatTimeFilterChipLabel` |
| 5 | **custom** — a rename (`renderDateFilter` → `renderDateButton`). Take theirs' declaration but keep ours' comment block: it records an operator decision (Layout A, 2026-10-15) and the Quest 48×48 minimum. Hunks 8/9/10 must then use the `renderDateButton` name consistently |
| 6 | `ours` — genuine competing styling for the standalone variant, and the fork's is an explicit operator decision, so §3b soup-wins applies |

Hunks 7–41 still need reading. Expect more renames like hunk 5, where the
call sites in later hunks have to agree with whichever name survives.

## Superseded: where the full-recipe compose got to

Live tip `360c9d58` UNCHANGED and serving throughout. Remat hold ACTIVE, owned
by `cbd1073e`, reason `merge conflict on feat/garden-route`.

Layers **1–4 of 84** merged and their resolutions recorded in rerere (10 cache
entries), so they now replay automatically — `Layer N: conflicts auto-resolved
by git rerere; committing replay`. WIP branch `driver/integration-wip` is at
the tier-b merge.

| # | Layer | Resolution |
|---|---|---|
| 1 | `feat/mermaid-parse-failure-feedback` | base wins; `<render-issue>` ported via soup-heals/109 |
| 2 | `soup/cursor-model-error-fcm-bridge` | base wins; layer cannot compile (needs a `TaskNotification` it never adds) — drop candidate |
| 3 | `fix/cursor-flat-picker-default-highlight` | base's #1129 test kept (merge-base arithmetic: base added it, layer never had it) |
| 4 | `feat/tier-b-reattach-orphan-runner-children` | base wins (has `decideUntrackedRunnerWebhook` + `discardStaleProcess`); serial-stop flake fix via soup-heals/110 |

**Layer 5 `feat/garden-route` is the open conflict** and is a big one — 56
files, the XR/garden feature. Three conflicted files:

- `web/src/router.tsx` (3 hunks) — hunks 1 and 2 are plain import unions (base
  adds `NativeAppPromo*` and `retargetSharePendingTransfer`/`parseShareSearch`;
  layer adds `lazy`/`Suspense` and `GardenXrEntryChip`). **Hunk 3 needs real
  judgement**: the layer carries the old sessions header inline (codex import /
  refresh / browse / settings / new buttons) *with* `<GardenXrEntryChip />` in
  it, while the base has refactored that header away and left a plain
  container. Taking the layer duplicates a header the base moved; taking the
  base silently drops the Garden XR entry chip. The chip needs re-placing into
  the base's header component, which is a heal, not a merge resolution.
- `web/src/components/SessionChat.tsx` (2 hunks) — hunk 1 is a union (base adds
  `isScratchlistParking`, layer adds the `useMarkGardenSeenFromChat` call).
- `bun.lock` (50 hunks) — do **not** hand-merge. The layer changes
  `web/package.json` (which merged cleanly), so the base lockfile would drop
  the garden/XR deps. Regenerate the lock against the merged package.json.

Resume loop (the hold guard reads env from its own process, so the clear must
be a SEPARATE shell call from the rebuild, not a prefix on the same line):

```
hapi-remat-hold clear          # with HAPI_REMAT_OWNER=1 + token + label
HAPI_REMAT_MODE=full-recipe HAPI_AGENT_LABEL=meta-soup HAPI_DRIVER_NO_RESTART=1 \
  hapi-driver-rebuild --build-web --verify
# resolve the named layer, git rerere, git add, commit on the WIP, repeat
```

Fork `main` must be pushed before each run (the precheck refuses when local
main is ahead) — and other agents commit docs to the shared checkout, so
expect to push commits that are not yours.

## Remaining work

1. Resolve the 534 judgement hunks (168 files). Largest: `SessionList.tsx` 61,
   `sessionCache.ts` 22, `syncEngine.ts` 16, `cursorAgentMessageClassifier.test.ts`
   16, `startHappyServer.ts` 16, `bun.lock` 16.
2. Completeness gate must pass, then typecheck, then the full gate.
3. Commit the absorb, then resume the remat to replay the 84 layers.
4. Compose the two queued layers: `3003cd2e` (#271 `agentTitlePolicy` sentinel in
   Settings) and `b0640d2b` (`consumer:verify --expect-tag v0.23.1`); ping both
   owners with the compose SHA.
5. `hapi-restart-hub` (patient drain — live WORKING sessions; never
   `sudo systemctl restart`).
6. Only then hand the post-absorb SHA to the umbrella (`c89dc806`) for the
   #1717 / #2520 re-thin. It is deliberately withheld until the completeness
   gate passes.
7. ~~Restore `ProjectGroupRow.tsx` **and its importer** together~~ — **settled
   2026-11-22, differently.** The file is present and the feature is NOT lost,
   but nothing renders `ProjectGroupRow`: the fork's local `ProjectGroupHeader`
   in `SessionList.tsx` supersedes it, with the same long-press/right-click
   menu, archive-all and copy-path, plus delete-group via
   `useProjectGroupActions`. `ProjectGroupRow.tsx` has no test and no caller in
   this tree. Removed the dead import from `SessionList.tsx` — an import of an
   unrendered component reads as half-wired and would invite a later pass to
   "restore" the render and end up with two rows. Left the file: it is
   upstream's and upstream renders it, so it will be referenced again on the
   next absorb.
8. ~~Stale comment: `hub/src/store/index.ts` SCHEMA_VERSION~~ — **settled
   2026-11-22.** The comment said 23 and this checkpoint said 35; it is **36**.
   Rewrote the comment to point at the constant rather than restate a number
   that has now gone stale twice.

## Justified single-parent drift (as of 2026-11-22)

`hapi-sentinel-check --single-parent 9a4822484` exits 1 with exactly one DRIFT.
Recorded here so a future run does not read it as a fresh resolution error —
the check reports drift and leaves the judgement to the operator, which is the
point of it.

- `web/src/components/AssistantChat/messages/UserMessage.fork.test.tsx`
  (upstream-only, 45 diff lines). Wrapped its five `render()` calls in a
  `QueryClientProvider`. The merged `MessageActions` carries the fork's
  session-pins feature, which reads through react-query; upstream's component
  does not, so upstream's bare render has no client to find in THIS tree and
  every case failed with "No QueryClient set". Same options as the sibling
  `UserMessage.test.tsx` already uses.

- `cli/src/commands/cliHelp.test.ts` (fork-only). Made its `resolveCommand`
  assertions `await`. Upstream turned `resolveCommand` async so commands load
  lazily; this test was written against the fork's synchronous version, so every
  assertion was inspecting a Promise. Behaviour asserted is unchanged.

- `docs/operator/2026-11-19-absorb-redo-checkpoint.md` (fork-only) — this file.
  It will always drift once it is being maintained during the absorb it
  describes; not worth chasing.

Anything beyond these entries is new and should be treated as a resolution
error until shown otherwise.

## Completeness proof: where it actually stands (2026-11-22)

What is PROVEN:

- **Single-parent files: strong.** `hapi-sentinel-check --single-parent 9a4822484`
  checks all 905 files that exist on exactly one side of the merge and requires
  them byte-identical to that parent. 3 diverged, all mine and all justified
  above. A file that had nothing to conflict with cannot have been mangled.
- **Service boot.** The hub reaches "HAPI Hub is ready!" and stays up; the CLI
  runs and `hapi help` resolves. The first absorb's tip could not boot at all
  and no gate said so.

What is NOT yet proven, and the honest size of the gap:

- **Declared sentinels are thin, not "throughout".** The required surface is
  **30 symbols**. Only **3 of 84 manifest layers** declare a `sentinel:`. That
  is nowhere near per-feature coverage and should not be quoted as if it were.
- **`--auto` is the mode with breadth** — it derives the check from each
  layer's own diff, so it needs no foresight. First full run on this tree:
  **79 layers checked, 12 with absent identifiers.** That is an UPPER BOUND on
  losses, not a count of them: the check cannot tell a loss from a deliberate
  supersession, by design.
- **Presence audit: 497 identifiers across 63 files still unaccounted** on the
  316 dual-touched files. I have been triaging these reactively as tests
  surface them rather than closing the list.

### Adjudications of `--auto` findings

- `driver/238-github-pr-schema-reconcile` — `KNOWN_GITHUB_PR_STATUSES`,
  `knownStatus`, `toKnownGithubPrStatus`: **SUPERSEDED, not lost.** The fork
  narrowed a free-form `ref.status` string to a known set before display.
  Upstream replaced that with a typed snapshot model
  (`openState`/`checks`/`merge`/`estateCode`) in `shared/src/prChipDisplay.ts`,
  which never reads `ref.status`, so there is no free-form value left to
  narrow. Meta writes the snapshot fields (asserted by the hapi#238 cases in
  `schemas.externalRefs.test.ts`), `preserveGithubPrStatusCache` still keeps
  `status` for compatibility, and `SessionPrChip.test.ts` is 9/9. No action.

The remaining 11 need the same treatment, one at a time. Until each is either
restored or written down as superseded, this tree is NOT provably complete and
must not be promoted.

## Inherited CI: #2574 is NOT this absorb's (2026-11-23)

Meta's PR-watcher seat flagged that upstream main's `browser` check has been red
since 05:16Z, bisected to `6989fd0a9` (the #2519 merge, which added
`e2e/auth-network-recovery.spec.ts`), tracked at tiann/hapi#2574 — and warned
that the absorb would inherit it once it took upstream's `test.yml` allowlist.

Checked, and it does not apply to this merge:

- `6989fd0a9` is **not** an ancestor of this absorb's upstream parent
  `f288d8511` (2026-11-19). Upstream is 35 commits beyond that parent.
- In the composed tree, `.github/workflows/test.yml` has **0**
  `auth-network-recovery` references and `e2e/auth-network-recovery.spec.ts`
  does not exist. Only current `upstream/main` (`fe6de3d26`) has either.
- The remat does not change it: `6989fd0a9` is not an ancestor of
  `origin/main` either, and fork main has neither the allowlist line nor the
  spec file.

So fork `browser` staying GREEN after this absorb is the expected result and is
not evidence against the bisect. #2574 arrives with the next upstream absorb —
the one that moves the base past `f288d8511`. Whoever holds that should not
spend repair budget on `:141` / `:257` / `:91` of that spec.

## Shadow ref removed (2026-11-23)

`refs/heads/upstream/main` (`f24d04f67`) was shadowing
`refs/remotes/upstream/main` (`fe6de3d26`), because git resolves `refs/heads`
first; bare `upstream/main` silently meant a base 2 commits stale, with only a
`warning: refname 'upstream/main' is ambiguous` on stderr that `--quiet` hides.
Deleted from this seat after re-deriving the evidence (0 unique commits, strict
ancestor, 0 worktree checkouts). Reversible: `git branch upstream/main f24d04f67`.

It had also been feeding one measurement in this absorb: the per-layer commit
counts taken with `git rev-list --count <layer> ^upstream/main`. No decision
changed — the conclusion there (that `--auto` pooled only `${ref}^`, the
layer's last commit) came from reading the script, and the finding that
mattered was re-verified against explicit shas — but it is a reminder that a
shadow ref contaminates every consumer of the bare name, not just the tool that
surfaces it.

## Known remaining gap: HappyThread search-target scrolling (2026-11-23)

Six failures in `web/src/components/AssistantChat/HappyThread.mobile-scroll.test.ts`
are NOT the "one missing wire" shape the rest of this absorb has been. Both
sides independently evolved the same subsystem:

- 116 lines present only in this tree (fork), including
  `searchTargetProgrammaticScrollRef`, `searchTargetScrollTimersRef`, and
  comments like "After a search jump, delayed settle scrolls must not fight"
  and "Long delayed re-centers (formerly up to 45s) fought".
- 100 lines present only upstream, including `activeSearchMatchRequestIdRef`
  (4 sites, one of which gates `activeSearchTargetId` and therefore the whole
  target flow) and `cancelSearchRecentering` (7 call sites).

Taking either side wholesale loses real work; the file is ~3000 lines and the
surrounding code differs on both sides, so splicing 11 interwoven sites would
mean inventing scroll semantics rather than restoring them. Deliberately left
for a focused pass with the behaviour decided first, not merged by guesswork.

Already done in this area, and worth keeping separate from the above because
these WERE single missing wires:

- `useConsumedMessageTarget.ts` was the fork's 42-line subset of upstream's 59;
  it lacked `searchRequestId`, which increments when the
  (session, message, query) target changes so re-opening the SAME result is a
  new request. Upstream's version taken — the fork's had nothing unique.
- `router.tsx` neither destructured nor passed `searchRequestId`, so even with
  the hook computing it the value never reached SessionChat/HappyThread.
  Both sites wired; `useConsumedMessageTarget.test.tsx` now passes.

## Markdown image/file-base resolution restored (2026-11-23)

`MarkdownRenderer.tsx` was missing upstream's entire `MarkdownFileBaseContext`
feature (the sessionId/filePath/workspacePath/fileSearch props and the
provider). The only fork-unique content was a combined type import and two
`as NonNullable<Components[...]>` casts, so upstream's file was taken whole.

`markdown-text.tsx` mapped `img` to a plain `<img>` — the fork's version — so a
workspace-relative image in a conversation (`![Chart](images/chart.png)`)
resolved against the web origin and silently rendered broken. Upstream's
`SessionFileImage` (reads the file through the session and inlines it as a data
URL, bounded by MAX_MARKDOWN_IMAGE_BYTES) and its `Image` dispatcher restored.
Every dependency already existed in the tree — useAppContext, queryKeys,
useSessionDirectory, resolveImageMimeType, ChatMarkdownImage — none were
imported here. MAX_MARKDOWN_IMAGE_BYTES is imported from
`@/lib/markdown-file-assets` rather than redeclared locally as upstream does,
because the test asserts against that module's value.

MarkdownRenderer.file-base + markdown-image: 18/18, from 8 failures.

## Runner note: `npx vitest` lies in web

Scoping a web suite with `npx vitest run <file>` uses vitest 4.0.16 from the
hoisted root, not the workspace version, and it reported 17 fabricated failures
("Invalid Chai property: toBeInTheDocument / toHaveAttribute / toBeDisabled")
for suites that are fine. `bun run test <file>` inside `web/` uses the right
runner and accepts the same path filter. The real errors under that runner were
completely different — null elements, not missing matchers — so the fabricated
output would have sent a repair pass after a nonexistent jest-dom setup bug.

## The baseline I should have measured first (2026-11-23)

Every failure count in this document until now was measured against ZERO. That
is the wrong bar. The question that decides promotion is whether the composed
tree is as good as **what is running right now**, and the live driver is
360c9d58d — the absorb's own fork parent, deps installed, tree clean.

Measured directly, in the live driver worktree:

| package | LIVE DRIVER (360c9d58d) | this tree |
|---------|-------------------------|-----------|
| hub     | 2318 pass / **0 fail** (2329 tests, 185 files) | 2871 pass / **0 fail** (2882 tests, 225 files) |
| cli     | 5031 pass / **0 fail** (5057 tests, 377 files) | 6256 pass / **41 fail** (6335 tests, 426 files) |
| web     | 4720 pass / **0 fail** (4722 tests, 432 files) | 5152 pass / **46 fail** (5200 tests, 473 files) |

**The live driver is 100% green on all three.** So "fewer failures than last
week" was never the bar — the bar is zero, because that is what is deployed.

Splitting this tree's 87 failures by whether the same test exists in the live
driver (name match against its src/, a proxy but a sound one):

- **31 TRUE REGRESSIONS** — 12 cli + 19 web tests that exist in the live
  driver, pass there, and fail here. These are strictly worse. This is the
  promotion blocker and the number that must reach zero.
- **56 newly-visible gaps** — 29 cli + 27 web tests that do not exist in the
  live driver at all (upstream tests this tree gained). Failing them is not a
  regression: the live driver does not test that behaviour, so its green is
  silence, not proof. They still need fixing, but they do not make the tree
  worse than what is deployed.

Note the hub row cuts the other way and is worth keeping in view: this tree
runs 553 MORE hub tests across 40 more files and is still at zero. The
restorations are real, they are just not yet matched in cli/web.

Promotion gate, restated honestly: **31 regressions to zero**, then the 56,
then the 28 remaining upstream-addition lines.

## Gate note: a bare `hapi-sentinel-check --auto` reports false losses (2026-11-24)

`--adjudications` and `--parents` have **no defaults** (`ADJUDICATIONS=""` at
hapi-sentinel-check.sh:54, read only at :235). Invoked bare, `--auto` reported
**8 layers with missing content** and exit 1 on a tree that is actually clean.
The same run with both flags supplied reports `84 layer(s) checked in full
against their own diffs, 0 with missing content`, exit 0.

The gate invocation is therefore:

```sh
hapi-sentinel-check --auto \
    --adjudications config/absorb-adjudications.tsv \
    --parents 360c9d58d,f288d8511          # fork ^1, upstream ^2 of merge 9a4822484
```

The false report is convincing, which is the danger: every one of the 8 named a
real layer with specific absent identifiers. Two were checked by hand before the
flags were spotted, and both were already-settled renames —
`fix/runner-agent-context`'s `sessionStartCommand` is this tree's
`buildHookSettings(command, ...)` parameter, building an identical `SessionStart`
hook, and `driver/doctor-provenance`'s `restart_unsupported` is ledger row A2
(the fork's `restart_unavailable` superset) and already has a row in
`config/absorb-adjudications.tsv`. Acting on the bare output would have meant
"restoring" names the tree deliberately renamed.

The tell is cheap and worth checking first: with `--adjudications` wired the run
prints every entry as `adjudged`. **No `adjudged` lines at all means the file was
never read**, not that nothing is adjudicated.

Worth proposing as a tooling change rather than doing mid-absorb: default
`--adjudications` to `config/absorb-adjudications.tsv` when it exists, or refuse
`--auto` without it, since the flagless form is strictly misleading — it cannot
distinguish a rename from a loss, which is the one job the adjudications file
exists to do.

## Completeness check: `__tests__/` layouts can never pair (2026-11-24)

`hapi-soup-base-completeness-check.mjs` derives an implementation path by
stripping `.test` from the **test's own path**:

```js
const impl = path.replace(/\.(test|spec)(\.tsx?)$/, '$2')
```

So `cli/src/codex/__tests__/emitReadyIfIdle.test.ts` maps to
`cli/src/codex/__tests__/emitReadyIfIdle.ts`, which never existed. Every test
under a `__tests__/` directory is therefore structurally unpairable, and its
loss reports only as the soft note "N test file(s) gone or hollow … none paired
with their implementation" — which reads like reassurance.

That hid a real loss on this WIP. Hand-listing the 8 lost test files against
`driver/integration` found `cli/src/codex/utils/emitReadyIfIdle.ts` alive with
three call sites in the fork-only `codexRemoteLauncher.ts` while its test was
gone — live code with nothing watching it, the B14 shape. Upstream had deleted
implementation and test together in `175b768ff`, but both consumers are
fork-only files absent from upstream, so the fork still needs the helper.

Until the heuristic improves, **enumerate the lost test files by hand** rather
than trusting the note:

```sh
git ls-tree -r --name-only driver/integration -- cli/src hub/src web/src shared/src relay/src \
    | grep -E '\.(test|spec)\.tsx?$' | sort > /tmp/live_tests.txt
git ls-tree -r --name-only HEAD -- cli/src hub/src web/src shared/src relay/src \
    | grep -E '\.(test|spec)\.tsx?$' | sort > /tmp/wip_tests.txt
comm -23 /tmp/live_tests.txt /tmp/wip_tests.txt
```

Then for each: does its implementation survive, and does anything still call
it? Three of the 8 here were `__tests__/` cases; two were the same upstream
deletion (`175b768ff`'s bullet: "cli: drop the PTY wrapper (runAgentPty,
AgentPtyManager, bracketedPaste)") and one was already an orphan test with no
implementation even on the live tip.

Proposed fix, deliberately **not** made mid-absorb — changing a gate script
while the gate is in use is how you get an unexplainable result: match
candidate implementations by basename within the same top-level package rather
than by exact path. A basename collision would at worst add a hit to
adjudicate, which is the safe direction for this check.

## Completeness check exit 0 is narrower than it reads

The same run prints:

```
soup-base-completeness OK: 2664 source files, none empty
  (origin/main not yet merged into this tip — absence/symbol checks not applicable)
```

The file-absence and per-symbol checks are **inactive** here, because
`origin/main` has not been composed into this tip. Only the empty-file and
paired-vanish checks ran. That is tied to the rebuild tool's own refusal that
fork main trails upstream: until the fork-main sync happens and `origin/main`
is composed in, this gate's strongest two checks stay switched off, and its
exit 0 should not be read as full completeness.

## SWEEP 2 — missing locale keys (the heal-94 class): CLEAN

Heal 94 (`94-pr-modelerror-linkpr-locale-keys`) exists because an absorb can
land a `t('some.key')` call whose catalogue entry was dropped with the other
side of the merge. Typecheck cannot see it — `t()` takes a string — and the
user gets a raw key on screen. So the class was swept tree-wide rather than
judged one heal at a time.

Result on WIP 270f84bc7: **0 undefined keys** across 2057 static `t()` call
sites against 1925 defined keys in `en`. Tool:
`scripts/tooling/absorb/locale-key-sweep.mjs` (unwired — see below).

THE CONTROL MATTERS MORE THAN THE ZERO. A sweep that reports "0 problems"
is indistinguishable from a sweep that is silently broken, and the first
control written here was the weak kind: it only asserted the catalogue did not
contain a bogus key, which tests the `Set`, not the scanner. The real control
injected `t('sweep2.injected.not.a.real.key')` into a live source file
(SessionHeader.tsx) and confirmed the probe reported it at the correct
`file:line`, then reverted via `git checkout --` (never `git stash` in this
repo — the stash ref is shared across worktrees) and confirmed the count
returned to 0. Only the second control licenses the zero.

KNOWN LIMIT, stated so the zero is not over-read: 114 `t()` call sites take a
non-literal key (variable or template) and are NOT checkable by this method.
They are counted and reported separately rather than quietly skipped, because
a sweep that folds unknowns into its clean bucket is worse than no sweep.

NOT WIRED INTO THE BUILD, deliberately. Wiring it into
`verify-sessionlist-bindings`-style build gating would change the build, and
the web build is currently refused by its own memory floor (MemAvailable
3551 MiB against the 4096 floor, swap 100%), so that change could not be
verified end to end right now. Shipping an unverified gate is how a gate that
cannot fail gets normalised. Wiring is a utensil follow-up after promote,
alongside defaulting the sentinel adjudication flags.

---

# Archive-peer layer decision (copied from the tip-only ledger, 2026-11-24)

Copied here because `docs/operator/absorb-decision-ledger.md` exists ONLY on
`driver/integration-wip`, not on main, so every remat recompose can erase it.
That is the same fragility that orphaned four commits earlier today. This file
IS on main, so the decision survives.

## feat/archive-peer-2020 tip-forward (2026-11-24) — one behavioural choice the operator may want to reverse

The remat hit a 16-file conflict merging layer `feat/archive-peer-2020`. Fifteen
files were reconcilable without choosing a behaviour. ONE was not, and it is
recorded here because it changes what the hub does, not merely how it reads.

**Soft stand-down: eligibility-gated (fork) vs opt-in-gated (layer).**

| | Fork tip (KEPT) | Layer feat/archive-peer-2020 |
|---|---|---|
| Gate | Session ELIGIBILITY only — still connected, not thinking (`canSoftStandDownUnconfirmedStop`) | Eligibility **plus** an explicit `softStandDown: true` from the caller |
| Ordinary archive (web UI / bare REST) of an eligible Peer Done reporting `still_alive` | **Archives**, flagging `softStandDownPending` | **Refuses** with `archive-cleanup-unconfirmed` |
| Tests pinning it | FOUR (`archives a still-connected non-thinking Peer Done…`, `archives still-connected keepalive-idle Peer Done…`, `archives Peer Done when KillSession succeeded but StopSession stays unknown…`, `archives a Peer Done non-stub runner session on unknown without hostPid`) | ONE (`keeps verified cleanup for ordinary archive … (no softStandDown opt-in)`) |

**The fork won, on two grounds.** Four tests against one, and it is the
behaviour already running on the live tip — adopting the layer's gate broke all
four. I tried the layer's gate first and it failed exactly those four, which is
how the conflict was identified as behavioural rather than textual.

**Why the operator might still want the layer's version.** The layer's gate is
the SAFER one: it refuses to archive from the web UI whenever Runner cleanup is
unproven, reserving the soft stand-down path for the CLI/MCP `archive_peer`
caller that explicitly opts in. The fork's version will archive a session whose
process may still be alive, on the strength of "connected and not thinking".
That is a real difference in how much the hub trusts a ghost keepalive. Reversal
recipe: restore the `if (!opts?.softStandDown) throw new ArchiveCleanupError('unconfirmed')`
gate in `syncEngine.ts`, re-add the layer's test (its full text is quoted in a
comment at the end of `hub/src/sync/syncEngineArchiveSession.test.ts`), and
update the four fork tests to pass `{ softStandDown: true }`.

**One genuine fork defect was fixed while here, not a choice.** The fork's side
allowed the archive but never set `peerDoneSoftStandDown`, so
`confirmSoftStandDownExit` — whose only caller lives in the layer's half of
another conflicted hunk — never ran, and `softStandDownPending` was never
lifted. With the DELETE route also gated on that flag, a soft-stand-down archive
would have left the session undeletable indefinitely. Three files had to be read
together to see it.

Three of the layer's four unique tests WERE grafted in (drained pid+marker
pinning, WORKING refusal, non-runner refusal) — they pin the machinery both
designs share.
