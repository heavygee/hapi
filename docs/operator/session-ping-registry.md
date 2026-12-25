# Session ping registry — external systems that target a HAPI session by ID

> **Rule:** any external system (ntfy topic map, cron/systemd timer, GitHub
> Actions workflow, another repo's registry file, a skill doc, a Discord
> relay habit) that references a HAPI session **by UUID** is a liability the
> moment that session is replaced or archived — the pointer goes stale
> silently, and nobody notices until something pings into the void. This
> doc is the lookup table that should have made the 2026-12-23 Cursor
> retirement sweep a five-minute job instead of a multi-hour discovery
> chain. Keep it current; it's only useful if it's trusted over memory.

This is **not** about HAPI peer-to-peer coordination (one session pinging
another session it knows about directly) — that's ordinary and doesn't need
a registry entry. This is specifically for **non-HAPI, non-conversational**
systems that hold a session ID as configuration: something would need to be
*edited* for the ping to land on a different session.

---

## Maintenance obligations

1. **Creating a new external pinger** (a systemd timer, an ntfy topic
   mapping, a registry field in another repo, a skill doc that names a
   session, a GitHub Actions workflow that posts to a session) → add a row
   here in the same change.
2. **Replacing or archiving a session that has rows here** → update the
   `Session` column to the new ID and bump `Last verified`, as part of the
   same swap — not a follow-up. See
   `docs/operator/AGENTS.md` § Cursor retirement / session replacement for
   the swap procedure this feeds into.
3. **`metadata.externalRefs` (GitHub PR/issue chips) is a pinger in its own
   right and is easy to forget** — `hapi-meta-daily.sh`'s nightly sweep owns
   by `externalRefs`, never by title, so a session can be renamed SUPERSEDED
   and archived while still sitting as the registered `role:"primary"`
   owner of a PR it's no longer working on. This was found 2026-12-23 *after*
   9 sessions had already been swapped this sweep without transferring
   chips — don't repeat that. `GET /api/sessions?search=<prefix>` reads it,
   `PUT /api/sessions/<full-id>/external-refs {"externalRefs":[...]}` writes
   it (no MCP tool, same auth pattern as the rename lane).
4. **Periodic audit** — when in doubt whether a row is stale, `inspect_peer`
   the session and check its most recent messages for the pinger actually
   firing, rather than trusting the row on sight.
5. Rows for sessions that get archived **without** a replacement (a closed
   topic, e.g. the Montrose case below) should be struck through or moved
   to "Retired, no replacement" rather than deleted — the history of *why*
   a pinger was decommissioned is as useful as the pointer itself.

---

## Registry

| Session (current) | Title | Pinger kind | Pinger detail | Last verified |
|---|---|---|---|---|
| `e99affde-8351-4943-bdce-089f340cdd53` | Backup agent | ntfy topic map | `backup-status`, `mount-status` topics + Investigate taps, mapped on proxmox and oos-linux hosts, wired via `server-setup` PR #652 | 2026-12-23 |
| `c28703e7-1842-4ad0-ba1c-5b381838ae5d` | Peer #2020: archive-peer | PR-link sweep | `hapi-meta-daily.sh` nightly sweep reads `externalRefs.status` (set via `link_pr`) for `heavygee/hapi#389` | 2026-12-23 |
| `633583de-aa00-4f11-93ae-cbdeef32affb` | inline HAPI | repo registry field | `heavygee/hapi-inline` → `docs/consumer-registry.json` → `consumers[].routerSessionId` for the `hapi-web` entry | 2026-12-23 |
| `a15c5ab5-53fe-4480-9d29-2f3aa4b641c8` | hapi-inline ownership oos | repo registry field | same file → top-level `gateSessionId` / `gateTitle` (the dock-gate seat every consumer's verify addresses) | 2026-12-23 |
| `2007beec-9c12-4e48-a4a6-6de35204ac32` | discord heavygee | skill doc reference | `discord-pronouncements` skill cites this session's UUID directly for Discord relay/posting duties | 2026-12-23 |
| `0052fc46-aca7-46b5-a619-52a709c00cb8` | OpenACP polls deploy | Discord ad-hoc | Operator notices the bot go quiet/stuck in Discord and pings this session directly — no file pointer, just habit/history | 2026-12-23 |
| `eb405cb4-6e70-457d-a479-110849975461` | Movie-night ScreenCue minder | systemd timer (indirect) | `movie-night-screncue-minder.timer` (1min) runs a oneshot that watches `friday-settle-latest.json` — the timer doesn't ping a session ID itself, but Poll-ACP (`0052fc46`) and this minder ping *each other* by ID per their standing contract | 2026-12-23 |
| `9f5367f6-6935-4830-8564-8010d17c69d6` | screencue | none known | Windows-box (Teemo) ScreenCue dev seat; no confirmed external pinger, just operator-direct and occasional cross-repo asks from the minder | 2026-12-23 |
| `0cdc9d30-fb4b-4f12-9056-8487224d5c37` | OpenACP jellybot-dev (Jessica peer) | GitHub Actions (bot's *own* automation, not this session) | `.github/workflows/cursor-issue-triage.yml` + `cursor-agent-conversation.yml` call Cursor's Cloud Agent REST API directly — does **not** ping this HAPI session; listed for awareness since it's the same repo | 2026-12-23 |

### Retired, no replacement spawned

| Session (last ID) | Title | Why retired without a replacement |
|---|---|---|
| `79226c9a-c3c3-43bc-affb-798263ac22d9` | watch #game Montrose | Operator closed the "Virtual Montrose / #game" topic outright ("Topic abandoned... no further development"). Reviving a watcher here would contradict a standing order. |
| `108fff8e-1652-4934-b6b8-fb8440f95751` | watch #game Montrose STAND DOWN | Spawned solely to ack the above stand-down and self-archive; already did so before this sweep. |

### Known gaps — mechanism not yet confirmed

- **Discord "WATCH DELTA" polls** sent to `discord heavygee` (now `2007beec`) and (formerly) `watch #game Montrose` — something was sending templated "messages newer than `<cursor>`" prompts on a recurring basis. Never traced to a specific cron/systemd/script during this sweep. If you find the source, add a row above instead of here.
- **OpenACP bots' own Cursor dependency** (`movie-poll-agent/.openacp/agents.json`, `.openacp/config.json`) is deliberately **not** a row here — it's a bot spawning `cursor-agent` CLI directly as its own runtime agent, not an external system pinging a HAPI session ID. Tracked instead as a live-credential/config issue (leaked `CURSOR_API_KEY`), flagged to the operator 2026-12-23, unresolved as of this writing.

---

## See also

- `docs/operator/AGENTS.md` § Cursor retirement — the swap procedure this registry supports.
- `heavygee/hapi-inline` `docs/consumer-registry.json` — the largest single external registry pointing at HAPI sessions today; it has its own `gateSessionId`/`routerSessionId` fields that this doc cross-references rather than duplicates.
