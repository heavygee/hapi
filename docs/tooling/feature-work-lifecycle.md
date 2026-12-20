# Feature work lifecycle — single source of truth (heavygee/hapi fork)

**Last updated:** 2026-08-12  
**Audience:** Operator, orchestrators, feature peers — anyone doing local dev on this fork.

## Doc ownership — read this first

**This file is the only place that defines the workflow** (charts, done criteria, agent allow/forbid, soup vs peer stack vs stack swing). Every other doc must **link here** for workflow — not restate it.

| Topic | Sole doc (do not duplicate workflow elsewhere) |
|-------|------------------------------------------------|
| **Workflow** (this file) | Master + soup mermaid, topologies, permissions, ship/done |
| Intake step execution | [`new-feature-intake.md`](./new-feature-intake.md) — §0 handoff + steps 1–8 how-to only |
| Manifest, DB jiu-jitsu, `stack.lock`, atomic swap mechanics | [`driver-soup.md`](./driver-soup.md) (includes oos-linux host matrix) |
| Operator lock install (guards, wrappers, hooks) | [`operator-lock.md`](./operator-lock.md) |
| Move coding subtrees / ACP / hub paths between hosts | [`coding-estate-migration.md`](./coding-estate-migration.md) |
| Git push policy (GitHub-safe vs local-first paths) | [`commit-hooks.md`](./commit-hooks.md) |
| Pre-tidy backup / salvage closure | [`salvage-closure.md`](./salvage-closure.md), [`mirror-main-layout.md`](./mirror-main-layout.md) |
| Peer stack / Playwright evidence | [`peer-stack.md`](./peer-stack.md) |
| Symlink + systemd paths | [`worktree-testing.md`](./worktree-testing.md) |
| `hapi-watch-activate-driver` script | [`watch-activate-driver.md`](./watch-activate-driver.md) |

**Supersedes:** any other doc (including `docs/plans/` briefings) that repeats soup dogfood steps or says `hapi-use-driver` is required when already on `~/coding/hapi/driver`.

---

## Live stack snapshot

**Primary host:** oos-linux guest (`~/coding/hapi` mirror + driver soup). Homelab = tailnet runner only.

| Field | oos-linux (canonical) |
|---|---|
| Dogfood URL | `http://127.0.0.1:3006` (tailnet hostname in hub env — not for upstream issues) |
| `hapi-active` | `~/coding/hapi/driver` → `driver/integration` |
| Hub DB | `/var/lib/hapi/hapi.db` — check `PRAGMA user_version` before stack swings |
| systemd | `hapi-hub-oos.service`, `hapi-runner-oos.service` |
| Manifest | `config/driver-manifest.yaml` on fork `main` (git pull on foundry hosts) |
| Verify | `hapi-verify-web-dist` + `~/.hapi/driver-promotion.json` (typecheck/tests stamp; does not prove dist shipped) |

Refresh this table after major soup promotions. Stale commit hashes belong in git tags / promotion JSON, not here.

**Recent pain (documented):** swap-full host killed vite ~5s into build; recovery = swap reset + full build + verify. See local fork briefing under `docs/plans/` (not pushed to GitHub).

---

## When you say "do the next feature" — master flow

```mermaid
flowchart TD
    OP(["Operator: next feature request"]) --> ORCH["Orchestrator session"]
    ORCH --> S01["Step 1: code search in repo"]
    S01 --> S02["Step 2: upstream search tiann hapi"]
    S02 --> S03["Step 3: playback, operator confirms"]
    S03 --> S04["Step 4: tracking issue REQUIRED<br/>tiann/hapi or heavygee/hapi"]
    S04 --> WT["Step 5: hapi-worktree-create"]
    WT --> TOPO{"Step 5: proof + dogfood path"}
    TOPO -->|always| PEER["Peer stack ports 3100-3199<br/>isolated Playwright / PNG-MP4"]
    TOPO -->|always| SOUP["Soup layer on port 3006<br/>DEFAULT dogfood — promote always"]
    TOPO -->|rare| CLEAN["Clean hub upstream main only<br/>parity review only"]
    PEER --> IMPL["Feature peer in worktree<br/>commits on feature branch"]
    SOUP --> IMPL
    CLEAN --> IMPL
    IMPL --> GATES["Step 6: typecheck, test, cold review, Playwright"]
    GATES -->|fail| IMPL
    GATES -->|pass| INLINE["Step 6.4: inline proof in HAPI chat<br/>display_image or display_video"]
    INLINE --> PROMOTE["Peer promotes soup layer<br/>manifest + Meta compose"]
    PROMOTE --> DOG["Step 7: operator dogfood on :3006"]
    DOG -->|no| IMPL
    DOG -->|yes| PR["Step 8: gh pr create vs upstream main"]
    PR --> DROP["After upstream merge: peer drops layer + cleans wt/branch<br/>meta rematerializes once wave done"]
```

**Issue-first (2026-10-14):** Step 4 is mandatory before product commits / soup tip-forward. Throwaway spikes without an issue must not commit product code or enter the manifest. Operator mic / voice does not waive this. Hardening: `.cursor/rules/hapi-product-code-guard.mdc`, intake §4.

**Mock letter ≠ layout sentence (2026-10-15 / #2019 exit):** when the operator picks among lettered layout mocks (A–D…), confirm the letter against a one-line layout sentence before implementing — see [intake §4](./new-feature-intake.md#4--issue-first-then-worktree).

**Policy (2026-07-30):** Soup is where we dogfood. **Never** skip soup promotion because "peer stack was enough" or "upstream tip does not need soup." Peer stack proves isolated UI without yanking `:3006`; soup gets the same tip (heal/union if merge conflicts) so `:3006` stays the tastiest stack. Operator approval is for **click-testing / PR**, not for whether to add the layer.

Intake step numbers (handoff template, playback, gates): [`new-feature-intake.md`](./new-feature-intake.md) — **workflow lives here only**.

### Bare-spawn backstop (transport-only peers)

Spawn-per-send, bare machine spawn, and other transports that deliver a remit **without** a filled §0 handoff do **not** get a separate workflow. The arriving peer runs the same intake bar: [**self-name** + **GitHub precedents**](./new-feature-intake.md#0-backstop--unnamed--bare-spawn-peers-fail-closed) before code. Orchestrator handoffs with steps marked **DONE** skip redundant work. Dedicated discovery stays with **[upstream issue/pr discovery](/sessions/04c8e16c-4cf3-40f2-a76b-944bfc7e7da8)**; this rule is the fail-closed backstop for peers that arrive without that parent.

---

## Soup dogfood decision tree (production `:3006`)

Follow end-to-end. **Do not declare done at an intermediate box.**

```mermaid
flowchart TD
    START(["Feature ready in worktree"]) --> MANIFEST{"In driver-manifest.yaml?"}
    MANIFEST -->|no| ADD["Add layer plus operator note"]
    ADD --> COLLIDE
    MANIFEST -->|yes| COLLIDE{"SCHEMA bump collides with lower layer?"}
    COLLIDE -->|yes| RENUMBER["Cut soup-only renumber branch<br/>push to origin"]
    COLLIDE -->|no| PRECHECK
    RENUMBER --> PRECHECK["hapi-driver-status --quiet"]
    PRECHECK -->|exit 75| WAIT["Stop: stack busy"]
    PRECHECK -->|exit 76| HOLD["Stop: remat hold — ping Meta"]
    PRECHECK -->|exit 0| MEM{"build_web_preflight OK?<br/>MemAvailable + swap pressure"}
    MEM -->|no| MEMFIX["Drain agents or swapoff-swapon<br/>see recovery briefing"]
    MEMFIX --> PRECHECK
    MEM -->|yes| REBUILD["Meta tooling: hapi-driver-rebuild build-web verify<br/>from coding hapi mirror"]
    REBUILD -->|fail| FIX["Fix on soup branches<br/>never hand-edit driver tree"]
    FIX --> REBUILD
    REBUILD -->|pass| VITE["Atomic vite swap to web dist"]
    VITE --> VERIFY["hapi-verify-web-dist<br/>563 locale keys in bundle"]
    VERIFY -->|fail| ROLLBACK["Auto rollback dist.prev"]
    ROLLBACK --> FIX
    VERIFY -->|pass| WHAT{"What changed?"}
    WHAT -->|web only| WEBDONE["Hard-reload port 3006"]
    WHAT -->|hub cli shared| RESTART["hapi-restart-hub"]
    RESTART --> DB{"user_version matches SCHEMA?"}
    DB -->|no| DEBUG["Hub journal and store ladder"]
    DB -->|yes| PROOF{"Operator exercises feature on 3006?"}
    WEBDONE --> PROOF
    PROOF -->|no| IMPL2["Finish UX in worktree, rebuild"]
    IMPL2 --> PRECHECK
    PROOF -->|yes| DONE(["Done on soup"])
```

**Dogfood close (feature peer):** `hapi-driver-status` HEAD must match the thin-tip SHA in your manifest comment. A remat that **SKIP**s your fat `driver/<feature>` layer is not dogfood of that layer — re-thin onto the live tip (see [`driver-soup.md`](./driver-soup.md) § Fat SKIP). After hub restart, Cursor MCP may need **session resume** before new tools exist in the subprocess.

---

## Stack path swing vs in-place restart

HAPI is **one monorepo** (`hub/`, `cli/`, `web/`, `shared/`). Hub and runner must stay on the **same tree**.

| Action | Moves `hapi-active`? | Restarts hub+runner? | Who |
|--------|----------------------|----------------------|-----|
| **`hapi-restart-hub`** | No | Yes (patient) | **Meta tooling** (after compose) — hub/cli/shared changed, already on driver soup |
| **`hapi-driver-rebuild --build-web`** | No | No | **Meta tooling / operator** — compose only (not feature peers) |
| **`hapi-use-driver`** | Yes → driver | Yes (prompt) | **Operator** — stack path swing only |
| **`hapi-use-worktree`** | Yes → target | Yes (prompt) | **Operator** — PR worktree on `:3006`, etc. |

Stack switches **always prompt** (kill remote agent sessions). Non-interactive: `HAPI_STACK_SWITCH_YES=1` + operator TTY. **`hapi-use-driver` is not a substitute for `hapi-restart-hub`** when `readlink -f ~/coding/hapi-active` is already `~/coding/hapi/driver`.

Watch-activate: operator external shell only — [`watch-activate-driver.md`](./watch-activate-driver.md).

---

## Soup dogfood gates (promotion contract)

| Gate | When | Proves |
|------|------|--------|
| Compile pre-flight | rebuild, restart, stack switch | Tree parses; hub store loads |
| Verify stamp | optional `~/.hapi/driver-promotion.json` | typecheck + tests on driver HEAD — **not** that `web/dist` shipped |
| **`hapi-verify-web-dist`** | after every `--build-web` | Merged `web/src` strings in live `web/dist` |
| **`hapi-restart-hub`** | after hub/cli/shared rebuild | Live processes loaded new code |
| Operator proof | feature-specific | Works on `:3006` |
| **Merged-tree verify** | PR tip far behind its base, before dogfood / self-merge | The **landable artefact** builds — a clean trial merge proves no *textual* conflict, never that the result compiles |

**Merged-tree verify (promoted 2026-12-17 from [#2735 exit reflection](../plans/retros/2026-12-17-open-loops-detector-2735-exit.md)):** when a PR tip is well behind its base, the dogfood evidence and CI were earned against a tree that is **not** the one the merge creates. `git merge-tree --write-tree` exiting 0 means no conflict markers; it says nothing about whether the merged result typechecks or passes. So before merging on an elapsed `dogfooded` grant:

```bash
git merge <base> --no-edit          # in the worktree, absorb the gap locally
bun install && bun run typecheck    # then the suites for the packages the PR touches,
                                    # per-package — the root `bun run test` &&-chains
git reset --hard <pr-tip>           # discard the local absorb; merge the PR tip untouched
```

This keeps the **tip-matched review** intact *and* proves the landable artefact. A non-green merged tree is a finding about **decayed dogfood evidence**, not an obstacle to route around. Precedent: #2735 (121 behind, typecheck + 35 tests green) and #2741 (35 behind, typecheck + 319 tests green, hub suite skipped on the stated and verified basis that the diff touches zero `hub/src` files).

**Split ownership (operator 2026-10-13):** feature peer owns the **layer tip + manifest edit**; **Meta tooling** owns **compose** (`hapi-driver-rebuild`). Peers do not self-serve remat — they ping Meta (see § Soup promotion).

**Meta tooling compose sequence (already on driver soup):**

```bash
hapi-driver-status --quiet
hapi-driver-rebuild --build-web --verify
hapi-verify-web-dist
hapi-restart-hub                    # hub/cli/shared only
sqlite3 "$(hapi_systemd_hub_db_path 2>/dev/null || echo ~/.hapi/hapi.db)" 'PRAGMA user_version;'   # if schema bumped
# hard-reload browser
```

**Web-only:** Meta remat `--build-web` + verify-web-dist + hard-reload — no hub restart.

Manifest format, atomic swap mechanics, DB jiu-jitsu: [`driver-soup.md`](./driver-soup.md) only.

---

## Ship / done semantics

| Stage | Meaning |
|-------|---------|
| **Ready for operator** | Peer gates passed; links + inline proof delivered |
| **Operator dogfood OK / fleet seal** | **Operator-spoken only** (not agent-proposed). Phrases: `fleet seal`, `good enough for fleet`, `seal tip <soupTag>`. Means: retarget sealed `fleet-latest` / GH `hapi-fleet`, then **forceAlert push** on that hub (#258 / `hapi-fleet-push-at-safe-idle`); Layer A subscribers materialize then push **their** runners (#383). Soft keepalive = reconnect backup. **And** open the upstream PR if destined upstream. Dogfood remat / tip thrash ≠ seal (kitchen tip lane is automatic remat tooling - see [`fleet-upgrade-lanes.md`](./fleet-upgrade-lanes.md)). Agents must ask if unclear; never invent seal. |
| **Operator approved** | Legacy alias for the upstream-PR half of fleet seal (explicit OK to open upstream PR). Prefer the fleet-seal phrases above when both apply. |
| **Shipped upstream** | PR merged on `tiann/hapi` — **not** the fleet gate (upstream is slow; do not wait on merge to push fleet) |
| **Post-merge cleanup done** | Session notified; peer dropped soup layer(s); worktree + branch gone (or audit-clean) |
| **Soup rematerialized** | After **all** merged peers in the wave finished cleanup — one `hapi-sync-fork-main` + one `hapi-driver-rebuild --build-web --verify` |
| **Done on soup (web-only)** | Manifest layer + rebuild/build-web + **`hapi-verify-web-dist` OK** + operator hard-reload |
| **Done on soup (hub/cli)** | Rebuild `--verify` + verify-web-dist (if web touched) + **`hapi-restart-hub`** + operator proof on `:3006` |

**Fleet upgrade rule:** living canon is [`fleet-upgrade-lanes.md`](./fleet-upgrade-lanes.md) (#247 / #251 / #270 / fork #382 / #383). Short form: discovery may be pull; **apply at tip remat or seal adoption is deliberate `push-upgrade` + `forceAlert` on that hub**. Soft A6.5 / keepalive = reconnect backup. Bare hub restart does not fan out. Remat ≠ seal. Idle-gate: `thinking` defers. Do not gate fleet on upstream merge.

**Fleet seal contract:** [`2026-10-13-fleet-seal-contract.md`](../plans/2026-10-13-fleet-seal-contract.md) — retarget `fleet-latest` / GH `hapi-fleet` (not dogfood `latest`); newness = platform sha256 ≠ on-disk.

**Ship After Fix (fork):** when your branch is already in the manifest and you pushed **`web/` only**, retip the layer + ping **Meta tooling** to `hapi-driver-rebuild --build-web` — not "wait for the human operator," and not a peer self-serve remat.

**Not done (common agent lies):**

- `hapi-driver-status` / rebuild exit 0 / verify stamp alone — without **`hapi-verify-web-dist` OK** and **`driverHead` in `web/dist/.hapi-build-meta.json` == `git -C driver rev-parse HEAD`**
- `HAPI_BUILD_MAX_SWAP_USED_PCT=100` (or similar) to force vite under swap thrash — report **blocked**; operator runs swap recovery

---

## Session titles and PR chips

**PR identity + health live on the session chip** (`metadata.externalRefs`), not in the title. ADR D8+ / tiann/hapi#1163.

| Do | Don't |
|----|-------|
| Title = workstream only once chipped: `opt-in awareness` | `PR #1163: opt-in awareness` (redundant with chip) |
| Pre-PR incubating: `Peer #1085: worktree hang` until a PR exists to attach | Prefix titles with `✅` `🔁` `⚠️` `📝` `🔧` `🛑` (or `?`) for CI/health |
| Attach with `hapi link-pr <url\|owner/repo#N>`, MCP `link_pr`, or the session **Link PR** dialog (requires Settings → GitHub PR awareness) | Rely on title scraping as the durable bind |
| Read status from the chip / Meta action queue / `hapi-pr-status <N>` | Re-encode green/red into the title with `change_title` **or** `PATCH /sessions/:id` `{name}` |
| Let Meta strip leftover leading status emoji **and** `PR #N:` from chipped titles | Run removed stub `hapi-pr-session-emoji.sh` then stop — it exits 2 and prints `hapi-meta-daily.sh [--pr N]`; run that; do **not** hand-roll title emoji |

Daily classify + chip cache + pings: `./scripts/tooling/hapi-meta-daily.sh` (see [`docs/operator/AGENTS.md`](../operator/AGENTS.md) § Meta PR watcher). After rebase/CI flips on a babysat PR: `./scripts/tooling/hapi-meta-daily.sh --pr <N>`. On this estate, systemd runs full Meta **hourly at :00 Europe/London** (chips + policy pings + wave unlock; BST/GMT). Sticky 🔧 still hourly; sticky ⚠️ same-fp uses exponential backoff (2h/4h/8h… cap 7d). Chip UI mutes to `?` when `statusCheckedAt` is older than **3h**. Quiet 45m refresh retired. Session-list **filters** by chip / attention state are fork follow-ups (not title search). Chip **🛑** (`needs_operator`) is operator-hold: never put it in the title; ack with `hapi-hold-ack` / `hapi hold-ack`.

**Mid-hour stale ⚠️:** `externalRefs` can stay ⚠️ until the next :00 `hapi-meta-daily` even after the tip is three-dim clean (CI + threads + bot). Live truth is `hapi-pr-status <N>` / `hapi-pr-emoji-batch`; do not treat a stale um as unfinished PR work (#1108 exit, 2026-08-11).

**No chip = no Meta cleanup loop:** Meta discovers babysit sessions only via linked `github_pr` chips. Same-turn `hapi link-pr` after `gh pr create` (and retarget on absorber merge) is what enables hourly 🔧 Gate A / Gate A' nags. Title text alone stays invisible - merge can land and this session will never get the "clean your shit + exit reflection" rouse until someone links late.

---

## Absorbed / empty-vs-main (superseded close — first-class babysit exit)

When a long-lived fork PR is **merge-dirty** against `upstream/main` because another upstream PR already shipped a **superset** of the same work:

1. Merge `upstream/main` into the PR branch (or rebase once) and **diff the result tree against `upstream/main`**.
2. If the tree is empty / identical → **close as superseded**. Do **not** keep resolving conflicts forever.
3. **Retarget the session chip** (`hapi link-pr` / MCP `link_pr`) to the **absorbing merged PR** (e.g. `#958` → `#1405`). Leaving the closed PR as the chip sticky-pings ⚠️ "closed WITHOUT merge."
4. Drop soup layer + clean worktree/branch against the **absorber** cleanup path (🔧 → Gate A → exit reflection → Meta archive → 🧹).

Classifier hint: closed + compare `main...pull/N/head` with `ahead_by == 0` → superseded action text (see `pec_decide_emoji` / `hapi-pr-emoji-batch.sh`). Retro: [`docs/plans/2026-08-08-cross-flavor-inline-images-babysit-retro.md`](../plans/2026-08-08-cross-flavor-inline-images-babysit-retro.md).

## After upstream merge (fleet cleanup — meta sweep MUST advise this)

When a PR merges on `tiann/hapi`, do **not** stop at "congrats, archive yourself." The estate still carries a soup layer and a worktree until someone removes them — and self-archive mid-turn leaves untidy tool UI.

**🔧 after Gate A is already clean** (layer DROPPED + worktree gone): chip `statusAction` softens to **ack + idle; archive pending** — peers must not rematerialize or self-archive mid-turn. Meta archives from outside when `thinking=false`, then the chip can go 🧹.

**Gate A worktree sensor** (`scripts/tooling/lib/meta-wave.sh`): after the layer is DROPPED, only worktrees *attributable to that PR* count (manifest `Worktree:` / branch tokens, or a session path whose basename matches). A stale `metadata.path` pointing at someone else's live checkout must not keep hourly 🔧 nags alive (2026-08-11 #1413). While the layer is still active, any live session worktree still dirties (fail-closed).

### Sequence (accurate)

```text
1. Meta daily notifies the responsible HAPI session (chip status → merged; ping)
2. That peer drops their layer(s) from **repo** `config/driver-manifest.yaml` (mirror to ~/.config via `hapi-manifest-mirror-to-config.sh` if needed)
3. That peer cleans worktree + local/remote branch
4. When ALL merged peers in the wave report cleanup done → ONE rematerialize
```

| Step | Who | What |
|------|-----|------|
| **1. Notify** | Meta / orchestrator on sweep | Reopen named PR session if archived; post MERGED brief (chip already shows `merged` / 🔧). Keep workstream title — **do not** rename to `🔧PR #N MERGED: …`. Classifier action string encodes the cleanup checklist. |
| **2. Drop soup layer(s)** | **Feature peer** (owner of the layer) | Edit **repo** `config/driver-manifest.yaml`: remove the `- branch:` entry (leave a `# DROPPED YYYY-MM-DD: … MERGED as #N` comment). Mirror to ~/.config with `scripts/tooling/hapi-manifest-mirror-to-config.sh` if your workflow reads ~/.config. Pre-commit runs `hapi-manifest-drop-gate.sh` — refuses dropping layers whose `heavygee/hapi` PR is still OPEN unless operator names the branch (`HAPI_MANIFEST_DROP_OPEN_PR=1` + TTY). If remat SKIP forced a **rescue thin** layer (`driver/<feature>-delta` beside fat `driver/<feature>`), drop **both** when the upstream PR merges. Do **not** hand-edit `~/coding/hapi/driver`. Do **not** each fire a full rebuild during a multi-PR merge wave. |
| **3. Exit reflection** | **Feature peer** (while cwd still alive) | See **§ Exit reflection** below — write retro (or honest `skip:`) **before** removing the worktree. Same turn as the rest of cleanup when possible. |
| **4. Clean worktree + branch** | **Feature peer** | **BEFORE deleting any branch, check for an open PR on it: `gh pr list --repo heavygee/hapi --head <branch>`.** GitHub **auto-closes** a PR when its head ref is deleted — silently, with no closing comment and nobody notified. A PR closed that way reads later as *abandoned* rather than *superseded*, and any dogfood proof it carried becomes unattributable. If one is open, close it deliberately with a reason first. (Near-miss 2026-12-20: the `#2973` cleanup was one command from deleting a branch carrying open fork PR `heavygee/hapi#392`; the seat caught it and closed `#392` as superseded at 05:21:42Z.) Then, from mirror: `git worktree remove ~/coding/hapi/worktrees/<name>` (or `--force` if dirty junk only); delete local branch; `git push origin --delete <branch>` when the remote tip is fully in `upstream/main`. Confirm with `hapi-branch-audit --quiet` (expect no `MERGED` row for that branch). **"Is this branch gone" must be scoped to origin + local** — `git ls-remote --heads origin <branch>` plus `git branch --list <branch>`, **not** `git branch -a \| grep`, which counts tracking refs from *every* configured remote (this estate has several; a stale `remotes/driver-soup/<branch>` makes a finished cleanup look unfinished). **Whether the branch may be deleted at all depends on what your drop note cites:** if the note cites a SHA, check `git for-each-ref --contains <sha>` first — a thin that composed stays reachable from hundreds of refs and is safe to delete, but an *empty* thin that contributed nothing is reachable from **0** refs, so deleting the branch orphans the citation and the SHA is gc-able. Prefer re-citing such a commit **by content** (e.g. "0 files vs parent") rather than keeping a ref alive to anchor it — a content description cannot be garbage-collected. **Leave an empty cwd husk** (directory, no `.git`) at the old session path until Meta archives — a missing cwd makes the next Claude spawn fail with a misleading `posix_spawn '…/claude' ENOENT`. Gate A (`mw_worktree_present`) requires `.git`, so husks stay clean. **"Until Meta archives" is the whole contract, and step 6 is the only thing enforcing it** — see the note below. |
| **5. Rematerialize soup** | Meta tooling bot (unlocked by Meta daily) **or** operator — **once per wave** | Gate A: owned peers only (layer gone + worktree gone). Orphans never block. Meta daily collects ~30m then unlock-pings Meta tooling on the hourly Europe/London ping windows. Manual mid-window rebuilds are fine — unlock defers while `hapi-driver-status --quiet` is busy (75). Then: `hapi-sync-fork-main` + `git push origin main` → `hapi-driver-status --quiet` → `hapi-driver-rebuild --build-web --verify` → `hapi-verify-web-dist` → `hapi-restart-hub` if hub/cli changed. Meta CLI never rebuilds itself. |
| **6. Archive / idle the peer session** | Prefer **meta** after peer acks idle; peer only if turn is already done | See **Stand down without self-immolation** below. **Audit gate:** `hapi-session-cwd-audit.sh` — a session left non-archived on a removed worktree is the defect this step exists to prevent. |

#### Removing a worktree is a session migration (2026-12-15)

`git worktree remove` orphans **every** session whose `metadata.path` is under it. Step 4's "leave a husk until Meta archives" had no gate behind it, and on 2026-12-15 an audit found **335 sessions** across two hosts sitting on removed worktrees — 299 gone outright, 36 husks. 334 were repaired by re-pointing to a live repo root.

Two things make this worse than it sounds, both verified by reproduction rather than reading:

- **Resume does not fail.** The runner defaults `approvedNewDirectoryCreation` to `true` and the hub never sends the field, so a missing cwd is **created**, not refused: the agent launches in an empty non-git directory with no repo, branch or history, and the only message says *"The path … did not exist. We created a new folder and spawned a new session there"* — written for a new spawn, actively wrong on a resume. The session looks like it works and is inert.
- **HAPI builds the husk, not the IDE.** The Cursor MCP + notify-rule overlays `mkdir -p` the dead path and write `.cursor/` into it. `meta-wave.sh` blamed "Cursor/IDE" from August until this was traced, which is why the producer was never fixed.

So, in the same cleanup turn as step 4:

```bash
scripts/tooling/hapi-session-cwd-audit.sh                      # this host
scripts/tooling/hapi-session-cwd-audit.sh --host <other> --stat-via <ssh>
scripts/tooling/hapi-session-cwd-repair.mjs --from-audit <json> [--apply]
```

Repair is path-only and writes through the hub's `/cli` `update-metadata`, never the DB directly — **a direct `UPDATE sessions` is invisible to the running hub and can be overwritten by its cached copy.** Same rule family as [ADR-003](../adr/0003-session-metadata-schema-changes-are-migrations.md): a change to what a session *points at* is a data migration, with the same silent, unbounded discovery delay ending at the operator clicking a dead session.

### Exit reflection (Gate A' — knowledge cleanup)

Code estate cleanup (soup layer, worktree, branch) is not enough. Session judgment dies on archive unless you extract it. Same discipline as soup: **extract, then delete** — and extract **before** you delete the session's cwd, or the next spawn dies with a fake `claude` ENOENT.

Preferred peer order (**one cleanup turn** when possible):

```text
1. Notify 🔧
2. Drop soup layer(s)              ← code estate (manifest)
3. EXIT REFLECTION                 ← knowledge estate (cwd still alive)
4. Clean wt/branch + leave cwd husk ← code estate (floor last)
5. Ack Meta: Gate A clean + reflection (+ path or skip:)
6. Idle → Meta archives → 🧹
```

Never end a turn after `worktree remove` if reflection or the Gate A ack is still owed. Stray Continues after a bare remove also need the husk (step 4).

**Peer writes** (one turn, bullets only):

```bash
# Copy template → dated file on fork mirror (not in upstream PR diff)
cp docs/plans/retros/TEMPLATE-exit-reflection.md \
   docs/plans/retros/YYYY-MM-DD-<slug>-exit.md
# Fill sections; commit on fork main when promoting docs
```

Template: [`docs/plans/retros/TEMPLATE-exit-reflection.md`](../plans/retros/TEMPLATE-exit-reflection.md).

| Section | Purpose |
|---------|---------|
| **Shipped as** | PR #(s), absorber if superseded |
| **Non-code residue** | Ops / Meta / review / dogfood lessons (max ~8 bullets) |
| **Promote?** | `none` \| High-signal index row \| lifecycle/tooling doc patch \| tooling issue |
| **Open questions / landmines** | For the next agent in this area |
| **Skip** | Honest `skip: <reason>` for trivial PRs — still ack |

**Ack shape** (to Meta / orchestrator):

> Gate A clean + exit reflection: `docs/plans/retros/YYYY-MM-DD-<slug>-exit.md` (promote: …) — idle for archive.

Or: `Gate A clean + exit reflection: skip: typo-only — idle for archive.`

**Meta wave job:** skim the wave's retros; apply only explicit **Promote?** rows (index line, tiny doc patch, or file issue). Do not auto-merge essays into `AGENTS.md`.

**Timebox:** best-effort ≤1 turn. If stuck → `skip: timebox` + archive anyway (do not block 🧹 forever).

**Overseer (fork soup, not upstream):** exit reflections are a first-class improvement signal — see [`2026-08-08-peer-exit-reflection-events.md`](../plans/2026-08-08-peer-exit-reflection-events.md). Meta **emits** on Gate A' close:

```bash
hapi-emit-exit-reflection --session <peerId> --retro docs/plans/retros/… \
  --pr <N> --judgment applied|none|pending --promote tooling-doc|high-signal|issue|none
# or: hapi-emit-exit-reflection --session <peerId> --skip 'timebox|typo-only|…'
```

Markdown + ack without the channel event is **incomplete** for Overseer prep. Query: `GET /api/system-events?sourceKind=channel` filter `sourceRef^=peer-exit-reflection`.

Example that earned the ritual: [`2026-08-08-cross-flavor-inline-images-babysit-retro.md`](../plans/2026-08-08-cross-flavor-inline-images-babysit-retro.md) (#958 → #1405).

### Stand down without self-immolation

**Do not `POST /api/sessions/<your-own-id>/archive` (or equivalent) from inside your own active turn.**

Self-archive mid-turn yanks the runner while a tool call is still on the chat surface. The UI often leaves that block with a running duration spinner (e.g. `47.9s`) even after the curl returned — same class of failure as restarting the hub under live agents.

Correct stand-down:

1. Drop soup layer(s) (manifest).
2. Write **exit reflection** (or honest `skip:`) — § Exit reflection above — **while cwd still exists**.
3. Remove worktree/branch; leave an empty cwd husk (no `.git`) at the old path.
4. Reply to meta that Gate A + reflection are done (path or skip line) — same turn as step 3 when possible.
5. **End the turn cleanly** — no further tool calls that mutate this session's lifecycle.
6. Let the session go idle / inactive naturally (`thinking` / WORKING clear).
7. **Meta** (or the operator) archives from **outside** when the session is idle. Peer may archive themselves only in a follow-up turn that does **nothing else** — no Shell/tool chrome after the archive call.

Hard rule for meta briefs: say **"ack cleanup + exit reflection, then idle — do not self-archive mid-turn; meta will archive when idle"** — not bare "stand down / archive this session."

### Why not "each peer rebuilds after drop"?

Manifest edits during a merge wave must settle first. Parallel peer rebuilds thrash the flock, race mid-edit manifests, and rebuild N times for one tip. **Peers clean; one agent rematerializes.** Solo merge (one PR): same agent may do drop + rematerialize in one turn — "all" is trivially one.

### Meta sweep checklist (when YOU see chip `merged` / 🔧 / `merged: true`)

Advise the peer session with all six beats — not just "stand down". Prefer the pasteable **MERGED cleanup brief** in [`docs/operator/AGENTS.md` § Meta PR watcher](../operator/AGENTS.md) (keep in sync with this list):

1. Congrats + link to merged PR / tip SHA if known (chip already carries merged status — leave the title alone)
2. **Drop your soup layer(s)** now (paths/branch names if known from manifest)
3. **Exit reflection (Gate A') first** — `docs/plans/retros/TEMPLATE-exit-reflection.md` → dated file (or honest `skip:` / `skip: timebox`) — cwd still alive
4. **Then remove worktree + delete branch** (`hapi-branch-audit` until clean); leave empty cwd husk (no `.git`) until archive
5. Reply here when Gate A + reflection done — **do not** rematerialize yourself if other merges in this wave are still cleaning; meta will rebuild once the wave is clear
6. **Idle cleanly** — do **not** self-archive mid-turn (orphans tool-call UI). Meta archives after ack when the session is idle.

If the peer has **no** soup layer (never promoted): skip step 2; still do exit reflection → worktree/branch cleanup (+ husk) → idle rule. Prefer one cleanup turn; never rmtree before reflection/ack are finished.

After the wave acks: **Meta wave job** — skim retros; apply only explicit **Promote?** rows (§ Exit reflection above).

Hard rules unchanged: never merge on `tiann/hapi`; never `cp`/`rsync` into `driver/web/dist`; never stack-switch from agent shell; never self-archive mid-turn.

Manifest / rebuild mechanics: [`driver-soup.md`](./driver-soup.md) § When upstream moves.

---

## Worktrees, branches, commits — who touches what

| Artifact | Where | Branch base | Commits go to | Never |
|----------|-------|-------------|---------------|-------|
| **Upstream PR work** | `~/coding/hapi/worktrees/<name>/` | `upstream/main` (+ optional `--after` merge train) | `feat/…` / `fix/…` on origin | PR from `driver/integration` |
| **Fork docs / tooling** | `~/coding/hapi/` mirror | `main` (fork) | `heavygee/hapi` main | In upstream PR diff |
| **Soup integration** | `~/coding/hapi/driver/` | `driver/integration` (rebuilt only) | **No hand commits** — manifest merge only | Agent `git commit` in driver |
| **Manifest** | **Repo** `config/driver-manifest.yaml` (recipe); `~/.config/hapi/driver-manifest.yaml` is generated mirror | n/a | Commit recipe on fork `main` same turn | Copy ~/.config → repo (inverted sync) |

**Create worktree (canonical):**

```bash
hapi-worktree-create my-feature --branch feat/my-feature
# → ~/coding/hapi/worktrees/my-feature
```

**One feature → one worktree → one peer agent.** Handoff block required: [`new-feature-intake.md` §0](../tooling/new-feature-intake.md#0--feature-peer-agent--mandatory-handoff). Deliver with **`hapi-spawn-peer`** (spawn HTTP ≠ handoff; empty shell = failed spawn — [`2026-08-11-spawn-peer-empty-shell-postmortem.md`](../plans/2026-08-11-spawn-peer-empty-shell-postmortem.md)).

---

## Proof path + soup dogfood (not mutually exclusive)

Peer stack and soup are **both** required for normal feature work. They solve different problems.

### 1. Peer stack — isolated Playwright / §6.4 evidence

- **Ports:** hub `3100–3199`, separate `HAPI_HOME` under `~/.hapi-peer/`
- **Safe for agents:** `hapi-peer-stack up|down|status|doctor` — **never** touches systemd or `:3006`
- **Proof:** Playwright on real `/sessions/:id` UI; PNG and/or MP4 under `localdocs/playwright-runs/` (gitignored)
- **Inline in HAPI chat:** `display_image` / `display_video` MCP, or `bun scripts/tooling/hapi-display-image.mjs <session-prefix> <absolute-path> [title]`
- **Always-on (not only dogfood):** any image/video you create or revise for the operator must be shown inline — see [`docs/operator/AGENTS.md`](../operator/AGENTS.md) § Inline media for the operator
- **Not a soup substitute:** peer proof does **not** mean skip manifest promotion
- **Done for peer:** gates pass + inline media in operator-readable session — **not** soup rebuild

### 2. Soup — daily driver on `:3006` (**always promote**)

- **When:** tip is ready for operator dogfood (after or in parallel with peer-stack proof). **Default. Not optional.**
- **Feature peer owns:** thin `driver/<feature>` (or feat) tip pushed to origin; edit **repo** `config/driver-manifest.yaml` (commit + `git push origin main` on mirror same turn; optional `hapi-manifest-mirror-to-config.sh`); ping **Meta tooling** to compose
- **Meta tooling owns:** `hapi-driver-rebuild --build-web [--verify]`, `hapi-verify-web-dist`, **`hapi-restart-hub`** if hub/cli/shared changed (single-writer lease — one kitchen, one cook)
- **Conflicts / remat-hold:** Meta owns escalation; peer re-thins or supplies union tip when Meta asks — **do not** leave the feature out of soup
- **Feature-peer-forbidden:** `hapi-driver-rebuild`, `hapi-driver-build-web`, `hapi-use-driver`, `hapi-use-worktree`, `hapi-driver-rebuild --activate`, raw `sudo systemctl restart hapi-hub`
- **Web-only layer:** Meta atomic `web/dist` swap + hard-reload — no hub restart
- **Hub/cli layer:** Meta remat `--verify` + `hapi-restart-hub` + confirm `user_version`
- **Done on soup:** operator can use feature on `:3006` + verify-web-dist exit 0 — **not** verify stamp alone

### 3. Clean — upstream/main only (rare)

- Separate Proxmox/LAN hub, new port, isolated DB
- For upstream-parity review without fork soup layers — **does not replace** putting the feature in soup for estate dogfood

---

## A test that looks like a guard and isn't

> **Revert the fix and confirm THIS assertion reddens, for the stated reason.**

Three variants of the same failure surfaced in a single day (2026-12-19), all in work by the same seat, and **every one survived because nobody ran the revert arm**. Position is what a reviewer checks; data is what decides.

| # | shape | how it presented |
|---|---|---|
| 1 | **A boundary fixture whose last element is filtered anyway** | `pr-merge-policy.test.sh:44` tested the 10-product-file cap and ended its list with `a.test.ts`. The defect dropped the *last* path — which `pmp_is_test_path` discards regardless. A test aimed exactly at the boundary could not see the bug at the boundary. |
| 2 | **A red/green run against data that cannot trigger the defect** | Comparing an old and new `jq` expression returned `old 0 / new 0`. Both were correct: all 11 affected threads were on page 2 and the probe ran against page 1. `0/0` does not read as *untested* — it reads as *equivalent*, which is the most dangerous shape a green result can take. |
| 3 | **Two assertions where only one discriminates** | The chip fix asserted "the two actions must differ" and "the no-threads one must not read as open work". The first passes even with the fix reverted, because the open-threads branch carries its own extra part. **The pair implies coverage that one of them does not provide** — worse than a single honest assertion. |

### The check that catches all three

Running the suite proves nothing about a *new* assertion. Revert the change, run again, and confirm **that specific assertion** fails **with the message you expect**:

```bash
cp lib/thing.sh /tmp/thing.bak          # never `git stash` — the stack is shared
#   ... revert the one line ...
bash lib/thing.test.sh                  # expect THIS case to fail, and read the text
cp /tmp/thing.bak lib/thing.sh
bash lib/thing.test.sh                  # expect green again
```

On variant 1 that turned 23 passing tests into 27. On variant 3 it showed only one of two new assertions was load-bearing, which then got stated in the commit message rather than left for a reader to assume.

### Related: say which assertions are load-bearing

A count of assertions is not a measure of coverage. When some cases are positive controls or cheap invariants rather than guards, **say so where the next person will read it** — the commit message or the test comment. Otherwise the number itself becomes the false signal.

## Proof tiers (images and video)

**Estate default (all repos on this machine):** 
`~/coding/server-setup/docs/operator-visible-proof.md` — inline into HAPI while developing,
then `pr-attach-proof` at PR time. This section is the HAPI product-workflow
deep dive of the same contract.

**Dark mode:** capture operator-facing PNG and MP4 proof in dark mode. Set
`localStorage` `hapi-appearance` to `dark` before load, and Playwright
`colorScheme: 'dark'`. Headless Chromium defaults to light. Light-mode proof
is a failed snapshot unless the change under review is itself a light-mode
behavior.

**Soup dogfood after web remat:** `hapi-session-open-smoke` (mount) **and**
`hapi-session-send-smoke` (type + Send/Enter; message POSTs aborted). Mount-only
is not enough — 2026-08-08 tip-forward shipped send-dead composer while open-smoke
stayed green. See [`driver-soup.md`](./driver-soup.md) § HappyComposer send-intent.

Peers **must** assess tier before capture ([`peer-stack.md` § Evidence modality](../tooling/peer-stack.md#evidence-modality--agent-decides-png-vs-mp4)).

- **§6.4b PNG** — static existence (label, layout, copy, icon). Always for visible UI change.
- **§6.4c MP4/GIF** — interaction story (toggle, send, drawer, async feedback). **Playwright default:** annotated screencast (`scripts/dev/playwright-annotated-video.mjs` — pointer + click overlay) and `clickForHuman` (wait for the UI result, dwell ~1s, then the next action). Raw `video: 'on'` without `showActions` is a kill-criterion. Length is whatever that pacing needs.
- **§6.4d Inline** — post into **HAPI web session chat** (not Cursor composer paths). Session needs `metadata.hapiMcpUrl` (ACP + MCP bridge, e.g. Cursor #956).
- **§8 PR** — attach the same assets to the GitHub PR **without** committing binaries. Preferred: estate **`pr-attach-proof ./shot.png --pr owner/repo#N`** (or `hapi-dogfood-shot --from … --pr …`). Exact `user-attachments/assets/…` still needs manual PR UI drag-drop (no public API; [cli/cli#13256](https://github.com/cli/cli/issues/13256)). See [`dogfood-shot.md` § PR attach](./dogfood-shot.md#pr-attach-recommended-path) and `github-operations` skill.

**Tool names in HAPI agent sessions**

- **Oneshoot proof helper (preferred for SessionChat / re-displaying e2e PNGs):** `hapi-dogfood-shot` — reliable auth + screenshot *or* `--from existing.png`, then `display_image`, plus `--pr` for GitHub attach (or `--pr-checklist` for manual UI). **Not a test runner.** See [`dogfood-shot.md`](./dogfood-shot.md). Do **not** hand-roll Playwright auth against `:3006` just to get a chat PNG.
- MCP: `display_image`, `display_video` (when bridge present)
- CLI fallback: `hapi-display-image.mjs` (auto-routes video MIME to display_video when available)

**CLI bring-up (agent-agnostic):** on success, `hapi-worktree-create`, `hapi-peer-stack up`, and `hapi-driver-rebuild` print a short §6.4 checklist to stderr (`scripts/tooling/lib/hapi-feature-peer-reminders.sh`). Mute with `HAPI_SKIP_FEATURE_PEER_REMINDERS=1`.

---

## Commits and PRs — order of operations

**Hard rule:** dogfood on soup `:3006` **before** opening an upstream PR. Never `gh pr create` → `tiann/hapi` until the operator has click-tested (or explicitly waived). Draft parking after a premature open is recovery, not the happy path.

1. **Implement** in worktree; conventional commits on feature branch
2. **Push** feature branch to `heavygee/hapi` (or fork remote)
3. **Peer gates** (§6) — peer-stack proof when UI needs isolated Playwright
4. **Soup promotion** — peer retips layer + manifest; Meta runs `hapi-driver-rebuild --build-web [--verify]` so `:3006` carries the tip (**not optional** for estate dogfood; peer stack is not a substitute)
5. **Operator dogfood** (§7) — explicit approval on `:3006`
6. **Upstream PR** (§8) — only after dogfood approval — `hapi-pr-create` → `tiann/hapi` `main`, `Fixes #NNN`, cold review, post-push monitor. Then **attach** to this HAPI session (`hapi link-pr …` / MCP `link_pr` / Link PR dialog). Title = workstream only (no `PR #N:` — chip shows identity + health after Meta classify).

**Fork-only files never in upstream PR:** `docs/operator/`, `docs/plans/`, `CLAUDE.md`, `.cursor/`, operator tooling under `scripts/tooling/` unless upstreamable separately.

---

## Soup build: system vs web

| Layer touched | Rebuild command | Hub restart | Browser |
|---------------|-----------------|-------------|---------|
| `web/` only | `hapi-driver-build-web` or `rebuild --build-web` | No | Hard-reload |
| `hub/`, `cli/`, `shared/` | `hapi-driver-rebuild --build-web --verify` | **`hapi-restart-hub`** | Hard-reload if web also built |
| Manifest order / new layer | `hapi-driver-rebuild --build-web --verify` | If hub/cli changed | Hard-reload |

**Web/dist guarantee (2026-06-22):**

- Atomic swap via `dist.next` → `dist` (live never empty mid-build)
- Post-swap: `verify-soup-web-dist.mjs` — fail rolls back to `dist.prev`
- Audit anytime: `hapi-verify-web-dist`
- Memory preflight (`build_web_preflight.sh`, wired into `build_web_atomic`):
  - **Refuses** when `MemAvailable` < **2 GiB** (`HAPI_BUILD_MIN_AVAIL_MEM_KIB`, default 2097152)
  - **Refuses** when swap > **85%** *and* `MemAvailable` < **4 GiB** — active memory pressure (`HAPI_BUILD_SWAP_PRESSURE_AVAIL_KIB`, default 4194304)
  - **Warns and proceeds** when swap >85% but `MemAvailable` ≥ 4 GiB (sticky swap from an earlier spike; RAM headroom is fine)
  - Agent shells cannot lower thresholds via env overrides — report **blocked**; operator runs recovery
  - Optional: `sync; echo 1 > /proc/sys/vm/drop_caches` before the check (skipped when `HAPI_BUILD_PREFLIGHT_SKIP_DROP_CACHES=1`)

**Do not** run raw `bun run build` in `driver/web/` for production dogfood — bypasses atomic swap and preflight (recovery build 2026-06-22 was emergency only).

---

## Agent permission matrix (short)

**Feature peers — allowed**

- Edit product code in `~/coding/hapi/worktrees/<name>/`
- **Repo** `config/driver-manifest.yaml` — add/update your feature layer when the tip is ready for `:3006` dogfood (commit + push `origin/main` same turn; optional `hapi-manifest-mirror-to-config.sh` for ~/.config)
- `hapi-peer-stack up|down|status|doctor`
- `hapi-driver-status --quiet` (read-only: idle / busy / remat-hold)
- `hapi-verify-web-dist` after Meta compose (direct-verify your tip markers)
- Ping **Meta tooling** to compose (include tip SHA + `--build-web` need)

**Feature peers — forbidden**

- **`hapi-driver-rebuild`** / **`hapi-driver-build-web`** (compose is Meta/operator — operator rule 2026-10-13; docs previously said peer-owned and that was wrong)
- Hand-edit `~/coding/hapi/driver/` (no `git merge` / cherry-pick / commit in driver — manifest + Meta remat only)
- `hapi-use-worktree`, `hapi-use-driver`, `hapi-driver-rebuild --activate`
- Raw `sudo systemctl restart/stop` on hub/runner units
- `nohup bun run src/index.ts` from worktree on `:3006` / shared hub DB
- Declare done at verify stamp without tip-unique markers in live `web/dist` + operator `:3006` proof
- Treat `hapi-driver-status` or manifest push alone as web shipped
- `HAPI_BUILD_MAX_SWAP_USED_PCT` / `HAPI_BUILD_MIN_AVAIL_MEM_KIB` overrides on driver web builds (report blocked)

**Meta tooling — allowed (compose lane)**

- `hapi-driver-status --quiet` → **`hapi-driver-rebuild --build-web [--verify]`**
- `hapi-driver-build-web`, `hapi-verify-web-dist`
- **`hapi-restart-hub`** when hub/cli changed and already on driver soup
- `hapi-driver-rollback-web` (web emergency)
- Remat-hold ownership / clear when escalation is Meta's

---

## What you should expect on the next feature request

1. **Orchestrator** runs search + playback; you confirm scope.
2. **Peer** gets explicit handoff (completed vs owned steps).
3. **Worktree** appears under `~/coding/hapi/worktrees/<name>`.
4. **Default proof** is peer stack — you see PNG/MP4 **inline in HAPI chat** without yanking `:3006`.
5. **Always soup-promote** the same tip: peer retips layer + manifest → pings Meta → Meta `hapi-driver-rebuild --build-web --verify` → verify-web-dist → restart if needed → operator hard-reloads and click-tests on `:3006`.
6. **After operator dogfood approval:** upstream PR; soup layer stays until merged upstream or dropped from manifest.

---

## Soup promotion (peer layer + Meta compose — default, not optional)

**Default destination (operator 2026-10-14):** unless told otherwise, **everything product-shaped goes to soup**. Soup is the daily driver; the only real fork is *how* the tip arrives:

| Default | Path | When |
|---------|------|------|
| **Upstreamable → soup** | Thin tip on `driver/<feature>` / `feat/…` → manifest layer → Meta remat → `:3006`. Open `tiann/hapi` PR after dogfood. | **Almost everything.** Expect upstream as the default shape so the tip is soup-ready without a fork-main merge. |
| **Fork-only tooling → fork merge** | Land on `heavygee/hapi` `main` (docs/operator, scripts/tooling, plans, CLAUDE.md, …) | **Only** stuff that will **not** go upstream. That is the rare path. |

Do **not** frame product dogfood as "merge to local fork first." Fork `main` is not the soup on-ramp for Boards / web / hub / cli product - the manifest layer is. (Voice confirm with Meta PR watcher / tooling Meta, 2026-10-14.)

**Default feature flow:** peer stack proof on `:3100+` **and** soup layer on `:3006`. Soup is not optional — but **compose is Meta tooling's lane**, not the feature peer's (operator rule 2026-10-13). Peer does not wait for the human to "please put this in soup"; peer prepares the layer and pings Meta. Operator dogfood is the click-test on the promoted stack.

**Why split:** remat holds a single-writer lease, patient hub drains, and wrong-side absorbs need a kitchen cook. Feature peers self-serving four remats in one afternoon is how stale `switch.lock` and false "peer owns rebuild" memories get baked. Docs used to say peer-owned compose — that text was wrong relative to the operator rule; this section is the correction.

**Feature peer sequence (from mirror `~/coding/hapi`):**

```bash
# 1. Push thin layer tip (driver/<feature> or feat/…) to origin
# 2. Edit config/driver-manifest.yaml — branch: … @ <tip> (commit + git push origin main;
#    optional hapi-manifest-mirror-to-config.sh). Mess-maker commits same turn.
# 3. Ping Meta tooling: tip SHA, layer branch, --build-web need, tip-unique verify marker
# 4. After Meta reports compose: hapi-verify-web-dist + tip-unique marker in live bundle
# 5. Operator hard-reloads :3006 and exercises the feature
```

**Meta tooling sequence:**

```bash
hapi-driver-status --quiet   # exit 75 = wait; exit 76 = remat hold (own escalation)
hapi-driver-rebuild --build-web --verify
hapi-verify-web-dist
# Hub/cli/shared touched? (not web-only)
hapi-restart-hub
# Ping peer with tip-unique marker proof (not ancestry / SessionLinked false positives)
```

**What "do it RIGHT" means (guards, not disempowerment):**

| Wrong | Right |
|-------|-------|
| Skip soup because peer stack passed | Peer retips + Meta compose so `:3006` has the tip |
| Feature peer runs `hapi-driver-rebuild` | Peer pings Meta; Meta holds the lease |
| `hapi-driver-rebuild` (no `--build-web`) | `hapi-driver-rebuild --build-web --verify` |
| `git merge` inside `~/coding/hapi/driver` | Edit manifest; Meta remat merges layers |
| `cp worktrees/*/web/dist` into driver | Atomic swap via Meta rebuild/build-web |
| `hapi-use-driver` / `hapi-use-worktree` | Already on driver soup — Meta uses `hapi-restart-hub` |
| Declare done at verify stamp alone | Tip-unique marker in live dist + operator `:3006` proof |
| Leave layer out on merge conflict | `soup-heals/*.patch` or `driver/<feature>` union tip |

**Operator role:** click-test on `:3006` and approve upstream PR — **not** hand-edit the manifest for every feature, and **not** a gate that withholds soup promotion. Compose routing is to **Meta tooling**, not to the human for every tip-forward.

**Friction mode — kill criteria**

- Peer stops at "tests pass" with no inline PNG/MP4 → reject handoff (§6.4d).
- Peer self-serves remat after this doc change → wrong lane; ping Meta instead.
- Peer stops at verify stamp with verify-web-dist failing → dist still stale (2026-06-22 class bug).
- Peer runs `hapi-use-driver` without operator TTY → session massacre; Meta uses `hapi-restart-hub` when already on driver.
- Vite fails at ~5s → `free -h`: if swap high **and** `MemAvailable` low, run recovery; sticky swap alone (high swap, ≥4 GiB available) should not block rebuild after 2026-06-19 preflight fix.

---

## Outside the master mermaid (still local dev)

The intake mermaid is the **"operator requests next feature"** path. These cases are documented in linked files, not duplicated in the chart:

- **Mirror-only work** — fork docs, `scripts/tooling/`, `.cursor/` on `~/coding/hapi` `main` (no worktree, no soup rebuild)
- **Operator stack swing to a PR worktree on `:3006`** — `hapi-use-worktree` (no manifest layer); kills sessions; [worktree-testing.md](./worktree-testing.md)
- **Fork sync / branch hygiene** — `hapi-sync-fork-main`, `hapi-branch-audit`; [repo-layout-and-dev-flow.md](../operator/repo-layout-and-dev-flow.md)
- **Garden** — separate product repo proxying `:3006`; [driver-soup.md](./driver-soup.md)
- **Windows estate agents** — Teemo scope lock; [windows-estate-agents.md](../operator/windows-estate-agents.md)
- **PR review loop** — cold review, post-push monitor; [pr-review-loop.md](./pr-review-loop.md). High-stakes / minimize bot thrash: **full court press** (two sequential Cursor colds — Claude high-effort then GPT Sol) — same doc § Full court press.

Historical **`docs/plans/`** peer briefings may contradict lifecycle until refreshed — see [DOC-SUPERSESSION.md](../plans/DOC-SUPERSESSION.md).

---

## Related documents (reference only — no workflow duplication)

- [`new-feature-intake.md`](./new-feature-intake.md) — §0 handoff + steps 1–8 execution
- [`driver-soup.md`](./driver-soup.md) — manifest, DB jiu-jitsu, locks, atomic swap
- [`peer-stack.md`](./peer-stack.md) — isolated stack commands
- [`DOC-SUPERSESSION.md`](../plans/DOC-SUPERSESSION.md) — stale plan briefings
- [`AGENTS.md`](../operator/AGENTS.md) — fork identity, upstream PR rules (not workflow)
