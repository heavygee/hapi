# Peer tools upstream backlog (orchestration)

**Orchestrator session:** [Peer tools upstream backlog](/sessions/6384e438-bae4-4e31-b45c-00202e6b85d7)
**Parent:** [tooling/meta bot](/sessions/cbd1073e-4fd3-4f4a-bff8-cf9ba97bca6d) (durable `ee885f68-b756-4498-8fdb-f824e7f02053`)
**Model:** copy [Attention umbrella](/sessions/c89dc806-274d-4194-b61a-d64c0a69f12d) — triage → plan → per-item peers → dogfood → daily sweep → prepare-only. No six-PR spray.

## Why (operator argument)

A tool that exists only in soup, with no upstream home, is exactly what every upstream sync tries to delete. Clearing this backlog **removes these files from the conflict set**. Tonight's compose lost five fork MCP tools that are precisely the un-upstreamed ones; tools already on upstream (`ping_peer`, `spawn_peer`, …) never appear in damage reports.

## Measured presence (2026-12-02)

`cli/src/claude/utils/startHappyServer.ts` symbol hits (presence, not exact prior counts):

| Tool | upstream/main | fork main | soup (driver) | State |
|------|---------------|-----------|---------------|-------|
| inspect/list/ping/spawn/link_pr/session_job | present | present | present | upstream — fine |
| search_peers | 0 | 0 | present | FORK-ONLY — PR #2010 OPEN |
| archive_peer | 0 | 0 | present | FORK-ONLY — PR #2021 OPEN |
| display_links | 0 | 0 | present | FORK-ONLY — PR #1564 OPEN |
| link_issue | 0 | 0 | present | FORK-ONLY — no upstream PR; hub route soup-only |
| set_voice_mode | 0 | 0 | present | FORK-ONLY — no upstream PR |
| search_content | 0 | present | present | on fork main; never proposed upstream |

## Open PR triage (re-ran `hapi-pr-status` + `hapi-pr-merge-gate.sh`)

### #2010 `search_peers` — rebase/re-cut, then babysit

| Dim | Result |
|-----|--------|
| Mergeable | **CONFLICTING** (local trial: 20 conflicted files, led by `startHappyServer.ts`, `sessionCitation.ts`, `pingPeer.ts`, docs) |
| Tip CI | Green on stale tip `86f2bccc9` (2026-10-12) |
| Tip bot | **PASS** (requirement/evidence clean) |
| Unresolved threads | 0 (3 total, all resolved) |
| Gate | BLOCK: CONFLICTING + Lane B |

**Why stalled:** tip frozen ~7 weeks; every peer-tool edit on main collides with the same registration lines. Feature still applies — upstream still has no `GET /api/sessions/search` / MCP keyword inventory beyond `list_peers`.

**Next:** re-cut from `upstream/main` (prefer clean cherry of hub search + MCP/CLI over fighting the 20-file merge). Keep scope narrow. Highest-value open PR.

### #2021 `archive_peer` — contaminated tip; do not rebase as-is

| Dim | Result |
|-----|--------|
| Mergeable | MERGEABLE (GitHub) |
| Tip CI | **FAIL** (`core` typecheck, `unit-cli`, `wrapper-parity`, aggregate `test`) |
| Tip bot | **Needs changes** — Approach fail: missing shared live-work pre-stop guard; tip weakens verified cleanup; **957-file** merge-base includes fork deployment/automation |
| Unresolved threads | 0 of 222 (all resolved; volume is historical review churn) |
| Gate | BLOCK: checks + tip bot |

**Smoking gun:** tip commit message `fix(soup): re-thin archive-peer onto origin/main as additions`. That re-thin targeted **fork** `origin/main`, so the upstream PR tip now registers `link_issue`, `set_voice_mode`, `search_peers`, `search_content`, `display_links`, plus a mountain of `scripts/tooling/`. CI expected lists blow up for exactly that reason.

**Also:** upstream already merged [#2616](https://github.com/tiann/hapi/pull/2616) (`metadata.waiting` as hub-visible live work, 2026-11-28). Re-cut must build on that, not re-litigate it.

**Next:** **supersede** — new branch from `upstream/main` with only archive MCP/CLI + shared hub archive guard + tests. Close or explicitly replace #2021 tip; do not rebase the contaminated tree.

### #1564 `display_links` — rebase; still real product

| Dim | Result |
|-----|--------|
| Mergeable | **CONFLICTING** (18 files: `startHappyServer.ts`, ACP handlers, locales, …) |
| Tip CI | `app-build` (iOS) FAIL on tip `e8cbc5a00` (2026-09-16); other checks green then |
| Tip bot | **PASS** |
| Unresolved threads | 0 of 23 |
| Gate | BLOCK: CONFLICTING + checks + Lane B |

**Why stalled:** ~2.5 months freeze after a long bot-fix loop; Cursor MCP naming / native fixture work was hard, then tip bitrotted on the same registration conflict lines.

**Next:** rebase/re-cut from `upstream/main`; re-verify iOS fail on fresh tip (may be stale). Product case still holds (Cursor prose mangling → tappable URL cards).

## Missing tools — upstream take / refuse

| Tool | Call | Rationale |
|------|------|-----------|
| **search_content** | **Upstream YES** | Hub `GET/POST /api/sessions/content-search` already on upstream. Fork main already has the MCP/CLI wrapper (`d0bcac38e`, retarget of heavygee/hapi#172). Pure addition once lodged. |
| **link_issue** | **Upstream YES** (hub+CLI) | Sibling of upstream `link_pr`. Soup has MCP + `PATCH /api/sessions/:id/link-issue`; **neither fork main nor upstream has the hub route**. Needs a real product PR, not a CLI-only paste. |
| **set_voice_mode** | **Fork-only for now** | Upstream already has a voice stack (routes, docs, clients). This tool is a thin `metadata.voiceMode` toggle + Claude turn-shape prompt aimed at estate phone/relay + `AGENT_NOTIFY_SUMMARY` spoken replies. Upstreamable later as part of a deliberate voice turn-shape package — silently skipping it is wrong; lodging it alone without that package is the wrong fight. Revisit only if operator overrides. |

## `search_content` anomaly (process gap)

1. Landed on **fork main** as `d0bcac38e` ("Retarget of heavygee/hapi#172 onto fork main") — soup/overseer work promoted into the sync branch.
2. Later soup compose also carries it; never opened on `tiann/hapi`.
3. Same family as #2021's `re-thin … onto origin/main`: **fork-main / soup landings that skip the upstream PR step**, then every sync treats the symbols as conflict fodder.

**Process fix (carry into umbrella):** any new MCP tool that touches `startHappyServer.ts` needs an upstream PR (or an explicit documented fork-only decision) **before** it is allowed to claim a soup required-surface / fork-main slot. Required-surface gate catches drops; it does not catch "landed only on our side."

## Structural seams (do these before more tool PRs)

### A. Optional citation steer fields (`shared/src/sessionCitation.ts`)

- Upstream `buildSessionCitationSteerInstruction({ inspectTool })` — inspect only.
- Fork/driver richer helper **requires** `pingTool` today (optional: list/search/spawn/content). Measured on driver tip 2026-12-02: `pingTool` still required — Meta's "made optional locally today" is absorb WIP / not on tip; verify before lodging.
- Upstream callers (`agy/utils/systemPrompt.ts`, `pi/hapiExtension.ts`) pass `{ inspectTool }` alone and would not compile against the fork shape.
- Meta already made `pingTool` optional in compose repair `e29d3947d` (absorb WIP) — still needs an **upstream** PR so the shape stops fighting every sync.
- **PR shape:** make `pingTool` (and other fork extras) optional; keep inspect-only path byte-compatible with upstream callers. Turns our richer prompt into a pure addition.

### B. Tool-registration table in `startHappyServer.ts`

- Both sides add tools on the same lines — single worst recurring sync conflict.
- **PR shape:** data-driven register list (name → schema/handler/flags); adding a tool = one entry. Genuine extension seam; pairs with Attention's "reduce conflict surface" instinct.
- **Friction / kill:** if review says "too abstract for N tools," abandon registry and fall back to strict sequential rebases + citation-optional only. Do not dig in.

## Proposed waves (Attention pattern — after Meta OK)

Hold until Meta reviews this plan. Then:

| Wave | Work | Peer style |
|------|------|------------|
| 0 | Structural A (citation optional) ± B (registry) | 1–2 peers; small PRs; lodge first |
| 1 | Re-cut #2010 search_peers; supersede #2021 archive clean | Parallel peers; chip each PR |
| 1b | Rebase #1564 display_links | Peer; may trail 1 if registry lands first |
| 2 | New: search_content MCP/CLI; New: link_issue hub+CLI | Peers after Wave 0 seams |
| HOLD | set_voice_mode | Explicit fork-only until operator overrides |
| Sweep | Daily `hapi-pr-status` / merge-gate on open set | Job + wake-on-terminal like attention-daily-sweep |

**Hard rules unchanged:** branches from `upstream/main` only; no `docs/operator|plans` / `CLAUDE.md` in upstream diffs; prepare-only on `tiann/hapi`; `hapi link-pr` same turn; `bun run test` never bare `bun test`.

## Umbrella tracking (optional, Attention-like)

If Meta wants public framing: one upstream Discussion + umbrella issue titled around **removing sync conflict set**, not "please take our fork tools." Link each child PR. Skip if operator prefers quiet sequential PRs.

## Meta cuts (2026-12-02 — proceed, no iterative review)

- Wave 0 **alone first** (citation-optional). Do **not** bundle registry.
- Registry = **Discussion/Issue only** until tiann buys in (#1108 maintenance-burden precedent). Kill criterion kept.
- Quiet tool PRs; umbrella **only** for registry.
- #2021 supersede (no rescue). set_voice_mode hold confirmed.
- Wave 2: search_content + link_issue (hub half required for link_issue).
- Thread counts: re-confirmed with repo-copy gate symlink (`5f9cabb32`); #2021 = **0 unresolved across all 222 threads** (paginated).

### Process finding (generalise the twins)

`#2021`'s `re-thin onto origin/main` and `search_content` landing on fork main with no upstream PR are the **same root cause**: work lands in the fork and the upstream step is never taken, so the fork accumulates orphans that every sync then tries to delete. Not two incidents — one process gap. Required-surface catches drops; it does not catch "never proposed upstream."

## Lodged

| Artifact | URL |
|----------|-----|
| Wave 0 issue | https://github.com/tiann/hapi/issues/2736 |
| Wave 0 PR | https://github.com/tiann/hapi/pull/2737 |
| Registry Discussion (ask first) | https://github.com/tiann/hapi/discussions/2738 |
| Wave 1 search_peers successor | https://github.com/tiann/hapi/pull/2739 (supersedes #2010; Fixes #1710) |
| Wave 1 archive_peer successor | https://github.com/tiann/hapi/pull/2740 (supersedes #2021; Fixes #2020) |
| Wave 1 display_links successor | https://github.com/tiann/hapi/pull/2741 (supersedes #1564; Fixes #1516) |
| display_links whitelist admission follow-up | https://github.com/tiann/hapi/issues/2851 (blacklist stays in #2741; whitelist terminates cross-parser divergence — Meta 2026-12-09: cluster is three disagreeing parsers, not "missing a parser") |

### Actions outage window (do not re-litigate “0 checks / CLEAN”)

**Named incident:** [Incident with Webhooks and Actions](https://www.githubstatus.com/) — created **2026-12-02T16:26:01Z**, status `investigating`, impact `critical` (still open when last checked ~18:12Z). Component snapshot during window: **Actions = major_outage**, **Webhooks = degraded_performance** (overall Partial System Outage). Git Ops / API stayed up; PRs later also listed degraded in incident updates.

**Do not misread suite counts on abandoned tips:** a PR can show suites>0 on an older tip and **0 on later tips** without any workflow/config breakage. That pattern is intermittent webhook/Actions delivery drop, not “tip12 broke CI.” Query **current head at recovery time**, never a hardcoded SHA from this note.

| PR | Last tip with suites (content) | Zero-suite / burned tips during incident |
|----|--------------------------------|------------------------------------------|
| #2740 | `602e7d99f` (15:20Z product CI green; Codex Analyze hung×3 cancelled). Later queue drain attached some suites to `239257494` (~17:07Z) but tip-matched Approach never published. | **Retrigger/no-op:** `cf29f2482`. **Real docs clarify:** `239257494` (also 0 suites for a stretch + close/reopen no help). |
| #2741 | `9656f699b` / `0d94bd625` earlier same day | **Retrigger:** `23445e947` (chore requeue). Suites later drained onto it; tip-matched still pending. |
| #2739 | `b90fda49e` (CI green; prior tip-matched All-stages+Nit) | **Retrigger burns (0 suites):** `499932307` (empty chore), `af7c3354a` (docs nudge). Head moved here during outage — do not treat as CI-config regression. |

**Ruled out (Meta + orchestrator):** fork approval gating, `paths` filters, broken workflow YAML on head, PR permissions. Sibling PRs getting suites does **not** disprove a partial outage (intermittent by definition).

**Recovery sequence (locked — current head, not frozen SHAs):**

```bash
# per PR, only after githubstatus Actions AND Webhooks are operational:
HEAD=$(gh pr view <N> -R tiann/hapi --json headRefOid --jq .headRefOid)
gh api "repos/tiann/hapi/commits/$HEAD/check-suites" --jq .total_count
# if non-zero → babysit tip-matched; spend no commits
# if still 0 → Parent prescribes ONE trivial kick; if still 0 → Meta escalates
```

Until then: leaves idle; **no** fresh SHA; **no** CRC. Meta will not ask for another remat quiet window (operator owns impatient bounce); hub-on-`ad51ea786` ping is independent of outage state.

**On Actions recovery (queue drain):** expect a burst of verdicts including stale OIDs, empty-tip/ghost reviews, and zero-finding “greens” that never read code. Leaves must **not act** until a **real tip-matched bot verdict** lands: `commit.oid == head` **and** author ∈ {`github-actions`, `chatgpt-codex-connector`} **and** non-empty body **and** Requirement/Approach/Code dimension lines are read. Thread replies create empty `COMMENTED` `PullRequestReview` nodes stamped with the current tip OID (false Ready if you OID-match alone). Do **not** trust `codex-review:*` labels as tip-current (lag both ways). Thread count / chip / PR summary alone are not enough. Take latest by `submitted_at` among real bot verdicts for one SHA. (Meta PR watcher 2026-12-02 outage; filter hardened 2026-12-08.)

**Upstream Codex triggers (Meta correction 2026-12-08 — do not conflate with fork):** on `tiann/hapi`, `codex-pr-review.yml` is **Actions-only**:

- primary: `workflow_run` on Test `completed` (PR Test runs)
- fallback: schedule `*/10 * * * *` (skips `codex-review:error`)
- retry-with-error: `workflow_dispatch` + `pr_number` (`skipErrorLabel: false`; also gets a **per-PR** concurrency group)

There is **no** `issue_comment` trigger. `codex-mention-response.yml` watches comments but only fires on **`@tiann`** and is a reply bot that never starts a review. So **`@codex review` upstream is a no-op**. A verdict that arrived after someone posted that comment came from cron or Test-completion — true observation, false mechanism. The **fork** may use a GitHub App that *does* respond to a comment; that is a different product surface. Never copy fork-App habits onto upstream Actions.

**`codex-review:error` unblock:** schedule + Test sweeps use `skipErrorLabel: true` and will never touch an error-labeled PR. Remedies: **remove the label** then wait for cron (≤10m) / next Test completion, or **`workflow_dispatch` with `pr_number`**. Do not body-edit / trivial-tip to “synchronize” while the error label is still on. Example: #2740 tip `dfef68b40` sat CLEAN with zero Codex jobs until the label was cleared; dispatch with `pr_number=2740` was the right least-contending retry.

**Fleet concurrency (same day):** PR-triggered + cron reviews share one group `codex-pr-review` (`cancel-in-progress: false`). Rapid tip-pushing queues many runs that mostly cancel and **starve reviews across every open PR**, including other contributors'. `workflow_dispatch` uses `codex-pr-review-pr-{N}` — least-contending option, not a queue-jump. Approach redesign → **one push**, then let Test-completion carry it; do not tip-churn the shared group.

**Large check-surface infra noise (Meta 2026-12-08, #2741):** at ~216 files / ~18 checks, independent infra noise makes an all-green tip on a single run meaningfully below certainty - a property of the surface, not a content signal. Recent #2741 non-greens that taught nothing about code: `ios-simulator`/`mac-catalyst`/`package-tests` **cancelled** (capacity), `build` **failed** via 64× `MavenArtifactFetcher` → `HttpURLConnection` `IOException` (Robolectric jar fetch; main green ≠ branch causal), earlier `unit-cli` `opencodeRemoteLauncher` flake (same-SHA re-run green). Report infra non-greens as routine variance in status; do not escalate each as a fresh product problem.

**Gate-2 vocabulary (who acts):**
- `cancelled` → learned nothing (stopped externally). Re-run; never investigate.
- `failure` with infra signature (dependency/Maven fetch, network, runner timeout) → learned nothing about the code. Re-run; never investigate.
- `failure` with a test assertion → learned something. Investigate before anything else.

All three block gate 2 identically: **"nothing is broken" ≠ ready to merge.**

**Endgame re-run discipline:** fix findings → push → let CI settle → **one re-run of any non-green infra check on that final tip** → then classify and freeze. Do **not** re-run mid-sequence (greens collected before the next push are discarded).

**Gates ≠ feature works (Meta 2026-12-09, #2741 tip `1e8ae668c`):** five-of-five can go green on a tip whose headline feature is inert. Cross-file runtime ordering (launcher stamps `HAPI_CURSOR_ORIGIN_SESSION_ID` → `buildHapiMcpBridge` → `exportHapiSessionEnv` deletes the stamp) is invisible to tip-matched Code review when tests set the env directly rather than exercising launcher→bridge. **HOLD inert tips out of FREEZE/Ready** even if tip-matched CLEAN lands. After the real fix, #2741 needs a **live Cursor-session `display_links` paint** before any lane B grant — dogfood is not optional when gates only verify the review record.

**Origin-clear amend (Meta veto on `d06af42ad`, 2026-12-09):** (1) wipe stays out of `exportHapiSessionEnv`; (2) `runCli` clears origin by **default**, exempt only `mcp`/`display-links` — never an allowlist of wrapped flavors (forgotten flavor → silent parent-chat paint); (3) do **not** pass `exportSessionEnv: false` on Cursor bridge (flag is local to bridge line 90; after revert it cannot save origin, and Cursor owns its session row); (4) keep bridge-ordering test covering both flag values; (5) add `runCli` dispatch test proving clear for a wrapped command and no-clear for `mcp`/`display-links`. Measure next tip against that list before ack. Tip `3034e7b5b` measured PASS.

**#2741 paint gate (Meta 2026-12-09; framing correction same day):** FREEZE blocked until both observed (not "tool OK"): **(a)** fresh Cursor ACP on tip-code **web** (card renderer in this PR: ToolMessage / normalize / reducer / export) - needs tip-soup / stack activate, operator-only; **(b)** child `hapi claude` from Cursor shell must not paint parent chat - **CLI-process-local**, leaf can run **now** against worktree CLI after in-tree `bun install` (do not resolve `@hapi/*` from mirror). Prior MCP paint on the live leaf session does not count. Tip `3034e7b5b` five-point PASS re-verified by Meta. Tip `39f808e42` tip-matched ✅ All stages / gate 3=0 / checks green — wait @tiann on size (no lane B).

**#2741 gate (a) first observation misrouted (Parent 2026-12-11):** fresh Cursor ACP on isolated `:3110` tip stack showed tool success and no card in that chat. The call used `providerIdentifier: hapi` + bare `display_links`. Leaf worktree `.cursor/mcp.json` registers project server `hapi` as **driver** CLI bound to the leaf session. Leaf log pid 2170019 recorded the gate-a href at 04:10:09Z; production hub stored the `display-links` payload on the **leaf** session (`6a109dcf…` seq 17577). Observation session CLI log has no Display-links line. Card absence on the observation chat is therefore not yet evidence that tip renderer failed. Do not label `dogfooded`. Do not mint a tip from this run. Re-observe (a) only when the observation session cannot see the leaf project `hapi` overlay.

**#2741 gate (a) isolated miss is a missing origin supply path (Parent 2026-12-11):** re-observe on `39f808e42` with the leaf project overlay hidden. Fresh session `90c208bc…` called `hapi-90c208bc-…` / `hapi_90c208bc_a1ca_4052_b295_6290bf1bc763_display_links` and got tool-not-found. Peer hub `:3110` stored types text/output/codex/event only; no `display-links` payload on any peer-hub session. Agent shell has `HAPI_CURSOR_ORIGIN_SESSION_ID` equal to that session. Tip MCP child env is 8 keys (`HAPI_MCP_OVERLAY_PID`, `HOME`, `LOGNAME`, `NODE_DISABLE_COMPILE_CACHE`, `PATH`, `SHELL`, `TERM`, `USER`) and no origin. Overlay env is only the installing CLI pid. Bridge skips `display_links` when origin is absent. Independent stdio `tools/list` on the same tip bridge: no origin → skip missing origin; matching origin → per-session name listed; other session origin → skip mismatch; `HAPI_SESSION_ID` alone → skip missing origin. Live ancestry on that run: own overlay pid `2316831` is an ancestor of MCP `2317564`; sibling overlay pid `2222432` is not an ancestor of MCP `2317558`. This is a tip product defect (guard has no legitimate supply path under Cursor's sanitized MCP env), not a renderer miss and not the earlier misroute. Do not label `dogfooded`. Do not stamp origin into `mcp.json` (that makes the origin check tautological). After a supply-path fix, (a) still needs a fresh Cursor ACP paint in that session's own chat; already-running MCP children keep the overlay env they started with.

**#2741 local ancestry paint is verified and is not gate (a) on the PR tip (Parent 2026-12-11):** independent reopen of peer hub `:3110` confirmed the local ancestry supply path paints in the observation session's own chat, and a sibling load of that overlay stays refused. Working-tree a4 `9bc879d9…` stored seq 23 `display-links` (`Gate A4 paint`, `https://example.com/display-links-2741-gate-a4`); live card count 1. Sibling `776cf839…` loaded the a4 overlay; a4 CLI `2381241` is not an ancestor; call of a4's per-session tool returned tool-not-found; sibling card count 0; a4 did not store `gate-a4-sibling`. After local commit `43cec9fdf` (unpushed; PR head remains `39f808e42`), fresh a5 `050b2665…` stored seq 27 `display-links` (`Gate A5 paint`, `https://example.com/display-links-2741-gate-a5`); live card count 1; CLI log bound=caller=a5. Sibling `2e3e68de…` loaded the a5 overlay as MCP `2434946` under sibling CLI `2434005`; a5 CLI `2425149` is not an ancestor; call returned tool-not-found; sibling card count 0; `gate-a5-sibling` is absent from the peer hub. Overlay `mcp.json` has pid and start time and no origin stamp. MCP children have 9 env keys and no origin or `HAPI_HOME`. a5 token is under the peer home, mode 0600; no default-home dir for a5. Served web is tip bundle `index-er-a_tEI.js`. Independent vitest of overlay owner, stdio bridge, overlay install, and `startHappyServer`: 134 passed. `bun run typecheck:cli` passed. Recycled pid remains unit-test only. Unreadable owner environ returns null and withholds `display_links`; that path is code and unit-tested, not a live unreadability experiment. Labels remain only `codex-review:pass`. Do not label `dogfooded`. After this commit is the PR tip, gate (a) still needs a fresh Cursor ACP observation on that landed tip, because already-running MCP children keep the overlay env they started with. Sibling load must stay refused, and the card must appear in the observation session's own chat.

**#2741 tip `43cec9fdf` is Approach Needs changes — park, no auto-fix (Parent 2026-12-11):** PR head is now `43cec9fdf838534c5f706f2d91216b0d0e8d8abb`. CI on that head is green. Merge state is CLEAN/MERGEABLE. Label is `codex-review:changes`. Tip-matched bot review `6293092100` submitted 2026-12-11T04:47:57Z is **⚠️ Needs changes**: Requirement Pass, Approach Needs changes, Code Not reviewed. Gate 3 paginated: pages=2 fetched=138 totalCount=138 unresolved_non_outdated=0. The Approach objection is that Cursor discovery reconstructs launcher context from another process: native Windows falls back to POSIX `ps` and withholds the tool when origin is absent; macOS whitespace splitting of `ps` output can resolve an `HAPI_HOME` path containing spaces to the wrong credential directory. The suggested direction is to resolve the absolute credential directory in the owning CLI and pass it as configuration, keep ownership verification separate, and use existing Windows process identity for ancestry. Park holds. Do not dispatch an auto-fix loop. Design against the Approach objections together, then one push. The leaf working tree has uncommitted edits in `cursorOverlayOwner.ts`, `cursorMcpOverlay.ts`, `cursorMcpOverlay.test.ts`, and `happyMcpStdioBridge.ts` that write `HAPI_MCP_OVERLAY_HOME` into overlay env. Those stay uncommitted until that design decision. `dogfooded` stays off. Origin stays unstamped: observed overlay env keys are pid and start time only. Gate (a) on the landed tip is still unobserved. Independent peer-hub read after the push still shows only the pre-push `display-links` payloads: a4 seq 23 and a5 seq 27. No later observation session exists on `:3110`. After an accepted tip, a fresh Cursor ACP observation is still required. Sibling load must stay refused, and the card must appear in the observation session's own chat. No lane B (233 files). Do not request rebuild.

**#2741 Approach design posted, then approved for one tip (Parent 2026-12-11):** the leaf posted https://github.com/tiann/hapi/pull/2741#issuecomment-7610860051. Independent read: owning CLI resolves the absolute credential directory with `resolveHapiHomeDir()` and passes `HAPI_MCP_OVERLAY_HOME`. The bridge uses that path only when it is non-empty and absolute. Missing or non-absolute values withhold `display_links`, with no fallback to `HAPI_SESSION_ID`, `$HOME`, the child's `HAPI_HOME`, the default home, or a reconstructed process environment. Ancestry still gates credential access. A home path is configuration, not an entitlement claim, so a sibling loader that receives the owner's home path is still refused unless the live owner pid is an ancestor. Origin stays unstamped. Windows identity uses CIM `ParentProcessId` and `CreationDate` through `windowsSystemTool('powershell')`, with no POSIX `ps` fallback on `win32`. macOS stops reconstructing `HAPI_HOME` from whitespace-split `ps` output. A comment cannot produce a new review: `tiann/hapi` main `codex-pr-review.yml` triggers on Test `workflow_run` completion, `schedule`, and `workflow_dispatch`, with no `issue_comment` trigger. `inputId` hashes `head_sha`, `base_ref`, `title`, `body`, and `digest`. Meta approved that design and told the leaf to implement it fully and mint one tip. HEAD remains `43cec9fdf` while that implementation is in progress. `dogfooded` stays off. After the new tip lands and review settles, gate (a) still needs a fresh Cursor ACP observation. Do not claim native Windows live discovery from this Linux host.

**#2741 gate (a) card observed on landed tip `e425a01bc` (Parent 2026-12-11):** independent check agrees with the leaf. PR head and worktree HEAD are `e425a01bc23d6fcd3d62a745cfa886863e48bf9c`. Label remains `codex-review:changes`. No review exists yet for this commit; the latest tip-matched bot review is still the Approach verdict on `43cec9fdf`. CI is still in flight and merge state is UNSTABLE. Gate 3 paginated: pages=2 fetched=138 totalCount=138 unresolved_non_outdated=0. Fresh Cursor ACP session `8cdeadfa…` started at 05:25:26Z, after commit 05:24:52Z, on peer hub `:3110`. Live reopen shows one Links card in that session's own chat, title Gate A6 paint, href `https://example.com/display-links-2741-gate-a6`. Hub seq 25 is type display-links, id `9d597b3c-666a-492c-a724-11ad3f06c08b`. CLI 2764037 logged bound and caller as that session. Own MCP child 2764755 has 10 env keys, overlay pid 2764037, start 43695498, overlay home `/home/heavygee/.hapi-peer/display-links-2741-a`, no origin, no `HAPI_HOME`. Chain 2764755 -> 2764297 -> 2764037. Overlay `mcp.json` for that session has home, pid, and start time, and no origin stamp. Token is under the peer home, mode 0600; no default-home session dir. Served web is tip bundle `index-er-a_tEI.js`. Sibling `93da81d2…` loaded the a6 overlay as MCP 2772794 under sibling CLI 2772217; that child received the owner's home path and overlay pid 2764037. Chain 2772794 -> 2772429 -> 2772217. 2764037 is not an ancestor. Live sibling chat card count 0. Sibling result text is tool-not-found. Sibling stored no display-links payload. a6 stored no `gate-a6-sibling`. Independent vitest of overlay owner, overlay install, and stdio bridge: 69 passed. Recycled pid remains unit-test only. Native Windows discovery remains unobserved from this Linux host. `dogfooded` stays off. This paint is recommend-to-@tiann evidence, not a merge dogfood label. No lane B (233 files). Do not request rebuild. Wait for the tip-matched review on `e425a01bc`.

**#2741 doctor readiness enumerated on `35f459346`; gate (a) re-observed (Parent 2026-12-11):** tip-matched bot review `6294396438` on `7eaa03936` was **✅ All stages passed** (1 Minor): Requirement Pass, Approach Pass, Code Reviewed. The Minor is that doctor can report shell publishing as available when the listener rejects the terminal credential. That is credential-path / diagnostic correctness, not polish-only. Auto-fix was the correct branch. Commit `35f45934629617fb41377831d2df7ed5f2e67b78` is now PR head and worktree HEAD. Doctor enumerates owning session, advertised listener, reachability, credential access, and listener acceptance, and reports publishing only when all hold. A credential GET does not paint a card. Independent vitest of overlay owner, overlay install, stdio bridge, display-links command, doctor, runCli, and startHappyServer: 224 passed. `bun run typecheck:cli` passed. Local Android protocol XML from 07:32:57Z: 594 tests, 0 failures, including `a turn that begins with link cards keeps the trailing summary`. Re-read of the failed `build` on `7eaa03936`: the step name is `Protocol tests (pure JVM, fixtures-driven)`, but the command runs `:core:protocol:test`, `:core:data:testDebugUnitTest`, and `:app:testDebugUnitTest`. Protocol and data tasks completed. Failure is `:app:testDebugUnitTest`, 1410 completed, 32 failed, each `MavenArtifactFetcher` / `HttpURLConnection` I/O. Labels are empty. Merge state is UNSTABLE while checks are still pending. Gate 3 paginated: pages=2 fetched=148 totalCount=148 unresolved_non_outdated=0. Tip-matched review on `35f459346` is still pending. Fresh Cursor ACP session `fa99f247…` started at 07:33:15Z, after commit 07:31:38Z, on peer hub `:3110`. Live reopen shows one Links card in that session's own chat, title Gate A11 paint, href `https://example.com/display-links-2741-gate-a11`. Hub seq 29 is type display-links, id `957fe651-f726-4602-9ffc-fdcdee1fb97d`. CLI 3690064 logged bound and caller as that session. Own MCP child 3690336 has 10 env keys, overlay pid 3690064, start 44462253, overlay home `/home/heavygee/.hapi-peer/display-links-2741-a`, no origin, no `HAPI_HOME`. Chain 3690336 -> 3690170 -> 3690064. Overlay `mcp.json` for that session has home, pid, and start time, and no origin stamp. Token is under the peer home, mode 0600; no default-home session dir. Served web is tip bundle `index-er-a_tEI.js`. Sibling `e8b6bdd0…` loaded the a11 overlay as MCP 3695240 under sibling CLI 3694911; that child received the owner's home path and overlay pid 3690064. Chain 3695240 -> 3695063 -> 3694911. 3690064 is not an ancestor. Live sibling chat card count 0. Sibling result text is tool-not-found. Sibling stored no display-links payload. a11 stored no `gate-a11-sibling`. Recycled pid remains unit-test only. Native Windows discovery remains unobserved from this Linux host. `dogfooded` stays off. This paint is recommend-to-@tiann evidence, not a merge dogfood label. No lane B (236 files). Hold on `35f459346` while the tip-matched review is pending. Do not request rebuild.

**#2741 Code-stage Minors fixed on `7eaa03936`; gate (a) re-observed (Parent 2026-12-11):** tip-matched bot review `6294224258` on `39545838a`, submitted 2026-12-11T06:41:55Z, is **✅ All stages passed** (3 Minor): Requirement Pass, Approach Pass, Code Reviewed. The three Minors are diagnostic or native-behavior findings, not polish-only: preserve the Cursor chat ID for inline-media diagnostics; distinguish listener reachability from credential readiness; retain Android round details when a link card leads the response. Auto-fix was the correct branch. Commit `7eaa03936bb512b8f324384d89da1622bd5a0055` is now PR head and worktree HEAD. Doctor inline-media keeps the Cursor origin chat. Publishing-ready requires credential access as well as listener reachability. Android stores round summaries on `DisplayLinksBlock`. Independent vitest of overlay owner, overlay install, stdio bridge, display-links command, doctor, and runCli: 148 passed. `bun run typecheck:cli` passed. Label is `codex-review:pass`. CI merge state is UNSTABLE because `build` failed: Android app unit tests hit Robolectric Maven artifact fetch I/O errors, 1410 tests completed, 32 failed, all `MavenArtifactFetcher` / `HttpURLConnection` I/O. That failure is not a product assertion from this change. Gate 3 later paginated after the next review. Fresh Cursor ACP session `53f8de2b…` started at 06:48:49Z, after commit 06:47:58Z, on peer hub `:3110`. Live reopen shows one Links card in that session's own chat, title Gate A10 paint, href `https://example.com/display-links-2741-gate-a10`. Hub seq 31 is type display-links, id `0986de96-12f7-4da3-bf74-1e72016d2ebe`. CLI 3592738 logged bound and caller as that session. Own MCP child 3593553 has 10 env keys, overlay pid 3592738, start 44195651, overlay home `/home/heavygee/.hapi-peer/display-links-2741-a`, no origin, no `HAPI_HOME`. Chain 3593553 -> 3592908 -> 3592738. Overlay `mcp.json` for that session has home, pid, and start time, and no origin stamp. Token is under the peer home, mode 0600; no default-home session dir. Served web is tip bundle `index-er-a_tEI.js`. Sibling `a5f2714e…` loaded the a10 overlay as MCP 3599096 under sibling CLI 3598197; that child received the owner's home path and overlay pid 3592738. Chain 3599096 -> 3598367 -> 3598197. 3592738 is not an ancestor. Live sibling chat card count 0. Sibling result text is tool-not-found. Sibling stored no display-links payload. a10 stored no `gate-a10-sibling`. Recycled pid remains unit-test only. Native Windows discovery remains unobserved from this Linux host. `dogfooded` stays off. This paint is recommend-to-@tiann evidence, not a merge dogfood label. No lane B (236 files). Do not request rebuild.

**#2741 tip-matched on `7eaa03936` is Code-stage with 1 Minor (Parent 2026-12-11):** review `6294396438` submitted 2026-12-11T06:58:33Z matches head `7eaa03936bb512b8f324384d89da1622bd5a0055`. Verdict is **✅ All stages passed** (1 Minor): Requirement Pass, Approach Pass, Code Reviewed. The Minor is that doctor can still report shell publishing as available when the listener rejects the terminal's credential, including a diagnosing terminal whose writable `HAPI_HOME` differs from the session home. That is credential-path / diagnostic correctness, not polish-only. Gate 3 paginated: pages=2 fetched=148 totalCount=148 unresolved_non_outdated=1, open thread `cli/src/ui/doctorInlineMedia.ts:329`. Meta directed the leaf to enumerate the doctor readiness conditions together rather than patch one more precondition. `dogfooded` stays off. After the next tip lands, wait for a tip-matched review, then a fresh Cursor ACP gate (a) observation on that landed tip.

**#2741 Code-stage Minor fixed on `39545838a`; gate (a) re-observed (Parent 2026-12-11):** tip-matched bot review `6294084374` on `5cfa63ca5`, submitted 2026-12-11T06:28:09Z, is **✅ All stages passed** (1 Minor): Requirement Pass, Approach Pass, Code Reviewed. The Minor is that doctor treated an advertised dedicated listener as a usable shell command from an ordinary terminal, including stale or foreign endpoints. That is diagnostic correctness, not polish-only, so auto-fix was the correct branch. Commit `39545838aa6e8662657a3ab8b5678bbc70bf671b` is now PR head and worktree HEAD. Doctor lists metadata-only endpoints as advertised and tells the operator to run the command inside the target wrapped session. Shell publishing counts as available from the current terminal only when the owning session resolves and a loopback health check confirms that session ID. Independent vitest of overlay owner, overlay install, stdio bridge, display-links command, and doctor: 118 passed. `bun run typecheck:cli` passed. Label is `codex-review:pass`, which is stale until a review matches `39545838a`. No bot review exists yet for that commit. CI is still in flight and merge state is UNSTABLE. Gate 3 paginated: pages=2 fetched=144 totalCount=144 unresolved_non_outdated=0. Fresh Cursor ACP session `c1881ba5…` started at 06:30:47Z, after commit 06:30:29Z, on peer hub `:3110`. Live reopen shows one Links card in that session's own chat, title Gate A9 paint, href `https://example.com/display-links-2741-gate-a9`. Hub seq 29 is type display-links, id `6d3b3d0e-b5a8-4c52-99b8-b74acbe4051e`. CLI 3418152 logged bound and caller as that session. Own MCP child 3418987 has 10 env keys, overlay pid 3418152, start 44087446, overlay home `/home/heavygee/.hapi-peer/display-links-2741-a`, no origin, no `HAPI_HOME`. Chain 3418987 -> 3418364 -> 3418152. Overlay `mcp.json` for that session has home, pid, and start time, and no origin stamp. Token is under the peer home, mode 0600; no default-home session dir. Served web is tip bundle `index-er-a_tEI.js`. Sibling `36895101…` loaded the a9 overlay as MCP 3431747 under sibling CLI 3430652; that child received the owner's home path and overlay pid 3418152. Chain 3431747 -> 3431091 -> 3430652. 3418152 is not an ancestor. Live sibling chat card count 0. Sibling result text is tool-not-found. Sibling stored no display-links payload. a9 stored no `gate-a9-sibling`. Recycled pid remains unit-test only. Native Windows discovery remains unobserved from this Linux host. `dogfooded` stays off. This paint is recommend-to-@tiann evidence, not a merge dogfood label. No lane B (233 files). Do not request rebuild. Wait for the tip-matched review on `39545838a`.

**#2741 Code-stage Minors fixed on `5cfa63ca5`; gate (a) re-observed (Parent 2026-12-11):** independent check agrees with the leaf. PR head and worktree HEAD are `5cfa63ca5a8d25855e820c7334f40da574cef988`, parent `7270836a69576369621a2775e110cf1cd791c901`. The commit retries a replaced session credential once after an explicit 401, on both the CLI publisher and the standalone helper, and reports the dedicated shell listener in doctor output. Independent vitest of overlay owner, overlay install, stdio bridge, display-links command, and doctor: 116 passed. `bun run typecheck:cli` passed. Label is `codex-review:pass`, which is stale until a review matches `5cfa63ca5`. No bot review exists yet for that commit. CI is still in flight and merge state is UNSTABLE. Gate 3 paginated: pages=2 fetched=143 totalCount=143 unresolved_non_outdated=0. Fresh Cursor ACP session `8d48e7ac…` started at 06:16:33Z, after commit 06:15:21Z, on peer hub `:3110`. Live reopen shows one Links card in that session's own chat, title Gate A8 paint, href `https://example.com/display-links-2741-gate-a8`. Hub seq 32 is type display-links, id `2d4e7808-7336-4421-bac1-cbeb541b3737`. CLI 3291581 logged bound and caller as that session. Own MCP child 3292161 has 10 env keys, overlay pid 3291581, start 44002120, overlay home `/home/heavygee/.hapi-peer/display-links-2741-a`, no origin, no `HAPI_HOME`. Chain 3292161 -> 3291696 -> 3291581. Overlay `mcp.json` for that session has home, pid, and start time, and no origin stamp. Token is under the peer home, mode 0600; no default-home session dir. Served web is tip bundle `index-er-a_tEI.js`. Sibling `9499fa95…` loaded the a8 overlay as MCP 3302688 under sibling CLI 3302044; that child received the owner's home path and overlay pid 3291581. Chain 3302688 -> 3302196 -> 3302044. 3291581 is not an ancestor. Live sibling chat card count 0. Sibling result text is tool-not-found. Sibling stored no display-links payload. a8 stored no `gate-a8-sibling`. Recycled pid remains unit-test only. Native Windows discovery remains unobserved from this Linux host. `dogfooded` stays off. This paint is recommend-to-@tiann evidence, not a merge dogfood label. No lane B (233 files). Do not request rebuild. Wait for the tip-matched review on `5cfa63ca5`.

**#2741 tip-matched on `7270836a` is Code-stage with 2 Minors (Parent daily 2026-12-11 06:12Z):** review `6293909277` submitted 2026-12-11T06:10:19Z matches head `7270836a69576369621a2775e110cf1cd791c901`. Verdict is **✅ All stages passed** (2 Minor): Requirement Pass, Approach Pass, Code Reviewed. Gate 3 paginated: pages=2 fetched=143 totalCount=143 unresolved_non_outdated=2. Open threads are `cli/src/commands/displayLinks.ts:503` (retry once when the session credential changes during publish) and `cli/src/ui/doctorInlineMedia.ts:193` (include the dedicated shell listener in doctor output). The retry is a credential-path / loopback-retry finding. The doctor result currently fails an active session that has only `hapiDisplayLinksUrl`. Neither is polish-only, so auto-fix is the correct branch. The leaf already has uncommitted work on those files plus `scripts/tooling/hapi-display-links.mjs`. `dogfooded` stays off. Origin stays unstamped. No lane B (233 files). ios-simulator is still pending; merge state is UNSTABLE. After the next tip lands, wait for a tip-matched review, then a fresh Cursor ACP gate (a) observation on that landed tip. Do not request rebuild. Driver status exit 0 is idle, not a rebuild request.

**#2741 Code-stage Minors fixed on `7270836a`; gate (a) re-observed (Parent 2026-12-11):** tip-matched bot review `6293611069` on `e425a01bc`, submitted 2026-12-11T05:41:48Z, is **✅ All stages passed** (3 Minor): Requirement Pass, Approach Pass, Code Reviewed. The three Minors are credential-path or host-coverage findings, not polish-only: recheck overlay ownership before forwarding the credential; pin macOS `ps` start markers to a fixed zone and locale; make Cursor ownership tests runnable on supported hosts. Auto-fix was the correct branch. Commit `7270836a69576369621a2775e110cf1cd791c901` is now PR head and worktree HEAD. Discovery still caches the startup ancestry decision. Each display_links call rechecks that the recorded owner generation is still live before reading the credential. macOS `ps` probes run with `TZ=UTC` and `LC_ALL=C`. Ownership tests use the production start helper and a portable child process. Independent vitest of overlay owner, overlay install, and stdio bridge: 74 passed. Label is `codex-review:pass`, which is stale until a review matches `7270836a`. No bot review exists yet for that commit. CI is still in flight and merge state is UNSTABLE. Gate 3 paginated: pages=2 fetched=141 totalCount=141 unresolved_non_outdated=0. Fresh Cursor ACP session `d76c66bd…` started at 05:47:30Z, after commit 05:46:49Z, on peer hub `:3110`. Live reopen shows one Links card in that session's own chat, title Gate A7 paint, href `https://example.com/display-links-2741-gate-a7`. Hub seq 18 is type display-links, id `56e8ff89-b88e-4b75-9195-41657f09e28d`. CLI 2938622 logged bound and caller as that session. Own MCP child 2940064 has 10 env keys, overlay pid 2938622, start 43827848, overlay home `/home/heavygee/.hapi-peer/display-links-2741-a`, no origin, no `HAPI_HOME`. Chain 2940064 -> 2939252 -> 2938622. Overlay `mcp.json` for that session has home, pid, and start time, and no origin stamp. Token is under the peer home, mode 0600; no default-home session dir. Served web is tip bundle `index-er-a_tEI.js`. Sibling `bbac10dc…` loaded the a7 overlay as MCP 2945629 under sibling CLI 2945065; that child received the owner's home path and overlay pid 2938622. Chain 2945629 -> 2945290 -> 2945065. 2938622 is not an ancestor. Live sibling chat card count 0. Sibling result text is tool-not-found. Sibling stored no display-links payload. a7 stored no `gate-a7-sibling`. Recycled pid remains unit-test only. Native Windows discovery remains unobserved from this Linux host. `dogfooded` stays off. This paint is recommend-to-@tiann evidence, not a merge dogfood label. No lane B (233 files). Do not request rebuild. Wait for the tip-matched review on `7270836a`.

**(a) is not our merge dogfood gate** (we are not merging; @tiann merges on size). Stronger reason: the PR's value is a **user-visible card**, and tip-code card render has **never** been observed. Tonight produced five-of-five while the feature was inert (origin stamp deleted after set) — recommending that to a maintainer unverified is the same failure with a bigger audience. Evidence inventory: (b) tip-code verified; a paint on the current stack ≠ tip `web/` (ToolMessage / normalize / reducer in diff); tip-code card never seen. Operator choice: swap-reset → tip-soup → (a), **or** knowingly offer @tiann unverified. Do **not** request rebuild while MemAvailable < 4GiB floor / swap exhausted (window CLOSED ~2.3GiB).

**Soup window = trend, not level (Meta 2026-12-11):** a single MemAvailable reading above the 4096 MiB floor cannot distinguish "stable" from "falling fast". Sample ≥4 readings a few seconds apart before treating a window as usable. Incident: Parent snapshot ~4108 MiB was a point on a falling curve (~50 MiB/s); Meta forbade greenlight. Rebuild takes minutes and previously died mid-vite. While a scarce window matters, do not dispatch competing build-and-test work.

**Remat-hold is not idle (Parent daily 2026-12-11 02:15Z):** `hapi-driver-status --quiet` exit **76** means remat-hold active (0 idle, 75 busy, 76 remat-hold, 2 stale). Hold set 01:41:39Z after rebuild exit 1: "merge conflict on origin/main (tip-forward)". Memory recovering above the 4096 MiB floor is not a soup greenlight while the hold stands. Agents still must not request rebuild / stack-switch.

**#2740 CONFLICTING while Approach parked (Meta 2026-12-11):** DIRTY/`CONFLICTING` on an Approach-rejected PR is **information, not a task**. Do not rebase while design is unresolved — resolution would be thrown away when the redesign lands. Resolve approach first, rebase once afterwards. Park holds.

**#2741 not lane B (Meta 2026-12-09):** ~230 files / ~+20k/−14k (80 product files) vs auto-B caps ≤8 product files / ≤120 product delta - same disposition as #2739 (@tiann). Merge-gate `hapi-laneb-authorise …` is **not** size eligibility (only the chip consults size policy) - never quote it as cleared. Highest-value tip prep: `ios/Hapi/Resources/Localizable.xcstrings` is ~+13.5k/−13.5k for **two** new keys (`Copy Link`, `Links`) - Xcode reserialize; re-apply keys onto base formatting before human review. Fixture laundering check clean (fixtures mechanical two-line touches; tests strongly additive).

**Review-thread pagination (Meta 2026-12-08, #2741; reinforced 2026-12-09):** long PRs exceed GraphQL `reviewThreads(first:100)`. A single page can miss the **newest** threads (`first`) or the **oldest** (`last`) and falsely report gate-3 zero/non-zero. Always paginate with `after`/`$endCursor` and positive-control fetched row count against `totalCount` before trusting unresolved=0. Split **`isOutdated`** explicitly: gate 3 counts **non-outdated unresolved** only. Cross-check with `hapi-pr-merge-gate.sh <n>` (`BLOCK … unresolved review thread(s)` vs `ok`). **Incident 2026-12-09:** Parent Meta-daily snapshot claimed `#2741 threads=0` from `first:100` while Meta paginated **1 non-outdated unresolved** Minor on tip `7fe743727` (131 threads total) - false five-of-five risk; tip-matched ✅ All stages (1 Minor) ≠ gate-3 clear. Fix-not-freeze on credential-path Minors when paint (a) is already blocked. Do not infer body-only vs thread from timing - the tip-matched verdict body lists every Code finding deterministically (`- [Minor|Major] …`).

**Gate 3 ≠ verdict severity count (Meta 2026-12-09, tip `5861be8fe`):** tip-matched headline **"(N Minor)"** answers "what did the reviewer find"; gate 3 answers "what is still open" via paginated `reviewThreads` (`!isResolved && !isOutdated`). Never derive gate 3 from the severity count - a finding may be body-only, already resolved, or outdated after a tip move. **Incident:** Parent reported 2 NON-outdated from "(2 Minor)" while Meta measured **1** open (`startHappyServer.ts` MCP GET fallthrough); the probe-health Minor was already closed. Over-report is the safer wrong direction but still burns a leaf round. Always list open threads by path:line from the GraphQL walk.

**Silent board absence ≠ done (Meta 2026-12-09):** same failure shape as unpaginated threads and severity-as-gate3 — a silent drop reads as resolved. Meta-daily rows must keep **frozen operator-grant pending** PRs visible (`#2737` / `#2839` / `#2854` Lane B grants) even when Parent is not coding them. When something leaves the board, say **why** (merged / descoped / parked / handed off) — never delete the row without a disposition. One-liner OK: `frozen, operator grant pending ×N`.

**Triage `⚠️ Needs changes` by stage, not headline (Meta 2026-12-08; `@codex` step dropped same day):** both Code-reviewed and Approach-rejected tips share the same emoji. Branch on the stage lines before waking a leaf:

1. **`Code — Reviewed`** (Requirement/Approach Pass) → auto-fix is correct. Findings are concrete file:line defects; expect convergence in one or two rounds. Example: #2741 @ `569834544` cleared 1 Major + 2 Minor in a single tip → `bdb51eca5`.
2. **`Approach — Needs changes`** → **do not** dispatch an auto-fix loop. Stop tip churn; design against *all* prior Approach objections at once; **one push**; then let the Test-completion trigger carry the review (no `@codex review` comment). If stuck on `codex-review:error`, remove the label or dispatch with `pr_number`. Auto-fix re-presents design variants and oscillates (too destructive ↔ too refusing). Example: #2740 eleven consecutive Approach rejects with **`Code — Not reviewed` every tip** — Code never ran on the multi-file diff.
3. **`Code — Not reviewed`** is an explicit tell in Parent/Meta reports: “N Majors” understates remaining work when the Code stage never opened the diff.

**#2741 polish-Minor stopping rule (Meta 2026-12-09, tip `5861be8fe`):** after credential-path / loopback-retry classes are closed and tip-matched is ✅ All stages with only **polish-only** Minors (copy, recovery wording, non-security niceties), **resolve threads + FREEZE** — do **not** mint another tip. Each polish tip re-opens the finding lottery and burns (a) tip-soup. Credential-path / validate-then-discard Minors still fix-not-freeze while gate 3 blocks.

**#2741 shell-probe MCP fallthrough (Meta 2026-12-09, fixed `96e9bfaef`):** GET health on `hapiMcpUrl` must not fall through POST-only display-links into HappyServer MCP dispatch — that registers a `link_pr` visibility callback that **persists until shutdown** (cumulative tax on every visibility poll). Health route: narrow method+path match before MCP; require `{ok,sessionId}` identity; refresh on refused (Node + Bun `ConnectionRefused`)/timeout/mismatch. Regression coverage for closed-port + unrelated-HTTP on old port. CI follow-up `b4827212e`: probe fetch mocks cast via `unknown` for `bun typecheck`.

**Deferred follow-up becomes prerequisite (Meta 2026-12-08, #2740/#2838):** when a carved-out follow-up keeps getting re-raised against **new** code paths (not just the path it was carved from), invert ordering — park the feature PR, land the follow-up first, rebase. Tell: three+ Approach rounds each find a different writer of the same state. Example: #2740 tip `8b59416c8c9` Approach Needs changes on Runner-owned dual-writer (primary `spawn_peer` path) after terminal+hostPid was refused into #2838 — so #2838 is load-bearing, not a nice-to-have. **Do not** gut the feature by refusing Runner-owned in-PR (A); **do not** bundle the Hub+CLI chokepoint into the already-fat feature PR (B). Park #2740 (do not close; body-note the block); land #2838 (sole archived-metadata writer + generation-scoped exit evidence) as its own focused PR with the same leaf; optionally land independent Approach suggestions that stand alone (here: Codex attempt check before any destructive RPC regardless of `active`); then rebase #2740 onto #2838.

**Codex `startup_failure` playbook (0 jobs, cannot retry):** absence of a tip verdict ≠ queued — check run conclusion. Body-edit / synchronize / tip kicks **do not help** while the workflow fails at startup (0 jobs). Confirmed Meta PR watcher 2026-12-03; still failing through 2026-12-03T03:34Z across unrelated PRs (e.g. #2748).

**2026-12-02 ~23:35Z onward — repo-wide Codex PR Review `startup_failure`:** `pull_request_target` blocked by GitHub's Dec 2 default Actions event policy ([changelog](https://github.blog/changelog/2026-12-02-github-actions-will-block-pull-request-target-by-default-in-affected-public-repo/)). Product Test/fixtures still succeed. **Operational:** leaves fully idle; no requeues / body-edits / product tips; CRC only via **operator attestation**. #2737 already has a pre-breakage clean tip-matched banked — Lane B / operator TTY unchanged.

**2026-12-03 — two maintainer-only breakages (Meta):** (1) Codex `pull_request_target` Actions policy; (2) iOS workflow red on `main` (runs 12-03T02:33 / 01:43 / 00:01 main failure + 12-02T23:20 unrelated branch). Four-for-four tip + main ⇒ **not a flake**; rerun cannot converge. Display peer cancelled attempt 5 and killed the auto-rerun watch. Do **not** prescribe iOS reruns / CRC / leaf wake / Lane B from this Parent - all three unblock paths are operator-only.

Wave 1 tips at pause: #2739 `3608603e9` (last bot ✅ on older `af7c3354a`); #2740 `0f88bf15b` (Approach tip stands; last bot ⚠️ on older `239257494`); #2741 `253b689ba` (Majors/Minors tip stands; last bot ⚠️ on older `5a9eadaf0`; iOS red ≠ tip); #2737 CLEAN awaiting Lane B.

## Status

- [x] Triage three open PRs
- [x] Scope three missing tools
- [x] Explain search_content anomaly
- [x] Structural seam assessment
- [x] Meta review of this plan
- [x] Wave 0 lodged (#2737)
- [x] Registry Discussion opened (#2738)
- [ ] Wave 1: re-cut #2010 + supersede #2021; rebase #1564 (PRs lodged; babysit paused on Actions outage)
- [ ] Wave 2: search_content + link_issue (hub+CLI)
