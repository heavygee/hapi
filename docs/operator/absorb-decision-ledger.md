# Absorb decision ledger — 9a4822484 (fork 360c9d58d × upstream f288d8511)

**Purpose: this is the list the operator reviews before anything goes upstream.**
Every place the two sides genuinely disagreed and a winner had to be picked.
Each row says what each side had, who won, and why — so a decision can be
reversed, or promoted into an upstream PR, without reading 25 commit bodies.

Rules applied throughout: upstream additions are always taken; the fork wins
only genuine competing edits; a file is never emptied to clear an error.

Status key — **FORK WINS** · **UPSTREAM WINS** · **SPLIT** (both kept, by
scenario) · **OPEN** (not decided, still failing).

---

## A. Decisions where THE FORK WON — candidates to send upstream

These are places our behaviour is deliberately different and arguably better.
Each is a potential upstream PR.

| # | Area | Upstream had | Fork has | Why the fork won |
|---|------|--------------|----------|------------------|
| A1 | Safe Yolo for Codex | `safe-yolo` absent from `CODEX_PERMISSION_MODES`; a test asserting it is rejected | `safe-yolo` allowed on an EXISTING codex session, filtered from NEW sessions by `getLaunchPermissionModesForFlavor` | Neither the merge-base nor upstream had it — the fork *added* it. Upstream's test replaced with one asserting the fork's actual boundary. |
| A2 | Runner restart error code | `restart_unsupported`, guard on `supervisedRestart` only | `restart_unavailable`, same guard PLUS a `cliBinaryUpdatedOnDisk` guard | Fork is a strict superset: it refuses two cases where upstream refuses one. All four declared codes are produced; no dead arm. |
| A3 | Transient model-error pushes | Pushes every model error | Transient errors stay in-session (banner only) unless the bridge retry persistently failed (`retriedAndFailed`) | Fork's contract, stated in `notificationTypes.ts`, which upstream's copy never mentions. It was documented here with NOTHING implementing it — every transient error was pushing. Restored. |
| A4 | Local launcher follow-ups | Inbound message triggers an implicit `doSwitch()` | Follow-ups queue until the local process finishes; Abort/Switch RPCs still kill immediately | Documented fork decision with a comment explaining the intent, not drift. |
| A5 | Codex import routing | `resolveCodexImportMachineObject` — pick ONE machine by cwd ownership | `fanOutImportAcrossOnlineMachines` — ask EVERY online machine | Fork invention across 4 files: the same path can exist on several machines and cwd metadata can be stale, so it does not trust cwd to pick. Upstream's 3 tests restated to the fork's contract. |
| A6 | externalRefs sparse writes | An explicit non-empty array replaces | Non-empty writes RECONCILE against what is persisted; `replaceExternalRefs` is how a caller says "really replace" | hapi#238. A stale CLI snapshot merely MISSING a ref is otherwise indistinguishable from intentional replacement — incident 2026-07-30 wiped live PR chips exactly that way. |
| A7 | PR chip forge fields | Typed enums for `openState`/`checks`/`merge` | Left deliberately UNTYPED | hapi#238 operator decision: upstream's enum says `pass`, our `hapi-meta-daily.sh` writes `passing`. Typing them would silently drop real estate data. |
| A8 | Claude model presets | `sonnet`, `opus`, `fable`, `haiku` | Those PLUS the `[1m]` long-context variants | Fork feature; upstream's `haiku` also taken. Both kept — see B6. |
| A9 | Inline media provenance | Types only | `inlineMediaSourceFromWire` wire parser (snake_case + legacy `path`) | Fork-only function; taking upstream's module deleted it outright. |
| A10 | Launch permission modes | — | `getLaunchPermissionModesForFlavor` | Fork helper, kept and still used at 3 call sites. |
| A11 | SessionList naming | `renderDateButton`, `globalPinnedSessions` | `renderDateFilter`, `pinnedSessions` | Pure renames; both variants and all call sites intact. Kept to avoid churn. |
| A12 | Filter collapse overrides | Separate `filterCollapseOverrides` state | Single `collapseOverrides` | Fork test pins the single-state behaviour. Reverted my own reinstatement of upstream's split. **Still shows in the gap audit — see C3.** |
| A13 | Cursor `resource_exhausted` classification | Neither form retryable | `RetriableError: [resource_exhausted]` **is** retryable (Cursor capacity / "high load", citing the forum + classifier `transient:true`); only `Error: T: [resource_exhausted]` (hard quota) stays terminal | `cursorAutoRetry.ts` here is byte-identical to the fork tip and documents the reasoning inline. Upstream conflates capacity with quota, so a transient high-load blip gives up instead of retrying. Pinned by a passing fork test. Three upstream tests that drove the settled-text path with the retryable form were restated to the terminal form — their subject is the settled path, not the wire form. **Good upstream PR candidate.** |
| A16 | `aroundId` jump-to-message paging | Nothing — zero refs in base and upstream | `aroundId` query field + "cannot be combined with beforeAt/beforeSeq" refine, `getMessagesAround`, `hasMoreNewer` | Fork-only feature (7 refs on the fork tip). The absorb took upstream's `MessagesQuerySchema` wholesale, which dropped the query field while every other half survived — response type, web client, hub route branch, engine and messageService. Zod strips unknown keys, so `parsed.data.aroundId` was always undefined: **every search-result jump returned the tail instead of the targeted window.** Neither parent had a test. **Good upstream PR candidate.** |
| A17 | Peer-delivery provenance on the engine type | `sentFrom` without `'peer'`; no `peer` field | `'peer'` in the union and `peer?: { sourceSessionId?, sourceName? }` | `MessageService` kept both and reads them to persist the `meta.peer` block that renders peer attribution; the merge narrowed only the `SyncEngine` delegate in front of it. Type-only — the engine forwards `payload` wholesale, so the routes' values still reached the layer below — but TS had stopped guarding the peer path. |
| A14 | Media-delivery guidance in prompts | `displayImagePrompt.ts` **DELETED**; the contract compressed into `displayToolDescriptions.ts` tool descriptions ("Media delivery contracts belong to the tools, rather than every agent's prompt") | The 69-line prompt injection kept (Claude + OpenCode; Codex gets it via the MCP bridge prompt instead) **and** upstream's tool descriptions also present | **The one row here the operator may well want to reverse — flagged rather than buried.** Neither side is a fork invention: the merge-base had the injection and the fork extended it by 4 lines, so this is a straight choice between two architectures. Kept because upstream's one-line `DELIVERY_SCOPE` cannot say what this prose says — that HAPI Web/PWA renders local Markdown images while native iOS/Android show placeholders, so Markdown is the wrong method when the client is unknown. A tool description is only read once an agent has decided to call that tool; this text is what tells it to. Cost: the prose rides every session's prompt. Revert recipe is in the restated test. |

## B. Decisions where UPSTREAM WON — our behaviour changed

Each of these changes how the soup behaves versus what is running today.

| # | Area | Fork had | Upstream has | Why upstream won |
|---|------|----------|--------------|------------------|
| B1 | `agy` reasoning effort | No `Capabilities.Effort`, no `effort` descriptor field | Both present (#2244) | **Not a fork decision at all.** The merge-base HAD it; a prior absorb's "soup wins" rule reverted it and renamed the test to match, so it stayed green. A regression, not a choice. |
| B2 | ripgrep path containment | `validatePath` (string-based) | `resolveRealPathWithinWorkingDirectory` (realpath) + per-search-path validation | **Security.** The fork's guard let an explicit directory symlink escape the working directory before ripgrep spawned. |
| B3 | DSH native resume | `resolveLocalResumeTarget` returned `null` for dsh | Returns `metadata.dshSessionId ?? null` | The fork's comment said this avoided a stale-Claude fallthrough; upstream's version honours that rule AND adds the resume the fork silently refused. |
| B4 | `link_pr` in the Codex stdio bridge | A DEFAULT tool | Opt-in; launchers add it via `--tools` after probing the hub | `startHappyServer` already gated it. A standalone bridge was advertising a tool the hub may have had PR awareness switched off for. |
| B5 | Remembered Claude model | A non-preset model resets to `auto` | Kept and surfaced ("no longer listed") | Claude's catalog is machine-discovered, so validating against the STATIC preset list resets models that genuinely exist. Fork's test updated and renamed. |
| B6 | `haiku` preset | Absent | Present | Taken alongside the fork's `[1m]` variants. |
| B7 | Transient copy wording | "(transient - safe to retry)" | "(transient)" | Under A3, a transient error only reaches a push AFTER its retry failed — so "safe to retry" is wrong exactly when the operator is paged. |
| B8 | Markdown images in chat | Plain `<img>` with a relative src | `SessionFileImage` reads through the session, inlines as a data URL, bounded | The fork's version resolved workspace-relative images against the web origin: silently broken. |
| B9 | Markdown file-base | No `MarkdownFileBaseContext` | Full context provider | Relative links/images resolve against the Markdown file's directory. |
| B10 | Suggestion query racing | 273-line hook, 9 tests | 290-line hook, 12 tests | Upstream's test set is a strict superset; no fork-only test lost. |
| B11 | Settings persistence | read → mutate → write | `updateSettings` (one operation) | The pair could lose a concurrent settings write landing between read and write. |
| B12 | Session ordering | Inlined active-first/pending-count comparator | `compareSessionSummaries` (order key) | `shared/src/sessionOrder.ts` was already here with passing tests and the route simply never called it. |
| B13 | `forkTranscript` module | Present | DELETED upstream (#2421), function moved to `forkBoundary.ts` | Upstream's own message: "the same function with identical behavior". |
| B14 | Claude steering ack | Nothing — zero references on the fork tip | `replayUserMessages: true`, the pending-steer result branch, `closeSteering()` in finally, `onResultAccepted` wired to the launcher | **Not a fork decision.** The merge-base has the whole feature; a prior "keep tip" soup remat dropped it AND deleted `claudeRemote.steer.test.ts`, so no test failed to report the loss. The ack machinery (`pendingSteers`) was still here — only the flag that makes Claude echo was missing, so **every steer in the live driver today reports UNDELIVERED after delivering**. |
| B16 | Local-mode Stop and the message queue | `queue.reset()` in `doAbort` — a plain Stop discards anything queued | No reset: the queue is shared with the remote launcher that takes over, so pending messages survive the handover | **The fork made no competing edit.** The merge-base reset the queue and the fork simply never changed it; upstream removed it deliberately with a stated reason. Upstream also covers the new contract with three tests this tree already passes, against one fork test asserting the old one. **Operator-visible:** pressing Stop in local mode no longer drops messages you already sent — they drain in remote mode instead. Fork's test restated. |
| B15 | `/compact` summary + token delta | `isCompactCommand` boolean + `compactFailure` string → one text line, "Compaction completed" | Transcript summary promoted into a `compact-summary` session event, `📦 Compacted (N → M tokens)` fallback, context bar refreshed from the boundary's post-tokens | Same provenance as B14: base had it, the fork line dropped it. The merge kept upstream's **scaffolding** and ran the fork's **logic**, so `beginCompactCommand`, `lookupCompactSummary`, `compactState`, `compactMetadata` and the 3-arg `onReady` contract were all present and dead. **Operator-visible:** /compact output changes from a bare line to a summary card. Recovered 29 upstream tests. |
| B17 | Model-error push: delivery outcome and tray identity | Payload built from `notification.atTs`, then a bare `return 'delivered'` | Tag keyed on `eventId`; outcome derived from the send result (delivered / unavailable / failed); `data.tag` set as well as the envelope | **Both parents' bodies were glued together** in `FcmNotificationChannel.sendModelError`, the fork's first, so upstream's whole outcome block (lines 76-101) was unreachable. Present at the absorb merge commit `9a4822484` itself. NotificationHub uses that return value to keep or roll back the model-error watermark, so **a ping that reached nobody reported success and was never retried**. `eventId` wins the tag because the fork's own `notificationTypes.ts` calls it the notify/ack identity and calls `atTs` "display / telemetry only (not monotonic identity)". Measured by probe, not by reading: before, all three of sent=1 / no-devices / all-failed returned `delivered`. **Operator-visible:** distinct model errors no longer collapse into one tray entry. |
| B19 | iOS task notifications | `IosPushNotificationChannel` with no `sendTaskNotification` | The method, delivering `composer.composeTask` | **Not a competing edit.** `sendTaskNotification` is fork-only (absent from base and upstream) — the fork added it to the required `NotificationChannel` interface *and* implemented it in the iOS channel; the absorb kept the fork's interface with upstream's channel file. `NotificationHub.notifyTask` calls it unguarded inside a per-channel try/catch, so every task notification threw a swallowed TypeError. **Operator-visible:** iOS/watch devices receive session-job and task-completion pings again; they have been receiving none. |
| B20 | `fcmService` coalescing field | `FcmDataPayload` without `tag` | `tag?: string` on both payload types | Reverse direction from B17's glue: `tag` is an **upstream** addition (7 refs in upstream's `fcmService.ts` vs 2 in base and fork) and the absorb took upstream's channel body, which writes `tag` at both levels, against the older type that lacked it. `fcmService.ts:192-193` reads `payload.data.tag` for coalescing identity. Upstream's field taken verbatim, comment included. |
| B21 | Compiled-binary `RLIMIT_NOFILE` bump | Bump present but unreachable — a bare `return spawn(...)` in front of it | Bump applied | **The only find in this absorb that is not a merge artifact: the fork tip has it too** (its `spawnHappyCLI.ts` lines 304 and 309-310). The fork added the Windows-shim branch and its new `return` orphaned the pre-existing bump, while upstream — which has no shim — kept applying it. So the live driver has been spawning Bun-compiled binaries at the inherited soft limit, which is the crash `applyNofileBump` exists to prevent and exactly what the soup's single-exe promote produces. Found by sweeping every package with `tsc --allowUnreachableCode false`. |

## C. SPLIT and OPEN

| # | Area | Resolution |
|---|------|------------|
| C1 | Archive refusal class | **SPLIT by scenario.** `RpcTargetMissingError` (nothing can be told to stop) → fork's 409 `SessionArchiveUncontrollable`. `unknown` (cleanup merely unproven) → upstream's `ArchiveCleanupError('unconfirmed')`. `still_alive` on a WORKING session → fork's 409. Both sides' tests pass; neither traded. |
| C2 | HappyThread search-target scrolling | **RESOLVED — and it was never a design conflict.** I twice mis-diagnosed this row, so both corrections are recorded. First I called it a symmetric two-sided divergence with `activeSearchMatchRequestIdRef`/`cancelSearchRecentering` as upstream-only; measuring against the MERGE-BASE showed both are in base and the FORK dropped them. Then I called the remainder a choice between two scroll-intent designs and escalated it. That was also wrong on two counts. (a) The two mechanisms hook DIFFERENT event sources — upstream's cancel runs in key/pointer/wheel/touch handlers, the fork's programmatic guard runs in the `scroll` handler, and a programmatic `scrollTo` emits none of the former — so they compose rather than compete; adding upstream's six calls broke nothing. (b) The actual cause of 5 of the 6 failures was ONE dropped line: `setSearchTargetRetryVersion((v) => v + 1)` had become `scheduleSearchTargetRetry(0)`, so a completed context load advanced to render on a 0ms timer instead of a state bump — and any intervening `clearSearchTargetRetryTimer()` cancelled it outright. The 6th was three missing `previous.requestId === props.searchRequestId` comparisons, which let a completed jump from an earlier search request satisfy a new one. All restored; HappyThread.mobile-scroll is 39/39 and web is 475/475 files green. **Lesson for the next absorb: 'two designs for one job' is a hypothesis, not a finding — check which events each one actually hooks before escalating.** |
| C3 | `filterCollapseOverrides` | **OPEN-ish.** Decided for the fork (A12), but it still reports in the upstream-addition audit, so it needs an adjudication entry or a revisit. |
| C4 | Cursor terminal-classified failure | **NOT a conflict — settled by measurement.** It looked like one: the fork's `pendingTerminalClassifiedFailure` branch `break`s before upstream's settled-text path, so a non-retryable classified failure stamped Blocked but rendered the failure as a plain message (no chat error row, no `recordModelError`), and upstream's branch was unreachable. Deleting the fork branch took the suite 4 failures → 1 **with all three fork-only "stamps Blocked" tests still passing** — upstream's path already emits everything the fork's did, plus the error row and the record. So the fork branch was a narrower duplicate, not a competing decision. Removed along with `surfaceBlockedNotify()` and the write-only field (4 writes, 0 reads). |
| C5 | Two upstream test tails | **Upstream defects at `f288d8511`, not fork divergence.** (a) `stamps Blocked after retries are exhausted` requires a blocked footer and then requires that none be sent, the second regex a strict superset of the first — unsatisfiable by any implementation; absent from the fork's copy. (b) `auto-continues once when a transient failure follows tool activity` demands a Blocked footer summarised "ACP backend rejected the request: invalid session", a string its fixture never produces (only `RetriableError [canceled]`, and one `promptErrors` entry so the Continue attempt succeeds). Both resolved to the fork's shape. **(a) is worth reporting upstream.** |

---

## Structural finding: prior "keep tip" remats dropped features *and* their alarms

B1, B14 and B15 are the same accident three times, and it is worth stating on
its own because it changes how much the soup can be trusted:

A previous soup remat resolved a conflict by keeping the fork tip wholesale.
That deleted an upstream feature **and the test file that guarded it**, so the
suite stayed green and the loss left no trace. B14 was found only because this
absorb re-introduced upstream's test file; nothing in the fork's own suite
could ever have reported it. The live driver's 100% green is therefore
**silence about these, not proof** — steering has been reporting messages as
undelivered after delivering them, for however long that resolution has stood.

Practical consequence for this absorb: when a file is shorter here than in
BOTH parents, that is a signal, not noise. The three clusters above were all
found that way (`replayUserMessages` 2 files vs 3; `compactCompletion` 0 refs
vs 21 in both parents; `orphanReap` 369 lines vs 389).

### A hazard class worth naming: identical text, changed meaning

Everything else in this ledger is a line present on one side and absent on the
other. This one is neither, and no diff or presence audit can see it.

`UpsertExternalRefRequestSchema` reads `ref: ExternalRefSchema` in upstream.
In **upstream** that is PR-only, because upstream's `schemas.ts` line 154 is:

    export const ExternalRefSchema = GithubPrExternalRefSchema

a plain alias — `github_issue` does not exist anywhere in upstream's code. The
fork made `ExternalRefSchema` a real discriminated union over
`[GithubIssueExternalRefSchema, GithubPrExternalRefSchema]` and wrote
`ref: GithubPrExternalRefSchema` explicitly.

The absorb kept the fork's union and upstream's line. Both sources were
individually correct; the combination silently widened the route to accept a
`github_issue` body and hand it to `upsertGithubPrIntoExternalRefs`, which
requires `role` (issues have none) and rebuilds the value with `githubPrUrl()`.
Narrowed back to the PR schema, which satisfies upstream's intent and the
fork's union at once. Issues were verified to have their own paths first
(`engine.linkIssue`, and the MCP `link_issue` tool via the kind-agnostic
`upsertExternalRef`), so nothing legitimately posts one there.

**Generalisation for the next absorb:** when one side turns a type alias into a
union (or widens an enum, or makes a required field optional), every *unchanged*
reference to that name on the other side changes meaning. Grep the names whose
definitions moved, not just the lines that conflicted.

### The same accident in the opposite direction (B18, PR chip status)

B14/B15 lost *upstream* features. This one lost a *fork* feature the same way,
and it is the clearest proof yet that the green suite is not a gate:

`hub/src/github/enrichExternalRefsStatus.ts` fills a PR chip's status via
Meta's `hapi-pr-emoji-batch.sh` after an identity-only attach (Link PR dialog,
or a CLI classify that failed). The fork fired it from
`setSessionExternalRefs`, which carried an extra
`options?: { skipStatusEnrichment?: boolean }` purely so the enrichment's own
write-back could not recurse. The merge took **upstream's 2-arg signature**.
Result: the file survived intact, with **zero callers** — chip status was never
auto-filled, and every identity-only attach stayed blank forever. Neither
parent had a test for the wiring, so nothing failed; the only visible symptom
was the `skipStatusEnrichment` typecheck error in a fork-only 37-line file,
which is how it was found. The typecheck, again, caught what 2873 passing
tests could not.

Three deliberate deviations from the fork's shape in the restoration:

1. **Hooked on `mutateSessionExternalRefs`, not `setSessionExternalRefs`.**
   The tree has since split the writes: the PUT replace path goes through
   `set*`, but the POST upsert and remove-primary routes call `mutate*`
   directly. The fork's placement would have left the enrichment dead for the
   CLI `link_pr` attach — the main producer of identity-only refs, and the
   path this absorb's `linkPr.ts` rewrite now uses. `mutate*` is the one
   chokepoint all three traverse. Kept the tree's newer `mutate*` body
   (on-disk blob read + schema validation) rather than restoring the fork's
   older inline version.
2. **Added a `githubPrAwareness` gate inside the enrichment.** The four routes
   already gate on it, but the hook now hangs off the cache layer *underneath*
   them. Without the gate, anything calling the cache directly `execFile`s
   Meta's batch script with a 45s timeout — which it immediately did, in the
   existing `sessionModel.test.ts` ref-write tests, on this machine where that
   script is present. Fails closed on uninitialized config, same shape as
   `stripExternalRefsWhenAwarenessDisabled`.
3. **Added an `onExternalRefsWritten` seam** to the existing `hooks` bag, so
   the two new regression tests can observe the call without shelling out.
   Both were positive-controlled: disabling the hook fails the first and
   correctly leaves the no-recurse test green.

## C6 — RESOLVED by reverting to live parity (2026-11-24)

**Read this before the OPEN analysis below, which is superseded.** The two
sections after it are kept because their measurements are correct and are the
recipe if the feature is ever wanted; only their conclusion — that this needed
an operator decision between two product behaviours — was wrong.

What changed the answer: **the live driver tip has no voice direct-send at
all.** Zero references to `stopAndSend`, `dictationDirectSendEligible`,
`sendVoiceMessage` or `resolveSessionIdForVoice` in its HappyComposer, and no
`web/src/lib/dictationSend.ts`. The feature has never worked on this fork. What
the operator has today is: dictate, transcribe into the composer, press Send.

So the choice was never "upstream's send path vs the fork's transcribe-only
flow". It was between today's behaviour and a **regression**:

`dictationCanDirectSend` is computed from active / resolver-available /
attachments / schedule / scratchlist and does **not** depend on `stopAndSend`
existing. So it goes true during a connected dictation, and ComposerButtons
then renders an extra Send button whose own comment says it exists "to reach
the session-bound stopAndSend path". Pressing it hit
`if (targetSessionId && dictation.stopAndSend)`, found undefined, and fell
through to `dictation.toggle()`. A Send control that stops and transcribes
instead of sending — worse than the live behaviour it was meant to improve.
The removed code had even predicted the hazard in a comment ("a visible 'Send'
control would be misleading"); its condition simply could not detect a missing
producer.

Reverted to live-tip parity, which also cleared the last `typecheck:web`
errors and therefore the promote gate (`--verify` runs the root typecheck).
Removed: the `handleSend` dictation branch (the live tip has no dictation
handling in `handleSend` at all — stop/toggle lives in the voice-mode effect,
which this tree already has identically), the `dictationCanDirectSend`
computation, both props passed to the button, the two voice-session prop
declarations, and the now-unused import.

Test consequence, recorded rather than hidden: dropped
`'refreshes voice Send after empty attachment hydration completes'`, which
asserted the composer calls `stopAndSend` with resolved voice options. It was
green only because its file mocks the dictation hook and supplies a
`stopAndSend` spy — the clearest case in this absorb of a mocked producer
making a dead path look alive. Replaced with a test for the contract that
actually holds (no direct-send prop reaches the button; `stopAndSend` is never
called), so the web suite floor held at 5236 instead of being lowered to fit.

**Still available as an opt-in.** If voice direct-send is wanted, the work is
the hook reconciliation described below — both halves thread `sendOnFinishRef`
through their stop/finish paths, and it must preserve the fork's press-down
capture and `cancel` (c42172d57), which is live UX here. The composer plumbing
is recoverable verbatim from commit 55635ee2c, and `dictationSend.ts`'s
`sendVoiceMessage` / `isOnSessionPage` / `resolveVoiceSession` are the pieces
it needs. That is a feature request, not absorb debt.

## C6 — the superseded OPEN analysis (measurements still valid)

**Voice dictation direct-send: the test passes, the production path does not run.**

55635ee2c restored the composer half of this feature (`dictationSend.ts`, the
eligibility check, the `handleSend` branch, the Send button). Those are correct
and were genuinely missing. But the *hook* half is still absent, and the web
typecheck is what exposed it, not the suite:

    Property 'stopAndSend' does not exist on type '{ supported: boolean; ... }'

`stopAndSend` has **33 references in web/src/hooks on BOTH the merge-base and
upstream, and zero here and on the fork tip**. `useDictation.ts` is 195 lines
here against 431 in base and upstream; `useRealtimeDictation.ts` is 271 against
343. The fork rewrote both hooks substantially — mine is not a subset of
upstream, it has fork-only content too — so this is a real reconciliation, not a
dropped line I can splice back.

The restored `handleSend` branch is guarded (`targetSessionId &&
dictation.stopAndSend`), so with the hook lacking it the code falls through to
`dictation.toggle()` — stop recording, transcribe into the composer, leave it
there. That is the fork's existing behaviour, so nothing regressed; the feature
simply is not live yet.

**Why no test caught this:** HappyComposer.sendError.test.tsx mocks the hook
(`runtime.dictation` carries a `stopAndSend` spy), so it verifies the composer
calls the right thing with the right arguments and can say nothing about whether
the hook provides it. A green suite was never evidence here.

What a decision needs: whether the fork's rewritten dictation hooks should take
upstream's `stopAndSend` path (236 lines of divergence in useDictation alone), or
whether the fork's transcribe-into-composer flow is the intended product
behaviour and the composer-side plumbing should be dropped instead.

### Addendum — the divergence was not a product decision

Re-measured, because the framing above ("the fork rewrote both hooks") changes
what the decision is. The merge-base **has** the full 431-line hook with
`stopAndSend`; the fork tip has 195 lines without it. So the fork did not
decline an upstream addition — it **lost** base content after branching.

Only one non-merge fork commit has touched `useDictation.ts` since the
merge-base: `c42172d57 fix(web): start dictation capture on press-down, not
threshold (#1594)`, which **added** 26 lines (the fork-only `cancel` callback).
The 236-line loss therefore came through merges, and three from one remat
episode each show the same shape — soup side already stripped, upstream side
offering the full file, tip kept:

| commit | subject | ^1 (soup) | ^2 (upstream) | result |
|---|---|---|---|---|
| `cbe8da828` | `chore(soup): defer feat/agent-session-import-picker moved tip (78c fat)` | 195 / 0 refs | 431 / 4 refs | 195 / 0 |
| `960e1be58` | `chore(soup): defer feat/agent-session-import-picker moved tip (fat)` | 195 / 0 | 431 / 4 | 195 / 0 |
| `3cf806acd` | `chore(soup): resolve agent-session-import-picker remat (keep tip)` | 195 / 0 | 431 / 4 | 195 / 0 |

Note the soup side is *already* at 195 in the earliest of these, so none of
them is the first loss — they are repeated **refusals** of upstream's version,
and the original drop is further back on the soup line. The same pickaxe run
against `AttachmentItem.tsx` (C7 row 2) surfaces that same episode, so this is
one recurring resolution habit rather than three independent judgements.

That is the same accident as B14, B15 and B18 — soup remats resolving a
conflict by keeping the fork tip wholesale — not a deliberate rewrite. So the
only genuinely fork-owned content in this hook is c42172d57's press-down capture
plus `cancel`, which is live UX on this machine and must survive any
restoration. Upstream's side is not a competitor to a fork design; it is the
base content that fell out.

**Why it still is not a splice.** `stopAndSend` itself is only 11 lines, and
`dictationSend.ts` (already restored) exports the `sendVoiceMessage`,
`isOnSessionPage` and `resolveVoiceSession` it needs. But all it does is set
`sendOnFinishRef`, which is consumed inside upstream's `start`/`stop` — 206
lines of `start` against the fork's 70. Adding the callback alone would set a
ref nothing reads, manufacturing exactly the declared-but-never-consumed defect
class this absorb has spent its time removing. The reconciliation is in
`start`/`stop`, and it has to preserve press-down + `cancel`.

**Deliberately not papered over.** The three `stopAndSend` typecheck errors are
the only ones left in web, and they could be silenced by declaring an optional
`stopAndSend?` on the hook's return type. That was rejected: an optional member
with no producer is the same defect shape as B18 and the `maxBytes` drop, and it
would convert a visible gap into an invisible one. The errors stay as the
marker until the reconciliation is decided.

Nothing is inert that was not already inert: neither branch of the fork's hook
returns `stopAndSend` (`useRealtimeDictation` has no such member either), so the
consumer's `targetSessionId && dictation.stopAndSend` guard has never fired.
Restoring it is a UX change to mobile voice input, which is why it is the
operator's call and not mine.

## C7 — OPEN: three features the fork rewrote, where upstream's addition needs reconciling

A pattern worth naming, because it is now the shape of everything still open.
In each case the fork **rewrote** a component, upstream **added** a feature to
its own version, and the merge left this tree holding upstream's CONSUMERS
against the fork's PRODUCER. None is a dropped line; each needs a decision.

> **2026-11-24 correction — the framing above is wrong twice over, and the same
> doubt applies to the two rows that remain.**
>
> Row 1 (voice dictation direct-send) is **RESOLVED** — see "C6 — RESOLVED by
> reverting to live parity". Two claims in it did not survive measurement:
>
> - *"the fork rewrote a component"*: the merge-base **has** the full 431-line
>   `useDictation`. Only one non-merge fork commit has touched that file since
>   the base and it ADDED 26 lines. The 236-line loss came through repeated
>   keep-tip merges — so it is base content that fell out, not a rewrite.
> - *"each needs a decision"*: this one did not. Because the live tip has no
>   voice direct-send at all, the restored consumer-without-producer was a
>   **regression** (a Send button that only transcribed), so reverting to
>   parity was a correctness fix, not a product choice.
>
> Before treating rows 2 and 3 as product decisions, run the same two checks:
> (a) is the fork's version actually a rewrite, or did base content fall out of
> a keep-tip merge — `git log --oneline -m -S'<symbol>' <base>..<fork-tip> --
> <path>`, then compare the file at each candidate merge's `^1` and `^2`;
> and (b) what does the **live tip** do today? If live lacks the feature
> entirely, a half-restored version is usually worse than live rather than
> neutral, and removing it is the seat's call, not the operator's.

| Feature | Evidence | What is inert today |
|---|---|---|
| Voice dictation direct-send | `stopAndSend`: 33 refs in web/src/hooks on base AND upstream, 0 here and on the fork. `useDictation.ts` 195 lines here vs 431 both parents; `useRealtimeDictation.ts` 271 vs 343 | The composer branch restored in 55635ee2c is guarded, so Send falls through to `toggle()` — transcribe into the composer, never send. 3 live typecheck errors mark it. |
| Attachment upload retry | `AttachmentItem.tsx` 184 lines here vs 315 both parents. Upstream supplies `onRetry={handleAttachmentRetry}` from HappyComposer; absent here | `SortableComposerAttachments` threads `onRetry` through 9 sites and it is always undefined. Locale keys `attachment.retryUpload` / `uploadFailed` restored but unreachable. Taking upstream's file broke 6 fork tests pinning this tree's image-preview / zoomable-viewer / filename-chip layouts. |
| Codex command execution duration | `commandExecution`: 7 refs on base AND upstream, 0 here. This tree's `normalizeAgent.ts` has no `exec_command_end` branch at all, yet is LONGER than upstream's (1485 vs 1480) | `toolDuration.ts` reads `executionDurationMs` and nothing writes it, so a Codex command's own duration is never shown — the card falls back to message-delivery timing. Field is now typed and compared in reconcile; only the producer is missing. |

Each was found by the **typecheck**, not the suites — every one of these has a
green test because the test mocks the missing producer. A passing suite was
never evidence here.

## Round 5 (2026-11-24) — the tip-forward divergences, and two reversals

The merge now composes `origin/main` at `4e36c995d`, so item 1 under "does not
yet cover" is closed: the soup is up-to-date upstream, not up-to-date as of
19 Nov. shared, hub, relay and web are all green (830 / 2976 / 118 / 5553).

### The pattern that decided most of these

Nine of the eleven rows below came down to one question, and the same three
checks answered it every time:

1. Does the merge-BASE have the behaviour? (The base sits on upstream's line,
   so base and upstream agreeing means the fork is the side that moved.)
2. Did any **non-merge** fork commit author our version?
   `git log --oneline --no-merges -S'<symbol>' <base>..<fork-tip> -- <path>`
3. If both parents lack it, is it fork-only — or did upstream DELETE its own
   feature? Find the authoring commit, then ask whether it is an ancestor of
   the base (`git merge-base --is-ancestor <commit> <base>`).

Check 3 is the one that matters, and it is the one earlier rounds got wrong
twice. "Absent from the merge-base AND upstream" does **not** mean fork-only.
It is equally the signature of a feature that was upstream's, landed before the
base, and was removed by upstream afterwards. Both reversals below are that
case, and in both the fork's copy survived only because keep-tip remats kept
restoring it.

### Reversal 1 — `fixedSessionOrder`

Two earlier adjudications protected the fixed-session-order toggle:
`SessionList.order.test.tsx` carried an `it.fails` saying a fix "changes how the
session list orders day to day, which is an operator call, not one to make
quietly inside a merge", and `routes/settings/index.test.tsx` inverted
upstream's assertion because "useFixedSessionOrder is fork-only (absent from
the merge-base AND upstream)".

It is not fork-only. It is upstream's **#2033** (`8121d0df6`, an ancestor of the
merge-base), and upstream removed it in **`01dabad20`** "fix(sessions):
stabilize ordering by latest user input" — deleting the toggle, the hook and
`web/src/lib/sessionOrder.ts` across web, iOS and Android, and replacing them
with `lastUserMessageAt` ordering plus the per-list view sort. No non-merge fork
commit ever authored our copy of any of it.

Also decisive: the fork's web-local `sessionOrder.ts` keyed on
`createdAt ?? updatedAt` while `shared/src/sessionOrder.ts` keys on
`lastUserMessageAt ?? createdAt` — **the same exported names with different
semantics**. Fork-fixed ("never move") and upstream ("move only on user input")
were never the same contract. Our own REST path already used the shared
comparator while the SSE path re-sorted by activity, so the tree contradicted
itself: a cold fetch gave user-intent order and the next patch reshuffled it.

**Decision: upstream wins.** The toggle, hook, module, settings control and
three locale entries are gone; `SessionList` groups on `latestOrderAt` via
`getSessionSortKey` (upstream #2263), which also un-inerts the list's Sort
preference in the grouped view. The creation-order behaviour the toggle offered
is still reachable as the view's `created` sort, and the fork tests are
re-pointed at it.

**Operator: this is the one row here that changes what you see day to day.**
The session list now orders by your last message everywhere instead of by
activity, and the Settings → Display switch is gone. If you want the switch
back, that is a product call and I will restore it as fork-local work — but it
would then be a deliberate divergence from upstream, not a preserved feature.

### Reversal 2 — ledger A12 / C3, the filter collapse map

A12 merged upstream's two collapse-override maps into one because "fork test
pins the single-state behaviour". No test pinned it: the fork-only test 'keeps a
directory group open while searching, and restores its collapse after'
REQUIRES the split, and it was failing. C3 had already flagged A12 as needing
"an adjudication entry or a revert" — it is a revert.

Two defects came out of the single map. A collapse made BEFORE searching leaked
into the filtered view, so a search could hide the rows it had just matched
behind a group closed earlier. And the filter-exit effect cleared the wrong
map — it wiped `collapseOverrides`, the operator's deliberate folds, instead of
the temporary filtered ones. Both test notes claimed the fork "short-circuits
on isFiltering"; the merged tree had no such short-circuit, only the leak.

### Where the FORK won

| # | Area | Evidence |
|---|------|----------|
| D1 | In-progress `active` + `idle` buckets | Upstream removed them in #1366 ("drop Idle session-list badge"), and I nearly removed ours as another revert artifact. Unlike reversal 1 the fork has its OWN test — 'separates keepalive-only sessions from quiet-but-ready ones', absent from both parents — and the cited rationale (tiann/hapi#1820: a fleet of keepalive-only zombies must not read as a fleet of ready sessions) is live for a 30-agent estate. Upstream's 'keeps an explicit fold when a selected job expires' assumed its own rule that a quiet connected socket never floats; its companion session is now a project pin, so the test's actual subject is unchanged. |

### Where UPSTREAM won

| # | Area | Fork had | Upstream has | Why |
|---|------|----------|--------------|-----|
| D2 | Codex command duration (C7 row 3) | No `exec_command_end` branch | `commandExecution` plus its consumers | The ledger's own check settles it: the merge-base HAS the branch, and every fork commit touching the symbol since the base is a merge commit. Fallout, not a rewrite — so no operator decision was needed, exactly as with C6. |
| D3 | Codex `context_compacted` event | `{ type: 'compact', trigger, preTokens }` | `compact-summary` with `compactionId` | Base and upstream agree; no non-merge fork commit authored the other shape; 11 golden fixtures expect compact-summary. The fork's test had been RENAMED to match the reverted behaviour — the third time in this absorb that a rename is what kept a reversion quiet. |
| D4 | `@` mention suggestions | Archived excluded on an empty query | Archived included, grouped behind the Inactive toggle | Base matches upstream exactly; upstream changed the implementation AND its test; our copy kept the old behaviour under a renamed test. |
| D5 | Presence badge for an outliving job | `attachedJob` folded into the presence derivation | Badge is the AGENT's presence; the job owns its own meter | Restoring the fork term broke two tests new in this absorb. Upstream deliberately lets the two signals disagree. The fork test now asserts its real concern: the job's affordances stay visible while the agent reads stopped. |
| D6 | Archive dialog | Inline `ConfirmDialog` in SessionHeader | `ArchiveSessionDialog` | Base and upstream both use the extracted dialog, which owns the "Confirming cleanup…" state for an archive still settling; no non-merge fork commit made the swap. |
| D7 | Cached tail re-entry | Every restored window provisional | The `(newest === null \|\| epoch === null)` qualifier | A dropped condition. The comment above it described upstream's rule, not ours; without the qualifier every reload set `requiresLatestReset`, so the cached-re-entry fast path was dead. |
| D8 | Steer `dispatching` state | No schema field, no hub emit | `dispatching?: true` on messages-indeterminate plus the emit | `sessionHandlers` fired only for `state === 'queued'`, so the web consumer could never observe a dispatching dispatch, and `markMessagesDispatching` sat in the store with zero callers. |
| D9 | Prealloc stub tag and forged title locks | Guard missing `!options?.allowTitleUpdate`; raw metadata on insert | Both guards | A rename replaced the machine-spawn tag with a random UUID, after which adoption refused the row as "not a preallocated stub"; and a forged `titleLocked: true` in bootstrap metadata survived into the new row. |
| D10 | Automatic first-turn titles | 4 of upstream's 8 hook call sites | All 8 | Dropped call sites. `extractMessageEventType` existed in the tree but was never imported. |

### Method note for the next seat: this machine contaminates its own suites

Two `steerDeliveryLifecycle` failures I spent real time on were not absorb
defects at all. This machine exports the operator's live `HAPI_TITLE_PROVIDER_*`
variables; `createTitleSuggestionService` reads `process.env`; so inside tests
the title service was configured, `onTurnStarted` fired,
`updateAutomaticTitleTurn` called `refreshSession`, and **`refreshSession`
REPLACES the cached Session object** — which left the test holding a stale
reference and made an expiry threshold miss by 6 ms. Measure hub with those
three variables unset.

Two runner traps, both of which cost measurable time here:

- `npx vitest` in web resolves 4.0.16 against the repo's 4.1.12 and
  FABRICATES failures — 64 in one file that really had 4. Use `bun run test`.
- `bun test` in **cli** is the wrong runner entirely. cli's script is
  `vitest run`; bun's runner reports ~306 failures of the form
  `vi.mocked is not a function`. Use `bun run test` there too.

### C7 row 2 (attachment upload retry) — provenance settled, port still queued

Not adjudicated this round, but the ambiguity is removed so the next seat does
not have to re-derive it. The three checks all point the same way as D2/D3:

- `handleAttachmentRetry` in `HappyComposer.tsx`: **2 refs at the merge-base, 2
  at upstream, 0 at the fork tip and 0 here.**
- No non-merge fork commit authored the removal.
- `AttachmentItem.tsx` is 315 lines at BOTH parents, 184 at the fork tip.

So this is upstream's feature lost to keep-tip merges, not a fork decision, and
upstream wins it on the same standard as the rest. What the port needs is
small and mostly already present: `replaceAttachmentId` is in this tree at
`web/src/lib/attachmentOrder.ts:44` (just not imported into HappyComposer),
and `attachmentOrderRef` / `setAttachmentOrderRevision` both exist. The real
work is ~60 lines in `AttachmentItem` — a `retryUpload` callback, the
`retryable` field, `showRetry` / `isRetryPending`, and the error-branch button
— fitted into the fork's layout rather than taking upstream's file wholesale,
which is what broke those 6 layout tests before.

**Deliberately NOT done before the promote.** No test fails on it (the type is
inert, not lying — nothing renders a retry control that does nothing), and the
standing instruction for this round was not to widen into a feature port ahead
of getting a good tip up. It is the first thing to pick up afterwards.

## Round 6 (2026-12-14..17) — tip-forward absorb of fork main level with upstream

Fork main was synced level with upstream (+2005/-0) by the #2953 peer; merging
that into the 91-layer soup conflicted across **39 files / 67 hunks**. The live
tip `b4042ac94` was never moved while this was in flight — every failed attempt
rolled back atomically, nine in total.

**First, a hygiene finding about this file.** Until this round the ledger
existed *only* on soup layer branches and had never been on fork main, while
`config/soup-base-completeness-allow.txt` cited it as the evidence of record for
every allowlisted deletion. Any remat that dropped the carrying layer would have
taken 504 lines of decision history with it, and the citation would have gone
dangling with no error. It is now committed on fork main. Related: resolution
ledgers written only into `driver/integration-wip` merge messages are destroyed
by `remat_rollback_live_tip` — this round's ledger was lost eight times that way
before being moved here.

### Mechanical

15 hunks were import-block churn, resolved as deduplicated unions.

### Where the FORK won

| File | Why |
|------|-----|
| `cli/src/agent/sessionFactory.ts` | Strict superset: upstream's `cursorSessionProtocol` line **plus** 8 fork flavours and the documented `dshSessionId` resume anchor. Theirs deletes resume for 8 flavours. |
| `web/src/lib/messageDelivery.ts` | #1466: the fork removed automatic steer so every submission queues and the operator presses Steer. Fork main returns `undefined`, letting the hub apply its Settings→Chat default and re-enabling delivery into a running turn. **Deliberate product divergence — operator should know.** |
| `web/src/lib/messageDelivery.test.ts` | Must match the code decision above. |
| `web/src/lib/sessionListSearch.ts` | Fork helper returns `[number, '#N', 'repo#N']` — superset of fork main's two tokens. Kept `pr: 6` over `pr: 3`: the surviving doc comment computes its thresholds from 6 (#2842). |
| `hub/scripts/download-tunwg.ts` | See the tunwg row below. |

### Where UPSTREAM won

`runtime.ts` `newlyAllocated` fences, `ChatView.swift`, `HubSession.swift`,
`HappyThread.tsx`, `SystemMessage.test.tsx`, `TranscriptionProviderOnboard.tsx`,
`registry.test.ts`, `docs/voice-assistant.md`,
`transcriptionProviders.{ts,test.ts}`, `settings/index.test.tsx`,
`SessionList.tsx`, `syncEngine.ts`, `sessionCache.ts` — fork main is the newer
integration for each.

### BOTH

`SessionMetadata.swift` (fork `museaiSessionId` + upstream `codexRuntime`),
`sessionSummary.ts`, `shareTurnMetadata.ts`, `claudeSessions.ts`,
`SessionHeader.test.tsx`.

### Grafts — neither side alone is correct

- `cli/src/claude/session.ts` — adopt `withNativeSessionId`, keep the fork's
  `extras`, which fork main's call drops. `{...metadata, ...extras}` reproduces
  fork precedence.
- `hub/src/store/index.ts` — fork side at the call site for #360 P1 ordering,
  **plus** `ensureUninvokedLocalMessageIndex` grafted into `finishSchemaInit`:
  the wrapper carried 2 of fork main's 3 calls, so ours alone left that index
  defined and never created.
- `web/src/components/SessionHeader.tsx` — fork main's `showMobileMetadata`
  condition + the fork's `linkedIssue` line.
- `web/src/components/settings/transcriptionProviders.ts` — took theirs, then
  grafted back the `always-available generic` wording, which is a **declared
  layer sentinel**. A prose-only resolution left behaviour intact and the marker
  gone; the sentinel gate correctly blocked the promote. Rerere had cached that
  bad resolution (preimage carried the phrase, postimage zero) and replayed it
  until the single entry was removed.

### Six fork capabilities this merge would otherwise have dropped silently

Each would have produced a **green tree**.

1. Muse.ai operation types in `sessionCache.ts` (13 → 0 under wholesale-theirs;
   the museai layer is already composed, so re-applying it restores nothing).
2. `events.repointSession` / `inbox.repointSession` — 0 occurrences on fork
   main, which restructured the delete path and stranded the fork's block.
3. `museaiMode` in `RuntimeConfigKey` — the merge kept all 16 call sites while
   the type union lost the key: referenced but undeclared.
4. `setFleetPolicy` in `settings/index.test.tsx` — judged "whitespace-only" from
   a 120-char-truncated diff; the real difference was past the cut.
5. `getVisibleSessionPreview`'s `isRequired` — option absent from the type while
   2 call sites passed it; fork main passes it at 4, so 2 more were added.
6. `isFollowingTail` in `HappyThread.tsx` — call sites arrived with fork main's
   width-reflow block; the declaration did not.

Muse.ai is now first-class in `shared/src/flavors.ts`: added to
`NativeSessionIdField` plus the 6 native-id properties fork main's `defineFlavor`
requires, with `nativeIdDedupPolicy: null` because the soup's `sessionCache`
carried 0 `museaiSessionId` — Muse.ai never participated in dedup there, which
is the documented "clients never collapse those" set alongside Kimi and DSH.
That retired two now-redundant special cases grafted into `sessionResume.ts` and
`syncEngine.ts`.

### Census method

Derived from the `fork-main..soup` diff rather than from a found-set, because a
found-set silently becomes the spec. The `*SessionId` family,
`MACHINE_LOCAL_AGENT_FLAVORS` and the iOS `sessionReviewComments` helpers all
read as soup-only-now-zero, and all three are **supersessions, not losses**:
`getSessionDedupKey` keys on `nativeIdDedup` + `isMachineScopedNativeIdField`,
and the iOS review feature is present under fork main's richer `diffReview`
store API (`send`/`isSending`/`sendFailed`/`clear`/`comments`) with
`formatReviewPrompt` intact.

### tunwg — the pin moved to runtime, so upstream's script test cannot load

**Decision: FORK for `hub/scripts/download-tunwg.ts`; upstream's
`hub/scripts/download-tunwg.test.ts` excised via `soup-heals/122`.**

The fork moved the tunwg pin out of the build script into
`hub/src/upgrade/tunwgPin.ts`, a runtime module consumed by
`hub/src/upgrade/cliArtifact.ts` (`TUNWG_PINS`, `TUNWG_RELEASE_TAG`,
`assertTunwgDigest`, `ensurePinnedTunwgBinary`, `ensurePinnedTunwgForCompile`).
Upstream keeps everything script-local, where `TUNWG_ASSETS` has exactly two
consumers: the script and its own test. Ours is the richer placement, so theirs
gives way.

The cost: upstream's test file arrives **cleanly from the base** — no conflict,
nothing to resolve — and then fails to *load*:

```
# Unhandled error between tests
SyntaxError: Export named 'TUNWG_ASSETS' not found in module '.../hub/scripts/download-tunwg.ts'
```

**Why this cost a full gate cycle to find, which is the reusable part.** A
load-time failure is counted in the totals (`1 fail / 1 error`) but names no
test, so the suite reports a failure with **zero `(fail)` markers** — grepping
for the marker returns nothing and it reads exactly like a teardown flake,
especially beside 22 unrelated "Cannot use a closed database" lines. What killed
the flake hypothesis was a controlled re-run on a byte-identical tree (verified
by an empty `git diff --stat` between the two merge commits) returning identical
counts. Search `Unhandled error between tests`, not the marker.

Removed by a heal rather than a hand edit, because the file arrives from the
base on every recompose and a hand edit evaporates with the next rollback. It is
the first heal that deletes a file; `git apply --check -3` passes only with the
path **staged** — with the file merely on disk it fails `does not exist in
index`, since `-3` reads the index, not the worktree.

**Coverage debt, accepted explicitly rather than hidden.** Upstream's 7 cases
against the fork's 3 is a real loss. The mapping is only partly portable:

| Upstream | Fork equivalent |
|----------|-----------------|
| `TUNWG_ASSETS` | `TUNWG_PINS` |
| `TUNWG_VERSION` | `TUNWG_RELEASE_TAG` |
| `tunwgAssetUrl` | `releaseDownloadUrl` |
| `ensureVerifiedFile({url, destPath, sha256, fetchImpl})` | `ensurePinnedTunwgBinary({toolsDir, platformKey})` — **no fetch seam** |
| `downloadTunwg` | not exported (script `main()`) |

Five of the seven drive `ensureVerifiedFile` with a fake fetch;
`ensurePinnedTunwgBinary` derives its own destination and fetches for real, so
porting them means adding injection to a runtime upgrade path — a source change,
not a test port, and not one to smuggle into a 39-file absorb. Left uncovered:
downloads-from-pinned-tag-never-`latest`, keeps an existing matching file
without downloading, replaces a mismatched existing file, keeps a mismatched
file when the replacement also mismatches, and all-platforms-plus-licence.
**Queued:** add the `fetchImpl` seam, then port those five.

**Flagged, not silently changed — the pins differ by seven months:** fork
`TUNWG_RELEASE_TAG` is `v26.01.13+359bfa2`; upstream `TUNWG_VERSION` is
`v26.08.03+122a6d0`. Keeping ours keeps the soup on the January pin. A bump
needs sha256 digests recomputed from the real release assets, so it is a
deliberate task with a verification step, not a merge resolution. **Operator's
call.**

### Three web regressions the gate caught only after the hub suite went green

All three are consequences of resolutions in this round, and all three were
invisible until the hub suite stopped failing first. Each is now a heal.

**`SessionList.tsx` — the focusable row control lost its class (heal 123).**
The soup carries `session-row-control` twice: once in the naming-convention
comment and once as the inner element's actual className. The merge kept the
**comment** and dropped the **className**, putting `session-list-item` on the
inner element instead — so the class and `data-session-scroll-anchor` each sat on
both the outer and inner div. That is the precise split the comment above it
warns about, and whose history it records as "four separate bugs across JS and
CSS all traced back to this same split". `closest('.session-list-item')` then
resolved to the inner element, leaving `role="button"` an **ancestor** rather
than a descendant, and `SessionListScrollAnchor`'s
`.session-list-item[data-session-scroll-anchor]` query could match a row's inner
control instead of the row. Caught by the fork's own DOM-invariant test, which
does not exist on fork main. Fixed by restoring `session-row-control` and
removing the duplicated anchor attribute; 22 SessionList test files / 459 tests
pass after it.

**`locales/en.ts` — 31 keys dropped (heal 124).** The file resolved to the soup
side, so keys fork main added were lost and the UI rendered raw key paths:
the composer's send menu showed `settings.chat.followUpDefault.steer` instead of
"Steer". Only 2 tests caught it; the other 29 keys were silent, which is the
property that matters — a missing translation is not a crash. Resolved as a
**union**, which is the correct shape here because both sides only ever *add* to
a flat key map (1612 single-line entries, no continuations). ~20 of the 31 are
`settings.shortcuts.*`, which belong to a feature this tree deliberately
excises, so those land as inert strings rather than live UI.

A measurement note worth keeping, because the first number was wrong and briefly
became a headline: an initial shell pipeline reported **231** missing keys. It
used `tr -d " ':"`, which mangles any key containing a space, and fed `comm`
improperly sorted input. A proper parse gives **31**. Parse structured files with
a parser; `grep | tr | comm` is not one.

**`settings/display.tsx` — a duplicated toggle (heal 125).** The merge unioned
`sessionHeaderOptions` and produced `project` **twice**, so two checkboxes shared
the accessible name "Project" and `getByRole` failed with "found multiple
elements" rather than "not found" — an ambiguity failure, which reads nothing
like a dropped feature. Fork main's order is a strict superset (it adds
`agentIcon`); the merge took fork main's `agentIcon, project, machine` *and* the
soup's `machine, project`. Deleting the second `project` restores fork main's
order exactly. This is the union-vs-rewrite rule from earlier in this round
biting in the other direction: the options list is a shared list both sides add
to, but the ordering around `project` was a *rewrite*, and unioning a rewrite
duplicates.

### Heal 118 broke its own consumer (heal 126)

Worth its own row because it is the same class as everything above, authored by
the fix rather than by the merge. Heal 118 added `museaiSessionId` to
`NativeSessionIdField` and gave museai the six native-id properties fork main's
`defineFlavor` requires. `shared/src/flavors.test.ts` keeps its **own**
declaration `TABLE` of every flavor and asserts `getNativeIdFields()` matches it
exactly, so adding a field to the registry without adding its row makes that
assertion fail — producer updated, consumer not.

Caught only in the `shared` suite, which is the point: the earlier attempts
never reached it, because hub failed first. Five packages run in this gate and
the pre-flight for the previous attempt verified **two** — a tree was
resubmitted on partial measurement and a full cycle was spent learning that.
All five are now run locally before any resubmit: hub 3779/0, web 519 files
6029/0 (+1 expected), shared 970/0, relay 118/0, cli 7140/0 (39 skipped).

The row's values were read out of the museai spec rather than quoted from this
ledger: `nativeIdDedupPolicy: null`, `machineScopedNativeId: false`, and null
for recovery/transcript/chatStore/binding. The comment above the table also
claimed "Only gemini keeps one identity across machines", which museai now makes
false — corrected in the same heal, because a comment asserting a uniqueness
that no longer holds is exactly the kind that outlives its code.

Checked the other enumerations museai could have been missing from. The one
that matters, `shared/src/schemas.ts`, already carries
`museaiSessionId: z.string().optional()` — had it not, zod would have stripped
every Muse.ai id silently, which is the same failure mode as the `aroundId`
row in section A.

### Verification standard used this round

0 conflict markers in the worktree **and** 0 unmerged index entries — both,
because an index that says "resolved" while the worktree says otherwise is how a
wrong resolution ships. One anchor in this round matched non-uniquely and
deleted ~1,900 lines of `syncEngine.ts`, leaving it brace-balanced and
marker-free; only a call site in `web/routes/sessions.ts` exposed it. Symbol
counts, not marker scans, are what caught it.

## What this round drops, in plain terms — the complete list

Written 2026-12-17 on the operator's direct ask: everything this absorb removes,
overwrites, leaves out or defers, not only the items that came up in
conversation. Every claim below was re-measured against the live tip
**ff11e9496** rather than taken from the rows above.

### 1. Fork capabilities that were nearly dropped — and are NOT dropped

Six, each of which would have produced a **green tree** if missed. All six
verified present in ff11e9496 by symbol count, not by trusting the row above:

| # | Capability | Live in tip |
|---|------------|-------------|
| 1 | Muse.ai operation types in `sessionCache.ts` | 17 refs |
| 2 | `events.repointSession` / `inbox.repointSession` | 10 refs |
| 3 | `museaiMode` in `RuntimeConfigKey` | 96 refs |
| 4 | `setFleetPolicy` in settings | 4 refs |
| 5 | `getVisibleSessionPreview`'s `isRequired` | `SessionList.tsx`, 16 `isRequired` refs |
| 6 | `isFollowingTail` | `AssistantChat/HappyThread.tsx`, 7 files inc. iOS |

Nothing on this list is a loss. It is on the list because the merge would have
removed each silently, and because two of the six only surfaced when a census was
derived from the diff rather than from a found-set.

### 2. Fork behaviour deliberately KEPT over upstream — live divergences

Not drops, but the operator should know the fork is now different here:

- **`web/src/lib/messageDelivery.ts`** — the fork removed automatic steer, so
  every submission queues and the operator presses Steer. Fork main would return
  `undefined` and let the hub apply its Settings→Chat default, re-enabling
  delivery into a running turn. **This is the one with day-to-day behavioural
  consequence.**
- **`cli/src/agent/sessionFactory.ts`** — kept because it is a strict superset:
  upstream's `cursorSessionProtocol` line plus 8 fork flavours and the documented
  `dshSessionId` resume anchor. Taking upstream would have deleted resume for 8
  flavours.
- **`web/src/lib/sessionListSearch.ts`** — fork helper returns three tokens where
  fork main returns two; `pr: 6` kept over `pr: 3` because the surviving doc
  comment computes its thresholds from 6.
- **`hub/scripts/download-tunwg.ts`** — see item 4.
- **`transcriptionProviders.ts`** — took upstream, then grafted back the
  `always-available generic` wording, which is a declared layer sentinel.

### 3. UPSTREAM capability deliberately left out — 24 allowlisted files

This is the real "left out" list, and the important framing is that it is
**upstream** work absent from the fork-shaped tree, not fork work deleted:

- **4 test files whose own modules upstream itself deleted** —
  `AgentPtyManager.test.ts`, `appServerWrappedEvents.test.ts`,
  `codexVersion.test.ts`, `forkTranscript.test.ts`. Zero consumers; upstream moved
  or removed the implementations. No capability lost either way.
- **4 files for fixed session ordering** — `useFixedSessionOrder.{ts,test.ts}`,
  `sessionOrder.{ts,test.ts}`. Upstream deleted its **own** feature (#2033) and
  replaced it with `lastUserMessageAt` ordering. The web-local `sessionOrder`
  shadowed the shared module under the same exported names with a *different* key
  (`createdAt ?? updatedAt` vs `lastUserMessageAt ?? createdAt`), so the two
  orderings could never agree — removing it fixed a real inconsistency.
- **5 files for upstream 0.37.0 web grouping** — `DissolveGroupButton.tsx`,
  `SessionFilesPanel.tsx`, `SessionChat.config-visibility.test.tsx`,
  `SessionChat.shortcuts.test.tsx`, `SessionList.groups.test.tsx`. Deferred
  because upstream ships grouping as a structural rewrite of the session list
  and this tree is fork-shaped there. **This block has a written exit condition:
  delete it the moment upstream grouping is adopted.** It may now be partly met —
  this round took upstream's `SessionList.tsx` — and that is checked in item 6.
  Verified this round: `DissolveGroupButton.tsx` has **zero** references anywhere
  in the tip, so its absence strands no consumer; `DissolveGroupDialog` is present
  and driven directly by `SessionList.tsx`.
- **10 files across shortcuts / grouping / codexPatch** — the keyboard-shortcuts
  settings feature (`chatShortcuts.ts`, `useChatShortcuts.ts`,
  `settings/shortcuts.tsx`), `sessionGroups.{ts,test.ts}`, and several test files.
  Note on one of them, recorded in the allowlist itself: `codexPatch`'s commit
  (#2683) **was** adopted — only the test stays out because it imports from
  `ProjectGroupRow`. The behaviour is live; do not read that line as the fix being
  absent.
- **1 file this round: `hub/scripts/download-tunwg.test.ts`** — see item 4.

### 4. Coverage genuinely lost this round

One item, stated plainly because it is the only real reduction:

**Upstream's 7 tunwg test cases versus the fork's 3.** The fork moved the tunwg
pin out of the build script into `hub/src/upgrade/tunwgPin.ts`, where
`cliArtifact.ts` consumes it for compile-time binary fetch — the richer
placement, so upstream's script-local version gave way. Upstream's test then
could not even load (`TUNWG_ASSETS` does not exist here) and is excised by heal
122. Five of its seven cases cannot be ported because they drive
`ensureVerifiedFile` with an injected fetch and `ensurePinnedTunwgBinary` has no
such seam. **Uncovered as a result:** downloads-from-pinned-tag-never-`latest`,
keeps an existing matching file without downloading, replaces a mismatched
existing file, keeps a mismatched file when the replacement also mismatches, and
all-platforms-plus-licence. Queued: add the `fetchImpl` seam, then port.

### 5. Fork code excised and still held out — 4 standing registry entries

Not from this round, but enforced by it, and the operator asked for everything:

- `hub/src/web/peerCapability.ts` and `verifyPeerSessionCapability` — the
  session-id-bound HMAC half of the rejected #1473 "fortress" stack. Closed
  upstream without merge as overweight; canon moved to soft nametag. Verified
  this round: the symbol's only 5 appearances in the tip are the registry, its
  checker script, and three docs — **zero product code**.
- `web/src/components/SessionListFilterMenu.tsx` and `web/src/lib/sessionListFilter.ts`
  — an upstream contributor's own abandoned first draft of #1772, superseded by
  their later `SessionListViewMenu.tsx`. Held out so a layer cut from an old tip
  cannot reinstate the dead draft.

### 6. Deferred, with the reason and who holds it

- **`fetchImpl` seam + tunwg test port** (item 4). Mine.
- **The fork's tunwg pin is `v26.01.13+359bfa2` against upstream's
  `v26.08.03+122a6d0`** — seven months behind. Not bumped: the sha256 digests
  must be recomputed from the real release assets, which is a deliberate task
  with a verification step, not a merge resolution. **Operator's call.**
- **The 0.37.0 grouping block's exit condition** (item 3). This round took
  upstream's `SessionList.tsx`, so it may now be satisfied. Not acted on because
  there is no evidence the web suite passes with those files restored, and
  guessing would have cost another full gate cycle. Queued as a measurement.
- **`feat/blocker-resolution-notifier`** — the real notify-on-clear fix does not
  exist anywhere (verified: `git log --all -G` over hub/src, web/src and cli/src
  returns 0 commits for every candidate symbol, positive-controlled against
  `WORK_AD_STATUSES`). Spawned to a builder for Variant A; upstream issue routed
  to the discovery seat.
- **`feat/blocked-reference-index-2730`** — the fork's opt-in Blocked index
  (`blockedSectionEnabled`: 0 refs in tip, 37 on branch). Real unlanded fork work,
  but absorb-scale: its core commit alone conflicts in 11 files. Upstream's own
  #2730 fix **is** already in the tip, so the issue is not open — this is an
  amendment on top.
- **`1996-fold-blocked-filter`** — routed back to its owner. Its tip is authored
  21 minutes BEFORE the soup's own `f7780900f`, which reconciled that same blocked
  UI; composing it would re-litigate a fix whose message explains itself.

### A correction to this ledger's own text

The round-6 note above says the museai registry work "retired two now-redundant
special cases grafted into `sessionResume.ts` and `syncEngine.ts`". Re-measured:
there is no `hub/src/sync/sessionResume.ts` in this tree — the module is
`web/src/lib/sessionResume.ts` — and museai references remain in both it (3) and
`syncEngine.ts` (8). The registry made those paths redundant; it did not delete
them. "Retired two special cases" overstates what happened, and the path was
wrong. Corrected here rather than quietly left, because this file is cited as the
evidence of record for allowlist entries.

## What this ledger does NOT yet cover

Stated plainly so the gaps are not mistaken for completeness:

1. ~~**Upstream currency.**~~ CLOSED in round 5: `origin/main` at `4e36c995d`
   is composed into this tree, so the soup is up-to-date upstream rather than
   up-to-date as of 19 Nov. Several round-1..4 decisions WERE re-litigated by
   those commits — see the two reversals above.
2. **28 upstream-added lines across 9 files** still unexplained by the
   addition audit — not yet adjudicated either way.
3. ~~**31 true regressions** against the live driver~~ — CLOSED. All five
   packages are green here: shared 830, hub 2976, relay 118, web 5553, cli
   6626. Each package must be run with its OWN script (see the method note);
   measuring cli or web with the wrong runner invents failures.

## Round 7 — upstream `display_links` re-cut (#2741), 2026-12-17

35 conflicted files. Resolved against measured consumer counts, not file-level
side-picking. The keystone (`shared/src/displayLinks.ts`) is upstream's 347-line
re-cut plus the three fork-only definitions that still have consumers.

### DECISION THE OPERATOR SHOULD KNOW ABOUT: `texts` survived

Upstream **deliberately dropped** `texts` (exact-copy cards) from display-links in
favour of HTTP(S) link cards only. This tree **kept** them. Why: `DisplayText` has
5 live consumers and a complete producer→consumer chain —
`cli/src/commands/displayLinks.ts` (producer, `--text`) → `normalizeAgent.ts:1123`
(parse) → `chat/types.ts` → `reducerTimeline` / `reconcile` (state) →
`ToolMessage.tsx` (render) → `sessionExport/markdown.ts` (export) →
`web/scripts/fixtures/projection.ts`. Dropping it is a user-visible feature
removal; keeping it means every future absorb of this module fights the same
fight. A prior session anticipated the drop (note in `AcpMessageHandler.ts`).
**If the operator wants upstream's shape, this is the round to say so** — the
fork-side cost is 8 files and two adapted tests, all listed below.

### Where upstream's side won

- **Redaction predicate.** Callers now use `shouldRedactDisplayLinksToolInput`
  (hapi-only, `/^hapi_<uuid>_display_links$/`) instead of the fork's
  `isDisplayLinksToolName` (any `*_display_links`). Blanket-redacting third-party
  tools was raised as a review Minor on #2741. Safe because
  `startHappyServer` advertises `hapi_<sessionId>_display_links` (bare names
  collide across concurrent Cursor overlays, forum 148059), so HAPI's own input —
  including fork `texts` — is still redacted. **I briefly widened this predicate
  and reverted it**: I had measured the bare-name registration on the *fork side of
  a file this absorb replaces*. For a tree mid-absorb the question is what the
  RESOLVED tree does.
- **Both predicates kept, deliberately.** Broad = discovery
  (`buildHapiMcpBridge.ts:133` finds the advertised name; the stdio bridge's
  `mayPublishDisplayLinks`). Narrow = redaction. Two facts, two predicates.
- Per-session tool registration, the display-links loopback + auth, angle-bracket
  href formatting for spaced URLs, and the Settings > Display > Links preference
  (`useOpenExternalLinksInNewTab`) replacing the fork's hardcoded `_blank`.

### Defects found while resolving (none were conflict markers)

1. `MAX_DISPLAY_TEXT_LENGTH` (8192) — the keystone graft carried
   `parseDisplayText` / `safeParseDisplayTextsInput` but not the constant they
   reference. Module referenced an undefined global; only a test run caught it.
2. `AcpMessageHandler.ts` — **two** `redactIfDisplayLinks` definitions with
   DIFFERENT bodies (narrow at 13, broad at 156). Declarations hoist, so the
   later/broad one silently won and would have overridden this round's decision.
3. `buildHapiMcpBridge.ts` — `enableDisplayLinks` declared twice in one interface
   and assigned twice in one object literal, duplicated by a **clean** merge.
4. Pre-existing, from an earlier absorb: 2 copies of
   `export * from './displayLinks'` in `shared/src/index.ts` and 2 `link-issue`
   entries in `cli/src/commands/registry.ts`.

**Union is wrong by default in this absorb.** Upstream's conflict sides re-add
names that already merged cleanly elsewhere (`awarenessPollMs`,
`enableDisplayLinks`, `HapiMcpToolName`, the registry/index lines above). Every
"keep both" needs a prior-presence check. 2, 3 and 4 produced no conflict marker.

### Coverage deliberately re-added

Upstream's `markdown.test.ts` replaced the fork's texts assertions wholesale, and
its `normalizeAgent.test.ts` asserts texts-only payloads are DROPPED. Both were
adapted rather than deleted, because a kept behaviour with no test is precisely
how the 0.37.0 absorb silently removed the fork's redaction points.
### CORRECTION to round 7, same day: `texts` is kept but currently INERT

The entry above says the fork "kept" `texts`. That is true of the consumers and
false of the feature. Upstream's `cli/src/commands/displayLinks.ts` re-cut (720
lines) is a strict superset of the fork's exports — including six symbols
`doctorInlineMedia.ts` now imports — so it was taken wholesale, and with it the
fork's `--text` flag went away. Verified after the merge: **zero** producers
remain anywhere (`cli/src/commands/displayLinks.ts`, `hapi-display-links.mjs`,
`hapi-display-links-hub.mjs`, and the MCP tool schema in `startHappyServer.ts`
all have no `texts` / `--text`).

So right now the renderer (`DisplayLinksCopyRow`), the export line, the
ShareTurnDialog privacy guard, the type fields, the reducer/reconcile equality
code and two adapted tests all exist for data that can never arrive. By this
seat's own standard — a half-restored feature is worse than an absent one —
that is not a finished state, and it was NOT a deliberate choice: it is a
consequence of taking the producer's file wholesale for its unrelated exports.

**LANDED as heal `128-displaylinks-texts-producer.patch`** (same day). Four points:
1. `parseDisplayLinksArgs` — accept `--text <value> [title]`, return `texts`.
2. `handleDisplayLinksCommand` — include `texts` in the loopback POST body.
3. the loopback handler in `startHappyServer.ts` — forward `texts: record.texts`
   (it currently forwards `urls` and `sessionId` only).
4. `paintDisplayLinks` — accept `texts`, parse with
   `safeParseDisplayTextsInput`, include them in the painted record.

Authored once the rebuild finished. Applies cleanly to the composed tip
(`f608c9408`, rc=0 for all three files) — note the first apply-check was run in
PRIMARY and reported a conflict, which was the wrong baseline: the heal targets
the post-merge WIP, where upstream's file lives, not fork main's version.
Verified end to end with a negative control (url-only payloads emit no `texts`
key at all), so the cross-platform fixtures are unaffected.

**If the operator would rather follow upstream and drop text cards**, the
inverse is also now cheap and is the permanently cheaper option: delete the 5
consumers, the two adapted tests, and the `texts` fields. Say which; until then
the standing intent recorded here is to restore the producer, because losing a
user-visible affordance as a side effect of a merge is the exact outcome this
ledger exists to prevent.
