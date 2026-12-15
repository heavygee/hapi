# Postmortem: prometheus hub POST 500 `fleet_upgrade_drain` (2026-12-14)

> **Audience:** operator, tooling/meta bot, any agent debugging `hapi.heavygee.dev` or LAN `:3006` chat failures.
>
> **Symptom:** UI and API `POST /api/sessions/:id/messages` returned **500** with error code **`fleet_upgrade_drain`**. Looked like "the hub is broken." The hub process was up; health and reads often still worked. This had **not** been seen on this host before.

## Executive answer (why 500, why now)

The hub **chose** to refuse new chat turns. That is **fleet upgrade pressure behavior** (A6.5), not a random crash.

On **prometheus** the live hub runs as **soup-primary** (`bun` from `~/coding/hapi/driver/hub` under **`hapi-hub-oos.service`**). Fleet auto-upgrade logic still treated a **different** binary — stale **`/opt/hapi/hapi`** (pet install, **0.30.7**, Oct 2025) — as the "installed hub tip" and compared it to the **sealed fleet soup** artifact in `/var/lib/hapi/soup-artifacts/...` (Dec 2026 tip). The SHAs diverged, so **`__hub__` looked trailing**.

Because **soup-primary exclusion did not fire**, the hub-local Layer B scheduler stayed in the game, **armed upgrade drain**, and **`syncEngine` refused `sendMessage`** until upgrade finished. Auto Layer B then tried to copy soup into **`/opt/hapi`** and failed with **`EACCES`** (directory **root:root**, hub runs as **heavygee**). Drain **stayed armed** with no self-heal path → **500 on every new message** until operators fixed config and restarted.

**Why never before (on this box):** Several conditions had to line up at once:

1. **`fleetUpgradePolicy: auto`** on the kitchen hub (correct for soup-primary prometheus).
2. A **sealed soup tip** on disk whose staged binary SHA **≠** `/opt/hapi/hapi` (tip advanced; orphan pet binary did not).
3. **`isHubLocalLayerBExcluded()` returning false** — here because `resolveDefaultHubInstallBin()` defaulted unit **`hapi-hub.service`** (not **`hapi-hub-oos.service`**) and `ExecStart` is `bash -lc 'exec bun …'`, so parsed "install bin" became **`/bin/bash`**, which is **not** soup-primary-shaped (`isSoupPrimaryExecPath`).
4. **A6.5 pressure** crossing the threshold that **arms drain** (newer hub-local schedule; see `#360` / `tickHubLocalLayerBSchedule`).
5. **Failed Layer B apply** leaving the machine **stuck trailing + drained** instead of clearing.

Any one of (2)-(4) missing → no drain, no 500. This incident is the first time all five were true on prometheus together.

Cloudflare was **not** the primary fault (same 500 on `127.0.0.1:3006`). Separate **`502`** on some todo-board routes were **GitHub API timeouts** (~10-15s), unrelated to drain.

---

## Host layout (canonical)

| Piece | prometheus |
|-------|------------|
| Hub unit | `hapi-hub-oos.service` |
| Working tree | `/work/coding/hapi/driver/hub` (`bun run src/index.ts`) |
| Driver / active | `/work/coding/hapi/active` → `driver` |
| `/opt/hapi/hapi` | **Fleet pet CLI / Layer B install target** for *binary-shaped* hubs — **not** what runs soup-primary kitchen hub |
| Sealed soup artifacts | `/var/lib/hapi/soup-artifacts/` |

Upgrades on this host belong to **remat / driver rebuild**, not hand-copy into `/opt/hapi`.

---

## Causal chain

```text
fleetUpgradePolicy = auto
        │
        ▼
tickHubLocalLayerBSchedule() every currency tick
        │
        ├─ isHubLocalLayerBExcluded()?  ──NO──► (bug/misconfig on this host)
        │
        ▼
hubInstallTrailsStagedTip()
  installBin = resolveDefaultHubInstallBin()
    → read hapi-hub.service ExecStart → /bin/bash
    → exists /opt/hapi/hapi → use /opt/hapi/hapi
  stagedBin = sealed soup tip binary
  trailing = (sha256(install) ≠ sha256(staged))
        │
        ▼
runFleetUpgradeScheduleTick(__hub__)  → A6.5 pressure
        │
        ▼
armFleetUpgradeDrain()  → isFleetUpgradeDrainArmed() = true
        │
        ▼
syncEngine sendMessage → HTTP 500, code fleet_upgrade_drain
        │
        ▼
armHubLayerBApply() tries put-in-place under /opt/hapi
        │
        ▼
EACCES copyfile → …/opt/hapi/.hapi-new-<pid>
  (drain stays armed; trailing stays true)
```

**Journal evidence (prometheus, 2026-12-14 ~14:10 UTC):**

```text
[fleet-upgrade] hub-local Layer B {
  reason: "put in place failed: EACCES: permission denied, copyfile '…/soup-artifacts/…/hapi' -> '/opt/hapi/.hapi-new-1155'"
}
```

---

## Code map (driver hub)

| Concern | File / symbol |
|---------|----------------|
| Refuse sends when drained | `hub/src/sync/syncEngine.ts` → `FLEET_UPGRADE_DRAIN_REFUSED_CODE` |
| Drain state | `hub/src/upgrade/fleetUpgradeDrain.ts` |
| Hub-local schedule + exclusion | `hub/src/upgrade/hubLayerBRuntime.ts` → `tickHubLocalLayerBSchedule`, `isHubLocalLayerBExcluded`, `hubInstallTrailsStagedTip`, `resolveDefaultHubInstallBin` |
| Soup-primary path heuristic | `hub/src/upgrade/hubSelfApply.ts` → `isSoupPrimaryExecPath` |
| Policy tests | `hub/src/upgrade/hubLayerBPolicy.test.ts` (`HAPI_DISABLE_VERSION_HANDOFF`, drain arm/clear) |

**Intended guard (already in code comments):** soup-primary / `HAPI_DISABLE_VERSION_HANDOFF=1` hosts must **not** enter hub-local Layer B scheduling; otherwise pressure drain arms and `sendMessage` refuses forever while apply returns skipped (`#360 P1`).

---

## Remediation applied (2026-12-14)

**Restore (undo bad emergency surgery):**

- Restored `/opt/hapi/hapi` from backup → **0.30.7** (Oct build).
- `/opt/hapi` ownership back to **root:root** `755` (reverted erroneous `chown heavygee`).
- Patient **`hapi-restart-hub --no-runner`** (not `HAPI_IMPATIENT_BATCH`).

**Proper guard (systemd drop-in on prometheus):**

`/etc/systemd/system/hapi-hub-oos.service.d/50-soup-primary-layer-b.conf`

```ini
[Service]
Environment=HAPI_DISABLE_VERSION_HANDOFF=1
Environment=HAPI_LAYER_B_HUB_UNIT=hapi-hub-oos.service
```

After restart, verify:

- `GET /api/upgrade/currency` → `upgradeDrain.armed: false`
- `POST /api/sessions/:id/messages` with body `{ "text": "…" }` → **200**
- Process env includes both variables above.

**Do not** "fix" soup-primary hubs by copying staged soup into `/opt/hapi/hapi`. See docs/tooling/driver-soup.md.

---

## Wrong moves (document for future agents)

| Action | Why wrong |
|--------|-----------|
| `sudo cp` staged soup → `/opt/hapi/hapi` | Bypasses remat; conflates pet binary with bun kitchen hub |
| `chown heavygee /opt/hapi` | Hides EACCES; wrong ownership model for `/opt/hapi` |
| `HAPI_IMPATIENT_BATCH=1` restart without operator-shaped urgency | Violates patient drain discipline |
| Assuming Cloudflare or "hub down" | Process healthy; **intentional** send refusal |

---

## Follow-up engineering (not blocking ops)

1. **Product:** `resolveDefaultHubInstallBin` should default **`HAPI_LAYER_B_HUB_UNIT`** from the **running** hub process or documented prometheus unit name; parse `bun …/driver/hub` from `bash -lc` ExecStart, not `/bin/bash`.
2. **Estate:** codify the drop-in in ansible for all soup-primary `hapi-hub-oos` hosts, or stop using `/opt/hapi/hapi` on those hosts so `hubInstallTrailsStagedTip` cannot false-trail.
3. **UX:** when drain is armed due to failed Layer B, surface **`upgrade/currency`** + last apply error in UI (operator saw opaque 500).

---

## Related docs

- docs/tooling/driver-soup.md — remat, soup-primary, Layer B
- docs/tooling/fleet-upgrade-lanes.md — auto vs seal
- docs/operator/tooling-meta-role.md — restart/drain authority
- server-setup/docs/runbooks/hapi-hub-topology.md — prometheus / `:3006` topology (if present on operator paths)

---

## Kill criteria (incident closed)

- [x] `upgradeDrain.armed: false` on prometheus after fix
- [x] Message POST 200 locally
- [x] `/opt/hapi` and binary restored to pre-incident pet state
- [x] Drop-in env loaded on running hub PID
- [ ] Drop-in captured in estate ansible/git (optional)
- [ ] Hub code fix for `hapi-hub-oos` + bun ExecStart (optional)