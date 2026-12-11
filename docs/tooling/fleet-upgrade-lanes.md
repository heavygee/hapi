# Fleet upgrade lanes (fork canon)

**FORK-ONLY.** Upstream declined carrying kitchen auto fleet-push as product
default. This document is the living contract for `heavygee/hapi` soup + seal
tooling. Prefer this over older plan prose that still says "pull-primary /
keepalive is the apply path."

## Same hammer, two triggers

Deliberate apply is always:

```text
POST /api/fleet/push-upgrade  { machineIds, forceAlert: true }
```

scoped to **whichever hub you call**. Soft A6.5 notice / #251 keepalive is
**reconnect backup only** - not the primary apply path once a tip is meant to
land now.

| Lane | Trigger | Who gets forced | Who must not invent it |
|------|---------|-----------------|------------------------|
| **1. Soup kitchen tip thrash** | Remat publishes a new dogfood `latest` tip on oos | Active runners registered on the **kitchen hub** | Agents must not invent a spoken seal. Remat tooling arms the push. |
| **2. Fleet seal adoption** | Operator speaks a seal phrase; `hapi-fleet-seal` + #258 dispatch; Layer A materialize on a subscriber hub | Runners on **that** hub (estate seal → oos pets; Layer A → the subscriber's own machines) | Agents must not invent seal. Remat ≠ seal. |

Bare `hapi-restart-hub` for hung hub / env bounce does **not** fan out. Remat
exports `HAPI_FLEET_PUSH_AFTER_RESTART=1` before patient restart so only the tip
lane arms the helper.

## Lane 1 - soup kitchen (dogfood tip)

1. `hapi-driver-rebuild` publishes / promotes tip (dogfood `latest`).
2. If hub/cli/shared needs restart: remat sets `HAPI_FLEET_PUSH_AFTER_RESTART=1`
   and execs `hapi-restart-hub` (patient drain → restart →
   `hapi-fleet-push-at-safe-idle --skip-working-check`).
3. If restart is skipped (`HAPI_DRIVER_NO_RESTART`, web-only, inside job): remat
   calls `hapi-fleet-push-at-safe-idle` with the thinking idle-gate.
4. Opt out: `HAPI_SKIP_FLEET_PUSH_ON_RESTART=1` (alias
   `HAPI_SKIP_FLEET_PUSH_ON_SAFE_IDLE=1`).

This is **development kitchen** behavior: tip thrash must not leave Teemo /
WIN10 / estate pets on skew banners for a soft notice dwell.

## Lane 2 - fleet seal

Spoken only: `fleet seal` / `good enough for fleet` / `seal tip <tag>`.

1. Retarget sealed `fleet-latest` + GH `hapi-fleet` (never dogfood `latest`).
2. **Estate hub (#258 `estate-hub`):** `hapi-fleet-push-at-safe-idle` on that
   hub (`forceAlert`). Legacy override: `HAPI_FLEET_PUSH_URL` +
   `HAPI_FLEET_PUSH_MACHINE_IDS`.
3. **Standalone Layer A:** subscriber polls seal manifest → digest-new →
   materialize into local `soup-artifacts/` **only when hub policy is `auto`**
   (#358) → **that hub** `pushFleetUpgrade({ forceAlert: true })` for its
   online machines ([heavygee/hapi#383](https://github.com/heavygee/hapi/issues/383)).
   The push is downstream of materialize; it does not override the #358 gate.
   Opt out: `HAPI_SKIP_FLEET_PUSH_ON_SEAL_MATERIALIZE=1`.
4. Foundry (oos) leaves `HAPI_UPSTREAM_SEAL_URL` unset (ouroboros).

Newness is still **platform binary sha256 ≠ on-disk**. Tag/date/NOTES alone do
not mean new.

## What "pull" still means

Discovery is pull: watchers / Layer A poll the sealed pointer. **Adoption apply**
on a hub that has decided (or been sealed) is deliberate push on **that** hub.
Do not call keepalive "push-upgrade."

## Idle-gate (#270)

`session.thinking === true` defers that machine. Idle sessions may be restarted
by the apply. Sticky thinking is a probe bug, not a reason to wait forever on
kitchen tip or spoken seal.

## Pointers

| Doc | Role |
|-----|------|
| [`feature-work-lifecycle.md`](./feature-work-lifecycle.md) § Ship / done | Workflow one-liner + lanes summary |
| [`2026-10-13-fleet-seal-contract.md`](../plans/2026-10-13-fleet-seal-contract.md) | Seal pointer / digest / dispatcher canon |
| [`2026-10-11-deliberate-fleet-push-standalone-personal-hub-bootstrap.md`](../plans/2026-10-11-deliberate-fleet-push-standalone-personal-hub-bootstrap.md) | Hub-local API bootstrap (still true) |
| `scripts/tooling/hapi-fleet-push-at-safe-idle.sh` | Shared helper |
| Issues [#382](https://github.com/heavygee/hapi/issues/382) · [#383](https://github.com/heavygee/hapi/issues/383) | Kitchen tip arm · Layer A post-materialize |

## Historical plans

Older plans (#247/#251 era) that say steady-state apply is keepalive-only, or
that seal only "may" push alert hosts, are **superseded for apply semantics** by
this file. Keep them for archaeology; do not re-teach agents from their pull-
primary paragraphs.
