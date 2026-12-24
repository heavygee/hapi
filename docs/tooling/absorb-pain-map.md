# Absorb pain map — the whole problem, so no single workstream loses sight of it

**Owner:** tooling/meta seat (`docs/operator/tooling-meta-role.md`).
**Why this exists:** we are attacking this from two directions at once — an orchestrator
seat shepherding fork divergences *upstream*, and the tooling/meta seat fixing the
*soup machinery*. Each will make local progress and neither can see the whole. This
document is the whole, and every issue in the programme links back here.

**Post-mortem of the 2026-12-22 promote:**
[`absorb-2026-12-22-postmortem.md`](absorb-2026-12-22-postmortem.md) — eleven compose
attempts, each blocked by a *different* merge-introduced defect, **none of which produced a
conflict marker**. Read it for the defect taxonomy (duplication-by-merge, excision,
fork-only-flavor table gaps, upstream-test-meets-fork-divergence) and for the discriminators
that actually find them.

**Baseline measured 2026-12-21** against the completed upstream absorb
(merge `c65f3793b`, 229 conflict hunks across 76 files, 48 upstream commits).
**Every number below is re-measurable — see § Re-measuring. Do not quote these
figures forward without re-running them; they describe one absorb, not a constant.**

---

## 1. The two kinds of pain (this is the load-bearing distinction)

| | **Decision risk** | **Accident risk** |
|---|---|---|
| What happens | I must judge whether upstream **contains**, **wraps**, or **omits** a fork feature. Choosing wrong **deletes a capability** | A merge **silently drops content** with no conflict, no marker, and a clean compile |
| Felt as | hours of careful per-hunk reasoning | nothing at all, until the fleet misbehaves |
| Example | converging `pingPeer.ts` would have deleted peer attribution (zero upstream equivalent) | **#402** — upstream's cross-platform path fix excised and shipped to 3 hosts |
| Fixed by | **upstreaming** the divergence so the choice stops existing | **soup machinery** — guards, gates, artifact verification |
| Owned by | orchestrator seat (`22daa4d8` tooling pain killer) | **tooling/meta seat** |

**Upstreaming reduces the pain we feel. Machinery reduces the pain we ship.**
They are not substitutes, and the second one is the one that reached users.

---

## 2. Conflict surface — what upstreaming actually removes

From merge `c65f3793b`, files both sides changed since the merge-base:

```
conflicted files            172
  #403 MCP registration       9  ┐
  #408 dual implementations   8  ├─ 23 files = 13%   (orchestrator scope)
  #404 peer / spawn           6  ┘
  REMAINS                   149  = 87%
```

**The 149 that remain** are not fork divergence. They are two actively-developed
codebases editing the same files:

```
  39  cli/src/      38  web/src/      36  hub/src/      8  shared/src/
   7  ios/HapiTests/ 5  docs/guide/   2  .github/workflows/   1 each: android, AGENTS.md, bun.lock
```

Seam census (where conflict concentrates):

```
  15  parity corpus          generated goldens encode the tool list; any tool-set divergence rewrites them
   9  hub sync engine        both sides evolve syncEngine constantly; 2 duplicated method pairs found
   9  mobile (ios/android)   not covered by any current check
   8  hub store              where the absorb ACTUALLY broke — a dropped recordUserMessage call
   6  MCP tool registration  the fork adds tools into upstream's own lists
   6  peer messaging / spawn #402 lives here
   6  chat transcript + composer
   6  session list / grouping / lenses
   4  github credential      our own PR, 3 days ahead of our soup
   4  locales
```

> **So: total success by the orchestrator removes ~13% of the conflict surface and
> improves the *character* of what remains far more than the volume.** What is left is
> mechanical rather than architectural.

---

## 3. Excision surface — what upstreaming does *not* touch

Exported symbols and whole files present on `origin/main` but **absent from the soup**:

```
driver/integration    (SERVING 78b87c5e7)   60 symbols / 30 files   + 74 absent files (mostly lag)
absorb-2026-12-21-wip (88d58acee)           13 symbols /  8 files   + 14 absent, 5 PRODUCTION
```

The five production files missing from a **fully absorbed** tip:

```
web/src/lib/chatShortcuts.ts          ┐
web/src/hooks/useChatShortcuts.ts     ├─ an ENTIRE keyboard-shortcuts feature,
web/src/routes/settings/shortcuts.tsx ┘  including its whole settings page
web/src/components/SessionFilesPanel.tsx
web/src/components/ToolCard/codexPatch.ts
```

**Of the 13 residual symbols and 5 missing production files, exactly ONE file
(`spawnPeer.ts`) is in the orchestrator's scope.** The rest is machinery work.

### Known blind spots — things no current check can see

1. **Behaviour excised with no symbol or file delta.** This is **#402's own shape** — a
   `resolve()` moved *before* machine resolution. Had the helpers survived under the
   same names with the call order still wrong, every check we have would pass.
2. **Non-TypeScript trees** — `android/`, `ios/` (Swift/Kotlin), SQL migrations, configs.
   Unmeasured entirely, and 9 mobile files are in the conflict set.
3. **The shipped artifact vs the composed tip.** Checks compare git refs. #402 was only
   proven by reading a **minified binary body**. Live signal that this is real:
   OOS-WIN10 and Teemo share artifact hash `ea241f6b…` while proxmox is `47d4144d…`
   — **same generation tag, two different artifacts.**

---

## 3.5. Layer footprint — "which layer owns this file" is now computable (#405, 2026-12-21)

Diffing a `driver/*` layer branch against `merge-base(branch, origin/main)` answers the
wrong question: that branch was cut FROM a composed soup tip, so its history already
contains every other layer that was in the tip at cut time. The merge-base walks back
past all of that. Measured: `driver/a2a-2251-strict-delta` reported **1800 files** this
way; two dozen other active layers measured 800–1800.

**Fix:** `scripts/tooling/hapi-soup-layer-footprint.sh --layer <branch> [--json]`
recovers the layer's TRUE fork point from `driver/integration`'s own merge history
(each layer-merge during a remat is a real two-parent commit: parent1 = soup state
immediately before, parent2 = that layer's branch tip) instead of guessing from
manifest comments. Exact match only — an ancestor-based fallback meant to tolerate
re-thins was tried and **rejected**: for a fat branch it matches almost every merge on
the chain by inheritance alone (647 false "candidates", 0-file footprint on
`a2a-2251-strict-delta`). When no exact match exists the script reports
`method: degraded` and falls back to the old (overcounting) method — explicitly, never
silently.

Also load-bearing: the diff from the recovered base must be **three-dot**
(`git diff base...tip`), not two-dot. The recovered base is not guaranteed to be an
ancestor of the branch (a layer forked at that point, after which the soup composed
something else before the layer was finally remerged) — two-dot then reports the files
the layer is merely *missing* relative to that sibling drift as if the layer owned them.

**Self-tests twice** (never report a false-narrow number the way the first excision
census reported a false-clean one): a synthetic repo proves the recovered method beats
the naive one, and a second proves three-dot beats two-dot on a stale-sibling fixture.

**First real output — validated against the known #402 culprits:**

```
driver/1922-parent-stamp-delta   base=bd69f6037   31 files, incl. spawnPeer.ts
driver/1931-spawn-machine-delta  base=0cc63ffc5    11 files, incl. spawnPeer.ts
```

Both layers are among 27 (of 88 resolvable; 5 reported `degraded`) whose footprint has
**100% overlap** with files `origin/main` changed since that layer's base — every file
either layer owns also has a newer upstream copy, i.e. zero "safe" content in them.
Full 93-layer run, hit list, and the degraded 5: issue **#406** comment, 2026-12-21.
Cross-check: the files that recur most across all 74 overlapping layers
(`hub/src/sync/syncEngine.ts` 16×, `web/src/lib/locales/en.ts` 10×, `cli/src/runner/run.ts`
9×, `hub/src/startHub.ts` 9×, `hub/src/sync/rpcGateway.ts` 5×, `web/src/components/
SessionList.tsx` 6×) are exactly the hot files `driver-soup.md` § Layer collisions /
SessionList hot-conflict already documents by hand — the primitive reproduces a known
phenomenon rather than inventing noise.

**What this does NOT yet prove:** file-level overlap ("main touched this path too") is
necessary but not sufficient for #406's actual claim ("the composed tip silently
reverted main's fix"). That needs a content check on top of this footprint — the next
step, owned by #406.

**#406 landed on top of #405 (2026-12-21).** `hapi-soup-stale-layer-guard.sh` composes
the footprint with symbol-presence (same approach as `hapi-soup-excision-check.sh`,
exported-only relocation this time — a private non-exported same-named helper in an
unrelated file was misread as "relocated" once, fixed) plus a NEW signature compare
(param count/order, return type) for symbols present on both sides. The signature pass
exists because blob equality was prototyped and rejected: the serving tip's
`spawnPeer.ts` blob matches **neither** parent (a genuinely 3-way-merged file reading as
"fine"), and symbol presence alone missed a second real hazard class entirely —
`resolvePreferredLaunchSettings` and `buildHookSettings` both type-check fine on either
side alone while inserting a new optional param **in the middle** of the list, which
silently rebinds positional args the next time one side's call pattern merges onto the
other's order.

**Full 27-layer sweep (all 100%-footprint-overlap layers), not just the top 5:** 6
layers with confirmed excised symbols (up from the 3 already escalated — 3 new ones
verified to have zero surviving caller anywhere, i.e. "tip lags main's whole feature,"
not the #402 caller-survives shape), 2 layers with the signature-mismatch hazard above,
4 with lower-risk append-only signature diffs, 1 with an arity reduction (tip behind
main's own growth), 2 cosmetic alias losses, 15 clean. Full breakdown with severity
classes: issue #406 comment, 2026-12-21. **Severity is not uniform across these 8 of 27
— report the breakdown, not a single count.**

---

## 4. The programme — who owns what

### Orchestrator seat (`22daa4d8`, tooling pain killer) — upstream, decision risk
| Issue | What | State |
|---|---|---|
| [#404](../../issues/404) | Land `tiann/hapi#2251` peer attribution | Requirement+Approach **Pass** since round 1; Code **Needs changes** (2 Major, 3 Minor) at `e76fd07aa`. Unblocks **#402** |
| [#409](../../issues/409) | Upstream `search_content` | small (116-char description); sibling `search_peers` already landed as `#2739` |
| [#403](../../issues/403) | MCP tool registration — gate, measure, de-MCP skill-shaped tools | **read the context-burn section before acting** |
| [#408](../../issues/408) | Two implementations of one feature (grouping, terminal detection) | currently blocks `--verify` |

### Tooling/meta seat — soup machinery, accident risk
| Issue | What |
|---|---|
| [#405](../../issues/405) | Layers cut from soup tips, not main — **DONE 2026-12-21**: `hapi-soup-layer-footprint.sh` makes per-layer footprint computable (§3.5); gated #406's guard |
| [#406](../../issues/406) | Stale layer + `rerere` = upstream fixes silently reverted forever (**the #402 mechanism**) — file-level hit list produced (§3.5 / issue comment), content-level confirmation still owed |
| [#407](../../issues/407) | Shipped artifact never verified against composed tip |
| [#410](../../issues/410) | The soup lags our own PRs (shipped a 199-line draft; reviewed 506-line version went upstream) |
| [#411](../../issues/411) | Cleanly-merged files arrive with duplicate declarations |
| [#417](../../issues/417) | Remat re-deletes `SessionList.groups.test.tsx` as a modify/delete resolution history cannot see; soup then ships without the grouping grafts that test guards |

**#405 landed:** "which layer owns this file" is now a query
(`hapi-soup-layer-footprint.sh --layer <branch>`), not an investigation — see §3.5.
#406 can now build its content-level guard on top of a real per-layer file list instead
of deriving a hit list from the conflict set by hand.

---

## 5. The standing rules this programme enforces

- **ALWAYS ABSORB THE GROWTH** (`driver-soup.md` § of that name) — *being merely BEHIND
  never conflicts*, so a stale layer merges cleanly every night and nothing complains.
- **A stale layer that owns a file silently reverts upstream fixes to that file, and
  `rerere` makes the reversion permanent and invisible.**
- **Upstream is right about MCP context burn.** A tool is *advertised* (resident every
  turn); a skill is *retrieved* (free until used). Measured: our build advertises **23
  tool names vs upstream's 15**, ~**2.2×** the description payload. The plan to make fork
  tools "additive" optimises our merge pain by making tools *cheaper to add* — which is
  exactly what upstream guards against. **Do not pitch it.**
- **A check that can report false-clean is worse than no check.** The first excision
  census reported *"0 missing across 2400 files"* purely because its regex lacked
  `re.MULTILINE`. `hapi-soup-excision-check` now self-tests and exits 2 if its probe is
  blind. Never remove that.

---

## 6. Re-measuring (do this instead of quoting the numbers above)

```bash
# excision surface — symbols AND whole files, fails closed
./scripts/tooling/hapi-soup-excision-check.sh --tip driver/integration
./scripts/tooling/hapi-soup-excision-check.sh --tip <absorb-tip> --json

# per-layer footprint — which files a layer TRULY owns (not vs origin/main)
./scripts/tooling/hapi-soup-layer-footprint.sh --layer <branch> --json
./scripts/tooling/hapi-soup-layer-footprint.sh --self-test

# conflict surface of a given absorb merge (both sides changed the file)
M=<merge-sha>; read P1 P2 <<<"$(git rev-list --parents -n1 $M | cut -d' ' -f2-3)"
MB=$(git merge-base $P1 $P2)
comm -12 <(git diff --name-only $MB..$P1 | sort) <(git diff --name-only $MB..$P2 | sort) | wc -l

# estate census — which generation each host actually runs
# machines.metadata carries cliArtifactGeneration and happyCliVersion (mode=ro, never immutable=1)

# layer currency — commits a layer has that the serving tip does not
git rev-list --count "$(git rev-parse driver/integration)..origin/<layer>"
```

**Caveat that bit us already:** an ancestry count conflates *composed-then-grew* with
*never-composed-at-all*, and an upstream squash rewrites the commit so ancestry stops
matching once it lands. Separating those needs a **content** test, not an ancestry test.

---

## 7. For a successor picking this up

Read in this order: **#402** (the worked example of what this costs when it reaches the
fleet), then this map, then the issue for whichever half you own. Then **re-measure
§2 and §3 before believing any figure here** — they are one absorb's snapshot, dated
2026-12-21, not constants.

The thing to protect: *while one seat works one aspect, the whole problem stays visible.*
That is what this file is for. If you change the programme, change this file in the same
commit.
