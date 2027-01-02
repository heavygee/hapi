---
description: "Coding agents supported by HAPI (Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi, Copilot, Antigravity, Pi, DeepSeek Harness, Grok Bot) and which features each supports."
---

# Supported Agents

HAPI is a wrapper around AI coding agents. One CLI (`hapi <agent>`) starts any supported agent locally and exposes the same session for remote control from the web app, PWA, and Telegram — with permission prompts, message queueing, and seamless handoff between terminal and phone.

Run `hapi` without arguments to choose an agent interactively. The picker shows
all supported agents alphabetically by command name; missing or misconfigured
agents are disabled with a reason. Scripts must use `hapi <agent> [options]`.
`hapi --help` shows HAPI's own help. Options after an agent name belong to that
agent's integration; their supported syntax varies by agent.

## Support matrix

| Agent | Command | Integration | Local | Remote | Permission modes | Resume |
|-------|---------|-------------|:-----:|:------:|------------------|:------:|
| Claude Code | `hapi claude` | Terminal wrapper (local) + `claude` in stream-json mode (remote) | ✓ | ✓ | `default` `acceptEdits` `auto` `bypassPermissions` `plan` | ✓ |
| Codex | `hapi codex` | Native terminal + `codex app-server` (Codex 0.154.0+) | ✓ | ✓ | `default` `read-only` `autoReview` `yolo` (+ `plan` collaboration mode) | ✓ |
| Cursor Agent | `hapi cursor` | ACP (`agent acp`); legacy stream-json resume | ✓ | ✓ | `default` `plan` `ask` `debug` `autoReview` `yolo` | ✓ |
| Grok Build | `hapi grok` | ACP (`grok agent stdio`) | ✓ | ✓ | `default` `auto` `plan` `bypassPermissions` | ✓ |
| GitHub Copilot | `hapi copilot` | ACP (`copilot --acp --stdio`) | ✓ | ✓ | `default` `read-only` `safe-yolo` `yolo` | ✓ |
| Kimi | `hapi kimi` | ACP (`kimi acp`) | ✓ | ✓ | `default` `read-only` `safe-yolo` `yolo` | ✓ |
| OpenCode | `hapi opencode` | ACP (`opencode acp`) | ✓ | ✓ | `default` `plan` `yolo` | ✓ |
| DeepSeek Harness | `hapi dsh` | ACP (`dsh --profile acp` or configured server) | — | ✓ | Managed by DSH ACP composition | ✓* |
| Antigravity (agy) | `hapi agy` | ACP (`agy acp`, agy 1.5.0+); persistent stream-json for older agy | — | ✓ | `request-review` `acceptEdits` `auto`* `plan` `always-proceed` | ✓ |
| Muse.ai | `hapi museai` | ACP (`museai-acp`, community adapter) | — | ✓ | `default` `read-only` `safe-yolo` `yolo` | ✓* |
| Antigravity (agy) | `hapi agy` | ACP (`agy acp`, agy 1.5.0+); persistent stream-json for older agy | — | ✓ | `request-review` `acceptEdits` `plan` `always-proceed` | ✓ |
| Pi | `hapi pi` | `pi --mode rpc` (JSON-line RPC over stdio) | — | ✓ | none (always auto-approve) | ✓ |
| Grok Bot | `hapi grokbot` | ACP (unofficial `grokbot-t3-bridge` — [not an xAI/Grok Build product](#grok-bot)) | — | ✓ | `default` `read-only` `safe-yolo` `yolo` | ✓† |
| Gemini CLI | — | **Removed** — Google sunset the consumer Gemini CLI (2026-06-18) | — | — | — | — |

\* agy advertises `auto` per session over ACP (agy 1.5.4+, some platforms), so HAPI offers it only for sessions whose advertised modes include it; it is never a launch mode — create forms don't offer it and `--permission-mode auto` / spawn bodies reject it.

Gemini is no longer launchable: `hapi gemini` is kept as a tombstone command that prints a clear error, and existing Gemini sessions remain viewable in the web UI but cannot be resumed.

### Feature support

Steer, effort and history controls apply to sessions under remote control. The web UI shows a control only when the running session supports it; "probed" means HAPI checks the installed agent build at runtime and hides the control on builds without it.

| Agent | Steer | Effort switch | Fork / rewind | Branch | Import local history |
|-------|:-----:|:-------------:|:-------------:|:------:|:--------------------:|
| Claude Code | ✓ | ✓ | Fork current point | ✓ | ✓ |
| Codex | ✓ | ✓ (reasoning effort) | Fork (no rewind) | ✓ | ✓ |
| Cursor Agent | ✓ (ACP sessions) | — | — | ✓ | — |
| Grok Build | ✓ | ✓ | Probed | — | — |
| GitHub Copilot | — | ✓ | — | — | — |
| Kimi | — | ✓ | — | — | — |
| OpenCode | ✓ | ✓ (reasoning effort) | Probed (OpenCode v2) | — | ✓ |
| DeepSeek Harness | — | — | — | — | — |
| Muse.ai | — | — | — | — | — |
| Antigravity | ✓ (ACP sessions) | ✓ | Fork, probed (no rewind) | — | — |
| Pi | ✓ | ✓ | Probed | ✓ | ✓ |
| Grok Bot | — | — | — | — | — |

- **Steer** delivers a queued message into the running turn instead of waiting for it to end. See [Composer](./composer.md).
- **Fork / rewind** use the agent's native history; **Branch** starts a new Claude Code, Codex or Cursor session from a Claude Code, Codex, Cursor or Pi conversation's visible history, optionally switching agents. See [Conversation history](./conversation-history.md).
- **Import local history** brings sessions started outside HAPI into the session list. See [Import local sessions](./import-local-sessions.md).

Source: `STEERING_SUPPORTED_FLAVORS` in `shared/src/modes.ts`, `shared/src/flavors.ts`, and the per-agent history capabilities in `shared/src/conversationHistory.ts`.

## Common concepts

### ACP

Most remote integrations speak the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) over stdio through a shared HAPI backend. ACP gives remote sessions bidirectional permission approval, plan/todo updates, question UI, model catalogs, and session resume via `session/load`. Cursor, Grok, Copilot, Kimi, OpenCode, Antigravity, DeepSeek Harness, Muse.ai, and Grok Bot remote sessions all run over ACP. DSH's official ACP server is automation-focused and currently supports committed assistant output, cancellation, one-shot permissions, native session resume via `session/resume`, and per-turn model switching through `session/set_config_option`; it does not provide MCP injection or live tool/reasoning telemetry. Legacy or incompatible DSH ACP servers fall back to a fresh session when native resume is unavailable. Grok Bot's bridge has the narrowest surface of the bunch: no model/effort config, no MCP injection, and `session/resume` with no gap-aware history replay — see [Grok Bot](#grok-bot) below for what that means in practice.

### Permission modes

Permission modes are per-agent — each flavor exposes its own set (see the matrix above). Set the mode at launch with `--permission-mode <mode>` or a shortcut flag (`--yolo`, `--plan`, `--auto-review`, depending on the agent), and switch it mid-session from the web UI or with `hapi set-mode <session-id-or-prefix> <mode>` (active sessions switch immediately; inactive ones use it on their next resume). Semantics vary per agent; see the per-agent sections below.

### Local and remote mode

Work **locally** in the terminal or **remotely** from web/phone, keeping the same conversation when you hand off. The support matrix shows which interfaces each agent offers; DSH, Pi, Antigravity, Muse.ai, and Grok Bot accept input only through HAPI's remote interface. Grok Bot has no local mode at all — it is a remote cloud VM session with nothing to drive from a local terminal.

- **Remote → local:** continue in the terminal. If it shows the remote-control screen, press double-space to return to local input.
- **Local → remote:** send a message from the web UI or phone; HAPI handles the handoff.

See [Seamless Handoff](./how-it-works.md#seamless-handoff) for details.

### Resuming sessions

```bash
hapi resume                # Interactive picker of resumable sessions on this machine
hapi resume <session-id>   # Resume a specific HAPI session
```

`hapi resume` reopens the conversation on this machine, including active sessions you were using from your phone. Gemini and fresh-session-only DSH cannot be resumed. Pi and Antigravity resume with input still controlled from HAPI rather than the terminal.

### Displaying images

HAPI supports two image delivery methods: Markdown images embedded in conversation text and the `display_image` tool.

#### Client support

| Client | Local workspace Markdown images | HTTP(S) Markdown images |
|--------|---------------------------------|-------------------------|
| Web/PWA | Loaded through the authenticated session file API | Loaded directly by the browser |
| Native iOS | Placeholder rows or alternative text; no image loading | Placeholder rows or alternative text, with links where applicable; no inline image loading |
| Native Android | Alternative text or links; no image loading | Alternative text or links; no inline image loading |

The native clients can display images delivered through `display_image`. Those generated-image messages use a separate rendering path from Markdown images.

#### Local Markdown images in Web/PWA

Use standard Markdown image syntax:

```markdown
![Screenshot](screenshots/result.png)
```

For paths containing spaces, enclose the path in angle brackets:

```markdown
![Screenshot](<screenshots/my result.png>)
```

Local Markdown images must meet these requirements:

- The file exists within the current session's configured working directory. Relative paths resolve from that directory, not from the browser URL or a shell command's temporary working directory.
- The file is no larger than 10 MiB (10,485,760 bytes).
- The file has a supported image extension and can be decoded by the browser.
- The normalized path remains within the session workspace. Out-of-workspace paths and `file:`, `data:`, or `blob:` URLs are not supported.

Recognized extensions are APNG, AVIF, BMP, GIF, ICO, JPEG, JPG, PNG, SVG, TIF, TIFF, and WebP. Recognizing an extension does not guarantee browser decoding; for example, Chromium does not normally display TIFF images. PNG, JPEG, GIF, and WebP are recommended for broad browser compatibility.

Local images are read through the authenticated session file API. The referenced file and the session file-reading connection must remain available. A Markdown reference does not create a permanent attachment.

Reachable HTTP(S) images load directly in the browser. The 10 MiB session-file limit applies to local images, not remote image URLs.

In Web/PWA, successfully loaded Markdown images can be clicked, tapped, or opened from the keyboard to launch the same zoomable fullscreen viewer used by `display_image`. Images keep their inline presentation and `no-referrer` behavior. Loading and failed-image fallbacks do not open a viewer. Failed images explain whether the file is missing, too large, unsupported, inaccessible, or temporarily unavailable. Recoverable failures offer a Retry action; unsafe or out-of-workspace paths do not.

#### Using display_image

Use the available HAPI `display_image` tool with an absolute filesystem path when:

- The image needs to be viewable in both Web/PWA and native clients.
- The image is outside the session workspace.
- Markdown image delivery is unsuitable, or the user prefers a separate image card.

The MCP tool accepts supported image content up to 25 MiB. Its supported formats differ from Markdown/browser rendering, so a file unsupported by one method is not necessarily supported by the other.

The MCP `display_image` tool presents the image to the user; it does not provide image input to the model for inspection or analysis. Pi's separate `hapi_display_image` extension tool also returns image bytes to the model context.

Neither Markdown references nor the current generated-image delivery path guarantee permanent image storage.

#### Choosing a delivery method

Follow an explicit user or workspace preference when supported and permitted. Without a stated preference, use the available `display_image` tool.

For a Web/PWA-only workflow, users can record a preference in their agent's workspace instruction file, such as `AGENTS.md`:

> I use HAPI Web/PWA only. Prefer Markdown for local images that meet HAPI's workspace, size, and format requirements. Otherwise, use the available `display_image` tool when the file meets that tool's requirements.

Normally show each image once. Do not deliver the same image through both Markdown and a display tool, or redisplay a user-provided image, unless requested.

Check each method's own requirements before using it. Do not switch delivery methods to bypass denied file access or tool approval.


### Mathematical formulas in HAPI Markdown

HAPI renders LaTeX-style mathematics through KaTeX. When generating or revising Markdown intended for display in HAPI, follow these rules exactly:

- Use `\( ... \)` for inline mathematics.
- Use `\[ ... \]` for standalone display mathematics.
- Do not use single-dollar delimiters such as `$x^2$`. Single-dollar math is disabled to prevent currency values such as `$200` from being misinterpreted as formulas.
- `$$ ... $$` remains supported for compatibility, but `\[ ... \]` is preferred for display mathematics.
- Do not put formulas inside inline code, fenced code blocks, or other code content.
- Use only LaTeX commands supported by KaTeX. TikZ is not supported.
- Do not use bare `[ ... ]` as math delimiters.

Before sending a response, check every mathematical expression for the correct delimiters. Rewrite any mathematical `$...$` expression as `\(...\)` or `\[...\]`; preserve ordinary currency text such as `$200` as plain text.

## Cursor Agent

HAPI supports [Cursor Agent CLI](https://cursor.com/docs/cli/using) for running Cursor's AI coding agent with remote control via web and phone.

When Cursor resumes mid-idle (for example after a Shell `notify_on_output` wake) and emits ACP activity, HAPI bumps session thinking over the normal `session-alive` keepalive so the list does not stay stuck idle. See [FAQ](./faq.md#why-did-my-session-look-idle-when-the-agent-woke-itself).

### Prerequisites

Install Cursor Agent CLI:

- **macOS/Linux:** `curl https://cursor.com/install -fsS | bash`
- **Windows:** `irm 'https://cursor.com/install?win32=true' | iex`

Verify installation:

```bash
agent --version
```

### Usage

```bash
hapi cursor                    # Start Cursor Agent session
hapi cursor resume <chatId>    # Resume a specific chat
hapi cursor --continue         # Resume the most recent chat
hapi cursor --plan             # Start in Plan mode (shortcut)
hapi cursor --mode plan        # Start in Plan mode
hapi cursor --mode ask         # Start in Ask mode
hapi cursor --auto-review      # Start with Auto (Smart Auto)
hapi cursor --yolo             # Bypass approval prompts (--force)
hapi cursor --model <model>    # Specify model
hapi cursor --cursor-worktree              # Cursor-native worktree (named hapi-<random>)
hapi cursor --cursor-worktree feature-x    # Cursor-native worktree (named)
hapi cursor --cursor-add-dir ../shared     # Extra workspace root (repeatable)
```

Single-file ACP edits can display the before/after diff even when Cursor delivers it separately from the file path.

### Permission modes

| Mode | Description |
|------|-------------|
| `default` | Standard agent behavior |
| `plan` | Plan mode - design approach before coding |
| `ask` | Ask mode - explore code without edits |
| `debug` | Debug mode - hypotheses + instrumentation |
| `autoReview` | Auto (Smart Auto) - allowlist/sandbox/classifier instead of full YOLO |
| `yolo` | Bypass approval prompts |

Set mode via `--plan` / `--mode` / `--permission-mode` / `--auto-review`, or change from the web UI during a session.

Cursor ACP questions accept the options offered by the agent. Skip leaves the question unanswered; abort cancels it. To provide text outside the listed options, send it as an ordinary chat message (it queues while the question is pending), then choose **Skip** to unblock the turn. The agent receives the text as a follow-up message when the queue drains. Completed question cards retain the selected options.

### Cursor-native worktree & multi-root

- New Session **Worktree** for Cursor uses Cursor's `--worktree` (`~/.cursor/worktrees/<repo>/<name>`), not HAPI's sibling-directory worktree.
- Exception: if the spawn `directory` is **already** a linked git worktree (HAPI feature worktree, `driver/`, etc.), the runner does **not** pass `--cursor-worktree` — nesting hangs ACP initialize ([#1085](https://github.com/tiann/hapi/issues/1085)). It creates a HAPI sibling worktree instead, the same as other agents. The runner does the same when `~/.cursor/worktrees` is outside its workspace roots, or when the worktree name is not a safe one (letters, digits, `.`, `_`, `-`). From a terminal, `--cursor-worktree` with such a name is rejected. Branching a conversation from a Cursor worktree session HAPI has no record of (started before branching existed) starts in the main checkout shown in the dialog.
- Mid-session: send `/worktree`, `/apply-worktree`, `/delete-worktree`, or `/add-dir <path>` (isolated pass-through).
- CLI: `hapi cursor --cursor-worktree feature-x --cursor-add-dir ../shared` (Cursor's own `--worktree` is treated as `--cursor-worktree`)
- ACP ignores Cursor's plain-text `Using worktree: …` stdout banner so remote `sessionType: worktree` can initialize (fixed in [#1085](https://github.com/tiann/hapi/issues/1085)). Other non-JSON ACP stdout remains a fatal protocol error.

### Slash pass-through (remote)

These commands are isolated in the queue and forwarded to the agent (ACP prompt or legacy `-p`):

`/compress` `/summarize` `/compact` `/model` `/multitask` `/best-of-n` `/worktree` `/apply-worktree` `/delete-worktree` `/add-dir` `/context` `/fork` `/auto-review`

On ACP, the `/` menu also lists the commands the live Cursor session advertises. Any message shaped like a slash command (`/name` or `/name args`) is sent in its own turn, never batched with, steered into, or Bridge-replayed alongside other prompts.

Interactive TUI-only commands (`/config`, `/mcp`, `/sandbox`, `/btw`, `/rewind`, …) are not supported remotely.

### Modes

- **Local mode** - Run `hapi cursor` from terminal. Full interactive experience.
- **Remote mode** - Spawn from web/phone when no terminal. New Cursor sessions use `agent acp` with HAPI permission approval, plan/question UI, and richer tool updates. Legacy sessions created before the ACP migration may still resume via the old `agent -p` stream-json path temporarily.

Cursor plan proposals show as a plan card with one-shot Allow / Deny, and a pending plan or question marks the session as waiting for input. Incremental todo updates merge into the current list, cancelled tasks keep their status, and an empty update clears the list.

### Model errors

Cursor sometimes reports a transient model error inside a turn instead of failing it. HAPI detects these, shows a banner in the chat and an indicator in the session list, and sends a notification. **Bridge & retry** re-sends your last message as a one-shot recovery prompt; a new message from you always takes precedence. The hub owner can opt in to automatic retry (off by default).

### Limitations

- **Multitask UI** - `/multitask` is slash-driven; HAPI does not yet provide an Agents Window-style fleet pane. Subagent `cursor/task` notifications show as CursorTask cards when the agent emits them.
- **Legacy sessions** - Cursor sessions created before the ACP migration can still resume temporarily via stream-json. Start a new Cursor session to get ACP permissions, plans, todos, and question support.
- **Session resume** - ACP sessions resume through `session/load`. Old stream-json `session_id` values are not loadable via ACP; those sessions keep using the legacy path until you start fresh.

#### Legacy stream-json safety: AskQuestion behavior

New cursor remote sessions go through ACP, which handles `AskQuestion` via the bidirectional `cursor/ask_question` extension method and is immune to the issue below. The intercept described here exists only for legacy sessions that resume via the older `agent -p` stream-json launcher.

When running cursor-agent under `--print --output-format stream-json`, the cursor-agent CLI returns a synthetic `Questions skipped by the user, continue with the information you already have` response for the `AskQuestion` tool because there is no IDE surface to render the question. The agent's underlying model can interpret this as legitimate user consent and act on it.

HAPI's legacy event converter intercepts this synthetic response and rewrites it to an explicit `no_input_surface` error (`status: failed`), so downstream consumers (web UI, Telegram, log readers) surface the fabrication as an error instead of silently passing through fabricated consent. The intercept scans the raw `tool_call` payload for the literal marker text and is scoped to `AskQuestion`-shaped (and converter-fallback `name=unknown`) calls; legitimate read/write/function tools are not affected.

The intercept drains naturally with the legacy session population - resumed pre-ACP sessions are the only path that still hits this code.

Tracking issue: [tiann/hapi#784](https://github.com/tiann/hapi/issues/784).

## Grok Build

HAPI can run the official Grok Build CLI locally and control the same coding session remotely from the Web/PWA.

New sessions prefer unified Grok Build 2.x. If it replaced Cursor in place and is only reachable as `agent` or `cursor-agent`, HAPI uses that command and reopens the session with it. Existing sessions, including `hapi grok --resume <id>`, keep using `grok`.

### Install

Install Grok Build using the official installer:

::: code-group

```bash [macOS / Linux / WSL]
curl -fsSL https://x.ai/cli/install.sh | bash
```

```powershell [Windows PowerShell]
irm https://x.ai/cli/install.ps1 | iex
```

:::

Verify the installation:

```bash
grok version
```

### Authenticate

HAPI reuses the Grok CLI's local authentication. On a headless runner machine, authenticate once with device-code login:

```bash
grok login --device-auth
```

Alternatively, configure an xAI API key in the runner environment:

```bash
export XAI_API_KEY="xai-..."
```

Do not place API keys in HAPI configuration files, logs, or a repository.

### Start a session

Start the native Grok Build TUI:

```bash
hapi grok
```

Start with explicit launch settings:

```bash
hapi grok --model grok-4.5 --effort low --permission-mode default
hapi grok --yolo    # Shortcut for --permission-mode bypassPermissions
```

Sessions created from a HAPI runner start in remote mode automatically. Terminal-created sessions start in the native Grok TUI and can switch to remote control without parsing terminal output.

### Permission modes

Grok exposes four permission modes:

- `default` — tool requests are shown in HAPI for approval or denial.
- `auto` — Grok's own Auto mode: HAPI forwards Grok's `/auto` command to the session. Auto depends on account and CLI-build availability — if Grok does not advertise the `/auto` command, HAPI falls back to `default` and posts a notice in the session.
- `plan` — HAPI asks Grok to plan only and rejects tool execution requests.
- `bypassPermissions` — tool requests are automatically approved for the session (`--yolo` shortcut).

Use `bypassPermissions` only in a trusted workspace.

### Resume and handoff

Remote mode uses Grok's ACP stdio agent (`grok agent stdio`). HAPI stores the native Grok session ID and uses it for:

- ACP `session/load` after a restart.
- `grok --resume <session-id>` when switching back to the native TUI.
- `hapi resume <hapi-session-id>` from a terminal.

For a new local session, HAPI supplies a UUID with `grok --session-id`, so the session can be resumed without scraping the fullscreen TUI.

### Fork and rewind

When the Grok CLI build advertises them, HAPI uses Grok's ACP extension methods to fork the conversation (current point or from an earlier message, via `_x.ai/session/fork`) and to rewind the conversation to an earlier prompt (via `_x.ai/rewind/*`). Capabilities are probed per session, so older builds simply hide these controls.

Remote **Steer** sends the queued text with `_x.ai/interject` while a normal prompt is still running, and Grok folds it into that turn. Slash commands, a waiting approval, and a message whose mode differs from the turn stay queued. A CLI build that does not implement the method leaves the message queued for the next turn.

### Model and effort controls

The Create page discovers Grok's ACP model catalog and the reasoning-effort choices advertised for each model. Remote sessions can switch both model and effort between turns; HAPI applies them through ACP `session/set_model` and `session/set_mode`. From the terminal, pick them at launch with `--model <model>` and `--effort <level>`.

HAPI also exposes Grok's common slash commands, discovers skills from `.grok/skills`, `~/.grok/skills`, and shared `.agents/skills`, and asks Grok to set a concise HAPI session title after the first normal prompt.

### Current limitations

- OAuth/device-code login must be completed outside the HAPI Web UI.
- Grok subscription, credit, and model availability are controlled by xAI.

If a remote session reports authentication failure, run `grok login --device-auth` on the runner machine and retry.

## Muse.ai

`hapi museai` wraps the community ACP adapter [`museai-acp`](https://github.com/ana52070/museai-acp)
(Meta **muse.ai personal agent** — not BrokkAi/muse-acp / Muse Code). Install a
**pinned** release (prefer GitHub `v0.2.1` / `uv tool install git+https://github.com/ana52070/museai-acp@v0.2.1`
when npm lags), then log in once with `museai-acp login` on the runner host.

```bash
hapi museai
# offline protocol dogfood (no account):
HAPI_MUSEAI_ACP_ARGS_JSON='["--mock"]' hapi museai
```

Override the binary with `HAPI_MUSEAI_ACP_PATH`. Spawn always pins
`MUSEAI_APPROVAL_MODE=ask` and `MUSEAI_ALLOW_OUTSIDE_CWD=false` unless those env
vars are already set. New sessions start in `cloud_muse` unless `MUSEAI_MODE`
or `--museai-mode` chooses `local_coding`. The new-session form and the composer
settings sheet can switch between `cloud_muse` and `local_coding`. In-session
`/mode local_coding|cloud_muse` still works. The new-session form and the composer
settings sheet also offer Default, Read Only, Safe Yolo, and Yolo. Yolo blanket-
approves later permission requests on that session, including `ping_peer` and
`inspect_peer`. A mid-session change applies to the running session. Local tool
calls still go through HAPI's standard `session/request_permission` UI unless the
permission mode auto-approves them. In `cloud_muse`, a turn driven
by HAPI can call the HAPI session tools: `list_peers`, `search_peers`,
`inspect_peer`, `ping_peer`, `spawn_peer`, `archive_peer`, `change_title`,
`link_pr`, `display_image`, `display_video`, `display_media`, `session_job`,
`session_waiting`, `skill_lookup`, `search_content`, and the ferry tools.
The same path can list Muse goals, tasks, library, mail, spaces, and memory.
If the adapter stream cuts a tool tag short, HAPI reads the finished reply from
the Muse side chat before deciding that no call was made. While the HAPI
session is active, it also holds one Muse `chat.subscribe` stream on the bound
side chat, so a finished assistant reply written there, including the live
delta stream, can run the same calls and send the result back into that chat.
That side-chat runner stays on `cloud_muse`. In `local_coding` the adapter
already executes the MCP tags, and replaying them would run the narrower
cloud allowlist and send successful calls a second time.
A repeated delivery of the same side-chat event is ignored, so the assembled
reply stays the text Muse actually wrote. Sensitive calls ask first unless the
session permission mode auto-approves them. A ping counts as delivered only
when the tool result says the hub accepted it, and the ping is attributed to
the Muse session that sent it. The composer slash menu lists the adapter
commands `/shells`, `/memory`, `/sessions`, `/mode`, `/status`, `/compact`,
`/clear`, `/clear-pool`, and `/help`, plus any later commands the adapter
advertises. `local_coding` tool calls, edit diffs, and plan updates appear in
the HAPI transcript. Files Muse names as `sandbox://` or `/media/raw/` are
downloaded into `.hapi-muse-artifacts` in the session directory, and images
or media are shown in the chat. Image/audio prompt attachments
are not supported (`promptCapabilities.image/audio` are false). A file attached
to a Muse message is copied into a place that session can read: `cloud_muse`
receives it under `workspace/handoffs/inbound/hapi-attachments/`, and
`local_coding` receives it under the session directory. The prompt names the
delivered paths. Personal single-account use only — do not run parallel Muse
sessions against one quota. Archive and reopen restore the same HAPI session
through the stored Muse ACP id. The adapter creates a Muse side chat for that
session. HAPI records that side chat id and title on the session, and names
the side chat with the HAPI session name. A later HAPI rename updates the
Muse side chat title to match. Reloading the ACP session opens a new side chat;
the previous side chat id stays on the session as the earlier match. Model
switching, effort, steer, fork, rewind, and cost display stay unavailable
while the adapter does not expose them.

Muse workspace files move through the HAPI artifact ferry. Nothing moves unless
an agent or the operator asks. `hapi ferry list|export|deliver|import` and the
`ferry_list`, `ferry_export`, `ferry_deliver`, and `ferry_import` tools copy
named files. Default mode asks first and names the files. YOLO and safe-yolo
proceed without that extra confirmation. Writes larger than one Muse message
are sent in append chunks, including images. Export skips `node_modules`, build
caches, and audit screenshots unless screenshots are requested. Delivered
copies land on the receiving session's machine and stay until an agent or the
operator deletes them. Returns for Muse land in the inbound staging folders,
not in a live Space. Muse lists `hidden_files` but refuses writes there from
the ferry login, so a refused goal-tied return lands in
`workspace/goals/<goal-slug>/hapi-ferry-inbound/` and the result reports that
path.

## DeepSeek Harness

`hapi dsh` uses the shared ACP transport and keeps DSH's runtime outside HAPI. The
default entrypoint is the official `dsh` CLI with `--profile acp` (the ACP profile
ships with `@deepseek-ai/dsh` since 0.2.0). Configure a different ACP server or a
source checkout with `HAPI_DSH_ACP_COMMAND`, `HAPI_DSH_ACP_CONFIG`, or the JSON
argument array `HAPI_DSH_ACP_ARGS_JSON`. `HAPI_DSH_ACP_CONFIG` passes a `--config`
path to the server named by `HAPI_DSH_ACP_COMMAND`; on the default official CLI
(which has no `--config` flag) it is applied as a `--patch` overlay on top of
`--profile acp`.

```bash
npm install -g @deepseek-ai/dsh@0.2.0-rc.2
hapi dsh
```

The standalone legacy demo is still published as `@deepseek-ai/dsh-acp-demo`; use
it through an explicit override and an exact version such as `0.1.0-rc.7` rather
than npm's stale `latest` tag:

```bash
npm install -g @deepseek-ai/dsh-acp-demo@0.1.0-rc.7
```

A published package still needs a DSH Cordis composition/config. A source
checkout can be launched directly:

```bash
export HAPI_DSH_ACP_COMMAND=pnpm
export HAPI_DSH_ACP_ARGS_JSON='["--dir", "/path/to/deepseek-harness", "run", "demo:acp"]'
hapi dsh
```

DSH sessions are remote-only and fresh-session-only. HAPI does not inject MCP
servers. Model selection is available: the DSH composition's model catalog is
exposed through the session RPC `ListDshModels` and applied per turn with ACP
`session/set_config_option`. Effort pickers are not exposed because the
official ACP contract leaves that surface to the DSH composition. Pending
one-shot permission requests remain answerable in the standard HAPI UI, but
the ACP composition owns the overall permission policy.

## Grok Bot

`hapi grokbot` connects to **Grok Bot**, a cloud-hosted personal agent — **not** [Grok Build](#grok-build) (the xAI coding CLI, `hapi grok`). The names collide; the products do not. HAPI talks to it through an **unofficial, reverse-engineered bridge**, [`CallMeHFK/grokbot-t3-bridge`](https://github.com/CallMeHFK/grokbot-t3-bridge) (MIT, not published to npm). The bridge's own README discloses what it actually talks to: `aiserver.v1.GrokBotService` on `api2.cursor.sh` — **Grok Bot is a Cursor-hosted product**, reached through Cursor's private Connect-JSON API, billed against the Grok Bot weekly allowance rather than any Cursor plan. Treat this the same way you'd treat any unofficial API client: it can change or break without notice, and it is personal-interoperability use, not a vendor-supported integration.

### Install

The bridge is not installable from a package registry; clone it and put its wrapper script on `PATH` (or point `HAPI_GROKBOT_ACP_COMMAND` at the absolute path):

```bash
git clone https://github.com/CallMeHFK/grokbot-t3-bridge.git ~/.grokbot-bridge
# PATH install:
ln -s ~/.grokbot-bridge/grokbot-acp ~/.local/bin/grokbot-acp
hapi grokbot
```

Requirements (from the bridge's own README): Linux with a GNOME keyring, Node ≥ 22, `python3` + `secretstorage` + `cryptography` for the first credential decrypt, and the Grok Bot desktop app logged in once (it can be closed afterward — chat works headless). `GROKBOT_AGENT=<bot-name>` selects which bot on the account to bind to; without it, HAPI uses the account's first agent. `HAPI_GROKBOT_ACP_ARGS_JSON` passes extra CLI args to a forked/patched build of the bridge.

### Permission modes

The bridge issues real ACP `session/request_permission` calls for local-tool and auto-review approvals — the same decision shape Codex and Copilot use — so grokbot gets HAPI's full permission UI (`default`, `read-only`, `safe-yolo`, `yolo`) rather than a server-managed policy like DSH or Pi. **The bridge only renders these as interactive cards when HAPI negotiates `elicitation` support at `initialize`** (confirmed against the bridge's source: without it, even ordinary tool-permission and form requests silently fall back to a desktop-only text notice); HAPI's ACP client always advertises this for grokbot, so the approval UI works out of the box.

### Resume and reconnect

Grok Bot sessions resume through ACP `session/resume`, keyed by a native id HAPI stores on the session (`session/load` is not implemented by the bridge). **Resume does not replay history to a gap-aware transcript** — the bridge exposes no pagination or gap markers over ACP at all, so a reconnect after the bridge's own session→agent binding is lost (cleared local state, a different account) starts a fresh conversation rather than continuing the old one; HAPI's Hub message history remains the record of what was actually said, it just cannot prove the Grok Bot side picked up exactly where it left off. HAPI never silently retries a message whose delivery outcome is unknown (for example, a child process dying mid-turn before a `stopReason` arrives) — it surfaces that explicitly instead of resending on your behalf.

### Current limitations

- **No model or effort controls.** The bridge's `session/set_config_option`/`session/set_model` rebind the ACP session to a **different Grok Bot agent/persona** on your account, not an LLM choice on one agent — multi-bot routing is a possible follow-up, not implemented.
- **No local execution.** Grok Bot is a remote cloud VM session: HAPI advertises `capabilities.terminal: false` for it, and there is no fork, rewind, or branch — those all require a local working tree the session doesn't have.
- **No MCP bridge.** The adapter accepts an `mcpServers` list at `session/new` and silently drops it; HAPI does not mount its skill/peer-tools bridge for grokbot sessions.
- **Turn completion is a heuristic poll**, not a push notification: the bridge polls the cloud transcript (3s interval, 15s quiet grace, 10 minute cap). A reply that goes quiet mid-answer for more than 15 seconds can be cut early; a turn with no confirmed completion after 10 minutes surfaces as a timeout rather than silently hanging.
- **Credentials are not isolated per session.** The bridge's decrypted OAuth state lives in one file (`~/.grokbot-bridge/state.json`) shared by every invocation on the host. Running more than one Grok Bot session concurrently on the same machine (different accounts or bots) is not something this integration has been hardened for.
- **Voice calls and widget cards are untested with HAPI.** The bridge has an experimental, env-gated voice mode (`GROKBOT_VOICE=1`) and a widget-card responder (`GROKBOT_WIDGET_CARD=1`); HAPI does not set either, and their interaction with HAPI's chat/permission UI has not been verified.

`†` Resume reconnects the same Grok Bot agent/persona via `session/resume`; it does not replay a gap-aware transcript — see [Resume and reconnect](#resume-and-reconnect) above.

## Other agents

- **Claude Code** (`hapi claude`) — local sessions wrap the native TUI; remote sessions run the `claude` CLI with stream-json input/output. In remote sessions you can **Steer** a queued message into the running turn (Claude folds it in at the next tool boundary) and change the effort level without restarting Claude. A status line set by a Claude Code plugin is shown above the message box, where web addresses and `[label](https://…)` in it open as links. [Claude Code docs](https://docs.anthropic.com/en/docs/claude-code)
- **Codex** (`hapi codex`) — OpenAI's Codex CLI, with terminal/Web control and a dedicated `plan` mode. See [Codex shared sessions](./codex-shared-sessions.md) for resume, terminal-exit behavior, and launch options. [openai/codex](https://github.com/openai/codex)

  The composer remembers and toggles **fast mode** (Codex's fast service tier) for remote sessions. Remote sessions also load the MCP servers configured in your Codex config alongside HAPI's own tools. To use a custom model catalog, set `HAPI_CODEX_MODEL_CATALOG_JSON` to an absolute path (or `~/…`); HAPI passes it to Codex as `model_catalog_json` unless you already pass that setting with `-c`.
- **GitHub Copilot** (`hapi copilot`) — Copilot CLI over ACP (`copilot --acp --stdio`). Remote sessions can pick a reasoning effort in the composer when the active model offers one; HAPI applies it before the next turn through ACP `session/set_config_option`. [GitHub Copilot](https://github.com/features/copilot)
- **Kimi** (`hapi kimi`) — Moonshot AI's Kimi CLI over ACP (`kimi acp`). Remote sessions can pick a thinking level in the composer when the active model offers one; HAPI applies it before the next turn through ACP `session/set_config_option`. [MoonshotAI/kimi-cli](https://github.com/MoonshotAI/kimi-cli)
- **OpenCode** (`hapi opencode`) — the open-source OpenCode agent over ACP (`opencode acp`). Remote sessions support **Steer**; on OpenCode v2, steered messages are delivered at the next step boundary, and HAPI can fork and rewind the conversation through OpenCode's native history. Remote sessions on Windows with OpenCode v2 support `/compact` and show upstream retry status in the chat. Local OpenCode sessions can be imported into HAPI ([Import local sessions](./import-local-sessions.md)). [opencode.ai](https://opencode.ai)
- **Antigravity** (`hapi agy`) — Google's Antigravity CLI (`agy`) over ACP
  (`agy acp`, added in agy 1.5.0). HAPI checks `agy --version` when the
  session starts; older agy releases, an agy whose version cannot be read,
  and an `agy acp` that fails to start keep the previous persistent
  stream-json integration (no approval prompts in
  HAPI: tools without an allow-rule in agy's `settings.json` are auto-denied).

  **Experimental:** HAPI makes agy usable, but Antigravity/agy itself has
  protocol and runtime limitations that can affect reliability and usability.
  These limitations are in agy, not HAPI; we do not recommend agy for routine
  work when a more reliable agent is available.

  On ACP, one `agy acp` process serves the whole session. The agy conversation
  id is the ACP session id, so a session continues the same conversation
  through `session/resume` without replaying history, whichever integration
  started it. If the agy process dies, the next message restarts it and
  resumes the conversation; a prompt agy never started is restored to the
  composer. Stop sends `session/cancel`, which also ends open tool calls; a
  prompt stopped before agy answered anything also goes back to the composer.

  On ACP, **Steer** a queued message to add it to the running turn instead of
  waiting for the turn to end. HAPI sends it as another `session/prompt`; agy
  finishes any tool call already running, then continues the same turn with
  the new message. The turn's usage includes the steered part.

  Permission modes map to agy's session modes. `request-review` is agy's
  `default` mode, which asks only as agy's own `toolPermission` setting
  (`~/.gemini/antigravity-cli/settings.json`) says; on ACP its approval
  requests show in HAPI. With `toolPermission: always-proceed`, agy runs
  commands and edits without asking, so HAPI shows no approval prompts; set
  it to `request-review` in agy to approve each command and edit from HAPI.
  HAPI cannot override this per session. `acceptEdits` is agy's
  `accept-edits` mode, which also runs edits without asking, and `plan` is
  agy's `plan` mode, which writes a plan instead of running commands or
  edits. `always-proceed` approves every request automatically, including
  one a PreToolUse hook marks `force_ask` (agy does not tell HAPI a request
  came from a hook). `auto` is agy's `auto` mode; agy 1.5.4+ advertises it
  over ACP only on some platforms, so HAPI offers it for a session only when
  that session's ACP `availableModes` include `auto` (the CLI publishes them
  in the session metadata), and the legacy stream-json driver rejects it
  instead of downgrading it to `--dangerously-skip-permissions`. HAPI turns
  Auto on for each prompt and off as soon as agy has answered it, so work agy
  starts by itself after that runs in Request Review. On ACP, mode
  changes apply to the next message without
  restarting agy. Conversation titles come from agy when available; otherwise
  HAPI uses a cleaned first-prompt preview. On ACP each response's
  details show the turn's token usage.

  Remote-only — there is no local terminal input path or PTY/TUI wrapper. MCP
  servers are loaded natively from `~/.gemini/config/mcp_config.json` or
  workspace `.agents/mcp_config.json`, and over ACP HAPI attaches its own
  MCP bridge exposing `change_title`, `session_job`, and `skill_lookup`. When
  `agy acp` reports 1.5.27 or newer (verified with agy 1.5.26), the bridge also
  exposes the [peer tools](./peer-sessions.md), and their calls follow the
  permission mode like any other agy tool. Older servers get no peer tools:
  agy 1.5.2 ran MCP calls without asking
  ([antigravity-cli#1450](https://github.com/google-antigravity/antigravity-cli/issues/1450)). System prompt instructions (`_meta.antigravity.systemPrompt.append`),
  inline image prompts (`promptCapabilities.image` with `@path` fallback), and
  Antigravity manifest/plugin skill discovery are applied automatically when supported.
  [Google Antigravity](https://antigravity.google)

  On ACP, HAPI offers agy's own slash commands in the `/` menu, including
  `/swarm`. `/swarm board` (optionally `/swarm board #channel`) shows the
  swarm's members and board posts in the chat. Each response's details show
  the round's turn count, and running background commands stay visible while
  agy keeps working on them.

  On ACP, agy's questions (`ask_question`) appear as the question card; the
  choice goes back as agy's answer, and no permission mode answers a question
  for you.

  In the web model picker, models with multiple effort variants appear once,
  with a separate effort selector showing the levels in the machine's catalog.
  For example, choose **Gemini 4 Argon** and **High**, or launch with
  `hapi agy --model gemini-4-argon --effort high`. Models with only one listed
  variant keep their original name and have no effort selector. Model and effort
  changes apply to subsequently sent messages; queued messages keep their settings.

- **Pi** (`hapi pi`) — the Pi coding agent running as `pi --mode rpc` (JSON-line RPC over piped stdio); remote-control only, no local TUI input path. [earendil-works/pi](https://github.com/earendil-works/pi)

  HAPI translates a subset of Pi's TUI slash commands to native Pi RPC calls, so they work from the web chat as well:

  - `/compact [instructions]` — manually compact context with optional custom summary instructions (runs Pi's `compact` RPC; the summary is rendered as a dedicated block in the chat with the token delta in its header).
  - `/session` — show session stats (messages, tokens, cost, context usage).
  - `/model [modelId]` — show the current model and available models, or switch with `/model <modelId>`.
  - `/help` — list the commands supported from HAPI.

  Pi's extension commands and prompt templates (discovered via `get_commands`) keep working from the `/` menu, and skills are available through `$skill-name` like other ACP flavors. Other Pi TUI builtins (e.g. `/tree`, `/export`, `/reload`) cannot run over RPC; typing them in web shows an explicit "terminal-only" notice instead of silently forwarding the text to the model.

  Pi sessions include a `hapi_display_image` tool for showing local PNG, JPEG, GIF, or WebP images up to 25 MiB in the chat. Images returned by Pi tools render inline even when the selected model has no vision support. The display tool also returns image bytes to Pi's model context.

  On Pi versions with built-in MCP support (0.99+), HAPI also exposes its peer-session tools through Pi: `list_peers`, `search_peers`, `inspect_peer`, `ping_peer`, and `spawn_peer`. Calls that read another session, send to it, or spawn a session require confirmation in the HAPI UI. `HAPI_DISABLE_PEER_TOOLS=1` hides the tools and keeps the disabled citation guidance in the system prompt.

## Related

- [How it Works](./how-it-works.md) - Architecture and data flow
- [Quick Start](./quick-start.md) - Install HAPI and start your first session
