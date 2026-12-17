# Absorb decision ledger

Which side won, and why, each time fork main was absorbed into the soup.

**Why this file exists.** `config/soup-base-completeness-allow.txt` has cited
this path since it was written, and the file did not exist — so every "traced,
see the ledger" reason was unverifiable by the next reader. Worse, the
resolution ledgers themselves were being written into **merge commit messages**
on `driver/integration-wip`, and that branch is reset by
`remat_rollback_live_tip` on any gate failure. The 2026-12 absorb below was
re-merged eight times; its ledger evaporated eight times with it. A decision
record that lives only in a WIP commit message is not a record.

Rule: when an absorb resolves a conflict by choosing a side, the reasoning lands
**here**, in a commit on fork main, before the promote — not only in the merge
message.

## 2026-12 tip-forward: fork main (level with upstream, +2005) into the 91-layer soup

39 files / 67 hunks conflicted. Prev live tip `b4042ac94` was never moved while
this was in flight.

### Mechanical

15 hunks were import-block churn, resolved as deduplicated unions.

### OURS (fork/soup side kept)

| File | Why |
|------|-----|
| `cli/src/agent/sessionFactory.ts` | Strict superset: upstream's `cursorSessionProtocol` line **plus** 8 fork flavours and the documented `dshSessionId` resume anchor. Theirs would delete resume for 8 flavours. |
| `web/src/lib/messageDelivery.ts` | #1466: the fork removed automatic steer so every submission queues and the operator presses Steer. Fork main returns `undefined`, letting the hub apply its Settings→Chat default and re-enabling delivery into a running turn. **Deliberate product divergence — flagged.** |
| `web/src/lib/messageDelivery.test.ts` | Must match the code decision above. |
| `web/src/lib/sessionListSearch.ts` | Fork helper returns `[number, '#N', 'repo#N']` — strict superset of fork main's two tokens. Kept `pr: 6` over `pr: 3`: the surviving doc comment computes its thresholds from 6 (#2842). |
| `hub/scripts/download-tunwg.ts` | See § tunwg. |

### THEIRS (fork main kept)

`runtime.ts` `newlyAllocated` fences, `ChatView.swift`, `HubSession.swift`,
`HappyThread.tsx`, `SystemMessage.test.tsx`, `TranscriptionProviderOnboard.tsx`,
`registry.test.ts`, `docs/voice-assistant.md`, `transcriptionProviders.{ts,test.ts}`,
`settings/index.test.tsx`, `SessionList.tsx`, `syncEngine.ts`, `sessionCache.ts`
— fork main is the newer integration for each.

### BOTH

`SessionMetadata.swift` (fork `museaiSessionId` + upstream `codexRuntime`),
`sessionSummary.ts`, `shareTurnMetadata.ts`, `claudeSessions.ts`,
`SessionHeader.test.tsx`.

### GRAFTS (neither side alone is correct)

- `cli/src/claude/session.ts` — adopt `withNativeSessionId` but keep the fork's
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
  layer sentinel**. Behaviour was intact under a prose-only resolution; the
  marker was not, and the sentinel gate correctly blocked the promote.

### Six fork capabilities this merge would otherwise have dropped silently

Each would have produced a green tree.

1. Muse.ai operation types in `sessionCache.ts` (13 → 0 under wholesale-theirs;
   the museai layer is already composed, so re-applying it restores nothing).
2. `events.repointSession` / `inbox.repointSession` — 0 occurrences on fork
   main, which restructured the delete path and stranded the fork's block.
3. `museaiMode` in `RuntimeConfigKey` — the merge kept all 16 call sites while
   the type union lost the key: referenced but undeclared.
4. `setFleetPolicy` in `settings/index.test.tsx` — I had judged those two lines
   "whitespace-only" from a 120-char-truncated diff; the real difference was
   past the cut.
5. `getVisibleSessionPreview`'s `isRequired` — option absent from the type while
   2 call sites passed it; fork main passes it at 4, so 2 more were added.
6. `isFollowingTail` in `HappyThread.tsx` — the call sites arrived with fork
   main's width-reflow block; the declaration did not.

Muse.ai is now first-class in the flavors registry (`shared/src/flavors.ts`):
added to `NativeSessionIdField` plus the 6 native-id properties fork main's
`defineFlavor` requires. `nativeIdDedupPolicy: null`, because the soup's
`sessionCache` carried 0 `museaiSessionId` — Muse.ai never participated in dedup
there, which is the documented "clients never collapse those" set alongside Kimi
and DSH. That also retired two now-redundant special cases grafted into
`sessionResume.ts` and `syncEngine.ts`.

### Census

Derived from the `fork-main..soup` diff rather than from a found-set, because a
found-set silently becomes the spec. The `*SessionId` family,
`MACHINE_LOCAL_AGENT_FLAVORS` and the iOS `sessionReviewComments` helpers all
read as soup-only-now-zero. All three verified as **supersessions, not losses**:
`getSessionDedupKey` keys on `nativeIdDedup` + `isMachineScopedNativeIdField`,
and the iOS review feature is present under fork main's richer `diffReview`
store API (`send`/`isSending`/`sendFailed`/`clear`/`comments`) with
`formatReviewPrompt` intact.

### tunwg: the pin moved, so upstream's script test cannot load

**Decision: OURS for `hub/scripts/download-tunwg.ts`; upstream's
`hub/scripts/download-tunwg.test.ts` excised via `soup-heals/122`.**

The fork moved the tunwg pin out of the build script and into
`hub/src/upgrade/tunwgPin.ts`, a runtime module consumed by
`hub/src/upgrade/cliArtifact.ts` (`TUNWG_PINS`, `TUNWG_RELEASE_TAG`,
`assertTunwgDigest`, `ensurePinnedTunwgBinary`, `ensurePinnedTunwgForCompile`).
Upstream keeps everything script-local, and `TUNWG_ASSETS` has exactly two
consumers there: the script and its own test. So ours is the richer placement
and theirs is the one that has to give.

The cost is that upstream's new test file arrived cleanly from the base — no
conflict, nothing to resolve — and then failed to **load**:

```
# Unhandled error between tests
SyntaxError: Export named 'TUNWG_ASSETS' not found in module '.../hub/scripts/download-tunwg.ts'
```

That is why it cost a full gate cycle to find: a load-time failure is counted in
the totals (`1 fail / 1 error`) but names no test, so the suite reports a
failure with **zero `(fail)` markers**. Grepping for the marker finds nothing
and reads exactly like a flake. The run that identified it was a controlled
re-run on a byte-identical tree, which returned identical counts and so refuted
the flake hypothesis.

**Coverage debt, accepted deliberately.** Upstream's 7 cases against the fork's
3 is a real loss, not a wash. The portable mapping is only partial:

| Upstream | Fork equivalent |
|----------|-----------------|
| `TUNWG_ASSETS` | `TUNWG_PINS` |
| `TUNWG_VERSION` | `TUNWG_RELEASE_TAG` |
| `tunwgAssetUrl` | `releaseDownloadUrl` |
| `ensureVerifiedFile({url, destPath, sha256, fetchImpl})` | `ensurePinnedTunwgBinary({toolsDir, platformKey})` — **no fetch seam** |
| `downloadTunwg` | not exported (script `main()`) |

Five of the seven cases drive `ensureVerifiedFile` with a fake fetch.
`ensurePinnedTunwgBinary` derives its own destination and fetches for real, so
those cannot be ported without adding injection to a runtime upgrade path —
a source change, not a test port, and not one to make inside a 39-file absorb.
Uncovered as a result: downloads-from-pinned-tag-never-`latest`, keeps an
existing matching file without downloading, replaces a mismatched existing file,
keeps a mismatched file when the replacement also mismatches, and
all-platforms-plus-licence. **Queued:** add a `fetchImpl` seam to
`ensurePinnedTunwgBinary`, then port those five.

**Separately flagged, not silently changed — the pins differ by seven months:**

| | Tag |
|---|---|
| fork `TUNWG_RELEASE_TAG` | `v26.01.13+359bfa2` |
| upstream `TUNWG_VERSION` | `v26.08.03+122a6d0` |

Keeping ours keeps the soup on the January pin. Bumping it means recomputing
sha256 digests from the actual release assets, so it is a deliberate task with a
verification step, not a merge resolution. Operator's call.

### Verification standard used

0 conflict markers in the worktree **and** 0 unmerged index entries — both,
because an index that says "resolved" while the worktree says otherwise is how a
wrong resolution ships.

via [HAPI](https://hapi.run)
