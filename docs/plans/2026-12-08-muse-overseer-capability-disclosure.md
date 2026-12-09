# Muse-facing capability disclosure — HAPI Overseer surface

**Status:** disclosure artefact · 2026-12-08 · downstream of `2026-12-08-muse-hapi-qar-assessment.md` (Gates A/B/C)  
**Owner issue:** [heavygee/hapi#378](https://github.com/heavygee/hapi/issues/378)  
**Audience:** Meta's Muse (or any external consumer assessing whether it can wield this surface)  
**Tone:** catalogue + contracts. **Not** an argument about what Muse should or should not manage.

---

## 0. Where the code lives (do not false-negative)

Live dogfood hub code is the **serving soup tree** (`/work/coding/hapi/driver` on oos-linux), **not** fork `main` and not an arbitrary worktree tip. Grepping `~/coding/hapi` mirror `main` for `overseer` routes returns **zero hits** — that is expected. Prove a probe works against a known hit (`GET /api/overseer/identity` on the serving hub) before concluding absence.

---

## 1. Access path (assume Tailscale)

1. Reach the hub over **Tailscale** (MagicDNS / tailnet IP — estate-local; do not hardcode hostnames into Muse prompts). Muse can join a tailnet as its own node (Tailscale × Muse integration).
2. Authenticate with the **existing hub auth exchange**:
   - Exchange CLI access token → short-lived JWT: `POST /api/auth` with `{ "accessToken": "<CLI_API_TOKEN>" }` → `{ "token": "<jwt>" }`.
   - Call Overseer routes with `Authorization: Bearer <jwt>`.
3. Namespace isolation follows the JWT (`uid` / `ns`). Tools only see sessions and inbox items in that namespace.

**Observed Tailscale × Muse custom-connector credential caveat (2026-11 field reports):** on the Tailscale tunnel proxy path, Muse vault credentials may arrive at the host as an unsubstituted `hsurr:…` surrogate (401), while the same vault swap works on the public egress proxy. Consumers assessing fitness should treat **reachability** and **credential injection** as separate checks — peer-trust / host-local auth on the hub, or a non-tunnel path where vault substitution works, may be required. This is an access-path fact, not a product preference.

Muse as **converse client** (assessment option 2) needs hub reach + auth and then only `POST /api/overseer/converse`. Muse as **brain** (`OVERSEER_BRAIN_URL`) would receive raw tool payloads into Meta inference — different egress; see assessment Gates A/B/C. This document does not choose for Muse.

---

## 2. HTTP surface (serving hub)

| Method | Path | Role |
|--------|------|------|
| GET | `/api/overseer/identity` | Identity, tool catalogue, `spawnContract`, system prompt |
| GET | `/api/overseer/voice` | Voice config (transport gap is separate) |
| GET | `/api/overseer/brains` | Pluggable brain profiles |
| GET/PUT | `/api/overseer/brain/active` | Active brain selection |
| GET | `/api/overseer/brains/:id/models` | Models for a profile |
| POST | `/api/overseer/tools/:tool` | Run one tool (**writes 403** on this route by design) |
| POST | `/api/overseer/converse` | Dialog core — tools execute hub-side; writes allowed under write-intent / `allowWrites` |
| POST | `/api/overseer/convo-turns` | Persist conversation turns |

**`POST /overseer/converse`:** body includes `messages[]` (last must be `role: operator`); requires a tool-capable chat model; returns `{ reply, toolTrace, model, brainOnline }`. `toolTrace` is the audit trail for tool calls (including writes).

Brains are already plural on the live hub (local OpenAI-compatible URL + cloud profile). Switching brains does not change the tool catalogue.

---

## 3. Tool catalogue

Source of truth at runtime: `GET /api/overseer/identity` → `identity.tools[]` (`name`, `description`, `readonly`) plus `identity.spawnContract`.

### 3.1 Read tools (`readonly: true`)

| Tool | Purpose | Notes |
|------|---------|-------|
| `query_events` | Fleet event stream | Filters: session, project, type, source, severity, time, cursor |
| `query_inbox` | Attention candidates / surfaced / held | Priority lower-is-higher |
| `get_session_state` | One session hub-observed state | Inactive → `active:false`, not null |
| `get_session_recent_output` | Last N transcript chunks | Lean text is truncated for the brain |
| `get_worker_health` | Reported + observed + inferred | Does not collapse conflicts |
| `explain_priority` | Why an inbox item ranks where it does | Provenance |
| `list_active_workers` | Roster | Filter by project / state / age |
| `query_open_loops` | Neglect lens (not urgency) | `waiting_on_you` vs `half_finished` |
| `query_dispositions` | Past operator decisions | List or `groupBy` cluster mode |

### 3.2 Write tools (`readonly: false`)

| Tool | Purpose | Gate | Sensitive? (Muse connector sense) |
|------|---------|------|-----------------------------------|
| `record_disposition` | Operator decision on one inbox item (`done` / `dismiss` / `snooze` / `open`) | Converse write-intent or `allowWrites`; HTTP tools route 403 | Write |
| `ping_session` | Relay message to existing session (resume + enqueue) | Same | Sensitive write (irreversible delivery) |
| `spawn_session` | Spawn worker with required remit | Same | **Sensitive write** (total privilege one hop) |

Identity flags: `canDisposition`, `canRelay`, `canDispatch` (all true when the Stage 2 catalogue is live).

### 3.3 Spawn contract (also on `identity.spawnContract`)

Full text: `docs/plans/2026-12-08-overseer-spawn-contract.md`.

Summary Muse must see:

- **`permissionMode` is required.** Omission is refused (does not inherit hub/stock yolo).
- **`yolo` is reachable only when named explicitly** — absence is not permission.
- Remit required; empty session after deliver = failure.
- Optional `evidenceContract` stamps receipt requirements into the remit.
- Verification without a shell: read tools above — do not trust bare "done".

---

## 4. How a consumer would learn to use the surface

1. `GET /api/overseer/identity` — catalogue, prompt, spawn contract.
2. Prefer `POST /api/overseer/converse` with natural-language operator turns; let the hub brain call tools. Writes require operator-directed intent in the latest utterance (or explicit `allowWrites` on trusted consoles).
3. For scripted probes, `POST /api/overseer/tools/:tool` works for **reads only**.
4. After spawn/ping, poll `get_session_recent_output` / `get_session_state` / `query_events` for receipts.
5. Treat `toolTrace` and `dispatched` events as audit, not as proof the worker succeeded.

---

## 5. What this surface deliberately does **not** expose

- No Bash / Edit / git / `gh` behind the Overseer brain.
- No raw HTTP write bypass around the converse write-intent gate.
- No voice transport completeness claim (separate known gap).
- No promise that Muse's HITL / connector review will accept these tools — that determination is Muse's.

---

## 6. Correction to earlier inventory

Prior "exactly eight read-only / nothing writes" measurements (Muse plan rev 4) missed live `record_disposition` + `ping_session`. Independent check: call `/api/overseer/identity` on the serving hub. The Stage 2 gap that remained was **`canDispatch: false` / no `spawn_session`** — addressed under `#378`.

---

## 7. Related

- Assessment + Gates A/B/C: `docs/plans/2026-12-08-muse-hapi-qar-assessment.md` (peer worktree / mirror plans).
- Spawn contract: `docs/plans/2026-12-08-overseer-spawn-contract.md`.
- Muse Connector Guidelines (Meta): tools classified read / write / sensitive write; sensitive writes ask every time.
