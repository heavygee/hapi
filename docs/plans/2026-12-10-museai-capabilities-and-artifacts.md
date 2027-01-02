# Muse.ai capabilities, limits, and artifact sharing

Date: 2026-12-10
Tracker for the current flavor: [tiann/hapi#2861](https://github.com/tiann/hapi/issues/2861)
Adapter: `ana52070/museai-acp@v0.2.1` (repo created 2026-11-30; latest release 2026-12-02)
Status: flavor and ferry are committed on feat/museai-acp-flavor. Cloud Muse turns driven by HAPI can call list_peers, inspect_peer, and ping_peer (tiann/hapi#2877), committed as 53d839ee2. Soup tip driver/museai-acp-flavor at e59491acc is pushed, manifest 6a97f9696 is pushed, and Meta has been asked to compose it after the current remat hold. Large Muse writes use append chunks. Files attached to a Muse message are copied into a readable landing path. Archive and reopen restore the stored Muse ACP session. Each new Muse process records the Muse side chat id and title. Jessica was archived and reopened onto the composed CLI on 2026-12-11. She received the peer-tool instructions and emitted list_peers, but the adapter streamed a truncated tag and dropped the finished reply, so the call did not run. The worktree now reads the finished side-chat reply when the streamed tag is incomplete. That recovery is uncommitted and is not on the running process. Warm-pool scratches titled museai-acp scratch are created every 600 seconds with the prompt "Reply with the single word: ready". Failed deletes left those chats in the Muse list. A later voice message typed in the Muse side chat at 13:53 UTC never entered the HAPI prompt loop, so nothing on the estate ran. Jessica still has no live path that executes a peer call. Muse exposes chat.subscribe as an event stream scoped by side-chat id. A probe on Jessica's bound chat returned subscription events immediately. That is the candidate return path for turns started in Muse, and it does not need a history poller. The subscription listener is committed as b5fc368c5, soup tip 29db3c1b5 is pushed, manifest b26ad8517 is pushed, and Meta composed it as 64004c27e. The hub restart landed at 15:16:27 UTC. Jessica was archived and reopened onto that listener. A Muse-side user message was copied into the HAPI session, and Jessica wrote a list_peers tag, but the live stream delivers finished assistant replies as delta events, so the tag did not run. Delta assembly is committed as d479a95d4, soup tip e3f1d6b8d is pushed, manifest 722bb9fc7 is pushed, and Meta composed it as fb7b76bfc. The hub restart landed at 15:45:41 UTC. Jessica was archived and reopened onto that assembler. The Muse-side user message was copied twice, and the assembled list_peers tag was interleaved with itself, so the call failed with invalid JSON. Two chat.subscribe children were alive on the same side chat. The one-subscription fix is committed as b6c0208b3, soup tip 8b9554b94 is pushed, and Meta composed it as 176b9d513. The hub restart landed at 16:17:00 UTC. The first reopen returned 500 because the runner still tracked the archived process; the retry resumed Jessica onto one side-chat subscription. A Muse-side list_peers tag then ran once and returned [OK] with five sessions. A Muse-side ping_peer tag waited for approval on Jessica's session in default permission mode, then ran once. The tool result said the hub accepted it, and the message arrived in the target session. The reopened process sets MUSEAI_WARM_POOL_SIZE=0. Muse.ai permission settings, including Yolo, are committed as 11c2ef462 with setter fix 126c33eef (tiann/hapi#2889). Soup tip cde3ae097 is pushed, manifest caa59ddab is pushed, and Meta is asked to compose it. The live session still hides the permission picker until that layer is serving. Driver tree 207ff038f contains the Muse permission modes. The hub restarted at 17:15:46. Jessica was archived and reopened at 17:18:05 onto process 3407170, still in default mode, with one side-chat subscription. Yolo can be selected from her settings after a reload. A later assessment listed the remaining full-agent gaps against Claude and Pi. The worktree now adds the reachable Muse surfaces from that list: the adapter slash catalog, side-chat titles that match the HAPI session name, the remaining HAPI session tools on cloud_muse turns, artifact download, local tool and plan cards, login readiness, and native permission pickers. That work is uncommitted and is not on the running process. Adapter watch state lives in ~/.hapi/museai-acp-watch.json, with a three-day check of ana52070/museai-acp.

## What this is

HAPI currently wraps the community ACP adapter for Meta **muse.ai personal agent**. That is a different product from Muse Code / BrokkAi `muse-acp`.

The personal agent has its own persistent cloud computer, workspace, Library, memory, Goals/Tasks, connectors, Mail, browser, and media generation. The ACP adapter exposes two modes:

| Mode | Where work happens | Local host files | Cloud Muse abilities |
| --- | --- | --- | --- |
| `local_coding` (adapter default) | Host workspace via adapter tools | Yes, sandboxed to session cwd | Disabled by prompt |
| `cloud_muse` | Muse cloud VM | No | Yes: browse, Mail, Goals/Tasks, image generation |

HAPI dogfood for Jessica used `cloud_muse` because personal memory lives there.

## Capabilities that work today

- ACP v1 stdio: initialize, session/new, prompt, cancel, permission prompts, session/load when persistence is on.
- `local_coding` tools: list, glob, search, read, write, edit, shell (foreground and background), web_fetch.
- Client MCP bridge, including HAPI MCP tools mounted at session/new.
- Project instructions: `~/.museai-acp/AGENTS.md` plus `AGENTS.md` / `CLAUDE.md` / `MUSE.md` up to the git root.
- ACP embedded resources and small workspace text `resource_link`s can be inlined (`embeddedContext: true`).
- `cloud_muse` verified by the adapter author: browse, Goals/Tasks, Muse Mail, image generation (~21s). Video generation is unverified.
- Native Muse app can read uploaded PDF, DOCX, text, Markdown, XLSX, CSV, images, and code. Uploads land in cloud `workspace/user`. Deliverables land in `workspace/your_files` and the Library.
- Other HAPI agents that share the same host cwd can see files `local_coding` writes there. That is ordinary host disk, not a Muse mount.

## Limitations

- `promptCapabilities.image` and `audio` are false. Image and audio prompt blocks are rejected. HAPI falls back to `@path` text.
- Adapter `read_file` refuses binary files (NUL in the first 4 KiB) and caps reads at 128 KiB. It cannot see images even when the file is on disk.
- Image attachments from the HAPI composer become `@/tmp/hapi-blobs/...` paths. Those blobs live outside the session cwd, and HAPI pins `MUSEAI_ALLOW_OUTSIDE_CWD=false`, so `local_coding` cannot read them.
- `@path` text is not expanded by the adapter. Only ACP `resource` / `resource_link` blocks are inlined. HAPI currently sends attachments as `@path` text.
- `cloud_muse` cannot read or write the host filesystem. A host path in the prompt is not an upload into Muse's cloud workspace.
- The adapter sends upstream chat as text only (`items: [{type: text}]` in muse-cli; transport `send(thread_id, text)`). Native Muse file upload is not wired through ACP.
- Cloud artifacts come back as `sandbox://` or `/media/raw/` links. The adapter appends a hint to download them in the browser. muse-cli can download those bytes through the authenticated gateway, but HAPI does not.
- If the cloud agent emits ACP image blocks, HAPI can already surface `generated_image`. Link-only artifacts stay as text.
- No steer, effort switch, fork/rewind, branch, or local-history import in the current flavor.
- No runtime permission switcher. Launch modes exist; mid-session approval stays HAPI-side over `request_permission`.
- One upstream request at a time, 800 ms minimum interval, personal single-account quota.
- Unofficial reverse-engineered gateway. Adapter repo is about ten days old as of this note.
- Parallel Muse sessions on one account are unsafe for quota and thread hygiene.
- Adapter default is `local_coding`. HAPI now starts new Muse sessions in `cloud_muse` unless `MUSEAI_MODE` or `--museai-mode` says otherwise. Mode switch is available from the new-session form, the composer settings sheet, and in-session `/mode`.

## Artifact sharing: what would actually work

A shared filesystem only exists on the HAPI host, and only in `local_coding`. That is the wrong primary path for Jessica collaboration. Her useful work runs in `cloud_muse`, on Muse's own computer.

The Group Control Interface Prototype is a TypeScript Space, not a chat brief. On 2026-12-10 the logged-in account listed:

- Space `group-control-interface-prototype`, runtime `typescript`, updated `2026-12-10 04:43`
- Source under `workspace/ts-spaces/group-control-interface-prototype/`, including `client/src/App.tsx`, `server/src/actions.ts`, drizzle migrations, device/face assets, `DATA-PLAN.md`, and audit screenshots
- Related static Spaces: diagram, Lovense research, VRChat terms, interface collection
- `space-export` returns standalone HTML and does not cover a fullstack TypeScript Space

HAPI cannot currently move that tree. Composer uploads stay on the host. Cloud files come back as links. The gateway already has `fs.list`, `fs.read`, `fs.write`, `fs.raw`, and `media.raw` download. Those are the practical ferry.

Recommended design, after its own issue, before introducing Muse to another agent for implementation handoff:

1. **Outbound Space tree**: list and download a named Space source directory into a host folder the receiving agent can read. Skip `node_modules`, build caches, and audit screenshots unless asked. Include source, migrations, assets, and `DATA-PLAN.md`.
2. **Outbound files**: download `sandbox://` / `/media/raw/` and Library files through the logged-in gateway. Do not ask the operator to fetch them from the Muse web app as the only path.
3. **Inbound files**: write authorized host files into Muse `workspace/user` with `fs.write`, or upload a zip there, then tell the Muse session the cloud path. Host `@path` text is not an upload.
4. **Round trip**: the receiving agent returns patches, notes, or screenshots the same way, so Muse can revise the Space on her own computer.
5. **Cross-host**: Jessica's wrap runs on one machine and the toyplane overseer on another. Land artifacts where the receiving session can read them, or attach them through HAPI. A folder on the wrong host is not a handoff.
6. **Host drop folder** remains useful only for `local_coding` peers that already share a cwd. It does not move a cloud Space.
7. **Do not** mount the Muse VM, open `MUSEAI_ALLOW_OUTSIDE_CWD`, treat `/tmp/hapi-blobs` as a share root, or treat `space-export` HTML as the working system.

## Transfer options

GitHub can carry this handoff for an operator who already uses it. Jessica's GitHub connector is currently disconnected. The official connector can create branches, commit files, and open pull requests on selected repositories. It cannot run a normal `git push`. A repository deploy key is a separate path that can clone and push a whole tree, including binary assets. Use a dedicated private handoff repository. Do not give Muse write access to `heavygee/toyplane`.

GitHub is a poor community default. It needs an account, repository admin rights, and a place to put private working files. Peer messages in HAPI are text. Composer attachments already exist, up to the upload limit, and land in host temp storage that `cloud_muse` cannot read.

The community path is a HAPI artifact ferry that does not depend on GitHub:

1. Pack a named Muse Space or file set into a bundle.
2. Store that bundle as a HAPI attachment the receiving session can download on its own machine.
3. Accept a returned bundle and write it into Muse `workspace/user`.
4. Keep GitHub as an optional backend for operators who want commits and pull requests.

Cheapest falsification before building this:

- Download `client/src/App.tsx`, `server/src/actions.ts`, and the drizzle migrations from the prototype Space and confirm the bytes match the listed sizes.
- Write one small probe file into `workspace/user`, list it back, then delete only that probe.
- Confirm a file landed on the toyplane host is readable from the overseer cwd.

## Framing

Muse's useful work lives on Meta's personal VM, which has its own workspace. The HAPI session still runs on an enrolled runner machine. For Jessica that adapter host is currently oos, with a local scratch cwd. The VM is not a HAPI machine: it does not register with the hub, has no runner, and is not covered by workspace roots or directory listing.

A HAPI runner is an enrolled host the hub can spawn onto and inspect. Muse cloud is a foreign workspace reached through the logged-in adapter. File sharing is transfer between those filesystems.

## Open decisions

Recorded 2026-12-10 from the operator discussion, plus Jessica's answer on return landing.

1. Operator accepted: do not treat Muse as a HAPI machine. Muse cloud stays a foreign workspace reached through the local adapter.
2. Answered for the operator: yes. `cloud_muse` is the collaboration surface because memory, the Space, and the Library live there. `local_coding` is only for host-side edits on the adapter machine.
3. Operator: choosing GitHub, Drive, or another hop is mostly outside HAPI. HAPI can advise. The HAPI ferry is the part HAPI can own, but only if it can move files without publishing HAPI or the Muse computer to the public internet. Recommended shape: the adapter host already holds the Muse login and can list, read, and write the Muse workspace through the authenticated gateway. HAPI does not need inbound public access for that path. Public share links and Cloudflare Access are fallbacks, not the default.
4. Operator: GitHub access between the two agents is a secondary matter outside HAPI. Unused unless GitHub is chosen for a specific handoff.
5. Operator: nothing moves by default. Agents decide what they need to move. Agents and operators need a standing description of the collaboration and transfer capabilities.
6. Operator: omit audit screenshots unless someone asks for them.
7. Operator: the receiving agent decides where landed files go, after the ferry has put them on a machine that agent can read.
8. The first answer was specific to the Group Control Interface Prototype. Jessica was asked again for a general rule. Inbound files land in a hidden per-project staging folder. For goal-tied work: `workspace/goals/<goal-slug>/hidden_files/inbound/<YYYY-MM-DD-HHMM>-<sender>-<topic>/`. With no goal yet: `workspace/handoffs/inbound/<project-slug>/<YYYY-MM-DD-HHMM>-<sender>-<topic>/`. Preserve relative folder structure, report the delivered path, and keep the snapshot until she has verified the result. Outbound working files go in `workspace/goals/<goal-slug>/hidden_files/outbound/<YYYY-MM-DD-HHMM>-<recipient>-<topic>/`, with a short manifest. A finished deliverable for the operator goes in `workspace/goals/<goal-slug>/files/`. She applies Space changes herself through the artifact tools. HAPI must not auto-apply an inbound folder, auto-sync a workspace, or move anything unless an agent or the operator asked for that specific handoff. Per project she still decides the goal slug, draft versus finished deliverable, what to apply, the topic name, the system of record, and how long to keep an applied snapshot. The prototype path from the first answer is one instance of this rule.
9. Operator: operator, the Muse session, and a peer agent may all start a transfer. The operator can use the same tools the agents use.
10. Operator: follow the session approval mode. In YOLO, the transfer proceeds as YOLO. Default mode should ask, naming the files that would leave. Delivered bundles stay on the receiving machine until an agent or the operator deletes them. No timer. Space is cheap; cleanup is the same job as other files agents create.
11. Operator: chosen per session when the transfer happens. The default depends on what the ferry can produce. Recommended ferry default: a zip of the named files, because Muse unpacks zips and has no verified whole-folder upload.
12. Operator: yes. The ferry must leave the files readable on the receiving session's own machine.
13. Operator: yes. Lock a community default transfer first, then decide whether this handoff uses that default or GitHub.
14. Operator: no mediation. A real integration means the agents can do the file transfer themselves. The operator may still start a transfer, and the agents must be able to start and complete one without the operator copying files.
15. Operator: the toyplane agent should take what Jessica made, wire it in, and adjust it to the real system. If Jessica keeps designing, the toyplane agent tells her what changes to make.
16. Answered: a full Muse agent type can exist without the ferry. Full type improves talking to Muse. The ferry is what lets another agent receive the working system. Build the ferry under its own issue.
17. Operator: parallel is fine if they are independent. They are independent enough to proceed in parallel.
18. Operator: yes. The community default should be a reusable HAPI ferry.

Operator chose `cloud_muse` as the spawn default for now. A later setting can make that choice configurable. The composer mode control follows the existing settings-sheet pattern.

The Muse gateway lists `workspace/goals/<goal-slug>/hidden_files` and refuses writes there from the ferry login (`path is not accessible`). A goal-tied import aimed at `hidden_files/inbound/` falls back to `workspace/goals/<goal-slug>/hapi-ferry-inbound/` and reports the delivered path. `workspace/handoffs/inbound/` accepts writes.

A Muse `fs.write` whose serialized payload exceeds 65535 bytes fails. The ferry writes files larger than 24000 bytes as append chunks. A 2037438-byte PNG imported through `hapi ferry import` and exported back matched sha256 `8fb94c6e62e3f6e55a985a31230cb78a9decc328f9c6a3e3573ab2ebe7d8ec43`.

A file attached to a Muse message is copied into a place that session can read. `cloud_muse` receives it under `workspace/handoffs/inbound/hapi-attachments/`. `local_coding` receives it under the session directory. The prompt names the delivered paths.

## Mode behavior for the Muse integration

`local_coding` and `cloud_muse` are modes of one Muse session. They are not two agent types, and they are not permission modes.

The operator can switch them with `/mode local_coding` or `/mode cloud_muse`, or with the Muse mode control. The adapter also accepts ACP `session/set_mode`. The agent does not switch modes by itself when asked to edit host files. A new session starts in `cloud_muse` unless the launch chooses `local_coding` or `MUSEAI_MODE` is already set.

For the integration: keep one Muse agent type. Starting mode is a launch default, separate from any later switcher. File transfer does not require switching to `local_coding`. The ferry talks to the logged-in gateway from the adapter host in either mode. `local_coding` remains available when the work is editing files on the adapter machine.

The mode-as-model analogy is only partly useful. Muse has no model catalog, and the starting mode is the launch choice that most changes the first reply. A model choice usually keeps the same tools and workspace. A Muse mode changes the prompt, the available tools, and which filesystem is in play. Switching later is a capability change. Copilot agent mode and Codex collaboration mode are closer analogies.

The Muse mode control follows the composer settings sheet used for Codex collaboration mode and Copilot agent mode. The new-session form has the same choice and defaults to `cloud_muse`. Slash `/mode` remains available.

Delivered ferry copies are ordinary files on the receiving machine. Composer uploads are different: they live in a session temp directory under the OS temp folder, unfinished chunked uploads expire after 15 minutes, and the session upload directory is removed when the session ends. That cleanup does not apply to a delivered handoff copy.

## Process for later product work

- Current flavor, spawn-peer, and dogfood stay under #2861 until that slice is committed and reviewed as a PR.
- Artifact sharing is a separate product change. File a new issue before any `cli/` / `hub/` / `web/` / `shared/` edit for it.
- Promoting Muse from a DSH-shaped flavor to a full agent type is another issue, after dogfood shows the wrap is worth that surface. A full agent type still needs the artifact ferry; packaging alone does not hand a Space to another agent.
- Upstream PRs come from `upstream/main`, follow the usual HAPI review path, and do not include operator-only docs.
