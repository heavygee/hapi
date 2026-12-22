# CLAUDE.md (fork-local guide for Claude Code)

This is a fork-local Claude Code guide for `heavygee/hapi`. Claude Code reads this file automatically in addition to `~/.claude/CLAUDE.md` (user-level) and `AGENTS.md` (project root, byte-identical to upstream `tiann/hapi`).

## Read first (fork canon)

| File | Purpose |
|------|---------|
| [`docs/operator/AGENTS.md`](docs/operator/AGENTS.md) | **Canonical fork guide** — HAPI baseline + fork intent + upstream PR discipline. **Open its "High-signal index"** before dogfood/handoff (inline media, soup, intake). Supersedes root `AGENTS.md` for fork-specific behavior. |
| [`docs/tooling/feature-work-lifecycle.md`](docs/tooling/feature-work-lifecycle.md) | **Sole workflow doc** — read first for any local dev flow; § Proof tiers = `display_image` / `display_video` / `hapi-display-image.mjs` |
| [`docs/tooling/new-feature-intake.md`](docs/tooling/new-feature-intake.md) | New product behavior — discovery, peer spawn handoff (`§0` block), soup vs clean demo, gates before operator test. |
| [`docs/tooling/pr-review-loop.md`](docs/tooling/pr-review-loop.md) | Pre-PR gate, pre-push cold review, post-push monitor. Explains `cold-review-clean` semantics and fork-vs-upstream bot drift. |

## Why root `AGENTS.md` is upstream-verbatim

Root `AGENTS.md` is intentionally byte-identical to `tiann/hapi:main:AGENTS.md` so that **ChatGPT Codex Cloud** (the PR review bot) reads the same project context on fork PRs as on upstream PRs. This closes one of the structural causes of fork-vs-upstream bot drift documented in `docs/tooling/pr-review-loop.md`.

Fork-private operator instructions live in `docs/operator/AGENTS.md` and are loaded by:

- **Cursor:** `.cursor/rules/operator-fork.mdc` (alwaysApply)
- **Claude Code:** this file (auto-discovered at repo root)
- **Other agents on this machine:** user-level `~/.claude/CLAUDE.md` chain + `~/coding/AGENTS.local.md` (operator-private)

## Operator-private overlays (gitignored)

- `~/coding/AGENTS.local.md` (machine policy)
- `~/coding/hapi/AGENTS.local.md` (repo-local operator overlay; never committed)

## Runtime vs workspace

Cursor/Claude workspace is usually `~/coding/hapi` (mirror + local docs). **`~/coding/hapi/driver`** is the daily-driver runtime via `hapi-active`. All workflow rules: [`docs/tooling/feature-work-lifecycle.md`](docs/tooling/feature-work-lifecycle.md) only.

## Peer agents

Orchestrator must pass completed vs owned intake steps when spawning peers — template in `docs/tooling/new-feature-intake.md` §0.

## hapi-inline consumer

HAPI web vendors `heavygee/hapi-inline` tags (pinned in `web/public/operator-dock/README.md`). Full contract + app-router rules: [`docs/operator/AGENTS.md`](docs/operator/AGENTS.md) § hapi-inline. Dock bugs → issues on `heavygee/hapi-inline`, then re-vendor the tag. Not a `tiann/hapi` PR.

## Hard rules (carry over from `.cursor/rules/operator-fork.mdc`)

- **NEVER merge on `tiann/hapi` from an agent shell.** Agents prepare only. Lanes A/B/C apply **only to upstream** (`tiann/hapi`): Lane A = @tiann; lane B = operator/Meta for policy-eligible low-impact PRs (blessing: #1268); lane C = forbidden. They do **not** constrain `heavygee/hapi` — fork merges are operator/Meta choice. See `docs/operator/AGENTS.md` § Upstream relationship. Even with write access, even when a handoff says "babysit to merge" - prepare only on upstream **unless one of two authorised paths is satisfied** (operator ruling 2026-12-17): **lane B** = operator's **manual merge grant** (`hapi-laneb-authorise`, single-use), or **dogfood** = the **`dogfooded` label plus elapsed 48h countdown, which stands in lieu of that grant** - no second authorisation, no TTY wait. Prepare-only is the default for PRs satisfying neither. `low-impact` alone is lane B and still needs the grant. "Merge anything green" remains forbidden (incident #1096): green is not a path. The unattended `hapi-meta-daily.sh` sweep never merges.
- **Session titles = workstream only.** Never put ✅/🔁/⚠️/📝/🔧 in the title for PR health (ADR D8). Chip owns status (`hapi-meta-daily.sh`); the `hapi-pr-session-emoji.sh` stub only prints that successor — do not work around with a manual rename. See [`feature-work-lifecycle.md` § Session titles and PR chips](docs/tooling/feature-work-lifecycle.md#session-titles-and-pr-chips-no-status-emoji).
- **Before any `hapi-driver-rebuild` or `hapi-use-worktree`:** run `hapi-driver-status --quiet` (exit 0 idle, 75 busy, 2 stale). The scripts auto-flock; precheck avoids 30-agent collisions on the stack. See `docs/tooling/driver-soup.md#coordination-avoid-stack-switch-contention`.
- **NEVER `sudo systemctl restart hapi-hub.service`** (or `... hapi-hub.service hapi-runner.service`). It yanks WORKING agents mid-turn. Use **`hapi-restart-hub`** (patient drain — **no auto-timeout: it waits indefinitely for `WORKING=0`**, self-exempting the calling agent; `--impatient` is **operator-TTY-only** since 2026-06-13 and refuses from an agent shell). A busy fleet can hold `WORKING>0` for hours, so a promoted soup may sit published-but-not-serving — that is the drain working as designed, not a fault, and it is the operator's call to force. Do not stack a second drain; the wrapper refuses. For stack switches use `hapi-use-worktree`. See `docs/tooling/driver-soup.md#patient-restarts-dont-yank-live-agents`.
- **Upstream PR branches:** from `upstream/main` only; never include `docs/operator/`, `docs/plans/`, or this `CLAUDE.md` in the PR diff (the leak scanner enforces this).
- **Plans:** `docs/plans/`.
- **Peer pings:** open with `From: /sessions/<your-id>` — see `docs/operator/AGENTS.md` § Peer message identity (`hapi-ping-peer` auto-stamps when `HAPI_SESSION_ID` is set).
