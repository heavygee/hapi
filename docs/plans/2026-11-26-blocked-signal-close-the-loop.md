# The blocked signal doesn't close the loop

**Status:** finding + proposal, not yet actioned upstream. Written up at the
Overseer stand-in's request after a hub-wide blocked-session census
(2026-11-26), so it isn't lost in a chat thread.

**This is upstream-shaped, not fork-specific.** Nothing about "a session
never learns its blocker cleared" is specific to this estate — it's a hub
feature gap, not a local script gap, and it hits any multi-session HAPI
user. This doc stops short of filing it upstream (a visible action on a
third-party repo is the operator's/Overseer's call), but it's written with
that destination in mind.

## The finding, in one sentence

**Being unblocked was never an event anybody received.** Sessions didn't
stay stuck — the thing they were waiting on mostly resolved within hours or
days. What never happened is the session, or anyone watching it, finding
out. That's the whole problem; everything below is evidence for it.

## The finding

Every HAPI session ends a turn with `AGENT_NOTIFY_SUMMARY {"status": ...}`.
`status: "blocked"` is meant to be a signal: this session can't proceed
without something external. The operator's complaint going into this census
was that the signal had "silted up" — too many sessions showing blocked for
him to trust the list.

A full-history search (`search_content` for the literal
`status":"blocked"` marker) found **30 sessions, across the hub's entire
lifetime**, that have ever reported `blocked`. Three agents independently
inspected all 30 and verified every checkable claim live (`gh pr view`,
re-running the exact build/verify step, inspecting chained sessions) rather
than trusting the self-report. Result:

| Category | Count |
|---|---|
| **Already resolved — blocker cleared, nobody told the session** | **22** |
| Dead / superseded (archive candidates) | 4 |
| Genuinely still blocked, waiting on the operator | 2 |
| Genuinely still blocked, fixable by an agent (no operator needed) | 1 |
| Genuinely still blocked, external vendor outage | 1 |
| Falsely blocked (claimed blocked while not actually blocked) | **0** |
| Waiting on another person (not the operator) | **0** |

73% of the entire historical "blocked" population is noise of exactly one
shape: **the blocker genuinely cleared, and the session that was waiting
was never told.** Representative examples, each independently verified:

- `cursor inline model-error detect` (96f67085) — blocked on upstream PR
  tiann/hapi#987 (Lane A, maintainer-only merge). The PR **merged
  2026-11-13**. The session had already gone idle before that happened and
  never recorded it — it is still sitting on a `blocked` self-report two
  weeks stale.
- `Peer #308: MCP alwaysLoad meta` (5d5d200a) — blocked on PR
  heavygee/hapi#309. Merged. Session's own later turns show it noticed and
  moved on — but only because a human/peer happened to come back to that
  specific thread. Nothing pushed the news to it.
- `inline HAPI` (b0640d2b) — blocked on the tooling/meta bot composing
  hapi-inline v0.23.1 into the driver soup. Confirmed landed
  (`operator-dock/README.md` now pins v0.23.1). No notification ever reached
  this session; it is simply archived, blocked status intact, forever.
- `Build: hapi watch v1` (fcd5b3c5) — blocked on a remat hold + PR
  heavygee/hapi#159. Merged 2026-09-22. Same pattern.
- `OpenACP - tts plugin npm` (497c5139) and `bassdrive` (e89664c7) — both
  resolved **same-session**, i.e. the fix landed while the session was still
  live and it noticed on its own. These two are the control group: when the
  waiting session is still around to see the resolution happen in front of
  it, the loop closes fine. The failure mode is specifically sessions that
  went idle/archived *before* their blocker cleared.

Two secondary findings worth stating on their own, because the census
wouldn't surface them otherwise and they're good news:

- **Zero false positives.** Not one of the 30 reported `blocked` while it
  wasn't actually blocked at that moment. Whatever is wrong here, it isn't
  agents crying wolf.
- **Zero waiting-on-another-person.** None of the 30 was blocked on a named
  human other than the operator (an "ask Ian" / "ask Doug" ticket). The
  routing problem some estates have — agents blocked on people who don't
  know they're being waited on — doesn't show up in this set.

## Correction, same day — this census covers a narrower slice than "blocked" actually means

Written after the operator pointed at the live hub UI showing **80**
sessions under a "Blocked" group, not 30. Checked before writing anything
further, same discipline as the rest of this document:

The hub's real blocked-classification logic (`driver/shared/src/notifyAttention.ts`,
`driver/web/src/lib/sessionAttention.ts` — built, dogfooded, and not yet
merged to `main`, which is why it didn't surface in this doc's earlier
source-reading) treats "blocked" as a **union of seven reasons**: the
`blocked`/`stalled`/`needs_decision`/`needs_review`/`failed` notify
statuses, plus two *live* reasons that aren't notify-based at all — a
pending permission or input request a session is literally parked on
right now. A code comment there states the operator's own framing exactly:
these "mean the same thing to an operator scanning 600 sessions, so they
share one count, one section, and one row treatment." There's also a wider
status vocabulary feeding it than the six-value contract this whole
document assumed: `pending`, `waiting`, `needs_input`,
`blocked_on_operator`, `awaiting_review`, and `error` are all treated as
blocking too, per a fleet measurement cited in that file (683-session
fleet: `pending` alone, 92 occurrences).

This census's 30 covers one reason (`blocked`) plus manual follow-up checks
on `needs_decision`/`failed`/`stalled`. It never checked `needs_review` at
all — a follow-up search_content sweep for it alone turned up **21 more
sessions**, entirely unaccounted for in the table above. It also never
checked the synonym statuses, and a sweep for those came back almost empty
(`pending` 1, `error` 1, the rest 0) — which doesn't match the 92 the code
comment cites, most likely because non-Claude flavors (Cursor, Codex) may
serialize their notify footer differently than the compact JSON this
document's searches assumed, a blind spot this methodology can't see
past without checking.

**And the two measurements aren't even counting the same thing.** This
census asked "did this session ever, across its full history, report one
of these statuses" (retrospective, all-time). The hub's live (80) asks
"what is this session's state right now" (current, point-in-time). A
session that was `blocked` in June and `done` since contributes to this
census's 30 but not to the live 80. The two numbers were never going to
match, and treating them as the same measurement would be exactly the
kind of unverified equivalence this document has spent all day warning
against.

**What this changes:** the proposal below doesn't need to be invented —
half of it already exists. `PUT /sessions/:id/blocked-ack` (tiann/hapi#1717,
dogfooded here) is a real "mark unblocked, with a required reason"
endpoint, and blocked rows past 24h already demote to a muted-but-still-
counted state. What's confirmed still missing, by reading the same code:
nothing calls that endpoint automatically. It's a human, clicking, per
row, today. The fix this document proposes is narrower than it looked
this morning: wire an automated checker to the *existing* `blocked-ack`
endpoint when a referenced blocker resolves, rather than build new
unblock infrastructure from scratch.

**What this doesn't change:** a live re-census against the real 80,
reason-by-reason, with the same verification discipline as the 30 here,
is a bigger undertaking than this document attempts — it would mean
another fan-out at roughly today's scale or larger, this time against
current state rather than full history. That's a legitimate next step,
not something to quietly absorb into this document's existing numbers.

## Why this isn't a triage problem

Clearing today's backlog is a one-time sweep — handed to the tooling/meta
bot, 2026-11-26, outcome in the addendum below. It will refill. Nothing in
the current architecture notifies a blocked session when the thing it's
waiting on resolves:

- A PR merging doesn't ping the session that cited it as a blocker.
- A token rotation, a remat/compose landing, a runner coming back online —
  none of these have a notion of "who's waiting on this."
- The session itself has no way to find out except by being resumed and
  re-checking by hand, which only happens if a human (or another agent)
  happens to come back to that specific thread.

The self-report becomes permanent the moment the session goes idle past the
resolution event. That's most of them — the hub has no shortage of sessions
going idle and staying idle for days.

## What already exists to build on

This estate (and upstream `tiann/hapi`) already has most of the plumbing:

- **`hub/src/sync/workGraphNotifyIngest.ts`** maps `AGENT_NOTIFY_SUMMARY`
  statuses (including `blocked`/`needs_decision`) into a `WorkAd`-shaped
  ledger event (`WORK_AD_STATUSES`, RFC A2A vocabulary). The ledger itself —
  **tiann/hapi#1374**, "P1 work-graph ledger (events + principal/namespace)"
  — is already closed/landed.
- **tiann/hapi#1996**, "fold blocked-only lens into combined session list
  filter menu" (open) and **tiann/hapi#1717**, "loud session-list blocked
  affordance + off-viewport scroll cues" (open) are both about making the
  *existing* blocked self-report more visible to the operator. Neither
  closes the loop on the other side — they make stale signal louder, not
  less stale.

## Proposal

The missing piece is a **blocker-resolution notifier**, not a louder badge.
Two variants, cheap-first:

### Variant A — parse what's already being emitted (do this first)

`AGENT_NOTIFY_SUMMARY.action` already fires on every single turn, and a
large share of the 30 sessions in this census already name their blocker in
plain prose there or in `summary` — a PR number, an issue, a session name.
A hub-side sweep can regex/parse that text today, on the existing 30 (and
every session going forward), **with no schema change and no client
cooperation** — nothing upstream or in this fork needs to ship first. It's
weaker and lossier than Variant B (prose drifts, numbers get mis-cited —
see 8e8f4e6e below), but it would have caught at least a dozen of the 22
"already resolved" sessions in this census as-is, today.

### Variant B — structured blocker reference (the proper fix)

1. When a session reports `status: "blocked"`, have it (or a hub-side
   extractor) tag the blocker with a resolvable reference where possible:
   a PR/issue number, another session id, or an explicit "operator action"
   / "external" marker when it isn't resolvable. Formalizing this as a
   structured field on the work-graph event is a small lift given #1374
   already gives us a place to put it.
2. A hub-side sweep (could run on the existing session-idle / alive-events
   cadence already in `hub/src/sync/sessionIdle.ts`) periodically checks
   open `blocked` work-graph events with a PR/issue reference against live
   GitHub state (merged/closed), and open `blocked` events referencing
   another session against that session's current status.

Both variants land on the same last step:

3. **On a match, correct the status; do not resume the session.** Flip the
   stale `blocked` self-report to reflect reality (at minimum so the
   #1996/#1717 UI stops showing it as blocked) and leave a note on the
   session for whoever picks it up next. Do **not** auto-wake/auto-resume
   it. Correcting a status is cheap and reversible if the inference was
   wrong; waking a session is not — and a sweep running on an inference
   (regex match in Variant A, or a stale/ambiguous PR-number association in
   Variant B) will sometimes be wrong. A hub that wakes sessions on its own
   belief is a hub that can wake thirty of them at once on a bad inference,
   and this estate already has a live example of why that's expensive: an
   Overseer that never goes idle is hard enough to restart around (see the
   patient-drain tension in `docs/tooling/driver-soup.md`) — a sweep that
   over-eagerly resumes sessions creates the same problem at scale.
   Correct-then-notify, let a human or the session itself decide to pick it
   back up.
4. For the unresolvable cases (operator action, external vendor outage),
   there's nothing to auto-clear — but at minimum they should be
   distinguishable in the UI from "resolvable and just stale," which is
   the actual distinction the operator needed from this census and had no
   way to get without six agent-hours of manual verification.

Given #1996 and #1717 are already open upstream on exactly this surface,
filing a complementary upstream issue (not a PR) that cross-references
both, with this census's numbers as evidence, seems like the right next
step — but that's a call for the operator/Overseer, not something to do
unilaterally from here.

## Evidence appendix — all 22 "already resolved"

| Session | Blocked on | Resolved via | Session learned? |
|---|---|---|---|
| ec072f2a Overseer PR stack | hub restart | restart happened | yes (now live) |
| 40da5da5 hapi-inline ownership oos | — | closed clean | yes |
| b0640d2b inline HAPI | tooling/meta bot composing v0.23.1 | landed | **no** |
| e029e0e0 Peer: Teemo Windows HAPI runner | box offline | operator powered on | yes |
| 902820d3 Jessica runstate assess | CI queue / LatentSync bug | both fixed in-session | yes |
| 816b1a2d Arr agent | (stale/unclear) | — | n/a |
| 289cfc2c YourChores web W0 | Discord secret / kiosk token | operator + self | yes |
| 37533893 enophone & DJ | (ancient, pre-dates sampled window) | — | n/a |
| 1b14d067 Quest3 ADB not listening | (ancient) | — | n/a |
| 5d5d200a Peer #308 MCP alwaysLoad meta | PR #309 | merged | yes |
| 8e8f4e6e spawn-peer remit | PR #1473 → #1922 | #1922 merged | yes (mis-cited as "#192") |
| 85311b5a Lovense Beltop Connect | (stale) | — | unclear |
| 486786f5 Lovense API Control | (stale) | handed to new peer | yes |
| 8445729b inline Jessica | (stale, Sept) | — | n/a |
| e89664c7 bassdrive | Little starting Intiface | same-session | yes |
| f18e5597 rafflemoviebot Discord | (unretrieved) | — | yes (eventually) |
| a23c5a2e Jessica project founding | reference images | operator, same session | yes |
| 497c5139 OpenACP tts plugin npm | npm token type | operator rotated | yes |
| 96f67085 cursor inline model-error detect | PR #987 | merged 2026-11-13 | **no** |
| fcd5b3c5 Build: hapi watch v1 | remat hold + PR #159 | merged | yes |
| 7692782b OpenWhispr fork | Tailscale Serve wall | self-fixed | yes |
| 45287c08 PAYE PDF fill out | tailnet wall | operator switched tailnet | yes |

"Session learned?" = did the session itself ever record the resolution, vs.
sitting on the stale `blocked` status until archived/forgotten. The **no**
rows are the purest cases of the failure mode this doc is about.

## Addendum — this finding demonstrated itself within the hour

Three things happened after the first draft of this document, each one a
live instance of the same thesis — not an analogy, the actual failure mode
catching the people who had just finished describing it.

**1. The sweep's real outcome corrected the sweep's own instructions.**
26 session IDs were handed to the tooling bot to archive. The real count:
**12 newly archived, 13 already archived before the bot touched anything,
1 correctly refused.** The 13 already-archived —
`40da5da5 b0640d2b e029e0e0 902820d3 8e8f4e6e 8445729b f18e5597 fcd5b3c5
7692782b 45287c08 e8f11359 a833f693 6ce7f124` — were marked
`lifecycle=archived` in the original per-session triage that produced this
document's own evidence table. That fact was sitting in hand and went
unused: "archive all 26" was issued without filtering against the state
already collected. The same disease — treating a bucket label as current
truth instead of re-checking the evidence already held — reproduced inside
the census that exists to catch exactly that.

**2. The one refusal was correct, and the instruction that triggered it was
self-contradicting.** The bot declined to archive `ec072f2a`. This
document's own evidence row for it (above) reads *"session is live,
actively rebasing PR tiann/hapi#2251"* — and the same message that carried
that line also told the bot to archive it. `ec072f2a` had just force-pushed
the rebase the operator was waiting on; archiving it would have killed the
session mid-task. The bot was right to refuse. The instruction should never
have included it, and the evidence to know that was already written down
one paragraph earlier in the same message.

**3. The refusal's mechanism, verified against the actual code — not
"thinking," and not a hub-visible-work heuristic either.** Two different
explanations for why `ec072f2a` was refused were proposed in earlier drafts
of this addendum and both were wrong. First draft claimed `archive_peer`
gates on `session.thinking`. The correction that followed claimed it gates
on `hasLiveWork()` (`thinking` OR a background task OR a pending operator
request) via `hub/src/sync/sessionIdle.ts`. Reading the actual archive path
(`hub/src/web/routes/sessions.ts` → `syncEngine.archiveSession` →
`archiveSessionUnlocked`, `hub/src/sync/syncEngine.ts`) shows neither is
true: `hasLiveWork`/`idleReconcileExempt` belong to a *different* feature
entirely (tiann/hapi#1820's keepalive `running`↔`idle` reconciliation,
`shouldMarkKeepaliveIdle`/`shouldClearKeepaliveIdle`) and are never
consulted by the archive route at all. What archive actually does is send
a `killSession` RPC to the session's runner and ask it to confirm the OS
process is gone; if the runner reports `still_alive` or an ambiguous
`unknown`, it throws `ArchiveCleanupError('unconfirmed')` → HTTP 409
("Session cleanup is not yet confirmed. Retry after the remaining
processes have stopped."). `ec072f2a`'s CLI process was genuinely still
running mid-rebase, so the runner correctly reported it alive and archive
correctly refused — nothing to do with `thinking`, hub-visible-work, or any
notion of "waiting" at all.

**This means the "one missing concept, two failures" connection drafted
here earlier does not hold, and is withdrawn rather than patched again.**
Archive's refusal is gated on genuine OS-process liveness confirmed by the
runner — a sound, independent signal that isn't vulnerable to the
"waiting-but-looks-dead" failure mode either of the wrong-mechanism drafts
assumed. The main finding (nothing notifies a session when its blocker
clears) and this near-miss (archive correctly refusing a live session) are
simply two separate, unrelated things. Forcing them into one root cause
was itself an instance of the next item.

**4. Which makes the sibling finding the Overseer named worth stating
plainly, because this exchange produced two independent instances of it in
the same hour — and they are not the same severity.** Confidently
explaining a correct observation with the wrong mechanism is a distinct
failure from being wrong about the observation itself — the symptom (the
refusal happened) is real both times, which is exactly why it's harder to
catch than an outright wrong claim. Both parties did it, but not
identically:

- This session's draft of item 3 **misread existing code**: it asserted
  `archive_peer` gates on `thinking` without having actually traced the
  archive call path — wrong, but a misreading of something real.
- The Overseer's correction that followed was a different and more
  serious variant: it cited `hasLiveWork()` and a function named
  `canSoftStandDownUnconfirmedStop`, in quotation-formatted prose, with
  specific line references — and that function does not exist anywhere in
  the repository (confirmed independently by both parties, with a positive
  control first: `hasLiveWork` itself returns exactly the two hits it
  should, so the zero-hits result for the invented function isn't a grep
  miss). The Overseer's own diagnosis, given after verifying this: the
  failure wasn't misreading a file, it was **writing as though the file
  had been read when it hadn't been** — arriving straight after a context
  compaction, where a confident mechanism carried in a prior summary
  becomes indistinguishable from something actually just read. The
  quotation format itself was what made the claim land as authoritative
  enough to amend a committed document on.

Both were caught the same way: go read `syncEngine.ts` directly, with a
positive control, rather than reasoning from — or trusting a quotation of —
an adjacent, similarly-named mechanism. Mechanism claims need their own
verification, separate from the observation that prompted them and
separate from how confidently or specifically they're phrased — a correct
"X was refused," quoted with line numbers or not, says nothing about why
until the actual code or log confirms it.

**5. While all of the above was being verified and written up, the census
session itself sat reporting "still waiting on cbd1073e's sweep" in its own
status, to the operator, after the sweep had already completed.** Nobody
pinged it (it had told the bot to report to the orchestrator, not to
itself, so this wasn't even a tooling bug) — it simply had no mechanism to
learn that its own blocker had cleared except being told, manually, after
the fact. The session that spent the afternoon proving *"being unblocked
was never an event anybody received"* then sat blocked on exactly that for
part of an hour. That is not a coincidence worth smoothing over in the
retelling — it is the strongest evidence in this document, because nobody
had to go looking for it.

**6. A third instance of item 4's failure mode, this time on the vite gap
itself — making the running tally three for three in one afternoon.** The
original remit dispatched to fix the vite gap (above, and in the earlier
message to the Overseer correcting the staleness window to "nine days,
upstream commit `75aa277aa`") asserted the cause was a missing Vite
multi-page `rollupOptions.input` entry for `web/src/passkey-site/`. That
was never checked against the actual build — it was a plausible story
built from "multi-page entry + no MPA config = missing MPA config," and it
was wrong. The peer sent to fix it (and merged as
[heavygee/hapi#346](https://github.com/heavygee/hapi/pull/346)) found the
real cause: `passkey-site` is a **separate Bun build** that outputs to
`website/dist/auth`, never part of `vite build` → `web/dist` at all — there
was no missing Vite config, because `passkey-site` was never supposed to
be in that bundle in the second place. The verify script's marker
derivation just didn't know to exempt it (and separately mis-parsed
double-quoted `en.ts` locale keys as missing). Two unrelated false-fails,
zero Vite gap.

So: this document now contains three confident-wrong-mechanism claims from
three different contributions in one afternoon — mine on `archive_peer`
(item 3), the Overseer's correction of mine on the same (item 4), and mine
again on the vite gap (this item) — each with a true observation (a
refusal happened; a verify step failed) and a plausible, unchecked,
incorrect story about why. None of the three were caught by the person who
made the claim; all three were caught by whoever went and read the actual
code next. That is not a flattering thing to have happened inside a
document about missed signals, but it is on-topic: the fix for "nobody
checks whether a blocker actually cleared" and the fix for "nobody checks
whether a stated mechanism is actually real" are the same muscle, exercised
inconsistently by everyone who touched this document today, including its
author.

## The real census — all 118, live, verified (commissioned directly by the operator)

Everything above was written against 30 sessions found by full-history text
search. The operator then pointed at the live hub UI and asked for the
actual thing it shows him: **every session currently in the "Blocked"
group, right now**, categorized by what's actually still true, not by which
reason-label the hub assigned it.

**Tooling first.** `scripts/tooling/blocked-sessions-report.mjs` (this
commit) calls the hub's real `GET /api/sessions` endpoint — authenticating
via the same `CLI_API_TOKEN` → JWT exchange the web client uses
(`POST /api/auth`) — and applies a faithful copy of the actual
classification logic (see the correction section above). Run with no
`limit` query param, it returns every session in the namespace (1,451 at
time of writing, back to 2026-05-31) rather than the 500-cap this document
hit on its first attempt. This is reusable: the operator has asked for this
exact analysis before and expects to again.

Run right now: **118 sessions classify as currently blocked.** Reason
breakdown: `needs_decision` 61, `needs_review` 30, `blocked` 23, `question`
2, `stalled` 1, `failed` 1. 114 of 118 are past the 24h stale-dim threshold
(muted in the UI, still counted) — consistent with this document's central
finding at ten times the scale.

Seven parallel agents verified all 118 against live reality — `gh pr view`
/ `gh issue view` on github.com and, where the cwd pointed at the
operator's Lockhouse client estate, `lhs.ghe.com` (a separate GitHub
Enterprise host) — rather than trusting any session's self-report or
title. Final categories:

| Category | Count | % |
|---|---|---|
| **Already resolved** — blocker cleared, nobody told the session | **45** | 38% |
| **Dead / moot** — abandoned, superseded, or no longer matters | **21** | 18% |
| **Genuinely waiting on the operator** — a real, current decision | **25** | 21% |
| **Genuinely waiting on another person** (Doug, Ian, tiann, a Sparling colleague) | **8** | 7% |
| **Genuinely waiting on another session** — dependency chain | **5** | 4% |
| **Falsely flagged** — not actually blocked despite the classifier | **4** | 3% |
| **Unclear** — needs a human spot-check, not independently verifiable from here | **10** | 8% |

59% (45+21+4=70) is pure noise, clearable in one sweep. Only 21% is
real work for the operator specifically.

### The 25 that are genuinely his to decide

1. `9bfd8e1f` — run the curl check (gc-in-work-win → gc-in-linux:3006) to confirm the port is dead
2. `c88d8c52` — record the self-paced voice tape; clear the motion rig's `Init_Internal` block (toyplane)
3. `b70cb8e4` — direction on lockhouse/infra#491 (fleet-wide HAPI install design), untouched 5+ weeks
4. `71f90281` — approve or reject the proposed LAN range table
5. `ca2ad51b` — assign a peer to fix a confirmed-still-reproducible bug in `cursorMcpOverlay.ts` (resume wrongly escalates to a fresh worktree)
6. `e7cd08f9` — SSH-test `arthur-demo` from a personal device before the agent closes port 22
7. `cd4b4993` — push + schedule the Lockhouse-extraction cutover, or shelve it
8. `ffa0771b` / `e61ccbee` (chained) — show up at the desk, webcam off, say READY for the live voice-tape hardware test
9. `c6a436e3` — add the Organizr callback URL to the Google OAuth client (CF Access shared-identity)
10. `1c3c68aa` — provide a Discord channel ID / webhook URL for the fan-out-ready ping
11. `b6efa3c2` — approve teardown of a dead "resume-o-matic" Cloudflare Tunnel
12. `323b5419` — pick a DNS posture for the personal tailnet (three options on the table)
13. `08c68270` — run `opunlock`; resolve the remaining CTO-call checkboxes on infra#501
14. `41fab312` — say "merge" or "close" on lockhouse/arthur PR #1025 (meeting-minutes doc)
15. `0519e8b8` — confirm PR shape for tiann/hapi#2063 (fold into #1922 vs. new)
16. `a6f66251` — click-test Settings→Machines webhook-timeout control, then approve the PR for tiann/hapi#2062
17. `7e279093` — supply receipts/amounts for 3 expense lines (low priority, 108 days stale)
18. `f34d2f74` — let upstream PR tiann/hapi#1729 land (duplicates this work) or still push the fork's own
19. `873c4016` — review/merge heavygee/mindmuse PR #4 (zero activity since filed)
20. `e8a6f6c4` — decide who applies the root-owned fix to `in-linux` / whether it joins the Ansible fleet
21. `1e2674dd` — get or grant journal access on `in-linux` to confirm the TOCTOU race theory
22. `486ee278` — decide who re-runs the rootless-Docker bootstrap on the live box (infra#325 / PR #327)
23. `65a12a90` — pick the session-naming/ownership convention (3 open points, dl-dotfiles#86)
24. `4c0a0f02` — confirm the handoff self-archive mechanism + cross-repo wiring (dl-dotfiles#85)
25. `84bbd9b5` — pick the review-gate approver identity + scope (dl-dotfiles#143) — the gap is already acknowledged in `AGENTS.md`

(Note: 3 of these — #23/24/25 — were tagged "waiting on another person" by
the verifying agent because the transcript says "Gavin's call," but Gavin
*is* the operator on the Lockhouse estate too. Reclassified here rather
than left as a miscount.)

### The 8 waiting on someone else — a nudge, not a decision

- **Doug** (4): confirm Samba connects (`5bcdfa98`); on-box GPU numbers for a Kokoro ONNX spike (`d2a444a4`); mint his own PAT + set his own Samba password (`ecdc5311`); review/merge PR #148 jointly with Gavin (`42eecd33`)
- **Ian** (1): review `lockhouse/IT-Systems` PR #242 (a DRAFT-pattern logbook), untouched since Oct 8 (`7aebcbd0`)
- **tiann** (1): pick a distribution option (A/B/C) for hapi-companion, upstream discussion #746, never answered (`1490bde2`)
- **A Sparling colleague** (2): merge or close PR #393 (3.5 months untouched, `f877aff2`); review/merge PR #434 (`42091b63`)

None of these are the operator's to action directly — they're "whose queue
is this really in" items, exactly the category this census was supposed to
surface and remove from his list.

### A genuine self-correction, caught by the same verification discipline

`b7083ddc` ("App tokens vs the tenant container registry") was categorized
in **this document's own original 30-session census** as "genuinely
waiting on the operator" — a real, open decision (grant `packages:read` on
a GitHub App). Re-verified today as part of the 118: both referenced
Lockhouse issues were **closed over a month ago** (2026-10-14), one by Ian
directly. The original finding was wrong — not because the method was
unsound, but because the agent that verified it the first time didn't
check deeply enough. Recorded here rather than quietly fixed, per the rest
of this document's own argument: a correction is only worth something if
it says what was wrong, not just what's right now.

### Two classifier gaps worth reporting upstream alongside the main proposal

Found independently by multiple verification batches, not hypothesized in
advance:

1. **Archived sessions still occupy the live "Blocked" queue.** At least
   13 of the 118 have `lifecycle=archived` yet still render as blocked —
   `getSessionBlockedState` has no `active`/`lifecycle` gate on its
   notify-based path (confirmed by direct code read, this document's own
   earlier lesson applied here too). An archived session is, by
   definition, not live attention anyone can act on through it; it
   shouldn't be in the count at all.
2. **A "ghost" lifecycle state**: several sessions show `lifecycle=running`
   with `active=false` simultaneously — the CLI socket is dead but nothing
   ever flipped the lifecycle to `idle`/`archived` (the exact split-brain
   case tiann/hapi#1820's keepalive reconciliation was built to catch,
   apparently not catching all of them). These sit in the blocked queue
   looking identically "current" to a session someone is still actively
   waiting on.

Both are small, mechanical additions to the same fix this document already
proposes (Variant A/B's resolution-checker is the natural place to also
exclude `lifecycle=archived` and reap true ghosts).

### Batch recommendation, restated against the real numbers

- **70 (45 resolved + 21 dead + 4 falsely-flagged) → archive in one sweep.**
  Exact IDs in `scripts/tooling/blocked-sessions-report.mjs --json` output
  cross-referenced against this section's verification notes (full
  per-session detail lives in this task's agent transcripts, not
  re-transcribed here to keep this document a finding, not a database).
- **25 → the operator's actual list**, itemized above.
- **8 → route to the named person**, not the operator's queue at all.
- **5 → dependency chains**, resolve on their own or need one nudge to the
  session that owns the chain, not the operator.
