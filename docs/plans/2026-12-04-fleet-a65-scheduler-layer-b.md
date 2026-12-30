# Fleet A6.5 scheduler + Layer B hub self-apply

> **Status:** implementation tip `driver/359-fleet-a65-scheduler`  
> **Tracking:** [heavygee/hapi#359](https://github.com/heavygee/hapi/issues/359)  
> **FORK-ONLY soup.** Prepare-only; no upstream PR.

## Decisions (acked tooling/meta 2026-12-04)

1. A6.5 deadline overrides idle; idle is a preference window inside it.
2. Thin #84 slice for **upgrade-drain only** — never the signal `hapi-restart-hub` consumes. Do not claim #84 Phase 1 done.
3. Layer B folded in: systemd supervisor restart + health-verify + **automatic rollback** (non-optional).
4. Redefine `auto`: gated+deadline is **gentler** than today's first-idle instant apply (verified: keepalive applied as soon as `thinking===false`, no dwell/notice).

## ExecStart vs staged bin (resolved)

Layer A materializes under `soup-artifacts/<tag>/` and retargets `latest` /
`fleet-latest`. Pet and fleet-binary systemd units pin
`ExecStart=@HAPI_BIN@ hub` to a **stable install path** (typically
`~/.local/bin/hapi`), not the soup symlink.

**Conclusion:** materialize ≠ running. Layer B must atomically replace the
ExecStart binary with the tip platform binary (`putHubBinaryInPlace` +
`hapi.previous`), then `systemctl restart` hub (+ runner). Retargeting
ExecStart at `soup-artifacts/latest` is rejected for these profiles (stable
path is the install contract; see pet installer HAPI_BIN poisoning note).

Soup-primary / foundry hosts (`hapi-runner-from-active`,
`HAPI_DISABLE_VERSION_HANDOFF=1` without `HAPI_LAYER_B_FORCE=1`) skip Layer B —
remat owns those.

## Layer B launch (Codex #360 P1)

- Entry: compiled CLI `hapi layer-b-finalize` (not `bun *.ts` via `process.execPath`).
- Supervision: `systemd-run --user|--system --collect` oneshot **outside** the hub
  cgroup so `KillMode=control-group` stop cannot kill verify+rollback.
- Hub-local A6.5 tick (`tickHubLocalLayerBSchedule`) runs independently of runner
  trailing (seal onResult + periodic interval).

## Rollback vs schema-forward

If `/health` fails after restart, restore `hapi.previous` and restart again.
If the new hub already migrated the DB, the previous binary may refuse the
snapshot (tonight's schema-36/37 class inverted). Rollback still attempts; a
second health failure emits `upgrade-rollback` and stops — better than a silent
crash loop. Human intervention may still be required in that edge case.

## What this tip does NOT claim

- Full #84 Phase 1 (web banner, runner spawn block, script file watch)
- Wiring `HAPI_FLEET_UPGRADE_ALERT_WEBHOOK_URL` on gc-in-linux (infra#509)
- Ansible retirement (infra proves native path first)
