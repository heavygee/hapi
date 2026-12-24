# Postmortem: Muse.ai flavor restoration (tiann/hapi#2861, #3033)

**Date:** 2026-12-22
**Author:** museai-restore seat (spawned by tooling/meta bot, session `cbd1073e`)
**Scope:** restore/upstream half only. The soup/compose root-cause half ("why it broke, why it broke
four times, why each fix landed in a different place") is written separately by the orchestrator
(`cbd1073e`) at [`docs/tooling/absorb-2026-12-22-postmortem.md`](../../tooling/absorb-2026-12-22-postmortem.md)
and should be read alongside this one.

## What actually happened, in order

1. Operator: "where the hell has our muse.ai agent type gone? ... GIVE ME BACK THIS capability ...
   ensure that it gets an upstream PR."
2. The orchestrator had already found a typecheck error in the composed soup
   (`shared/src/flavors.ts(372,29): TS2345`, museai's `defineFlavor` missing `rewindProtocol` /
   `rewindHistoryRestore` / `rewindStopPreparation`) and framed it as "pre-existing, not newly
   introduced." Measured later, during this task, that framing was wrong: the fields were
   long-standing gaps, but the *error* was new — an upstream refactor made them required, and
   nobody updates a fork-only flavor for a refactor upstream doesn't know it needs.
3. I was hand-assembling a full forward-port of the complete fork feature (`feat/museai-acp-flavor`,
   ferry + peer-tools + side-chat included) onto current fork `main`, on the assumption that the
   flavor needed restoring from scratch there.
4. The orchestrator corrected that: museai is **fork-only AND soup-only** — zero occurrences on
   `upstream/main` and zero on fork `main`. It exists only inside the composed tree, via the active
   `driver/museai-acp-flavor` manifest layer. Directed me to patch that layer branch directly.
5. I checked the layer branch's actual content before acting on that and found it bare — no
   native-id fields at all, let alone the rewind fields. The real source of the fields the
   orchestrator had quoted was a separate mechanism: `scripts/tooling/soup-heals/118-museai-native-id-registry.patch`,
   committed straight to `main` and applied post-merge by `hapi-driver-rebuild.sh`. Reported this
   back instead of pushing to the layer.
6. Built heal `130-museai-rewind-facts.patch` (3 lines: `rewindProtocol: 'native-rpc'`,
   `rewindHistoryRestore: null`, `rewindStopPreparation: null`, with a comment recording *why* —
   zero rewind-related code anywhere under `cli/src/museai`). Verified it in a scratch worktree by
   reconstructing the realistic pre-heal state (current `main`'s `flavors.ts` + the layer's actual
   bare block) and applying heals 118 → 126 → 130 in numeric order before trusting `git apply --check`,
   then running `shared`'s full typecheck against that state. Pushed `7e1267ca2` to `main`
   (`532d14db4..7e1267ca2`).
7. That heal was the single typecheck failure blocking a 95-layer soup promote. The orchestrator
   remat'd; a second, unrelated blocker surfaced (an absorbed upstream test meeting fork-diverged
   code in `hub/src/sync/steerPlacement.test.ts`, their fix `1c56c9450`) and a third
   (`agentDirectories.ts` missing a `museai` row in an exhaustive `Record<AgentFlavor, ...>` table —
   heal 131, which I had *also* independently hit and fixed on my own now-superseded reconstruction
   branch, but which the orchestrator shipped as the real fix). Soup promoted to `3c9d7f734`
   (95 layers), hub restarted patiently onto it, verify green (`web` 6444/6446, `hub` 4122+1013+118/0,
   `cli` 7530/7530).
8. Built the minimal upstream PR branch (`feat/museai-acp-flavor-upstream`, off `upstream/main`),
   explicitly excluding the artifact ferry, the `list_peers`/`inspect_peer`/`ping_peer` side-chat
   peer-tool wiring, and Muse side-chat matching — all real, working, fork-dogfooded features that
   add new MCP tool surface or context/token burn beyond the core flavor. Reviewed the resulting
   diff by hand rather than trusting the drafting agent's summary.
9. That review caught a real bug: `machineScopedNativeId: true` with a "cloud-API flavor like
   gemini" comment — copied verbatim from *my own* earlier reconstruction, which I had never
   corrected after learning the true value. The authoritative source (heal 118, independently
   confirmed by the orchestrator) is `false`: museai-acp session ids are account-global (`sess-…`),
   not per-install. Fixed on the upstream branch (`dd133852a`) before anything was pushed.
10. Proved selectability, two machines, kept separate on purpose:
    - **Prometheus** (logged in): spawned a real `museai` session through the normal hub spawn path
      (`hapi-spawn-peer --agent museai`), sent a scripted prompt, confirmed the literal expected
      reply in the transcript. Archived the session and removed the scratch dir after.
    - **Proxmox** (no account yet): installed the pinned release (`uv tool install
      git+https://github.com/ana52070/museai-acp@v0.2.1`), ran `--selftest` (10 pass / 1 skip, the
      skip being exactly the missing login) — real evidence the binary and ACP plumbing work via the
      offline mock upstream. Attempted to go further and get a hub-tracked mock session the same way
      as prometheus; see mistake below. Reported proxmox as *plumbing-proven, live-session
      inconclusive* rather than rounding up to a pass.
11. Opened `tiann/hapi#3033` off `upstream/main`, closing `#2861`, body stating the exclusions and
    why.

## My mistake, named precisely

Testing proxmox, I ran `ssh proxmox "nohup env HAPI_MUSEAI_ACP_ARGS_JSON='[\"--mock\"]' hapi museai …"`.
A bare `ssh host "command"` runs a non-interactive shell that does not source `.bashrc` — so
`HAPI_API_URL` (exported there, pointing at the real fleet hub) was unset. `hapi museai`'s
`maybeAutoStartServer()` did exactly what it's designed to do when it can't reach a hub: started a
new local one, on proxmox, which is a runner-only host that should never run a hub. Caught it within
about two minutes via `ps aux`, killed both the rogue hub and the `museai` process that spawned it,
and verified zero residue — no stray processes, no leftover systemd drop-in (a parallel attempt to
add one was correctly refused by the production-mutation guard before it ever wrote a file), the real
`hapi-runner.service` undisturbed throughout (confirmed via `systemctl status`, same PID, uninterrupted
uptime).

**Cost: a few minutes, fully self-contained, fully self-caught.** No data lost, no other session
affected, no residue. Reported it unvarnished rather than omit it.

## The pattern underneath all of it

Four instances this task, not one, and three of them aren't mine:

1. The orchestrator's original framing ("pre-existing, not newly introduced") — true of the missing
   fields, false of the error being blocking.
2. The orchestrator's first redirect (fork `main`) — measured, found museai absent there.
3. The orchestrator's second redirect (the layer branch) — measured, found the fields absent there
   too; the real mechanism was a heal.
4. My `ssh host "command"` env assumption — the shell that would have had `HAPI_API_URL` wasn't the
   shell that ran.

Every one is the same shape: **acting on a claim about state — your own prior read, someone else's
report, an implicit assumption about what a non-interactive shell inherits — instead of checking the
actual running state first.** The fix that generalizes is not "be more careful about museai" or "be
more careful about SSH" — it's: before a command changes or depends on shared state, confirm the
state it's reasoning about is the state that's actually there, not the state last reported.

One instance is explicitly *not* mine to claim: the orchestrator's own handoff mentioned a
"too-wide awk window" misread that led them to wrongly doubt a peer's earlier report. That's a
fourth instance of the same family, but it belongs in their half, not mine — noted here only so the
count isn't misattributed.

## Scope discipline as a defect filter, not just tidiness

The orchestrator's instruction to ship *only* the three rewind fields in heal 130 — not also fix
`machineScopedNativeId` in the same pass, even though I'd noticed it — was framed as a process rule
("a semantic flip to identity/dedup behavior doesn't belong in a build-unblock"). It turned out to
also be a correctness rule: the value I would have shipped was wrong. Bundling it into a 3am
build-unblock would have put a real bug into the soup behind a change nobody was reviewing closely.
The discipline didn't just keep the diff reviewable — it kept a wrong value out until it had an
actual review pass.

## Current state / what's left

- **Fork side:** serving, via the existing `driver/museai-acp-flavor` manifest layer + heals 118 /
  126 / 130 / 131. No new layer added — `driver/museai-flavor-restore` (my exploratory worktree) is
  local-only, explicitly marked reference-only, not in the manifest, does not compose.
- **Upstream side:** `tiann/hapi#3033`, prepare-only (agents don't merge; this is Lane A / @tiann's
  call besides).
- **Operator-owed, not mine to force:**
  - `museai-acp login` on proxmox (a muse.ai account cookie — their credential, not synthesizable,
    and not safely copyable from prometheus without knowing muse.ai's session semantics).
  - A decision on proxmox's live-session proof: run that login (then it's a real test, identical to
    prometheus), or run a runner restart with the mock env themselves (the production-mutation guard
    correctly refuses that from an agent shell).
- **Structural finding (the orchestrator's half, cited here for continuity):** museai is invisible to
  every CI that doesn't run a full remat, because it is fork-only and soup-only at once. Every
  upstream type tightening will break it silently again until there's a composed-tree check that
  fails loudly, before a promote, when a fork-only flavor is missing a row in some exhaustive table —
  not a "remember museai" rule, a structural gate.

## Promote?

- [x] `tooling issue` — a composed-tree exhaustiveness check (fork-only flavors vs. upstream's
  `satisfies Record<AgentFlavor, ...>` tables), run before promote rather than discovered during one.
  Orchestrator noted filing an adjacent issue (#419) for the duplicate-declaration class; this
  deserves its own, separate ticket in the same family.
