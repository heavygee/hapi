# Overseer spawn contract (Stage 2 dispatch)

**Status:** tightened 2026-12-09 · `#378` (permissionMode required; omit ≠ yolo)  
**Scope:** fork soup / driver layer only. Overseer product files do **not** live on fork `main`.  
**Serving tree:** `/work/coding/hapi/driver` (or rematerialized soup tip). Grepping mirror `main` for overseer routes returns zero hits — that is not absence.

## Why this document exists

`spawn_session` is the most powerful Overseer verb: one hop from total privilege inside the existing session model. Muse (or any consumer) must be able to **see this scoping** to assess its own fitness. This is disclosure, not a veto.

Caretaker posture is settled: operator-directed dispatch only. Do not re-litigate autonomy here.

## Contract

| Field | Value |
|-------|-------|
| Tool | `spawn_session` (write; converse `allowWrites` / write-intent gated; raw HTTP tool route 403s writes) |
| Required args | `directory`, `message` (remit), **`permissionMode`** |
| Optional args | `name`, `machine`, `agent`, `model`, `sessionType`, `evidenceContract` |
| Default agent | hub `peerSpawnDefaults` → stock `claude` (agent still optional) |
| Default permission mode | **None.** Omission is refused at the schema / entity / SyncEngine boundary. |
| **Is `yolo` reachable?** | **Yes — only when named explicitly.** Never via omitting `permissionMode` (absence is not permission; prevents prompt-injection → no-prompt session). |
| Remit | Required. Empty session after spawn+deliver = **failed spawn** (same fail-closed rule as MCP `spawn_peer`). |
| Parent stamp | Overseer is not a HAPI agent session; spawned peers are not Parent-stamped to a chat row. |
| Audit | Successful spawn records a `dispatched` system event (same path as `ping_session`). `toolTrace` on `/overseer/converse` already audits tool calls. |

## Evidence (verification is second-hand)

Dispatch-only means the Overseer inherits what workers report. Mitigation without a shell:

1. Pass `evidenceContract` so the remit demands receipts (paths, command output, event ids), not a bare "done".
2. After the worker acts, verify with **read** tools already on the surface: `get_session_recent_output`, `get_session_state`, `query_events`.
3. Prefer spawning a **verifier** peer whose remit is "prove X and return receipts" over trusting the original worker's self-report.

## Related tools (existing)

- `ping_session` — message an existing session (Stage 1.5; already live).
- `record_disposition` — inbox decision write (Stage 1; already live).
- Read eight-plus tools including `explain_priority` — see Muse capability disclosure.

## Out of scope

- Voice transport.
- ADR-002 intake queue (prompt core → call script → Reach-1 → operator surface). This work proceeds without that dependency.
- Reimplementing Bash/Edit/git behind the Overseer brain.
