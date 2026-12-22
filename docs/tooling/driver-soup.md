# Daily Driver + Merge-Train Worktrees

> **Workflow (mermaid, done criteria, agent permissions):** [`feature-work-lifecycle.md`](./feature-work-lifecycle.md) **only.** This file is manifest mechanics, DB jiu-jitsu, locks, and atomic swap — not a second copy of the flow.

> **New host?** Run [`install-hapi-operator-lock.sh`](../../scripts/tooling/install-hapi-operator-lock.sh) once (see [`operator-lock.md`](./operator-lock.md)). On oos-linux, lockhouse [`bootstrap-oos-linux-hapi-guards.sh`](../../../../lockhouse-janus/scripts/bootstrap-oos-linux-hapi-guards.sh) runs **`git pull`** on the guest mirror + rsyncs gitignored config, then installs guards.

**Moving work between hosts:** [`coding-estate-migration.md`](./coding-estate-migration.md).

Three git layers on this machine:

```
~/coding/hapi              primary mirror (fork main + tooling docs)
~/coding/hapi/driver       driver/integration — daily soup tree on :3006
~/coding/hapi/worktrees/<name>   one worktree per feature / upstream PR
~/coding/hapi/worktrees/garden-route   XR Garden source (manifest layer)
```

Legacy paths (`~/coding/hapi-driver`, `~/coding/hapi-<name>`) may still exist — **new work** uses `~/coding/hapi/worktrees/<name>` only.

`hapi-active` → the **active HAPI tree**. Hub + runner systemd units run from this path (`hub/` + `cli/`).

### Mirror utensil hygiene

The primary mirror must stay **remake-ready**: `hapi-sync-fork-main` and `hapi-driver-rebuild` refuse a dirty working tree. Any agent that leaves uncommitted `package.json` / lockfiles / `e2e/` WIP on the mirror skunks the kitchen for everyone.

| Never on `~/coding/hapi` (mirror) | Do this instead |
|---|---|
| `bun install` / `npm install` / `bun add` | `cd worktrees/<feature> && bun install` |
| Write feature / peer `e2e/**` on mirror | Write under `worktrees/<feature>/e2e/` |

**Mechanical guard:** `scripts/tooling/hapi-mirror-hygiene-guard.sh` (Cursor + Claude PreToolUse). Refresh hooks: `scripts/tooling/hapi-install-cursor-hooks.sh`. Bypass (operator TTY only): `HAPI_OPERATOR_MIRROR_HYGIENE_OVERRIDE=1`.

Intentional exception: uncommitted `config/driver-manifest.yaml` layer WIP during soup promotion — **the mess-maker must still commit before turn end** (see below). Do not pile unrelated mirror dirt on top.

### Mess-maker tooling commits (not the next agent)

Operator utensils on the mirror (`docs/tooling|operator|plans`, `scripts/tooling`, `config/driver-manifest.yaml`, `.cursor/rules`) are **your** kitchen — nothing upstream forces porcelain. Leaving them uncommitted remake-blocks sync/rebuild for everyone.

**Policy:** the session that dirties those paths commits them in the **same turn**. The next agent who only needs `hapi-sync-fork-main` / `hapi-driver-rebuild` must **not** inherit cleanup.

**Mechanical:** `scripts/tooling/hapi-tooling-commit-guard.sh` (per-session ledger under `~/.hapi/tooling-dirt/`). Cursor: `stop` follow-up + Shell gate on sync/rebuild; Claude: Stop + PostToolUse via `hapi-claude-pretooluse-guard.sh` / settings. Rule: `.cursor/rules/hapi-tooling-commit-hygiene.mdc`. Refresh: `hapi-install-cursor-hooks.sh`. Bypass (operator TTY only): `HAPI_OPERATOR_TOOLING_DIRT_OVERRIDE=1`.

---

## Primary dev host (oos-linux)

Since Phase P, **soup foundry + production dogfood hub** live on the **oos-linux guest**. Homelab is a **tailnet runner only** — it does not rebuild soup or own `:3006`.

| | **oos-linux (primary)** | **homelab mirror** |
|---|---|---|
| Soup rebuild | yes — `~/coding/hapi/driver` | no (runner connects to tailnet hub) |
| Dogfood URL | `http://127.0.0.1:3006` + tailnet hostname in hub env | N/A |
| Hub DB | `/var/lib/hapi/hapi.db` | N/A |
| systemd units | `hapi-hub-oos.service`, `hapi-runner-oos.service` | `hapi-runner.service` (remote hub) |
| Operator lock | `install-hapi-operator-lock.sh --with-sudo` | same if editing soup on the mirror |

**Auto-detect:** `hapi-restart-hub`, `hapi-use-worktree`, `hapi-driver-db-prep`, and `hub-port-guard` resolve unit names and DB path via `lib/hapi-systemd-units.sh`. Override with `HAPI_HUB_UNIT`, `HAPI_RUNNER_UNIT`, `HAPI_HUB_DB` / `HAPI_DB_PATH`.

**Agent rule:** follow workflow in [`feature-work-lifecycle.md`](./feature-work-lifecycle.md); run soup commands **on oos-linux** (SSH or Cursor workspace on the guest). Do not assume homelab is the soup host.

### Footgun: reused soup-tag SHA vs sidecar version (2026-10-06)

Fleet auto-upgrade downloads `GET /cli/upgrade/cli-artifact?sha256=…`. The offer carries **this remat's soup tag**; the bytes are **content-addressed**. Consecutive remats that do not change CLI/hub compile inputs **reuse the same linux/windows SHA** under a new `hapi-soup-v*` tag. Sidecars under `/var/lib/hapi/upgrade-artifacts/*.json` then exist for **two tags, one digest**.

A first-sidecar-wins lookup plus `retained.version !== offer.targetVersion` → HTTP **400** `Artifact digest does not match offer version`. Runners (Teemo, homelab) log “can't find the artifact” even though the ELF is on disk. Symptom is **not** a missing binary.

**Live unblock:** quarantine older duplicate-SHA json sidecars (keep the current tag). **Durable:** soup-heal `scripts/tooling/soup-heals/106-fleet-artifact-digest-reuse.patch` (`preferVersion` + serve on digest match; do not 400). Issue: heavygee/hapi#207.

---

## Daily driver (soup)

**Manifest:** **Repo** `config/driver-manifest.yaml` is the recipe (tracked, commit on fork `main`). Rebuild reads it via `hapi-manifest-path.sh`. `~/.config/hapi/driver-manifest.yaml` is a **generated mirror** (`scripts/tooling/hapi-manifest-mirror-to-config.sh`) — one-way, no independent content. Legacy override: `HAPI_DRIVER_MANIFEST` env only.

**After every DROPPED (or layer) edit on the repo recipe:** re-run `hapi-manifest-mirror-to-config.sh` so composition stays current. Defer the mirror only when a remat hold / mid-absorb makes yanking `~/.config` unsafe; then catch up when the hold clears.

**Cite-detection, peer Gate A, and wave-clear drop-state deliberately bypass the mirror:** Meta may set `HAPI_META_MANIFEST` to `~/.config` for *composition* (what the driver last cooked). "Has this layer been retired?" is a **recipe** question — DROPPED/cite provenance, watch-only overlay, peer cleanup Gate A, and wave-clear `dirty_members` all read the **repo** recipe via `hapi_manifest_provenance_path`. Otherwise a stale mirror that still lists a DROPPED layer as active (e.g. related `#2002` → `#2376`) sticky-🔧's the peer and defers the wave forever (2026-11-20). Rebuild already cooks from the recipe; remirror is hygiene, not the drop-state source of truth. If the dance disagrees with a DROPPED block you just edited, check the mirror mtime — then remirror when the remat hold is clear. Also: quiet greps over manifest text must not use `printf | grep -q` under `set -o pipefail` (SIGPIPE 141 on match → false-negative cite; trigger is manifest size vs ~64KB pipe buffer).

**Composed soup tree:** `~/coding/hapi/driver` on branch `driver/integration` — output of rebuild, not a substitute for the manifest when adding layers.

```yaml
base: upstream/main
layers:
  - branch: feat/pluggable-voice-backend
  - pr: 692
  - branch: origin/feat/session-list-attention
```

Layers merge **in order** onto `driver/integration` inside `~/coding/hapi/driver`.

### Trial-merge before you add a layer

The soup is shared by the whole fleet, so a layer that conflicts costs everyone a broken rebuild. `git merge-tree` answers "would this merge cleanly?" without writing anything:

```bash
git merge-tree --write-tree --messages "$(git -C driver rev-parse HEAD)" <your-branch>
# exit 0 = clean; exit 1 = prints each CONFLICT (content) path
```

Run it before editing `config/driver-manifest.yaml`. If it conflicts, do **not** add the layer and hope rerere saves you — rerere only replays resolutions it has already seen, and a brand-new branch has none. The owning peer writes a `scripts/tooling/soup-heals/*.patch` and/or a `driver/<feature>` union tip that merges clean, then promotes. **Do not** leave the feature out of soup "because peer stack worked" — `:3006` is where we dogfood, and the soup should carry every in-flight tip.

Upstream-aimed thin tips stay based on `upstream/main` for the PR. Soup may need a separate `driver/<feature>` union when the thin tip conflicts with other layers — that is expected, not a reason to skip soup.

### Read-only driver tree

**`~/coding/hapi/driver` is read-only between rebuilds.** The only supported way to change it is:

```bash
# 1. Edit config/driver-manifest.yaml (add/remove layers) — commit + push before guest pull
# 2. Rebuild — resets to base + merges manifest (destroys local edits)
hapi-driver-status --quiet
hapi-driver-rebuild --build-web [--verify]
# 3. Dogfood on :3006 — follow feature-work-lifecycle.md § Soup dogfood decision tree
```

**Forbidden on `driver/`:** hand-edits, `cp` from other checkouts, local commits, raw `bun run build` in `web/` for production dogfood, **feat/worktree `web/dist` → `driver/web/dist` copy** (#921 rollback class).

### Mechanical guards (2026-06-24 — #921 + #962 incidents)

Full install path: [`operator-lock.md`](./operator-lock.md) (`install-hapi-operator-lock.sh`). Cursor **`hapi-production-mutation-guard.sh`** (installed by that script) **denies** agent shell:

**Claude (hapi repo only, not global):** `.claude/settings.json` and HAPI-spawned `--settings` inject **`hapi-claude-pretooluse-guard.sh`** as `PreToolUse` on Bash — same block list via the shared guard scripts.


- `cp`/`rsync`/`mv` from `worktrees/*/web/dist` into `driver/web/dist`
- raw `bun run build` / `vite build` under `driver/web`
- `git merge|cherry-pick|reset` on `~/coding/hapi/driver`
- `hapi-driver-rebuild` without `--build-web` (manifest merge — meta/operator only)

**Allowed:** `hapi-driver-build-web`, `hapi-driver-rebuild --build-web [--verify]`, `hapi-verify-web-dist`, `hapi-restart-hub`.

**`verify-soup-web-dist`** (runs inside `hapi-driver-build-web` by default) also fails closed on:

- missing soup marker strings **derived from `driver/web/src`** (feature routes, lazy chunks, assistant-ui modules, scratchlist lib, overseer debug UI) in dist assets / chunk filenames
- main bundle or precache regression vs `web/dist.prev`
- dist meta not from `build_web_atomic` / HEAD mismatch

If rebuild or verify fails: **STOP** — do not workaround. Report to operator.

Rule file for agents: canonical source `scripts/tooling/cursor-rules/hapi-driver-soup-dogfood.mdc`. **`hapi-install-cursor-hooks.sh` symlinks it to `~/.cursor/rules/`** (alwaysApply guidance; shell hooks are separate). Re-run installer after editing the canonical rule.

**Build stamp:** In STRICT mode (default), missing `.hapi-build-meta.json` fails verify — run `hapi-driver-build-web` to stamp dist.

**Operator scripts** (`scripts/tooling/hapi-meta-daily.sh`, `hapi-pr-emoji-batch.sh`, stub `hapi-pr-session-emoji.sh`, etc.) belong on **fork `main` in `~/coding/hapi`**, not in the driver tree. Rebuild reads tooling from the primary mirror (`HAPI_PRIMARY`, default `~/coding/hapi`). Uncommitted scripts vanish on sync/reset — **commit them to fork main**. Daily PR classify + chip status: `hapi-meta-daily.sh` (see `docs/operator/AGENTS.md` § Meta PR watcher).

**To put a PR worktree on `:3006` instead of soup:** operator runs `hapi-use-worktree ~/coding/hapi/worktrees/<name>` (not the usual daily-driver path).

### Rebuild (patient hub+runner restart when hub/cli/shared change)

```bash
hapi-driver-rebuild --build-web --verify
```

By default, a **successful** promote that touches `hub/`, `cli/`, or `shared/` chains into **patient `hapi-restart-hub`** (hub + runner) — same drain contract as a manual restart. Web-only remats skip restart (hard-reload dogfood). Opt out: `HAPI_DRIVER_NO_RESTART=1`.

**`hapi job run` wrap (heavygee/hapi#205):** if remat is a child of `hapi job run` (`HAPI_INSIDE_JOB_RUN=1` or ancestor argv `job` then `run`), auto-restart **refuses** the in-tree `exec`. Promote is on disk; rebuild exits 0 so the job can mark `completed`. Restart after the wrap exits: `hapi-restart-hub`. In-tree exec used to yank the job supervisor and leave a stale `running` meter (2026-08-16 trap, remat-1933).

Does **not** swing `hapi-active` (that is `--activate` / `hapi-use-worktree`).

```bash
hapi-driver-rebuild                 # merge from manifest
hapi-driver-rebuild --build-web     # also atomic web/dist swap + verify guard
hapi-driver-rebuild --verify        # typecheck + test + promotion stamp
hapi-driver-build-web               # web/dist only — no manifest re-merge
hapi-driver-rebuild --activate      # FORBIDDEN for agents — calls hapi-use-worktree
```

**Compile pre-flight (2026-06-19):** every rebuild, stack switch, and `hapi-restart-hub` runs conflict-marker scan + hub store parse before touching live services.

### Soup dogfood

**Do not duplicate the chart here.** Follow [`feature-work-lifecycle.md` § Soup dogfood decision tree](./feature-work-lifecycle.md#soup-dogfood-decision-tree-production-3006) end-to-end.

### Atomic web swap (no 503 / blank-shell window)

`--build-web` is **agent-safe by default**. The hub serves web/dist from disk on :3006 — naive `vite build` empties dist before writing, leaving a multi-second window where any browser reload returns a blank shell and live agent sessions get nudged out-of-band.

The rebuild script instead:

1. builds into `web/dist.next/` (sibling, untouched while building)
2. sanity-checks `dist.next/index.html` exists
3. renames the current `web/dist/` → `web/dist.prev/` (atomic)
4. renames `web/dist.next/` → `web/dist/` (atomic)

The window where `web/dist/` is absent shrinks to the gap between two `rename(2)` calls — well below TCP retry granularity. Live sessions on :3006 are unaffected; nobody has to coordinate a refresh.

6. runs **`verify-soup-web-dist.mjs`** — auto-rollback to `dist.prev` on fail
7. **Memory preflight** — RAM-first gate: refuses when `MemAvailable` <2 GiB, or when swap >85% **and** `MemAvailable` <4 GiB; sticky high swap with ≥4 GiB free warns and proceeds (see [feature-work-lifecycle.md § Soup build](./feature-work-lifecycle.md#soup-build-system-vs-web))

**Web-only fix to live `:3006` while sessions are working:**

```bash
hapi-driver-build-web                 # or rebuild --build-web
hapi-verify-web-dist
# Then hard-reload — steps in feature-work-lifecycle.md
```

**Cheap rollback** if the new bundle is broken:

```bash
hapi-driver-rollback-web          # promotes web/dist.prev back to live
```

`dist.prev` only holds the **most recent** prior build (each rebuild rotates it). For deeper rollback, re-run `hapi-driver-rebuild` against an earlier manifest.

### When upstream moves

**Fleet order** (who does what): see [`feature-work-lifecycle.md` § After upstream merge](./feature-work-lifecycle.md#after-upstream-merge-fleet-cleanup--meta-sweep-must-advise-this) — notify peer → peer drops layer + cleans worktree/branch → **one** rematerialize after the wave.

Mechanical rebuild steps (after layers are dropped and fork `main` is synced):

1. **Sync fork mirror:** `hapi-sync-fork-main` then `git push origin main`
2. Edit manifest — drop layers merged to `upstream/main` (prefer the owning peer did this already; meta verifies none remain)
3. `hapi-driver-rebuild --build-web --verify`
4. `hapi-restart-hub` when hub/cli changed; hard-reload when web changed
5. **Dogfood smoke (mandatory after web remat; now mechanical):** `hapi-driver-rebuild --build-web` and `hapi-driver-build-web` run **`hapi-session-open-smoke` then `hapi-session-send-smoke`** after verify and **auto-rollback** `web/dist` (+ live tip on full remat) on fail. Manual equivalent: `curl -sf http://127.0.0.1:3006/health` **and** both smokes. List-page health + `verify-soup-web-dist` alone are **not** enough — incident 2026-08-04 wave absorb (`2191ceced`) was verify-green while every session route error-boundaried. Mount-only open-smoke is also **not** enough — 2026-08-08 tip-forward shipped `restoredIntent` ReferenceError (composer Enter no-op) while open-smoke stayed green. Skip both with `HAPI_SKIP_SESSION_OPEN_SMOKE=1` (operator emergency). Skip send-only with `HAPI_SKIP_SESSION_SEND_SMOKE=1` (not recommended — that is how the operator gets cut off).
   - **Do not hand-`git reset` live `driver/integration` to unfinished remat WIP** to "try" a tip — that is what poisoned dogfood at 2026-08-04 13:40 (`d0e948d6f` → session-open-smoke FAIL → tip rollback to `04a1d31a9`). Finish layers/heals on `driver-remat`, then promote via `hapi-driver-rebuild` so smoke can refuse a bad tip.
6. Garden / VR check when those layers matter
7. Log drift in `~/coding/hapi-garden/GARDEN_LOGBOOK.md` if API changed

Do **not** leave merged feature branches as live soup layers — they bitrot against `upstream/main` and break rebuild when the remote tip is deleted.

### Absorbing a merged community schema PR (tip-forward)

When upstream lands a schema-touching PR that soup already dogfooded (or remumbered past):

1. **Drop** the soup layer (peer Gate A) — do not leave a stale union tip on the manifest.
2. **Tip-forward remat:** prefer **upstream product surfaces** (API/UI/column names); keep soup-only schema owners that already advanced `SCHEMA_VERSION` (e.g. jobs at v23 while upstream pin is v22).
3. **Column ensure, not version bump alone:** live DBs whose `user_version` already passed the step that *should* have added columns will skip that migration. Run idempotent `PRAGMA table_info` + `ALTER TABLE … ADD COLUMN` in `finishSchemaInit` (or equivalent boot heal) for every new column the absorb needs. SQLite has no `ADD COLUMN IF NOT EXISTS` — check first. Example: `#1115` `global_pinned` via `ensureSessionPinColumns` after soup was already at v23 with `pinned` only.

Exit reflection source: [`2026-08-08-pinned-sessions-soup-exit.md`](../plans/retros/2026-08-08-pinned-sessions-soup-exit.md).

### Keeping fork `main` truthful

Fork `main` = **`upstream/main` + utensils + finished fork product**. After upstream merges: run `hapi-sync-fork-main`. Meta bot: weekly `--check-only` even if idle.

**Soup compose base (2026-10-06):** `config/driver-manifest.yaml` → `base: origin/main`. Tip-forward merges that base into the soup tip so fork work reaches `:3006` without a second cherry-pick. See [`repo-layout-and-dev-flow.md`](../operator/repo-layout-and-dev-flow.md) § Soup compose on fork main (kill criterion for utensil add/add).

---

## ALWAYS ABSORB THE GROWTH — run what you are sending upstream

**Operator rule (2026-12-21, standing): we must always absorb the growth. We have to be using the
stuff we are sending upstream, locally.** A PR that keeps developing while the fleet serves an
older cut of the same work is a dogfood failure, not a timing detail.

### The case that produced the rule

`web/src/routes/settings/github.tsx`, the GitHub credential settings page:

```
a58355e21  17 Dec  HeavyGee  199 lines   <- the cut composed into the soup
78b87c5e7  20 Dec            199 lines   <- soup tip 3 days later, STILL that cut
d618dfdec  20 Dec  HeavyGee  506 lines   <- #2973 squash-merged upstream
```

**Same author on both — us.** The page grew 199 -> 506 lines on the PR branch across three days of
review: `expectedRevision` capture so a paused mutation cannot send a token the owner edited after
confirming, offline-paused-mutation handling, the non-owner state, cleartext-origin checks. All of
that hardening landed on the branch *after* the soup took its copy, so the fleet ran the draft while
the reviewed version went upstream. The hub half did the same thing (321 -> 1002 lines).

### Why nothing caught it

**Being merely BEHIND never conflicts.** A stale layer merges cleanly every night; there is no
error, no marker, no gate. The soup only complains when two sides *disagree*, not when one side is
an old copy of the other.

The specific mechanism: **work can enter the soup as a PASSENGER on another layer's history.**
`a58355e21` is reachable from `driver/384-bridge-2891`, `driver/2966-blocker-resolution` and
`driver/session-canonical-project-key` — not because any of them is the credential page's PR
branch, but because each was cut from a soup tip that already contained it. No manifest entry ever
pointed at the credential work, so no remat re-merged its branch, so its growth was invisible.

Branch-tracked layers do NOT have this problem: measured 2026-12-21, only 3 of 93 resolvable layers
had uncomposed commits and two of those by a single commit. **The manifest works. The gap is work
that is in the soup without a manifest entry of its own.**

### The rule

- **Every piece of fork work that is in the soup AND has an open PR gets a `- branch:` entry
  pointing at that PR's head branch.** Then remat re-merges it nightly and review hardening reaches
  the fleet automatically.
- A thin cut "onto the live tip as additions" decouples the soup from the PR branch. If you re-thin,
  the manifest entry must still track the branch that keeps moving.
- Measured 2026-12-21: **22 of 30 open fork PRs had no manifest entry.** Not all of them belong in
  the soup (upstream-staging and docs-only PRs do not), but each one that *is* being served needs an
  entry or it can go stale the same way.

### Measuring it

Count commits on a layer branch that the serving tip does not carry:

```bash
TIP=$(git rev-parse driver/integration)
git rev-list --count "$TIP..origin/<branch>"      # >0 means growth is not being served
```

**Beware the probe that conflates two populations.** That count mixes *partly-composed-and-grown*
(the real failure) with *never-composed-at-all* (an old branch nobody adopted). Separating them
needs a content test, not an ancestry count — and an upstream squash merge rewrites the commit, so
ancestry against the PR branch will not match after it lands.

## Excision registry — dropping a layer does not remove the code

**A dropped manifest layer does NOT remove code that other layers happen to re-carry.**

Soup layers are cut from an integration tip, so a branch inherits whatever was in the tree when it
was created — including code that has nothing to do with its own feature. Drop the layer that
"owns" some code and it can still arrive via any number of unrelated fat layers, on every rebuild,
silently.

**The instance this came from (2026-08-17 → 2026-08-27):** `feat/a2a-p05-peer-provenance` was
dropped to excise the rejected #1473 capability stack. Seven other active layers — kitchen-status,
operator-dock, doctor-provenance, fleet-runner-upgrade, overseer-brain-active,
cursor-notify-rule-delta, invalid-argument-bridge-gate — each carried
`hub/src/web/peerCapability.ts` inside their own diffs. The drop was correct and achieved nothing.
Operator canon said soft-nametag while the running hub enforced a session-id-bound HMAC for ten more
days; it only surfaced when attributed peer messaging began failing 403 for sessions whose id had
rotated (ids rotate often — see `sync/sessionCache.ts` merge-and-replace).

**The guard:** record the excision in [`config/soup-excised.yaml`](../../config/soup-excised.yaml).
`scripts/tooling/hapi-soup-excised-check.mjs` runs from `hapi-driver-rebuild --verify` and fails the
rebuild if any **active** manifest layer still carries an excised path or symbol, naming the layers.

```bash
# what the rebuild runs
bun run scripts/tooling/hapi-soup-excised-check.mjs
# ad-hoc, without touching the registry
bun run scripts/tooling/hapi-soup-excised-check.mjs --path hub/src/web/peerCapability.ts
bun run scripts/tooling/hapi-soup-excised-check.mjs --symbol verifyPeerSessionCapability
bun run scripts/tooling/hapi-soup-excised-check.mjs --json
```

Commented-out manifest lines are treated as inactive (that is the "already dropped" case), so a
layer you have commented out will not be reported. Use `allow:` on a registry entry for the
branch that legitimately reintroduces something — e.g. the replacement implementation.

**When you excise something, add it to the registry in the same change.** Otherwise the next fat
layer quietly puts it back and nobody finds out until behaviour contradicts the docs.

## PR formulation worktrees (clean upstream PRs)

**Never** file upstream PRs from `~/coding/hapi/driver`. Work in dedicated worktrees.

```bash
# Simple PR off upstream/main
hapi-worktree-create session-attention --branch feat/session-list-attention

# Merge train: your PR stacks on unmerged work
hapi-worktree-create voice-labels --branch fix/voice-flavor-labels \
  --after feat/pluggable-voice-backend

hapi-worktree-create stacked --branch feat/my-thing --after pr:692
```

Each creates `~/coding/hapi-<name>`, branch from `upstream/main` (or `--base`), optional `--after` merges.

### After the base PR squash-merges (rebase `--onto`)

Git does **not** treat a squash commit as tree-equivalent to the pre-squash chain. A plain `git rebase upstream/main` on your stacked branch will replay the dependency's entire superseded history and re-hit the same conflict storm.

Replay **only** your commits past the old dependency tip:

```bash
# <old-dep-tip> = the SHA your branch was last based on (pre-squash PR tip)
git rebase --onto upstream/main <old-dep-tip> <your-branch>
```

Exit reflection: `docs/plans/retros/2026-11-19-2002-active-working-lenses-exit.md` (#2376 / #1772).

Before every commit / `gh pr create`:

```bash
pwd
git branch --show-current
```

---

## Garden vs soup

**As of 2026-06-16:** Garden is a **first-class manifest layer** in the daily driver web app, not a separate frontend.

- **Route:** `/garden` (lazy-loaded R3F/WebXR) in the same `web/dist` the hub serves on `:3006`
- **Manifest layer:** `feat/garden-route` (source worktree: `~/coding/hapi/worktrees/garden-route`)
- **Voice/API:** same hub as flat HAPI — `VoiceBackendSession`, shared `localStorage` prefs, operator manifest voice stack
- **Retired:** standalone `garden-web.service` / `:5174` fork (`~/coding/hapi/worktrees/garden`, branch `garden/r3f-poc`) — historical only

Soup changes to hub routes/voice still affect Garden. Rebuild with `hapi-driver-rebuild --build-web`; web-only changes swap atomically. Hub/cli changes need `hapi-restart-hub` after rebuild when already on driver soup.

Pre-push hook blocks `web/src/garden/**` on upstream-PR-bound refs — Garden is fork/daily-only until a plugin system or upstream home exists.

---

## Scripts

| Command | Purpose |
|---------|---------|
| `hapi-driver-rebuild` | Rebuild soup from manifest (`--build-web` + verify-web-dist guard) |
| `hapi-driver-build-web` | Web/dist only on current driver tree (no re-merge); runs session-open-smoke + dist rollback on fail |
| `hapi-session-open-smoke` | Playwright gate: `/sessions/:id` must not Show Error / #185 / missing composer |
| `hapi-session-send-smoke` | Playwright gate: type + Send/Enter must not `ReferenceError` (message POSTs aborted — no agent yank) |
| `hapi-verify-web-dist` | Audit: driver `web/src` strings present in live `web/dist` |
| `hapi-driver-rollback-web` | Promote `web/dist.prev` back to live |
| `hapi-worktree-create` | New PR worktree (+ merge train) |
| `hapi-use-worktree <path> [--impatient]` | **Patient by default** — drain WORKING sessions, swing `hapi-active`, prep DB, restart hub + runner |
| `hapi-use-driver` | **Operator:** swing `hapi-active` to driver + restart (verify stamp) |
| `hapi-restart-hub [--impatient] [--no-runner]` | **Agent OK:** patient restart hub (+ runner) on current stack — no symlink move |
| `hapi-driver-db-prep <target>` | Backup DB + auto-downgrade schema to match `<target>`'s SCHEMA_VERSION; called automatically by `hapi-use-worktree` |
| `hapi-driver-status [--json\|--quiet\|--watch]` | Read coordination state — is a rebuild/switch in flight, when did the last one finish, how many WORKING sessions right now |
| `hapi-runner-from-active` | systemd helper — runner CLI from `hapi-active/cli` (**soup / rebuild-only**; ignores Upgrade binaries) |
| `hapi-from-active` → `~/.local/bin/hapi` | Interactive soup CLI on PATH (`hapi ping-peer`, etc.). Beats stale `~/.bun/bin/hapi` npm global. Install: `install-hapi-local-bin.sh`. **Inside a HAPI checkout**, cwd `node_modules/.bin` often still wins — invoke this path **absolutely** for `spawn-peer` / `job` / `ping-peer`. |
| `hapi-cli-path-hygiene` | Removes bun/npm global `@twsxtd/hapi` shadows that lack `job`/`ping-peer` (Peer #7 2026-08-09). Also **warns** when `command -v hapi` is `node_modules/.bin` (Arthur scout 2026-08-28). `--check` / `--clean`. Run on soup hosts after bootstrap. |
| `hapi-spawn-peer` | Peer spawn + remit. Supports `--model` / `--effort`. Prefer over bare `hapi spawn-peer` when PATH may be npm-shimmed. |
| `hapi-ping-peer` | Peer nudge / handoff. Prefers soup `hapi ping-peer`; bash fallback if soup CLI missing. **Not** ad-hoc `bun run src/index.ts` |
| `hapi-sessions-health.sh` | Session monitor |

### Soup hosts vs fleet Upgrade

**Living apply contract:** [`fleet-upgrade-lanes.md`](./fleet-upgrade-lanes.md) —
soup kitchen tip thrash (remat → force push on kitchen hub) vs spoken fleet seal
(separate). Soft keepalive is reconnect backup. Bare `hapi-restart-hub` does not
fan out unless remat armed `HAPI_FLEET_PUSH_AFTER_RESTART=1`.

**Ops call (2026-07-22, meta):** soup-entrypoint hosts are **rebuild-only**. Do **not** expect hub UI Upgrade to move their advertised CLI version.

| Host type | How version moves | Upgrade button |
|-----------|-------------------|----------------|
| Binary runners (Windows, stock Linux `~/.hapi/bin/hapi`) | Hub artifact / self-upgrade | Works (after PE `.exe` chicken-egg is past) |
| Soup hosts (`ExecStart=…/hapi-runner-from-active`) | `hapi-driver-rebuild` onto new `upstream/main`, then `hapi-restart-hub` | **No-op** for skew — systemd keeps the soup entrypoint |

**Why not "prefer `~/.hapi/bin/hapi` when newer" (option A):** that silently swaps soup → vanilla binary and drops every manifest layer. Kill criterion: operator thinks they're dogfooding soup, machine is on stock.

**Why not soup-promotion-on-Upgrade (option C):** third entrypoint story; remote boxes lack the soup tree; fights `hapi-active`.

**Estate defaults for soup runners (primary hub host only — e.g. oos-linux):**
- `hapi-runner-from-active` exports `HAPI_DISABLE_VERSION_HANDOFF=1` by default (override only if you know why).
- Rematerialize when hub `targetVersion` advances; do not click Upgrade on the **soup hub host** to "catch up."
- Ordinary fleet machines (homelab/proxmox, Windows laptops, etc.) are **runners only** — they must **not** set `HAPI_DISABLE_VERSION_HANDOFF`. Fleet Upgrade / auto policy is the path.
- Per-machine product opt-outs remain available: `HAPI_UPGRADE_CHANNEL=off`, `versionHandoffDisabled` (soup host).

**Temporary binary bridge (historical secondary / demoted-hub pattern — anti-primary):** when a **demoted** host's local `driver/cli` is too stale to advertise required caps, a systemd drop-in (`30-soup-artifact.conf`) may point `ExecStart` at `~/.hapi/bin/hapi-<semver>` instead of `hapi-runner-from-active`. That keeps `versionHandoffDisabled: true` (intentional on a demoted soup unit) while advertising a tip binary. **It is not soup parity** with the primary (no manifest layers). **Never install this on the primary soup host** — see § Anti-primary / footgun. Keep the drop-in version current with hub `targetVersion`; remove it once that host is either rematerialized soup or converted to a normal fleet runner (`HAPI_DISABLE_VERSION_HANDOFF=0`, stock `~/.hapi/bin/hapi`). Homelab/proxmox post-cutover is a normal fleet runner — do not re-apply soup handoff-disable there. Incident 2026-07-23: drop-in stuck on `hapi-soup` **0.23.1** while oos ran soup **0.23.3** - Pi RPC wedged; bumping the drop-in to `hapi-0.23.3` + hub `restart-runner` restored tool traffic.

**Windows chicken-egg (ops playbook):** old self-upgrade wrote `hapi-VERSION` without `.exe`. Promote once: `copy hapi-VERSION → hapi-VERSION.exe → hapi.exe`, then `schtasks /Run /TN "HAPI Runner"`. Or SCP `/var/lib/hapi/upgrade-artifacts/hapi-*-win32-x64` → `%USERPROFILE%\.hapi\bin\hapi.exe`. Future Upgrades from a fixed binary should self-heal.

### Soup single-exe fleet artifacts (Stage 0)

On **oos-linux only**, a verified soup promote with web build also publishes self-contained `hapi` binaries (CLI + hub + runner, embedded web UI):

| What | Where |
|---|---|
| Tagged release tree | `/var/lib/hapi/soup-artifacts/hapi-soup-v<YYYY.MM.DD>-<7-char-tip>/` |
| `latest` symlink | `/var/lib/hapi/soup-artifacts/latest/` |
| Manifest (tip SHA, layer count, `web/dist` hash, `protocolVersion`) | `.../manifest.json` |
| Linux x64 baseline (SCP playbook) | also mirrored to `/var/lib/hapi/upgrade-artifacts/hapi-<tag>-linux-x64-baseline` |

**Automatic:** `hapi-driver-rebuild --build-web --verify` (skip: `HAPI_SKIP_SOUP_SINGLE_EXE=1`).

**Manual** (first install / one-off): `hapi-soup-publish-single-exe` or `hapi-soup-publish-single-exe --dry-run`.

**Compile freshness (supply-chain):** publish refuses to copy `cli/dist-exe` unless `cli/dist-exe/.composed-tip-sha` equals driver `HEAD`. A tip change with an existing `dist-exe/` directory **rebuilds** (`bun build:single-exe:all`) instead of re-tagging stale bytes. After packaging, publish also fails closed if any platform binary sha256 is unchanged versus the previous `soup-artifacts/latest` while the composed tip changed. Escape hatch (dangerous): `HAPI_SOUP_REUSE_DIST_EXE=1`.

Plan: [`docs/plans/2026-09-04-fleet-vm-swap-strategy.md`](../plans/2026-09-04-fleet-vm-swap-strategy.md) § Stage 0.

Sources: `scripts/tooling/` in repo; installed to `~/.local/bin/`.

### Coordination (avoid stack-switch contention)

With ~30 agents on this repo, two callers can land on `hapi-driver-rebuild` or `hapi-use-worktree` simultaneously — one rewrites the driver tree mid-merge while the other reads it, or two stack switches race on the symlink and hub restart.

Both scripts now take a single `flock` on `~/.hapi/locks/stack.lock` (shared with `hapi-restart-hub`) and publish state to `~/.hapi/driver-status.json` (atomic rewrite, schema v1). A second concurrent rebuild **or** switch **or** hub restart exits **75** (`EX_TEMPFAIL`) with a pointer at the first.

**Why one lock?** Separate rebuild/switch locks allowed a rebuild to rewrite `~/coding/hapi/driver` while another agent ran `hapi-restart-hub` or `hapi-use-driver` — the collision that bit triage + overseer on 2026-06-20.

**Before kicking off a rebuild or switch** (especially from a peer agent), run:

```bash
hapi-driver-status            # human summary
hapi-driver-status --quiet    # exit 0 idle, 75 busy, 76 remat-hold, 2 stale-pid
```

`--quiet` is the right thing for an agent precheck:

```bash
if ! hapi-driver-status --quiet; then
    echo "driver stack busy, remat-hold, or stale -- inspect with hapi-driver-status"
    exit 1
fi
hapi-driver-rebuild --build-web --verify
# Or wait up to 10 min for the stack to clear:
# HAPI_DRIVER_WAIT_BUSY_SECS=600 hapi-driver-rebuild --build-web --verify
```

**Soup rebuild owner (policy, operator 2026-10-13):** one agent/session owns the remat lease at a time (`hapi-driver-status` flock). **Split lane:** the **feature peer** edits **repo** `config/driver-manifest.yaml` (commit + push `origin/main` same turn; optional `hapi-manifest-mirror-to-config.sh`), then **pings Meta tooling** to compose — peers do **not** run `hapi-driver-rebuild` / `hapi-driver-build-web`. **Meta tooling** owns `hapi-driver-rebuild --build-web --verify`, verify-web-dist, patient hub restart, remat-hold escalation, and stack hygiene. Do not ping the human operator to hand-edit the manifest, and do not wait for a separate "approve soup" gate — prepare the layer and route compose to Meta. Do not run rebuilds in parallel hoping flock saves you. Canon: [`feature-work-lifecycle.md` § Soup promotion](./feature-work-lifecycle.md#soup-promotion-peer-layer--meta-compose--default-not-optional).

### Remat escalation hold (2026-07-30)

Happy-path remat is CLI-only and mostly deterministic (`hapi-driver-rebuild --build-web --verify`). When remat **fails** (layer merge conflict, **soup-heal apply conflict / router-dedupe heal error**, or post-promote verify/typecheck/test rollback), the stack is nondeterministic enough that **parallel “helpers” thrash the tip**. Fail closed:

1. **Auto-set hold** on remat failure → `~/.hapi/remat-hold.json`
2. **Block** `hapi-driver-rebuild`, `hapi-driver-build-web`, and `driver_remat_promote` for everyone except the escalate owner (exit **76**)
3. **Cursor hook** `hapi-remat-hold-guard.sh` denies Shell remat/build-web while hold is active
4. **Owner only** clears or continues remat

| Who | What to do |
|---|---|
| Feature peer / other agent | Stop. `hapi-remat-hold status`. Ping Meta tooling. Do **not** retry remat or hand-promote (happy-path compose is Meta's lane too — not only hold recovery). |
| Meta remat owner (`config/remat-escalate.yaml`) | Token + identity (below). Success auto-clears hold. |
| Operator (TTY) | `HAPI_OPERATOR_REMAT_HOLD_CLEAR=1 hapi-remat-hold clear` |

**Owner proof (all three):**

```bash
# once per machine (Meta / operator):
hapi-remat-hold init-owner

export HAPI_REMAT_OWNER=1
export HAPI_REMAT_OWNER_TOKEN="$(cat ~/.config/hapi/remat-owner.token)"
export HAPI_AGENT_LABEL=meta-soup   # or session id matching owner_session_prefix
hapi-driver-rebuild --build-web --verify
```

```bash
hapi-remat-hold status          # human + exit 76 if held
hapi-remat-hold check           # exit 0 / 76
hapi-driver-status              # shows remat-hold block
```

Config: `config/remat-escalate.yaml`. Token: `~/.config/hapi/remat-owner.token` (not git). Label alone is not enough. Same-UID agents can still `cat` the token file — abuse is a kill-criterion. Enforcement: script exit 76 + Cursor/Claude PreToolUse hooks.

### Atomic remat — failed rebuild must not move the live tip (2026-07-30)

`hapi-driver-rebuild` rematerializes on **`driver/integration-wip`** in **`~/coding/hapi/worktrees/driver-remat`**, then promotes `driver/integration` only after layers (+ heals) succeed. **`web/dist` already had `dist.prev` rollback; the git tip now matches that contract.** On failure the escalation hold is set (see above) so peers cannot pile on.

**Default mode (2026-08-05): tip-forward.** WIP starts at the last green soup tip (`PREV_TIP`), merges `upstream/main` only if needed, **skips** layers already ancestors of the tip, and runs a **fat-tip gate** before absorbing non-ancestors (refuse >20 non-merge commits or >40 files vs merge-base unless `HAPI_REMAT_ABSORB_FAT=1`). Soup-heals that fail to apply are **warn-skipped** in tip-forward (they are mostly no-ops on a green tip); full-recipe still fail-closes.

Escape hatch for disaster / recipe audit: `HAPI_REMAT_MODE=full-recipe` (old behavior: hard-reset WIP to manifest `base` / `upstream/main` and replay every layer). Probe: `docs/plans/2026-08-05-remat-tip-forward-probe.md`, `scripts/tooling/probe-remat-tip-forward.sh`.

| Failure | Live `driver/integration` | Where to look |
|---|---|---|
| Merge conflict mid-stack | **Unchanged** (pre-remat SHA) | Remat worktree stays conflicted — resolve there, or `git merge --abort` |
| Fat layer tip skipped (tip-forward gate) | Remat continues (layer **not** absorbed) | **Ping the layer owner.** They re-thin 1–3 commits onto the **current soup tip** (not stack more onto fat `driver/<feature>`). Meta override `HAPI_REMAT_ABSORB_FAT=1` only if wedged. SKIP ≠ dogfood of that layer. |
| Soup-heal apply conflict (`apply -3` base drift) / router-dedupe heal error | **Unchanged** (pre-remat SHA) | Tip-forward: warn-skip. Full-recipe: remat WT left for owner (`heal_fail`) |
| Post-promote typecheck / tests / dist verify | **Restored** to pre-remat SHA | Re-run after fixing the gate |

Incident 2026-07-29 19:11Z: in-place `checkout -B driver/integration upstream/main` + layer loop `exit 1` left tip stuck after `feat/cursor-picker-ios-nested` — PR awareness + rich-composer vanished from source while stale dist still looked rich. That class must not recur.

Override remat worktree: `HAPI_DRIVER_REMAT_WT=/path`.

### Remat exit contract (2026-12-09)

`hapi-driver-rebuild` / compose-base / build-web preflight share one refuse shape (`lib/driver-remat-exit.sh`):

| Exit | Meaning |
|------|---------|
| **0** | Did the requested work |
| **75** | Refused / incomplete — **not success**. Machine line on stderr: `REMAT_EXIT=75 reason=<token> detail=…` |
| **76** | Remat hold / lease |
| other non-zero | Tried and failed |

**75 is also** `hapi-driver-status --quiet` / stack flock busy. Grep `REMAT_EXIT` / `reason=` — do **not** sleep-retry every 75 (`currency_ahead`, `fat_tip_skip`, `memory_pressure` will not heal by waiting; `stack_busy` may).

`hapi job run` wrappers that treat any non-zero as failed job are correct for refuse; wrappers that treated **0** as "composed" while a gate declined were the bug this contract closes.

**Capture `$?` on its own line** — `printf '… %s\n' "$? "` after `$(date …)` records date's status, not the rebuild's (2026-12-09 meta harness false alarm).

**Post-promote 75 is reason-dependent (explicit, not lucky):**

| `reason=` | Tip | Why |
|-----------|-----|-----|
| `memory_pressure` / currency / agent-guard | **Rolled back** to pre-remat tip | Nothing attested; refuse means undo promote |
| `fat_tip_skip` | **May stay advanced** | Tip-forward still promoted other layers; recipe incomplete |

Incident 2026-12-09 remat-queue-4: `set -e` re-armed inside `build_web_atomic` before `return 75` aborted the caller before `remat_rollback_live_tip` — tip stayed at `c4fdc5b1c` with dist stamp still on `8de3a3a1d`. Fixed: capture via `cmd \|\| rc=$?` only; never toggle `set -e` around a non-zero return.

### Fat SKIP is not a thin layer (2026-08-15, #1424)

Incident: `driver/session-attached-jobs` stayed fat; tip-forward SKIP WARN (57c/90f). Rescue was a **new thin** `driver/session-jobs-delta`. Operator intuition "rebase keeps soup thin" is false when the layer ref is not **re-tipped** onto live soup HEAD after each dogfood bump.

**Must:**

1. Remat SKIP → **exit 75** (`REMAT_EXIT reason=fat_tip_skip`) after promote/push work — tip-forward may still promote other layers (WAVE CLEAR), but automation must **not** call the remat green. Ping the layer owner (`hapi-ping-peer`).
2. Owner: cherry-pick / re-thin **1–3 commits onto current soup tip**, force-push the layer branch, update the manifest comment (`thin-tip SHA` + `re-thin after dogfood bump`). Do **not** grow fat `driver/<feature>`.
3. Dogfood close: `hapi-driver-status` HEAD == the SHA in the manifest comment. MCP subprocesses may need **session resume** after hub restart (lifecycle soup promotion).
4. Gate A when the upstream PR merges: drop **fat parent and rescue delta** together.

Manifest lint (refuse layer if commit-count vs tip > fat-gate threshold) is **not** shipped — fat-tip gate already skips at remat. Lint would catch the miss earlier; file a tooling issue if SKIP WARN keeps getting ignored. Do not `HAPI_REMAT_ABSORB_FAT=1` to hide a fat layer.

### Manifest drop is not absorb (2026-08-18, heavygee#133)

Incident: `/overseer` Set active → hub `PUT /api/overseer/brain/active` 404. Web panel + `GET …/models` survived; the write handler did not.

Sweep `1d4644037` ("sync manifest drops", claimed merged #897) copied stale `~/.config/hapi/driver-manifest.yaml` onto repo `config/driver-manifest.yaml` and **deleted** `feat/overseer-admin-console` + relay-ping + converse-context. Those fork PRs (#103 / #104 / #106) were **still OPEN**. Next remat omitted the merges. Heals `a786d6a8e` / `3d47e56b3` restored web + `SettingsStore` for typecheck, not the PUT.

**Must:**

1. Recipe is **repo** `config/driver-manifest.yaml`. Do not "align repo to ~/.config" in a way that deletes `- branch:` lines. Refresh runtime copy with `scripts/tooling/hapi-manifest-mirror-to-config.sh` (repo → ~/.config only).
2. Pre-commit runs `hapi-manifest-drop-gate.sh staged` — refuses removing a layer whose `heavygee/hapi` PR is OPEN unless operator names the branch (`HAPI_MANIFEST_DROP_OPEN_PR=1` + TTY).
3. A soup heal that restores a web client for a hub route the module no longer defines is incomplete. Handler needles (`REQUIRED_HANDLERS_IN_MODULE` in `hapi-soup-route-mounts-check.mjs`) — mount-only is not enough.
4. `GET` models 200 + `PUT` active 404 is split-brain, not "the LLM is down."

Full writeup: [`2026-08-18-overseer-brain-active-soup-drop-postmortem.md`](../plans/2026-08-18-overseer-brain-active-soup-drop-postmortem.md).

### externalRefs wipe — mid-stack hub + sparse metadata (2026-07-30)

**Where they went:** nowhere recoverable — SQLite `sessions.metadata` was overwritten. The three active peer sessions lost `metadata.externalRefs` (PR chips). Overseer `link_seen` events still mentioned the PRs; that is not the chip source.

**Why:**

1. Failed remat (19:11Z) left live tip at `0c93f5d57` (after `cursor-picker-ios-nested`) — **before** `driver/github-pr-awareness`. That tip’s `mergeSessionMetadata` had `ALERT_STATE_FIELDS` but **no** `CONTRIBUTION_FIELDS` / `externalRefs` carry-forward.
2. Hub was restarted onto that tip (**20:07** and again **00:50**) and kept that **in-memory** code.
3. Remat later restored/promoted a good tip (**01:51→02:29**, `0a497f569`) on disk, but the hub process was **not** restarted until **08:51** — still serving the mid-stack merge.
4. Active CLIs kept sending `update-metadata` (summaries, lifecycle, etc.) **without** `externalRefs`. On the mid-stack hub those writes **replaced** the JSON blob → PR links deleted. (`updated_at` can stay stale when a later re-link uses `touchUpdatedAt: false`.)

**Already fixed / must not regress:**

| Guard | Role |
|---|---|
| Atomic remat | Live tip never stays mid-stack on merge failure |
| `CONTRIBUTION_FIELDS = ['externalRefs']` | Sparse omit preserves links once awareness is on the tip |
| `verify-externalrefs-preserve.mjs` (via hotfiles check) | Tip with `externalRefs` in schemas **must** carry-forward; CLI `[]` guard present when strip gate exists |
| Rebuild hub-skew warning | Tip has `features.ts` but `/api/features` not alive → print `hapi-restart-hub` |
| Socket omit-empty `[]` | CLI `update-metadata` with `externalRefs: []` must not unlink (PUT `/external-refs` remains the clear path) |

**Operator rule after any remat that touches `hub/`:** patient `hapi-restart-hub` before calling dogfood green (features + preserve code must match the tip). Hard-reload alone is not enough.

### NEVER park a peer layer to unblock rematerialize (2026-07-28)

Commenting out someone else's `- branch:` so `hapi-driver-rebuild` goes green **skunks the soup** — dogfood loses chips / attachments / bridges until someone remembers. Incident: meta parked `driver/github-pr-awareness` (and others) for upstream #896 remake → PR chips vanished on `:3006` again.

| Who | Must |
|---|---|
| **Feature peer** (layer owner) | Keep tip **thin**: prefer `upstream/main` + your delta, or the **exact remat pre-layer SHA** Meta names after a failed remat. **Do not** thin onto `origin/driver/integration` (stale publish tip). Tip-forward remat starts from the live soup tip and **refuses fat moved tips** (>20 non-merge commits / >40 files) — re-thin onto current tip before asking Meta to remat. After each dogfood bump, **re-tip the layer** (1–3 commits on current soup HEAD); rebasing a fat `driver/<feature>` history does not make tip-forward absorb it. Manifest comment: thin-tip SHA + `re-thin after dogfood bump`. When rematerialize fails on *your* layer: re-thin / force-push / fix conflicts yourself, then un-park if you parked. Rescue thin layers (`driver/<feature>-delta`) drop **with** the fat parent at Gate A. |
| **Meta / rematerialize agent** | **Do not** park peer layers to get a green rebuild. Fail closed: leave the layer active, ping the owning peer (`hapi-ping-peer`), report blocked. Allowed only if the operator **names the exact branch** to park. After a web-facing remat (esp. driver-side conflict unions): **smoke `/sessions` in a real browser** (or Playwright) before calling dogfood green — `bun test` + `verify-web-dist` alone missed `getTodoProgress is not defined` (2026-07-29). If the UI was broken, force a **new `index-*.js` content hash** and tell operators to hard-reload / clear Workbox if sticky. |
| **Operator** | Explicit park instruction per branch — never "just make rematerialize green." |

Parking your **own** layer briefly while you re-thin is fine. Parking a peer's layer is not.

### SessionList hot-conflict — unbound helpers (2026-07-29, twice)

`SessionList.tsx` is a soup hot file. Remat / feature merges onto the soup tip have **twice** deleted local helpers (`getTodoProgress`, icons, attention imports) while leaving call sites — dogfood dies with a full-page `getTodoProgress is not defined` error boundary.

| Incident | Cause |
|---|---|
| Morning | rich-composer + awareness SessionList union |
| Afternoon | `feat/session-header-machine-meta` (#1241) merge onto soup tip |

**Rules:**

1. **Do not** “resolve” SessionList conflicts by deleting helper defs. Prefer `web/src/lib/sessionRowHelpers.ts` (shared `getTodoProgress` / `getSessionTimeLabel`) so a SessionList-only merge cannot remove the only binding.
2. **Rebuild fails closed:** `verify-sessionlist-bindings.mjs` runs from `hapi-driver-build-web`, `verify-soup-web-dist`, and `hapi-soup-hotfiles-check` — unbound `getTodoProgress(` / `getAttentionLabel(` / `getSessionTimeLabel(` → rebuild exits non-zero before dogfood eats it.
3. Soup-heal `scripts/tooling/soup-heals/62-sessionlist-row-helpers.patch` re-applies the shared module + imports if a layer drops them again.
4. After any SessionList soup merge: smoke `/sessions` past the error boundary (not only unit tests).

### HappyComposer send-intent / SessionChat terminal — tip-forward heal-required (2026-08-08)

Tip-forward absorb of upstream into soup WIP repeatedly left **call sites without declarations** in hot chat files. Session-open smoke only checks mount (no error boundary + composer textbox present) — it does **not** exercise Enter/send.

| Incident | Broken identifier | Symptom |
|---|---|---|
| Same-day tip-forward `#1407` union | `canViewAgentTerminal` in `SessionChat.tsx` | Every session route error-boundary |
| Tip-forward absorb `64a116f47` | `restoredIntent` / `resetPendingSendIntent` in `HappyComposer.tsx` | Composer Enter/send no-op; `ReferenceError` in dist (`index-CtoMYV9e.js`). Fix: `de78a3650` |

**Rules:**

1. **Heal-required unions:** any tip-forward / layer merge that touches `HappyComposer.tsx` send path (`pendingSendIntentRef`, `restoredIntent`, `flushAndSend`) or `SessionChat.tsx` terminal overlay (`canViewAgentTerminal`, `DragDropZone` nesting) must keep **both** the consume site and the declaration. Prefer taking the fuller upstream send-intent block over a partial HEAD stub.
2. **Rebuild fails closed:** `verify-happycomposer-bindings.mjs` runs from `hapi-driver-build-web`, `verify-soup-web-dist`, and `hapi-soup-hotfiles-check` — unbound `restoredIntent` / `resetPendingSendIntent` / `canViewAgentTerminal` → rebuild exits non-zero before dogfood ships.
3. Soup-heal `scripts/tooling/soup-heals/101-happycomposer-restored-intent.patch` re-applies the send-intent declaration block if a later absorb drops it again.
4. **Send smoke (mandatory):** `hapi-session-send-smoke` runs after open-smoke in the build gate — types a probe string, clicks Send and presses Enter, fails on `ReferenceError` / unbound identifiers / Show Error. Message POSTs are aborted so live agents are not yanked. Source binding check (`verify-happycomposer-bindings.mjs`) is the fast pre-build kill-criterion; send smoke is the dogfood kill-criterion.

### Re-thin bases (2026-07-29 — awareness remat)

Remat does **not** merge onto `origin/driver/integration`. It builds on **`driver/integration-wip`** in the remat worktree from `upstream/main` + layers, then promotes the live tip only on success. A tip that `merge-tree`s clean vs yesterday’s published `driver/integration` can still explode (100+ files) against today’s intermediate.

| Thin onto | When |
|---|---|
| `upstream/main` + feature-only delta | Default for soup/feature layers |
| Exact SHA Meta pastes after a failed remat (e.g. `Merge … cursor-picker-ios-nested` tip just before your layer) | One-shot recovery — that SHA is **run-local**; next remat may mint a different hash with the same subject line |
| `origin/driver/integration` | **Never** as the re-thin base (incident: Peer `b30cf5c0` / `driver/github-pr-awareness`) |

### Remat conflicts on `playwright.config.ts` — do not push fork tooling onto product tips (2026-07-28)

Soup layers often carry fork peer-stack Playwright config (`HAPI_PEER_WEB_URL`, annotated-video, …). Upstream-bound product tips must stay simple (at most `testIgnore: ['**/peer/**']`). See [`peer-stack.md` § Upstream PR worktree](./peer-stack.md#upstream-pr-worktree--fork-tooling-read-this) and § Meta remat.

| Remat conflict on | Meta must |
|---|---|
| `playwright.config.ts` | Keep **soup/fork** peer-stack file in driver; take only tip deltas that are product-relevant (`testIgnore`). Leave tip alone — **no** “absorb the playwright.config union” ping when the union includes `scripts/dev/*` fork imports. |
| Product source (`web/` / `hub/` / …) | Still ask the owning peer to fix the **branch tip** (thin / rebase). |

Incident: Meta asked Peer #1215 to absorb a rerere union → tip shipped annotated-video onto an upstreamable branch; reverted. Dogfood does not require product tips to own soup Playwright config.

**Stale state** (process died without releasing): `hapi-driver-status` prints `STALE pid=N (dead)` and the exact `rm` to clear the lock. The status file self-heals on the next successful run.

### Stale soup merge-tips (FCM / PushNotificationChannel)

Some manifest layers are **integration merge-tips** (`soup/cursor-model-error-fcm-bridge`, old `fix/soup-codex-sse-metadata-collision`, etc.) — branches created by merging two features once, then left to rot while lower layers evolve.

**Symptom (historical, pre-#803):** every `hapi-driver-rebuild` fought `hub/src/push/pushNotificationChannel.test.ts` — a fat FCM merge-tip still carried the deleted **`NativeFallbackProbe` 5th constructor arg** while lower FCM (`feat/companion-fcm-push-api`, now upstream #803) had the modern **per-dispatch `NotificationSendContext`** API (`8f870516`).

**Rule:** a soup layer must be either a **single-feature branch** rebased onto upstream/main, or a **thin delta** (one cherry-pick) on top of the base it depends on — never a fat merge of an older copy of files a lower layer (or upstream) already owns. Post-#803, `soup/cursor-model-error-fcm-bridge` is **sendModelError-only on `upstream/main`** (imports `modelErrorCopy` from later detect/`#878` layers).

**FCM bridge refresh (when push tests conflict again):**

```bash
cd ~/coding/hapi/worktrees/cursor-model-error-fcm-bridge
git fetch upstream main
git reset --hard upstream/main   # post-#803 FCM already on main
git cherry-pick d1c4294a3        # sendModelError only (or e2d5a294c / historically 64583aa7)
```

Do **not** fix this ad hoc in `~/coding/hapi/driver` during rebuild — fix the **branch tip**, then rebuild.

### Layer collisions (shared hot files)

Some files are merged by **every** layer that touches them; **last layer wins** per hunk — there is no automatic union.

| Hot file | Typical collision |
|---|---|
| `hub/src/sync/rpcGateway.ts` | Later layer re-merges for cursor/model work; drops RPC methods an **earlier** layer added |
| `hub/src/sync/syncEngine.ts` | May keep calls via a union repair layer (`fix/soup-sync-engine-collision`) while `rpcGateway` lost the method |
| `hub/src/web/routes/machines.ts` | REST route dropped while `syncEngine` + web client still reference it |
| `web/src/components/MarkdownRenderer.tsx` | Standalone markdown cast fixes overwritten |

**Symptom:** `hapi-driver-rebuild --verify` red on homelab/guest even though feature branches typecheck clean in isolation.

**Fix pattern (2026-07-04):** add a **thin collision-repair layer** on top of the manifest — do not hand-edit `~/coding/hapi/driver`:

- `fix/soup-codex-sessions-rpc-collision` — restore `listCodexSessionsForMachine` + route
- `fix/soup-markdown-standalone-cast` — restore react-markdown component casts
- `fix/soup-sync-engine-collision` — overseer + scratchlist union on `syncEngine`

**Prevention:** `hapi-driver-rebuild --verify` runs `hapi-soup-hotfiles-check.mjs` (syncEngine calls ⊆ rpcGateway methods). When adding a layer that edits hot files, comment in the manifest which symbols must survive lower layers.

### Soup-critical route mounts (server.ts remount loss)

**Class:** tip-forward absorb / heal warn-skip drops soup-only `app.route(...)` mounts from `hub/src/web/server.ts` while the route module file remains. Observed casualties: `/api/features` (heal 99), system-events/inbox/overseer (heal 100 restore), `/cli/upgrade/cli-artifact` (heal 100 remount-upgrade — 2026-08-07 fleet toasts served SPA `index.html` as the binary).

**Gate:** `hapi-driver-rebuild` always runs `hapi-soup-route-mounts-check.mjs` on the remat WIP **after heals, before promote**. If the route module exists, `server.ts` must call the matching `create*Routes(` factory. Fail closed + remat hold (same as heal_fail). Also chained from `hapi-soup-hotfiles-check` under `--verify`.

**When you add a soup-only HTTP surface:** append a row to `REQUIRED_IF_MODULE_PRESENT` in that script and land a numbered `soup-heals/*.patch` remount. Do not rely on heals alone under tip-forward warn-skip.

**Guest migration (oos-linux):** oos-linux is now the **canonical soup host**. Promote layers by editing manifest on the guest, then `hapi-driver-rebuild --build-web --verify` **on oos-linux** — do not `sync-oos-hapi-driver.sh` homelab→guest after a guest-only rebuild (overwrites composed soup). Homelab manifest is legacy reference only.

**Bypass** (testing only): `HAPI_SKIP_DRIVER_LOCK=1`. Skips both flock and status writes; collisions corrupt the driver tree.

**Why no hub API route?** The hub may be down *during* a switch — exactly when status is most wanted. File-backed status is readable when the hub is dead.

### Patient restarts (don't yank live agents)

`hapi-use-worktree` and `hapi-restart-hub` are **patient by default**: they poll `hapi-sessions-health.sh` for `WORKING` sessions and wait until effective WORKING reaches 0 before tearing the hub down. **Default is no auto-timeout** (`HAPI_PATIENT_TIMEOUT=0`). A positive timeout **fails closed** (exit 75, no restart/switch) — it does **not** yank. Only `--impatient` (TTY-gated) proceeds with WORKING>0.

#### Watching a restart blocks the restart

The drain self-exempts **only the caller** (one subtracted from the WORKING count). Any *other* session polling in a loop — a meta watcher tailing `driver-status.json`, a peer checking whether the hub pid flipped — stays `WORKING` for as long as its turn runs, and the patient drain waits on it. Two agents watching each other can hold a restart open indefinitely while both report "still blocked".

If you are not the one running `hapi-restart-hub`:

- **Park.** End your turn and wait to be pinged. Do not open a turn just to check state.
- If you must observe, take one snapshot and end the turn — no `sleep`/poll loops.
- Before escalating "the restart is stuck", read the WORKING list (`scripts/hapi-sessions-health.sh --json`) and check whether you are on it.

Observed 2026-07-25: soup rebuild went green at `10:10:30Z` but the hub stayed 17h old because the meta watcher was polling for the pid flip and counted toward the drain it was waiting on.

### Hub restart must not cascade-archive the fleet (KillMode)

**What you saw** ("every session archived after hub reboot") is not destiny and not a missing restore bridge. It is systemd killing the runner **cgroup**.

- Runner already spawns agents with `detached: true` and does **not** kill children on its own shutdown (`cli/src/runner/run.ts`).
- `detached: true` escapes the TTY / session — **not** the systemd cgroup.
- Default `KillMode=control-group` → `systemctl restart hapi-runner` SIGTERMs every agent in the unit → each agent archives itself (`User terminated`). Patient drain only waits for WORKING; **idle** sessions still die.
- Upstream closed this as [tiann/hapi#915](https://github.com/tiann/hapi/issues/915) via docs `KillMode=process` (PR #928). Proxmox already had it; **oos-linux still had `KillMode=control-group` until 2026-07-24**.

### Tier-1 primary-hub package (reinstall / new hub host)

Proxmox accumulated months of hardening; oos cutover missed most of it. **Do not copy the whole proxmox stack** - cutover/artifact drop-ins are anti-primary. Install the Tier-1 package instead:

```bash
sudo bash scripts/tooling/install-hapi-systemd-units.sh --profile primary-soup
bash scripts/tooling/verify-hapi-systemd-units.sh
# then (or --restart):
hapi-restart-hub
```

Canon: [`systemd-install.md`](./systemd-install.md). Drop-ins only (base units already present): `install-hapi-primary-hub-tier1.sh`.

| Piece | Effect |
|-------|--------|
| `10-resilience.conf.in` | `Restart=always`, burst limits, `KillMode=process`, `HAPI_DISABLE_VERSION_HANDOFF=1`, `ExecStartPre=runner stop`. **Rendered per host** — the stop command must be valid locally, so the installer resolves it (`--runner-bin` / `--runner-stop-cmd` / auto-detect) and fails closed rather than installing one that cannot run |
| `90-oom-protect-hub.conf` | hub `OOMScoreAdjust=-1000` (earlyoom must not murder hub) |
| `90-oom-protect-runner.conf` | runner explicit `0` (never -1000 - agents inherit) |
| `hapi-runner-watchdog.{service,timer}` | 60s probe; restarts runner unit if machine drops off hub |
| `hapi-watchdog` sudoers + protect/wrapper | NOPASSWD runner restart; hub stop/restart still blocked |

Sources: `scripts/tooling/systemd/`, `scripts/tooling/sudoers/`. Unit names auto-detect (`hapi-*-oos` vs `hapi-*`).

#### Anti-primary / footgun — do NOT port these to the active hub

**Naming trap:** `cutover-oos*` means "oos is primary; **this host is demoted**." It is not a hardening package the primary is missing. After cutover drift, agents often re-pitch "copy everything proxmox has onto oos." That is wrong for the items below — they are **anti-primary by design**. Re-pitching them = failing the next review.

| Proxmox-only item | Why it must stay off primary (oos) |
|---|---|
| `hapi-hub.service.d/cutover-oos.conf` (+ `cutover-oos-hub-only.conf`) | `ConditionPathExists=!/etc/hapi/homelab-hub-forbidden` + `Restart=no`. Purpose: refuse to run a **second** hub on the old host. On primary that is "please stay down if a sentinel appears" + disable crash restart — opposite of Tier-1 `Restart=always`. |
| `/etc/hapi/homelab-hub-forbidden` | Empty sentinel that **blocks hub activation**. Correct on secondary; on primary it is a landmine (one accidental `touch` = no hub). |
| Runner `cutover-oos.conf` (`HAPI_API_URL=https://hapi-gc-oos.forest-adder.ts.net`) | Points a **secondary** runner at the remote primary. Oos already uses `http://127.0.0.1:3006`. Copying the remote URL onto the hub host is self-talk over Tailscale for no reason. |
| `30-soup-artifact.conf` (`ExecStart=~/.hapi/bin/hapi-<semver>`) | Temporary **stock binary** bridge when secondary `driver/cli` is stale. **Not soup** (no manifest layers). Primary *is* the soup kitchen — this drop-in would drop every layer and recreate the 2026-07-23 version-skew / Pi RPC class of bug on the wrong host. Remove on secondary once `hapi-runner-from-active` + rematerialized soup is current. |

**Falsification (before you "just port it"):**

1. If cutover belonged on primary, starting `hapi-hub` on proxmox after deleting the sentinel would be fine. It is not — two hubs = split brain. The conf exists to make that **impossible**.
2. If artifact belonged on primary, oos dogfood would deliberately run stock `~/.hapi/bin/hapi-*` instead of soup. It must not.

**Not a Tier-1 gap either (already elsewhere):**

- **Hub DB backups** — live oos DB is protected from **homelab** via `protect-oos-hapi-state.sh` (4x daily sqlite archive + ZFS snap). Proxmox `backup-hapi.timer` is Tier C (runner/secrets borg) post-migration — do not install that unit on oos as if the hub DB still lived under `~/.hapi`.
- **earlyoom + jellyfin prefer lists** — host/estate memory policy, optional on oos separately; hub already has `OOMScoreAdjust=-1000`. Not cutover baggage.
- **Primary-shaped follow-ups** (OK to discuss): `ExecStart` → `hapi-runner-from-active`; plain earlyoom on oos without media prefer lists.

Canonical inventory + install path: [`coding-estate-migration.md`](./coding-estate-migration.md) § New primary hub host.

**Kill-criterion after install + restart:** archived session count unchanged; live runner env has `HAPI_DISABLE_VERSION_HANDOFF=1`; hub `/proc/$pid/oom_score_adj` is `-1000`; `systemctl is-enabled hapi-runner-watchdog.timer`.

**Local KillMode-only fix (superseded by Tier-1):** drop-in at `hapi-runner-oos.service.d/killmode-process.conf` - redundant once `10-resilience` is present.

**What survives after the fix:**

| Bounce | Expectation |
|--------|-------------|
| `hapi-restart-hub --no-runner` | Hub only. Runner + agents stay up; socket.io reconnects. Prefer this when only hub code changed. |
| `hapi-restart-hub` (hub+runner) with `KillMode=process` | Runner PID dies; **agents stay**; new runner re-attaches (Tier B: `feat/tier-b-reattach-orphan-runner-children` in soup). |
| `KillMode=control-group` (old oos) | Entire fleet archives. Bad. |

**Not the primary fix:** a "reopen everything after restart" sweep. That papers over cgroup murder, doubles spawn cost, and races mid-turn. Keep reopen for true crashes / intentional archives (`POST /sessions/:id/reopen`). If you still want a recovery script for past cascade incidents, say so - cheap to add, but it is recovery, not architecture.

**Friction / kill-criterion for claiming "restarts are safe":** after next intentional `hapi-restart-hub`, count of `lifecycleState=archived` must be unchanged (modulo deliberate archives). If the fleet archives again, KillMode did not stick or something else is in the cgroup path - stop and fix before more soup waves.

See [`docs/plans/2026-07-20-patient-drain-v2-restart-queued.md`](../plans/2026-07-20-patient-drain-v2-restart-queued.md) for restart-queued / no-new-turns (Phase 1+) and WORKING-probe fixes.

**Never do this:**

```bash
sudo systemctl restart hapi-hub.service           # kills mid-turn agents (wrong unit on oos-linux too)
sudo systemctl restart hapi-hub-oos.service       # same — use the wrapper
```

**Always do this:**

```bash
hapi-restart-hub              # bounce hub + runner, patient
hapi-restart-hub --no-runner  # bounce hub only
hapi-use-worktree <path>      # stack switch, patient
```

**Tuning:**

| Env / flag | Default | Effect |
|-----------|---------|--------|
| `--impatient` | off | Skip drain. Restart now. Use when the hub is hung. TTY-gated for agents. |
| `HAPI_IMPATIENT=1` | off | Same, via env. For non-interactive watchdogs (needs `HAPI_IMPATIENT_BATCH=1` without TTY). |
| `HAPI_PATIENT_TIMEOUT=<sec>` | **0** (wait forever) | If >0, fail closed on expiry — **do not** restart with WORKING>0. |
| `HAPI_PATIENT_INTERVAL=<sec>` | 30 | Poll cadence. |

If WORKING never clears, the problem is sticky/false WORKING or new turns keeping the fleet busy — fix the probe or land restart-queued (plan above), do not reintroduce timeout-yank.

---

### DB schema jiu-jitsu (auto-handled, 2026-06-01)

The hub's SQLite store has **forward step-migrations only** (v1 -> v2 -> ... -> N). When the manifest changes the effective SCHEMA_VERSION, the live DB (auto: `/var/lib/hapi/hapi.db` on oos-linux, else `~/.hapi/hapi.db`) must match the target tree before hub boot:

- **Adding a schema-bumping layer (e.g. `feat/android-wear-companion` v9 -> v10):** automatic. Hub boots, `stepMigrations[N]` runs, DB ratchets forward. Nothing to do.
- **Removing one (rolling back to upstream/main; v10 -> v9):** the hub code has no down-migrations. `hapi-driver-db-prep.sh` auto-invokes from `hapi-use-worktree`, backs up the DB (timestamped `<db>.bak.pre-activate-<UTC>`), and applies known reverse SQL.

**Known reverse transitions** (extend `apply_downgrade_step()` in `scripts/tooling/hapi-driver-db-prep.sh` when a new bump lands):

| Direction | Effect | Data loss |
|-----------|--------|-----------|
| v10 -> v9 | DROP TABLE `fcm_devices` + 2 indexes (introduced by `feat/android-wear-companion`) | FCM device registrations gone from live DB; preserved in backup; Android companion re-registers on next launch |

**Bypass** (not recommended): `HAPI_SKIP_DB_PREP=1 hapi-use-worktree ...`. This restores the old behavior (raw `systemctl restart`) and you eat the hub-crash-on-schema-mismatch if you're going backward.

---

## First-time setup

```bash
# Recipe: edit config/driver-manifest.yaml in the fork (commit on main).
# Optional runtime mirror for tools that still read ~/.config:
scripts/tooling/hapi-manifest-mirror-to-config.sh

hapi-driver-rebuild --build-web --verify
hapi-verify-web-dist
hapi-restart-hub
```

Primary mirror:

```bash
cd ~/coding/hapi && git checkout main && git merge --ff-only upstream/main
ln -sfn ~/coding/hapi ~/coding/hapi-main
```

Move an existing feature branch off primary into its own worktree before switching primary to `main`:

```bash
hapi-worktree-create pluggable-voice --branch feat/pluggable-voice-backend
cd ~/coding/hapi && git checkout main
```

## Runner currency — from-source zones

**An enabled systemd timer or unit is not proof a currency path is live.** Verify
the `ExecStart` path exists on the active branch (`main`), or treat the
mechanism as dead.

That is not hypothetical. `hapi-stars-watch-poll.timer` was enabled and visible
in `systemctl` for thirteen days while `ExecStart` pointed at
`scripts/hapi/stars-watch-poll.sh` — a file that has never existed on
`main`. It lives only on the unmerged branch `feat/github-stars-watcher`
([server-setup#171](https://github.com/heavygee/server-setup/pull/171)). The
units were installed while that branch was checked out, the branch never
landed, and the timer ENOENT'd every 20 minutes from then on. Green `systemctl`
chrome read as "mechanism is live"; nothing contradicted it unless you read the
logs.

Consequence: `hapi-runner-stars.service` sat on its 2026-11-03 boot at CLI
0.31.6 while the soup tree moved to 0.35.0, and surfaced to the operator only
as a skew banner with both actions greyed out.

**How currency actually works for these runners.** A from-source zone runner
(`WorkingDirectory=.../driver/cli`, `ExecStart` naming `src/index.ts`) has no
artifact to swap — its version is whatever the tree held at process start, so
its only upgrade is a **service re-exec**:

- They stay on `HAPI_DISABLE_VERSION_HANDOFF=1` deliberately. Hub Upgrade would
  install bytes systemd never runs. This is policy, not an oversight, and is
  **not** a reason to suppress their skew from the banner.
- Currency comes from re-exec: a dedicated poll (once #171 lands) or the
  freshness sweep in `hapi-runner-watchdog.sh`, which restarts any from-source
  runner whose start time predates the newest `hub/ cli/ shared/` commit.
- A runner that also sets `HAPI_RUNNER_SUPERVISED=1` additionally unlocks the
  banner's Restart button; without it the hub refuses, because
  `versionHandoffDisabled` alone is not proof a supervisor will relaunch.

`hapi-stars-watch-poll.timer` is **disabled as of 2026-11-16** — ops hygiene
only. PR #171 stays open; landing or closing it is an operator call. Re-enable
the timer once #171 is on `main` and the script path exists.

### Binary-only pets cannot show release notes (instrument contract gap)

`offer.releaseNotes` has exactly one source: `soupTipToUpgradeOffer()`, reached
only when `readPublishedSoupTip()` finds a materialised tip under
`soup-artifacts/<tag>/`. No other offer path sets it — not npm, not a bare
`hub-artifact` offer. **A hub with no local tip tree cannot display notes no
matter what is published**, and the banner then renders
`runner.skew.banner.whatsNewEmpty`: *"No release notes published for this tip
yet."*

That message is misleading in exactly the case it fires. It reads as a
publishing failure and points at the foundry and GitHub; the actual condition
is "this hub has nowhere local to read notes from". On 2026-11-12..17 that
wording sent several days of investigation to the publishing side — notes were
correct in the `hapi-fleet` manifest the whole time — while the real gap sat on
the consuming host.

**Who this hits.** Externally-managed *instrument* hosts — any host where a
config-management layer owns which build is installed. They install the sealed
`hapi-fleet` **binary** with `HAPI_UPGRADE_CHANNEL=off` and no
`HAPI_UPSTREAM_SEAL_URL`. Their updater swaps the `hapi` binary on `PATH` and
never materialises `soup-artifacts/<tip>/`. They are fleet members by binary,
not by seal subscription, so the overlay that carries notes never applies.
Shipping a corrected consumer binary does not help them — there is still no tip
tree to read.

**Therefore:** sealing again can never fix such a host's banner. Either the
consuming host gains tip metadata (its installer stages the manifest alongside
the binary), or the offer path stops depending on `soup-artifacts` for hosts
whose channel is `off` — e.g. the tag and notes embedded in the binary at build
time, as `hub/src/web/embeddedAssets.generated.ts` already does for web assets.

Tracked as **heavygee/hapi#335**; site-neutral triage steps in
[`fleet-release-notes-missing.md`](./fleet-release-notes-missing.md).

This side owns: correct notes in the published manifest, and any product change
to the offer path. The deploying side owns: on-box verification and its own
install role.

## KNOWN DEFECT — a deferred web swap skips the dogfood gates and pre-dates the publish

**Status: open as of 2026-12-07. Measured, not theorised. Needs an operator decision
because the fix changes promote semantics.**

When a remat changes `hub/`, `cli/` or `shared/`, `driver_remat_needs_hub_restart`
sets `HAPI_WEB_SWAP_DEFER=1` and the web bundle is built into `web/dist.next`
rather than swapped (`hapi-driver-rebuild.sh:638-644`). That deferral exists for a
good reason — it avoids the 2026-09-11 split-deploy cliff where new web gates on
hub API fields the old hub does not yet serve. Two consequences are not intended:

**1. The dogfood gates are skipped, not deferred.** `hapi-driver-rebuild.sh:654`
prints `web/dist verify + session-open-smoke deferred until post-restart swap` and
then simply does not run them. Nothing runs them after the restart either — the
restart wrapper completes the swap (`hapi-restart-hub.sh:375` →
`build_web_finish_deferred_swap`) but runs no gates. So on any hub/cli/shared
remat, which is most of them, the promote ships with **no web/dist verify and
neither session smoke**. Measured on remat34 (tip `83a55ff4e`): suites all green,
zero dogfood gates run. I ran all three by hand afterwards and they passed, but
nothing in the pipeline would have caught it if they hadn't.

This matters more than it looks: the two session smokes were themselves broken all
of 2026-12-07 (loose `:has-text("Sign In")` locator, fixed in `3df3f7823`). A gate
that is skipped on the common path is a gate whose breakage stays invisible.

**2. ~~The fleet artifact is published from the PRE-swap tree.~~ RETRACTED
2026-12-07 — asserted from line-number ordering, then measured false.**

The claim was: publish happens at `hapi-driver-rebuild.sh:825` while the deferred
swap completes later inside the restart, so the artifact would embed the
**previous** web bundle under the **new** tip's tag. The ordering is real; the
conclusion was wrong.

Tested on remat37 (tip `8623917f1`) — exactly the case the original note called
unexercised: a deferred swap where the layer DID change production web source.
Discriminators were three i18n keys present at `8623917f1` and absent at
`83a55ff4e` (`sessions.issueChip.openOnBoard`, `boards.detail.editTitle`,
`boards.detail.editBody`). All three appear in the published binary
(`/var/lib/hapi/soup-artifacts/hapi-soup-v2026.12.07-8623917/linux-x64-baseline/hapi`),
4 matches each, alongside a both-tips positive control (`login.submit`, 5 matches).
The artifact carries the NEW web.

Why: `build_web_atomic` regenerates `embeddedAssets.generated.ts` from the fresh
build **before** deferring — remat37 log line 524 precedes the "swap deferred"
message at line 525. The deferral only holds back the on-disk `web/dist` the
running hub serves; the embedded assets the compiled artifact uses were already
written from `dist.next`. There is no window in which the artifact can embed the
old bundle.

Two methodological notes, since this put a wrong entry in canon for three hours:
- A plausible mechanism plus correct ordering is not evidence. I had both and was
  still wrong, because I never checked where the embedded assets were sourced from.
- My first attempt at the test was invalid: `boards.boardSwitcher.label` exists in
  BOTH tips (its *value* changed, so it shows as `+` in a diff) and would have
  "confirmed" whichever answer I was looking for. A discriminator has to be
  verified absent from the old side before it can prove anything about the new.

The local dogfood hub was never exposed either way: it runs from source, and
`hub/src/web/server.ts:629` only loads embedded assets when `isBunCompiled()`.

**Why this is not a quick fix.** The obvious repair — run the gates after the
restart — breaks the atomic-remat contract. Today a failing gate calls
`remat_rollback_live_tip` and the tip never serves. After a restart the hub is
already serving the new tip, so a post-restart gate failure would have to roll
back *and* restart again, with the dogfood browser having already seen the new
bundle. That is a real semantic change and wants deciding rather than patching.

Options, cheapest first:
- **(a) Publish after the swap.** Move the single-exe publish to after the restart
  completes. Fixes defect 2 only; contained but reorders the critical path.
- **(b) Refuse to publish while a swap is pending** (marker
  `web/dist.next/.hapi-deferred-swap.json` exists), directing to
  `hapi-soup-publish-single-exe` afterwards. Cannot ship a wrong artifact; costs a
  manual step on the common path, and "nothing was published" has its own silent
  failure history (see the warning at `hapi-driver-rebuild.sh:789`).
- **(c) Run the deferred gates post-restart with restart-on-failure rollback.**
  Fixes defect 1 properly; needs the semantics above settled first.
- **(d) Gate only on whether production web source actually changed.** Defect 2
  cannot bite when no bundled web file changed, which is why remat34 was safe — a
  check for changed non-test `web/src` files would narrow the problem to the cases
  that can really fail.

Until this is decided: **after any remat that reports `deferring web/dist swap`,
run `hapi-verify-web-dist`, `hapi-session-open-smoke` and `hapi-session-send-smoke`
by hand against the live hub.** That is the whole workaround — defect 1 is the only
live one.

Do NOT treat the published artifact as suspect; an earlier version of this section
said to, and that advice was retracted above after measurement. The artifact
embeds the new web even when the swap defers.

Done twice on 2026-12-07 (tips `83a55ff4e` and `8623917f1`): all three gates green
by hand both times, so no promote has actually shipped an unverified web bundle —
but nothing in the pipeline would have told us if one had.

**Which "is it serving?" test applies depends on what the tip changed.** The
deferral fires on hub/cli/shared changes, so the two cases separate cleanly:

- **Tip changes hub/cli/shared** → the running process is the tell. Compare the
  hub process start time against the tip's commit time; a process that predates
  the tip cannot be running it, no matter how green the rebuild log looks. This is
  the check `028d0a86` caught me failing on 2026-12-07, when I reported `22a46ba6f`
  as live while the hub had started 14 minutes before that tip existed.
- **Tip changes only `web/`** → the BUNDLE is the tell, not the process. The hub
  serves web from disk (`hub/src/web/server.ts:629` only loads embedded assets when
  `isBunCompiled()`), so an older hub process still serves a newly swapped bundle.
  Check `web/dist` mtime against the tip's commit time. Verified on tip
  `0be16487b` (web-only, 0 hub/cli/shared files): hub pid started 12:48:25, tip
  committed 13:17:50, bundle swapped 13:27:05 — fully serving despite the process
  predating the tip by half an hour.

Applying the process-age test to a web-only tip produces a false "not serving" and
invites a pointless restart. Check what the tip touched first.

### An unattributed writer published stale-source web over a landed fix (2026-12-09)

The build stamp is the ONLY thing that caught this. That is the argument for making
`.hapi-build-meta.json` mandatory rather than best-effort.

Sequence, during the #381 banner-dedupe remat:

```
13:12:28  remat promotes tip 070504f8e
13:13:09  its web build -> dist.next   index sha 8b31055eef867d59
13:26:52  SOMETHING builds + swaps into dist, UNSTAMPED
                                       index sha 7d27fa4453e32934
13:35:20  owner re-runs hapi-driver-build-web -> dist   8b31055eef867d59  (stamped)
```

Evidence that the 13:26 bundle was built from DIFFERENT source, not merely a
different build of the same source — this is the part that needed a premise:

- the build is deterministic here. Two independent builds of 070504f8e (13:13 and
  13:35) produced the SAME index sha. Without that, differing hashes prove nothing,
  and an earlier claim of mine asserted "not your build" before establishing it.
- the 13:26 bundle has a different sha, but the SAME 98 chunk base names with none
  added or removed — a content delta without a module-graph change, which is the
  shape of #381's `App.tsx` deletion. So it looks like pre-#381 web.
- it was built fresh at 13:26:52, NOT an orphaned `dist.next` from the previous
  night's deferred swap (those inner mtimes would read 12-08 23:23). That
  hypothesis is dead.

**The writer is unidentified.** Do not assume it was the remat: the remat's own
build is accounted for at 13:13.

Why it matters: an unstamped swap of stale-source web into the live `dist` is how a
landed fix silently stops being served, and the natural reading downstream is "the
fix did not work" rather than "the bundle is not from that tip". `verify-web-dist`
caught it only because the stamp was ABSENT; had the writer stamped it with
whatever it built, the gate would have passed and nobody would have looked.

Queue item: make the stamp mandatory (fail the swap without one) and record
`driverHead` in it, so a stale-source publish is detectable rather than inferable.
`dist.prev` held the evidence and is overwritten by the next swap, so the hashes
above are recorded here deliberately — they are perishable.

#### RESOLVED (2026-12-09, same day): the writer was the artifact publisher

The "unattributed writer" above is identified, and the entry before this one is
superseded. No unknown actor: **the soup-artifact publisher rebuilds web into the
live `dist` with a raw vite build, after the gates have verified a different
bundle.**

Proof from the build script rather than inference:

```
build:single-exe:all = bun run download:tunwg && bun run build:web && ...
build:web            = cd web && bun run build        <- raw vite, straight into web/dist
```

`build:web` bypasses `build_web_atomic` completely, so it performs no atomic swap
and writes no `.hapi-build-meta.json`. Observed order within one remat
(log remat2857-window3, tip 8de3a3a1d):

```
line  527  vite build (the remat's own, via build_web_atomic)
line  549  verify-soup-web-dist OK          <- gate verifies THAT bundle
line  554  session-open-smoke OK
line  558  session-send-smoke OK
line 4131  soup-artifact: dist-exe tip stamp stale — rebuilding
line 4132  running bun build:single-exe:all
line 4146  vite build again  ->  overwrites driver/web/dist, UNSTAMPED
      dist inner-build 14:41:11, stamp NO, gate now FAILS
```

Consequences, which are systematic rather than occasional:

1. after ANY remat that publishes an artifact, the live `dist` is the publisher's
   rebuild, not the bundle the gates attested, and carries no stamp
2. `hapi-verify-web-dist` therefore FAILS immediately after a successful remat —
   so the gate's red is expected noise here, which is the worst thing a gate can
   become
3. the served bundle is probably equivalent (same source, same tip) but is NOT
   the attested one, and in the #381 round the two had different content hashes,
   so "probably" is as far as this goes

Fix options, in preference order: have the publisher's web step go through
`build_web_atomic` so it stamps and swaps; or re-stamp `dist` after the publisher
runs; or build the artifact's web into a scratch dir so it never touches the live
`dist`. The third is cleanest — the artifact needs a bundle to embed, not to
publish.

Retraction: the previous entry says "the writer is unidentified. Do not assume it
was the remat". That was correct caution with the evidence I had, and it is now
wrong — it WAS the remat, in its publish stage, which is why no external writer
was ever found.

### A conflict resolution containing a TEMPORARY statement is a rerere landmine

Flagging an unresolvable conflict instead of guessing is right — it is how the
#358-vs-#383 contradiction reached its owner and got settled in code rather than
by a merge decision. But if the resolution embeds a temporary statement
("UNRECONCILED — owner to settle"), rerere records it as THE answer for that
conflict and will replay it over the real answer once the owner writes one. No
conflict is shown. Canon silently reverts to the placeholder.

Observed 2026-12-10: the owner wrote the resolved semantics on fork main
(`da3bcfd53`), while the soup tip still carried the placeholder banner, and
rerere held a recorded postimage of it. The next remat would have merged their
text into the tip, hit the same conflict hash, and auto-applied the placeholder.

**Find it (read-only, no merge needed):**

```
grep -rl '<the placeholder text>' .git/rr-cache
# -> .git/rr-cache/<conflict-id>/postimage
ls -la .git/rr-cache/<conflict-id>/        # preimage + postimage, dated
```

`git rerere forget <path>` only works with the conflict in progress, which you
will not have outside a remat — and a trial merge against the soup is
guard-refused. Grepping rr-cache locates the entry without either.

**Clear it:** back up the postimage, then remove the entry directory. The
conflict then surfaces normally on the next remat and gets resolved against
current reality. Deleting one entry is low-risk: it only means that single
conflict is no longer auto-resolved.

**So the rule:** when you flag rather than decide, the flag needs an expiry plan.
"The owner will edit fork main" is not sufficient, because a merge cache
outranks them. Either clear the rr-cache entry when the flag is resolved, or do
not put a time-limited claim inside a recorded resolution.

## A web-build failure holds the whole fleet — and re-running it may test a DIFFERENT TREE

`hapi-driver-build-web` failing sets a remat escalation hold, which blocks
**every** agent from remat / promote / build-web until the Meta remat owner clears
it. So one agent's build failure costs the fleet.

### 2026-12-18T00:15Z — and the diagnosis I got wrong

Hold set with reason `web build failed`. I re-ran the build as hold owner; it
completed clean (82 modules, 137 precache entries, 184 embedded assets, bundle
swapped), so I cleared the hold and recorded the failure as an unexplained
transient, with concurrent local-CI load (16 processes, load average 15.85) as the
likely suspect.

**That was wrong.** The caller then disclosed the real cause: their density soup
**retip dropped `sessionRowRefChips` and `shouldStackIssueAndPr`, which
`SessionList` still imports.** A genuine missing-export defect, nothing to do with
load.

**Why my re-run "passed": it built a different tree.** Their broken retip was never
committed to the live tip, so by the time I looked, both the remat WIP and the
driver worktree were back at `f608c9408` — where both symbols are exported *and*
imported, so it builds fine. I even observed that both trees were clean at the live
tip and read it as *"no compose happened, nothing to roll back"*. The correct
reading was **"the tree that failed is not here — I am about to measure something
else."**

### The rule

**Before re-running a failed build to diagnose it, establish that you are running
against the same input.** Check what the caller actually built, not what the
worktree currently holds:

```bash
git -C <remat_wt> rev-parse HEAD          # is this the tip that failed?
git -C <remat_wt> status --porcelain      # was the failing state uncommitted?
```

A clean worktree at the live tip after a reported failure is **evidence the failing
state is gone**, not evidence it was transient. Load-average and preflight figures
are worth recording but cannot distinguish "environment" from "I rebuilt the wrong
thing".

What the caller did right, and what to repeat: **escalate rather than retry**, and
then **disclose the cause once known** — their follow-up is the only reason this
entry is accurate instead of a plausible fiction about contention.

## A thin retip cut against an older base silently reverts shared files

**The single most expensive soup failure of 2026-12-17/18: one bad cut, three
different gates, four remat holds, and none of the holds named the real cause.**

A thin tip is cut as "my change vs some base". If that base is older than current
soup, merging the tip does not just add the change — it **reverts every shared
file the tip touches** to the older content, silently dropping whatever soup added
in between. The layer author sees their own diff and it looks correct.

### Why it reads as three unrelated bugs

Each revert surfaced at a *different* gate, in sequence, so each looked new:

| Attempt | Gate that caught it | What the cut had reverted |
|---|---|---|
| 1 | `verify-soup-web-dist` | `sessionRowRefChips`, `shouldStackIssueAndPr` (SessionList still imported them) |
| 2 | `typecheck` | `showIssueChip` on SessionRowSummary, `TFunc` from relativeTime |
| 3 | `tests` (25 failures) | `formatRelativeTime`'s months / almost-one-year buckets |

The gates were working. The *diagnosis* kept restarting, because the symptom
changed identity each round while the cause never did. Measured each time by
comparing symbol counts against the last `--verify`-green tip:

```bash
for ref in <last-verify-green> <live-tip> <your-tip>; do
  git show $ref:web/src/lib/relativeTime.ts | grep -c TFunc
done
```

A count that is **high on the green tip and 0 on yours** is a revert, not a
missing feature.

### Prevention (from the layer author's own post-mortem, 2026-12-18)

- **Union-retip against the last `--verify`-green tip**, never against live soup —
  live soup may itself be unverified (see the unverified-promote warning, added
  the same night, after a tip shipped with 11 typecheck errors).
- **Remat always with `--verify`.** Without it the promote happens and nothing is
  checked.
- Diff the *shared* files your tip touches, not just your intended change.

### The specific UI bug underneath it

Dual yellow rails were **two** painted rails: the soup's own `#1717` outer rail
plus the upstream inner rail, both drawn. Tailwind `flex` / `py-2` on the outer
shell also overrode the grid density CSS. Rules that fell out of it:

- never put Tailwind `flex` on `.session-list-row`
- exactly **one** `border-l` shell

### Fourth instance, 2026-12-18T23:25Z — and a shortcut that misses half of it

`driver/2966-blocker-resolution` @ `1d0d8ef96` re-thinned from its PR tip and did
**both** halves of the damage to one file, `hub/src/sync/syncEngine.ts`:

|  | `origin/main` | live tip | the layer | composed tip |
|---|---|---|---|---|
| `MetadataSchema`/`OpenCodeRewind` import lines | 2 | 2 | **4** | 4 |
| `private inactivityTimer` declarations | 1 | 1 | **0** | 0 |

Re-applied an import block it already had, and lost a class member while keeping
all seven of its usages. `typecheck:hub` failed with `TS2300 ×3` at `:121-122`
and `TS2339 ×7` at `:646-688`, and the atomic rollback reverted the whole tip —
including the canonical-key layer, which had composed clean with its sentinel
passing and was innocent.

**The composed tip matching the layer on both counts is what rules out every
other layer.** Without that column you can only say the composed tree is broken,
not who broke it — a per-layer blob sweep names a suspect, the composed-tip
comparison convicts it.

**Two process notes, both mine:**

- **I reported only the `TS2339`s, because I read the tail of the log.** The
  `TS2300`s are three lines above them. Had the owner fixed only what I sent,
  the next compose would have failed again on the half I didn't mention. When
  relaying a compiler failure, **count the error lines and say the count** —
  `grep -c 'error TS'` before quoting any of them.
- **A short run is not a truncated run.** The failing invocation lived 84
  seconds, which reads as "it can't have reached verify." It reached verify
  immediately *because the merges were already done by the previous run* and it
  had zero layers to merge. A phase that is idempotent and has nothing to do
  costs nothing, so duration is evidence about a stage only when the stage had
  work. The reason was in the rebuild log; the status file keeps `reason:
  typecheck failed` but not the errors.

### Two soup commits can share a subject 83 minutes apart

`227f40890` and `631215df7` both read *"fix(soup): apply heal
73-web-tests-soup-align.patch"*. Heal-application commits take their subject from
the **patch filename**, so any two runs applying the same heal are
subject-identical by construction. Comparing tips by commit message concludes
they are the same tree; only the SHA and `merge-base --is-ancestor` distinguish
them. Found by the PR watcher, who nearly mis-ranked them on it.

**Three in one night, not two.** The next rebuild promoted `b26227b7b` — same
subject again. So `631215df7`, `227f40890` and `b26227b7b` are three distinct
trees over ~2.5 hours carrying one message. `73-web-tests-soup-align.patch` is
simply the last heal applied in each run, so it names every tip it touches. **Any
log line, status file, or chip quoting a soup tip by subject is ambiguous across
the whole evening**, not just between an unlucky pair.

### `git rev-parse <ref>:<path>` echoes its argument when the path is missing

Chasing whether composition had touched a failing test, this loop reported
`DIFFERS`:

```bash
a=$(git rev-parse 631215df7:$f 2>/dev/null)
b=$(git rev-parse b26227b7b:$f 2>/dev/null)
[ "$a" = "$b" ] && echo IDENTICAL || echo "DIFFERS ${a:0:8} vs ${b:0:8}"
```

The path **did not exist in either tip**. `git rev-parse` printed the literal
argument to stdout (`631215df7:cli/src/...`) and the `fatal:` to stderr, which
`2>/dev/null` discarded. Two different literal strings compare unequal, so
*absent from both* was reported as *differs between them* — and it even printed
plausible 8-char prefixes, because both strings start with their own ref.

**One predicate standing in for two facts again:** `$a != $b` cannot tell
"different content" from "both lookups failed". The fix is to require success,
not just difference:

```bash
a=$(git rev-parse --verify -q "631215df7:$f") || { echo "ABSENT at live"; continue; }
b=$(git rev-parse --verify -q "b26227b7b:$f") || { echo "ABSENT at composed"; continue; }
```

This nearly sent the wrong answer out: *"the file under test differs between the
tips"* was about to become *"composition changed the code under test"*, when the
real subject was a different file entirely (`cli/src/utils/process.ts`, imported
as `./process`) and was byte-identical at `1476bba75`. **Confirm the path exists
before comparing it**, and confirm you are comparing the file the test actually
imports rather than the file its name suggests.

### A load-induced timeout rolls back a clean tip

`b26227b7b` typechecked clean, passed its sentinel check, and passed 7318 tests.
It was rolled back by **one** failure: `windowsProcessTree.pwsh.test.ts` timing
out at vitest's 5000ms default after 7820ms, on a box at load 13.98. The test
spawns **real `/usr/bin/pwsh`**, whose .NET startup has no margin inside 5s on a
busy host.

Filed as `heavygee/hapi#396` with an explicit-timeout fix rather than a
quarantine entry — it is not a race, it is a deterministic function of machine
load, which quarantine would hide rather than express. Note the self-inflicted
part: a `gzip` reclaiming backup space was contributing to that load average, so
**don't run disk-heavy housekeeping during a `--verify` remat.**

**Corollary for "did it land":** a compose log saying `Driver HEAD: <sha>` is a
record of the step, not its outcome. Verify with
`git -C <driver> rev-parse HEAD` plus
`git merge-base --is-ancestor <composed> <live>` — a promote followed by a
rollback leaves the log claiming success and the worktree on the old base.

### Upstream impact: none

Upstream `tiann/hapi#2891` @ `32d8dd032` has **no** dual-rail bug — it paints the
rail on the control only. The freeze stands and no upstream code change came out
of this. The pain was entirely absorb/retip, not the PR's design. Worth recording
because "soup dogfood hurt" is routinely misread as "the PR is wrong".
