# Garden: near-term prototype fix vs far-term embodiment vision

Operator fork vision note — continues [XR multi-agent workstation vision](./2026-05-24-xr-multi-agent-workstation-vision.md) and [mindmap agent layout idea](./2026-05-25-garden-mindmap-agent-layout-idea.md). Captured 2026-12-25, taking over the thread from two peer sessions (182a0a22, 3da9fb08) whose transcripts no longer resolve — their verdicts are restated here as inherited canon, not re-litigated.

**Correction**: an earlier draft of this memo read the operator's "both very near and very far away" as a spatial-scale design problem (room-scale overview vs life-size detail) and built a World-in-Miniature recommendation on that premise. The operator corrected this: it means **near = what's actually built and working right now (the prototype)**, **far = the far-flung aspirational ideas** (verbatim: "lady bots walking around in heels trying to get my attention"). This version replaces that premise.

## Inherited canon (unchanged)

- **Stack**: WebXR/IWER in Quest Browser. Not Meta XR Simulator, not Meta Spatial SDK.
- **Meta-native verdict**: PAUSE any Spatial SDK immersive build. Quest Browser PWA stays the XR client. Kill-criteria unchanged (Overseer voice substrate stable; a *specific* interaction a 2D panel structurally can't do; operator accepts Kotlin/Android as a permanent second stack solo).

## Near: what's actually built, and why it's "not actually helpful"

The operator's description of the current prototype: "I just see a surround of orbs, and when I look at it it starts a voice agent session." Traced against the live code in the driver checkout (`~/coding/hapi/driver/web/src/garden/`, not present in any feature worktree — this fork layer only exists composed):

1. `components/AgentOrb.tsx:82-96` — gaze dwell works as designed: `useFrame` accumulates `dwell` toward 1 over `DWELL_SECONDS` while gaze-targeted, then calls `onFocus(session.id)`. This part matches the original interaction-model doc and isn't the problem.
2. `GardenVoiceBridge.tsx:209-232` — the moment `focusedId` changes while `isPresenting` is true, this effect **unconditionally** calls `startVoiceForFocus(focusedId)`, which opens a live voice backend session (`voice.startVoice(sessionId, { proactiveSummary: true })`). There is no gate here at all — not on whether the session needs attention, not on dwell duration beyond the initial focus dwell, nothing.
3. The gate that *should* exist already has its signal computed: `hooks/useGardenAttention.ts` produces an `attentionIds` set — genuinely meaningful pending/ping state (new message, permission request, etc.), already passed into `AgentOrb` and rendered as a distinct ring. `GardenVoiceBridge` never reads it.

Net effect: focus and "start a live conversation" are the same event, unconditionally, for every orb, every time, regardless of whether that session has anything to say. That collapses the three-tier design the original [XR workstation vision doc](./2026-05-24-xr-multi-agent-workstation-vision.md) specified — identity glyph (passive) → optional status whisper (only if meaningful) → voice (only on real need or explicit ask) — down to one tier. The orb's *visual* focused state (snippet panel, `GardenLiveWebPanel`) already renders independently of voice and would be enough on its own for "just glance to see who/what this is." Voice doesn't need to ride along with it automatically.

### Second finding: there is no hand/controller input at all — gaze is the only mechanism, and it's involuntary

Operator, verbatim: "I need fecking hands not just gaze. I need to be able to choose what I talk to and hands to help me choose and info to help me choose." This isn't a preference, it's a second, more fundamental gap than the voice-gating logic above — and the code already half-admits it:

- `GardenScene.tsx` — `createXRStore({ gaze: false, hand: false, controller: false, screenInput: true })`. Hand tracking and controllers are explicitly **disabled** in the XR store config. The only input wired is `screenInput` (flat/desktop mouse) and, in a headset, head-forward gaze.
- `GardenHeadRaycaster.tsx:21-23` — its own doc comment: *"3DOF head-forward gaze ray. Disabled when XR controllers are active (future: pointer fallback)."* Someone already identified that gaze should hand off to a controller/hand pointer and never built the pointer. If controllers were ever plugged in today, the raycaster goes inert and nothing replaces it.

Gaze-dwell is involuntary — you look around a room without meaning to select anything in it — which is exactly why "every glance starts a conversation" feels broken regardless of how the voice gate is tuned. The fix isn't just gating voice; it's giving the operator a **deliberate** selection act instead of a passive one.

### Near-term fix direction (not yet built — pending operator go-ahead to implement)

Split "info" from "choice," using hands for the choice:

1. **Enable hand/controller input** in the XR store (`hand: true, controller: true`) and finish the pointer fallback `GardenHeadRaycaster` already names but never builds — a controller/hand ray replacing head-gaze as the primary targeting mechanism on headsets that have hands/controllers (gaze-dwell can stay as the fallback when neither is present, e.g. 3DOF-only headsets).
2. **Hover/point ≠ select.** Pointing a hand/controller ray at an orb (or gaze, as fallback) shows the passive info that already exists — label, status, snippet panel — with no commitment and no voice. This is "info to help you choose," and most of the rendering for it already exists in `AgentOrb.tsx` (`targeted` state, `OrbSnippet`); it just needs to stop being the same thing as `onFocus`.
3. **A deliberate action is the choose.** A trigger press or pinch-select (not a time-based dwell) is what calls `onFocus(sessionId)` — "I need to be able to choose what I talk to" is answered directly by making selection an intentional act instead of an accumulated gaze timer.
4. **Voice starts only after that deliberate choose**, in `GardenVoiceBridge.tsx` — which resolves the earlier open question about gating automatically: the gate *is* the deliberate hand action. Attention cues (the existing ring/ping from `useGardenAttention`) stay as passive "info to help you choose" — they tell you who needs you, they don't choose for you.

This replaces both candidate rules floated in the previous draft of this section with one concrete mechanism instead of a policy choice between them.

### Third finding: "what needs me" already exists, twice, in parallel — Garden built a third, worse copy

Operator: "We have blockers now too, not just inbox... the whole game is go into VR, see what needs me, understand what and why at a glance, then discuss and address." First pass at checking this in code got it wrong (claimed the inbox didn't exist — it does; the first grep just used the wrong names and didn't check the driver checkout). Corrected, grounded in the driver tree:

- **Inbox (the Overseer) is real, server-side, DB-backed.** `hub/src/sync/overseerEventRecorder.ts` listens to the same `AGENT_NOTIFY_SUMMARY` status stream every agent (including this one) closes its turns with (`mapNotifyStatusToEventType`), and records typed events into an `EventStore`. Those get deduped and promoted into an `InboxStore` — `shared/src/overseerInbox.ts` defines the full shape: 7 categories (`APPROVAL`/`BLOCKED`/`QUESTION`/`REVIEW`/`ERROR`/`FINALE`/`STALE`), a 7-state lifecycle (`new → surfaced → deferred/snoozed → resolved/obsoleted/held`), a fixed priority ranking (`computeCoarseBasePriority`: approval/permission `10` > blocked `20` > needs_decision `30` > failed `35` > needs_review `40` > completed `50` > stale `60`), an operator action vocabulary (`open`/`snooze`/`done`/`dismiss`/`route`/`retry`), artifact refs (PR/issue/branch/commit links), and `buildExplainPriority` which literally generates the "why" string: `` `${category} tier · queued ${age} ago · from ${eventLabel}` ``. There's a real console at `/overseer` (`OverseerConsolePage`), reachable from a toolbar icon button — not code-gated behind a flag, just an easy-to-miss icon, which is probably what "hidden" meant experientially rather than literally.
- **Blocked (the flat session list) is also real, client-side, computed from the same root signal.** `web/src/lib/sessionAttention.ts`'s `getSessionBlockedState()` reads the identical notify-status taxonomy directly off `SessionSummary` in the browser — no event store, no priority rank across categories, no artifact refs, no "why" string — just "is this one session blocked right now," ack'd per-session via `blockedAck`.

**The actual relationship**: both systems derive from the same upstream signal (notify-summary status + pending requests) but via two independent pipelines that don't talk to each other — one server-side/event-sourced/fleet-wide/prioritized (Inbox), one client-side/per-session/un-prioritized (Blocked). That's a real duplication at the hub/web layer, not something this memo is proposing to fix — but Garden must pick one to build against, and for "go into VR, see what needs me, understand what and why at a glance" the Inbox is the correct target: it's the one that already has priority ranking across more than just "blocked" (an orb that only lit up for blocked would miss review/question/stale items the Inbox already tracks), already has a human-readable "why" string, and already has artifact links for "what."

**Garden currently touches neither.** `hooks/useGardenAttention.ts` + `utils/gardenAttentionEvents.ts` reinvent a third, narrower model from scratch — two reasons only (`'permission' | 'ready'`), derived directly from raw `pendingRequestKinds`/`thinking`, with its own private "seen" tracking (`garden/store/gardenSeenStore.ts`) disconnected from both `blockedAck` and the Inbox's `open`/`snooze`/`done`/`dismiss` actions. Resolving something by looking at it in VR doesn't clear the Blocked chip, doesn't action the matching inbox item, and vice versa in both directions — three parallel, silently diverging "have I dealt with this" states for the same underlying event.

**Fix direction**: Garden's orb attention ring and focus panel should read from the Inbox (category, `buildExplainPriority` string, artifact title) for "what needs me, what and why" — not reinvent orb-side copy, and not settle for the flatter client-side Blocked signal when the richer, already-prioritized, already-explained Inbox is sitting right there. Addressing an item in VR (via the deliberate hand-select from the finding above) should dispatch the same `open`/`done`/`dismiss` action the `/overseer` console uses, so VR and desktop stay one system instead of three.

## Far: embodiment as its own, separate, later track

"Lady bots walking around in heels trying to get my attention" is an embodiment/attention-design idea — give agents a body and behavior that competes for attention physically, not just via a ring and a chime. This is real prior art, not a one-off: `23blocks-OS/ai-maestro`'s "World view" (shipped Oct 2026, same stack: `@react-three/xr` + IWER) already built exactly this shape — agents as small people, staged by status (working at a desk, standing ready, **waving from the plaza when they need you**, asleep when offline). That's the same idea the operator described, already proven out by someone else on the same stack, down to the "waving to get your attention" behavior.

This stays explicit backlog, not a current build target, for one reason: **an embodied avatar with the same ungated voice-start bug is just as annoying as an orb with it** — more so, because a waving character draws more attention than a glowing ring, and right now the orb doesn't *earn* that attention-draw. Fix the near-term gating first; only then does embodiment have something sound to sit on top of.

## Addendum: separate-repo feasibility (operator asked, 2026-12-25)

Checked whether Garden could live in its own repo instead of this fork's soup layer, and whether the hub exposes enough API surface for that. Both check out:

- **Precedent already exists and works**: `heavygee/hapi-inline` is a genuinely separate repo, independently versioned (release-please tags), **vendored** into this app rather than merged — host injects a script (`hapi-boot.js`), proxies `/hapi/*` through the hub for anything needing same-origin cookies, and gates visibility with its own secret independent of HAPI login. Bugs get filed on the separate repo; this app only ever re-vendors a new tag.
- **Garden's shape is actually simpler than hapi-inline's**, not harder: hapi-inline needs the proxy dance because it's a same-origin widget touching cookie-based session state. Garden's existing web client already authenticates to the hub with a plain `Authorization: Bearer <token>` header (`web/src/api/client.ts`), and the hub's CORS middleware (`hub/src/web/server.ts`) already allows the `authorization` header on `/api/*` for any origin listed in `CORS_ORIGINS` (configurable env var, not a code change). A separately-hosted Garden could call the hub directly, cross-origin, with no proxy needed at all — just add its origin to `CORS_ORIGINS`.
- **The APIs exist.** Sessions/messages/permissions/voice/events (`hub/src/web/routes/{sessions,messages,permissions,voice,events}.ts`) are already what Garden consumes today, just via the monorepo's internal client. The Inbox — needed for build item 2 above — also already has a real REST surface: `hub/src/web/routes/inboxItems.ts` + `overseer.ts` (driver checkout only; this is soup-only code, same caveat as everything else Overseer, but it exists and doesn't need building from scratch).
- **Why this matters given Garden's actual history**: the soup-layer shape is what let Garden get silently retired for three weeks with nobody noticing (the chip-toolbar heal patch exists *because* an upstream router restructure quietly dropped the entry point, caught only by a fail-closed check someone added after the fact). A separate repo with its own release cadence sidesteps that whole failure class — it can't get dropped by someone else's unrelated merge.

**Recommendation**: don't re-scope Peer #425 mid-build for this. Let the near-term substance fixes (hands input, real Inbox wiring) land first in the existing fork layer — that also doubles as the proof that the Inbox API actually works end-to-end before committing to a bigger move. Treat repo extraction as the next phase, which is exactly what `garden-vr-testing-strategy.md`'s own "Migration checklist (HAPI POC → own repo)" already planned for, just currently dormant. One hygiene note worth the peer keeping in mind now, cheaply: keep Garden's hub-API calls behind a thin, isolated data layer rather than reaching into shared web app internals directly — makes extraction later a lift-and-shift instead of a rewrite.

## Kill criteria

- **Inbox adoption**: if the Inbox turns out not to carry enough for an orb-side glance (e.g. it needs session identity/project context the event payload doesn't denormalize), extend the shared `InboxStore`/event payload — don't fork a fourth private copy of attention logic inside Garden. A fourth copy is exactly the problem being fixed here.
- **Three-system duplication**: if the hub/web team is already mid-unification of Blocked and Inbox when this gets built, wire Garden to whichever one wins rather than building against both and re-duplicating the work a second time.
- **Near-term fix**: don't start on embodiment work until the voice-auto-start gate is fixed and dogfooded — a cuter avatar with the same bug is a worse version of the same problem, not progress.
- **Attention-gated voice**: if the operator finds they *do* want to voice-check an idle session just by looking (not only ones flagged as needing them), attention-gating alone is wrong and the explicit-second-action layer is required, not optional polish.
- **Far / embodiment**: don't build character staging until the operator has used the gated near-term version for real sessions and still wants more than a ring+chime to get their attention — this is the same "prove the trigger is worth drawing attention to" logic as the fix above, one level up.

## Related

- [XR multi-agent workstation vision](./2026-05-24-xr-multi-agent-workstation-vision.md)
- [Mindmap agent layout idea](./2026-05-25-garden-mindmap-agent-layout-idea.md)
- [Garden VR testing strategy](./garden-vr-testing-strategy.md)
- `~/coding/hapi/driver/web/src/garden/GardenVoiceBridge.tsx`, `components/AgentOrb.tsx`, `hooks/useGardenAttention.ts` — current implementation, driver checkout only
- `web/src/lib/sessionAttention.ts` — the real, shipped, client-side Blocked logic (flat session list)
- `shared/src/overseerInbox.ts`, `hub/src/sync/overseerEventRecorder.ts`, `web/src/routes/overseer/index.tsx` — the real, shipped, server-side Inbox (driver checkout only; not in this worktree)
- [Overseer fleet attention arbitration framing](./2026-06-03-overseer-framing.md) — the conceptual model behind the now-real Inbox
- [Blocked section design response draft](./2026-12-11-blocked-section-design-response-draft.md) — how/why Blocked shipped as an index, not a container
- External: [ai-maestro World view release notes](https://github.com/23blocks-OS/ai-maestro/releases/tag/v0.96.0) — "agents as people" embodiment, same stack
