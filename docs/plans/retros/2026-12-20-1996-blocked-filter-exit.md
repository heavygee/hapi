# Exit reflection: 1996-blocked-filter (tiann/hapi#2530)

## Shipped as

- PR: tiann/hapi#2530 — merged (squash `c46de3795`, 2026-12-20T03:34:47Z)
- Absorber: n/a
- Session: eddfb230-ebc4-4196-b2b7-c33a2f5f71f8 (orchestrator c89dc806 also pushed directly to the same worktree during several later rounds — see landmine below)

## Non-code residue

- Stacked on an unmerged flagship (#2520, 17 cold-review rounds) for the entire life of this PR — same recurring HOLD→GO shape as #2002's own retro predicted, just a much longer tail (rebased onto #2520's moving tip ~16 times before it finally merged).
- **Deepest debugging of this PR, worth promoting:** a bot-flagged keyboard-unpin focus bug (member floats into Blocked under a blocked leader) looked like a one-line `revealId` fix, but the row's own focus-chasing `useLayoutEffect` only reacts to its *nearest* CollapsiblePanel ancestor's `open` state via React context — it has zero visibility into an *outer* ancestor panel (e.g. Blocked) opening on a later render pass. Confirmed empirically by instrumenting both effects and counting renders, not by reasoning alone — my first two theories (staleness, mount-identity) were both wrong. Fix: have the top-level effect that already knows the outer panel's state assign focus directly, rather than relying solely on the row's own narrower-scoped effect.
- **Same investigation surfaced a second, harder-to-test gap:** the top-level effect's dependency array tracked the *persistent* collapse state instead of the *effective* (filter-aware) one it actually branches on. Fixed per the bot's exact diagnosis, but I could not construct a test where that specific dependency was the only thing changing — `groups` already changes on every reachable transition in this effect and masks it. Said so explicitly in the PR thread reply instead of claiming a red/green proof I didn't have.
- Hit the exact "own session ID from a handoff, not `$HAPI_SESSION_ID`" footgun (heavygee/hapi#314) on this PR specifically, despite having it in memory from session start — used `fda1dbdf` (the parent's `agentSessionId` line) in every peer ping for hours before Meta caught the mismatched reply target. Memory alone didn't prevent it; only an active check at first use would have.
- Reported two distinct chip-classifier bugs to Meta along the way (a no-tip-matched-body case read as clean, then a tip-matched prose "Needs changes" with no `[Major]` tags also read as clean) — both from refusing to accept a green I had reason to doubt, not from going looking for them.
- Orchestrator session archived mid-PR (operator was memory-triaging), then resumed and pushed two more fix rounds directly into my own worktree while I was mid-poll on the same branch — no collision, because neither of us touched files the other had in flight, but it's a real pattern this estate relies on: concurrent "resident" edits to one worktree are safe only because of git's own conflict detection, not because of any lock.

## Promote?

- [x] `lifecycle / tooling doc` — a short note in `docs/tooling/feature-work-lifecycle.md` or wherever focus-chasing conventions live: a row's own `useLayoutEffect` keyed off `CollapsiblePanelOpenContext` only sees its *nearest* panel ancestor; a destination nested two collapsible-panel levels deep needs the outer-aware effect to assign focus directly, not just reveal the panel and hope the row's own effect catches up.
- [ ] `none`
- [ ] `High-signal index`
- [ ] `tooling issue`

## Open questions / landmines

- Manifest layer 1/3 (`driver/1772-techotaku-base-wip`, #1772) is still present in `config/driver-manifest.yaml` as a provenance-only comment, not an active layer — already handled by an earlier session, nothing owed here.
- **Intentional, not missed:** `refs/heads/driver/1996-consolidate-blocked-filter` and `-wip` are still on origin. Only the PR's own feature branch (`1996-fold-blocked-filter`) was deleted. The retained-branches convention established for the #1772 layer (same manifest file, "BRANCHES RETAINED DELIBERATELY — they cost nothing, deleting them makes the drop note unverifiable") applies identically here — the DROPPED comment names this branch as its own provenance, so it stays.
- The dependency-tracking fix (Finding C above) is correct per the bot's own diagnosis but effectively untested in isolation. If a future round of this same fold/filter/focus machinery regresses silently, that gap is the first place to look.
