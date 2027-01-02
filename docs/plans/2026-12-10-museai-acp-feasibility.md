# museai-acp → HAPI feasibility (2026-12-10)

Tracker: [tiann/hapi#2861](https://github.com/tiann/hapi/issues/2861)
Adapter: [`ana52070/museai-acp@v0.2.1`](https://github.com/ana52070/museai-acp) (personal muse.ai — **not** BrokkAi/muse-acp)
Branch: `feat/museai-acp-flavor` (worktree `/work/coding/hapi-worktrees/1210-8270`)

## 1. Short report — can HAPI register museai-acp as-is?

**Yes.** museai-acp is a stock ACP v1 stdio agent. HAPI's generic `AcpSdkBackend` + `AcpPermissionHandler` already speak the protocol. What was missing was a closed-union `AgentFlavor` registration (same shape as `dsh`/`agy`), not new protocol code.

| Layer | Needed? | What landed |
| --- | --- | --- |
| ACP transport / permissions / load_session | No new code | Reused as-is |
| `shared` flavor + schemas + resume maps | Yes | `museai` in `Flavors`, schemas, sessionSummary |
| CLI launch + backend factory | Yes | `hapi museai`, `createMuseaiBackend`, env pins |
| Hub/web creatable lists | Follows shared | Tests updated; live soup hub must tip to learn the enum |

**Install note (this host):** npm `museai-acp@0.2.1` was not on the registry at spike time; PyInstaller linux binary wants GLIBC 2.38. Working pin:

```bash
uv tool install git+https://github.com/ana52070/museai-acp@v0.2.1
museai-acp --version   # 0.2.1
```

**Live `:3006` dogfood gate:** soup tip `49a60c53f` includes `museai` on disk. Hub process still needs the queued patient restart to load the new enum; until then prefer direct `museai-acp` or wait for ActiveEnter. Machine-tag enrollment still uses soup `hapi`.

## 2. Working mock configuration

### Phase 1 — zero-code (dsh impersonation) against live hub

Proven end-to-end on `:3006` (session `ded4015d-…`, cwd `/tmp/museai-spike-scratch`):

```bash
export PATH="$HOME/.local/bin:$PATH"
export HAPI_DSH_ACP_COMMAND=museai-acp
export HAPI_DSH_ACP_ARGS_JSON='["--mock"]'
export MUSEAI_APPROVAL_MODE=ask
export MUSEAI_ALLOW_OUTSIDE_CWD=false
export HAPI_INVOKED_CWD=/tmp/museai-spike-scratch
# use soup `hapi` so machineTag enrollment matches the runner
hapi dsh --permission-mode default --started-by terminal
```

Observed: `initialize` protocolVersion 1; `session/new` `mode=local_coding approval=ask`; streaming `session/update`; `session/request_permission` shown and approved via hub API; `demo.py` written; abort/cancel clean. UI labels were still DSH (expected for the spike).

### Phase 2 — real `museai` flavor

Code: `cli/src/museai/**`, `commands/museai.ts`, shared/hub/web wiring. Backend spawn:

```bash
HAPI_MUSEAI_ACP_ARGS_JSON='["--mock"]' hapi museai --permission-mode default
# override binary: HAPI_MUSEAI_ACP_PATH=/path/to/museai-acp
```

Spawn always overlays `MUSEAI_APPROVAL_MODE=ask` and `MUSEAI_ALLOW_OUTSIDE_CWD=false` unless already set. Reuses `AcpPermissionHandler` unmodified.

**Flavor ACP reproof** (worktree, no hub): `museai-acp --mock` under the same env pins — initialize capabilities (`loadSession: true`, `promptCapabilities.image/audio: false`), `session/new`, streaming updates, 2× `request_permission` (edit + shell), `session/cancel`. `createMuseaiBackend()` resolves `{command:'museai-acp', args:['--mock'], flavor:'museai'}`.

## 3. Phase 3 — real-account smoke

**Direct ACP path: PASS (2026-12-10).** Soup tip live at `49a60c53f` (sentinel `createMuseaiBackend`). Login present (`museai-acp whoami` / selftest `muse_login: pass`, vm reachable). Artifact: `/tmp/museai-phase3-real-smoke.json`.

| Check | Result |
| --- | --- |
| `/status` | version `0.2.1`, `authenticated: True`, gateway reachable, mode/approval visible |
| `cloud_muse` | personal memory/goals/connectors loaded (named a concrete personal detail — **not** `BLANK_SLATE`) |
| `local_coding` | wrote `/tmp/museai-phase3-scratch/phase3_ok.txt` (`phase3-ok`) after 1× `request_permission` allow |

**HAPI-wrapped path: PASS for terminal launch (2026-12-10 15:55 UTC).** Hub ActiveEnter `05:25:10`. Session [`.museai-jessica-scratch`](/sessions/5b0169c5-1c6b-4592-9072-dd537755783d): `/status` authenticated, `/mode cloud_muse`, then Jessica answered the interface-design question from personal memory.

**HAPI-wrapped local_coding approval: PASS (2026-12-10 16:47 UTC).** Same live wrap session. `/status` returned version `0.2.1`, `authenticated: True`, mode `cloud_muse`. `/mode local_coding` succeeded. A write of `wrap_local_ok.txt` raised HAPI permission request `Write wrap_local_ok.txt`. Approving that request through `POST /api/sessions/:id/permissions/:requestId/approve` wrote `wrap-local-ok`. `/mode cloud_muse` was restored afterwards. The web client already encodes request ids; the approval id contains `#`.

Runner `buildCliArgs` previously mapped unknown agents to `claude`, so `spawn-peer --agent museai` launched Claude (archived). Worktree now maps `museai` → `hapi museai`, accepts launch permission modes (`default`, `read-only`, `safe-yolo`, `yolo`) on spawn-peer / machine spawn, and treats museai as remote-only like DSH. Those spawn changes are uncommitted on `feat/museai-acp-flavor`. Live soup still serves the old spawn path until tip + remat.

If spawn-peer plus the HAPI wrap keep working, promote Muse.ai from a DSH-shaped flavor to a full agent type.

**Operator conversation brief (after mechanical HAPI wrap works), in `cloud_muse`:**

1. Ask Jessica (muse personal agent) what she can tell you about the interface she has been designing for the operator.
2. After she answers, consider suggesting an introduction to [toyplane Path B overseer (Opus)](/sessions/c88d8c52-f702-410a-97b3-c624ae86260a) — do not force it; offer if the design talk makes a natural handoff.

Kill-criterion from §4 (blank-slate cloud_muse) did **not** fire.

## 4. Go / no-go recommendation

### Verdict: **go** (single dedicated session; direct ACP proven; HAPI wrap proven, including local_coding approval)

Worth it for Jessica-as-peer with persistent muse.ai context. Not a multi-session coding fleet agent.

### Mode default: `cloud_muse`

- **Why:** the product point is Muse's memory, Goals/Tasks, connectors, Mail, cloud browse — only reachable in `cloud_muse`. `local_coding` overlaps every local-tool flavor HAPI already has (Claude/Cursor/…) and burns the same weekly quota on "another coder."
- museai-acp's own default is `local_coding`; HAPI should either document "switch with `/mode cloud_muse` first" or set an explicit spawn default once we confirm the adapter honors a spawn-time mode env/arg (today switch is in-session `/mode`). Until that exists: **launch → `/mode cloud_muse` as the operator ritual**.
- `local_coding` stays one `/mode` away for on-host edits in a shared scratch tree.

### Shared-file handoff (`cloud_muse`)

No mount/tailnet into Muse's cloud VM. Capability and artifact notes: `docs/plans/2026-12-10-museai-capabilities-and-artifacts.md`.

1. **Inline attach (default):** paste small text into the prompt. Adapter inlines ACP resources, not HAPI `@path` text.
2. **Host drop folder:** only useful in `local_coding`, and only for paths inside the session cwd. Composer uploads currently land in `/tmp/hapi-blobs`, outside that sandbox.
3. **Out:** `cloud_muse` artifacts arrive as `sandbox://` / `/media/raw/` links. Host peers can share files only through the session cwd in `local_coding`.

Prototype stance: prefer inline for briefs; host drop-folder + `/mode local_coding` only when a local edit must land on disk. Artifact sharing beyond that needs its own issue before product code.

### Working-directory (`local_coding`)

Smoke/spike cwd: `/tmp/museai-spike-scratch` (throwaway). Any other HAPI agent with the same cwd sees Muse's edits immediately — ordinary host filesystem, no sync layer.

### Upstream-break detection / rollback

| Signal | Action |
| --- | --- |
| `museai-acp --selftest` fails (esp. gateway / login checks) | Freeze; do not bump pin |
| Mock loop still passes but live prompts error | Gateway drift — pin last known-good git tag (`v0.2.1`) |
| HAPI flavor broken independently | Revert/remove `museai` flavor commit; Phase 1 `HAPI_DSH_*` override remains an emergency escape hatch |

Pin explicitly (`@v0.2.1` / documented path). Never float `latest`.

### Open risks

- Unofficial reverse-engineered gateway — can break anytime
- One upstream request at a time; `MUSEAI_MIN_INTERVAL_MS=800`; chat-paced; real weekly quota
- No image/audio prompt attachments
- Account/ban risk if abused as batch automation (community reports caution against heavy main-account use)
- Soup tip required before `:3006` New Session UI offers Muse

### Friction mode (steelman no-go)

If Gavin only wants local coding tools, skip — Claude/Cursor already win. If Muse memory/connectors are not load-bearing for Jessica peer work, the unofficial gateway + quota burn is not worth the flavor surface. Kill criterion: after login, one `cloud_muse` prompt that returns a blank-slate agent with no personal context → **no-go**, delete the flavor.

## Parent

Orchestrator: [/sessions/06b3418e-99af-4d47-bec7-b25488820b7a](/sessions/06b3418e-99af-4d47-bec7-b25488820b7a)
