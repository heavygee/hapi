# PR Review Loop — Pre-PR Checks, Pre-Push Cold Review, and Post-Push Monitoring

## Overview

Three forcing functions keep PR quality high:

1. **Pre-PR gate** — before `gh pr create` runs, the agent must confirm verification + cold-read review skills ran.
2. **Pre-push cold review (open PR)** — before `git push origin <branch>` when that branch has an open PR, inject mandatory `/requesting-code-review` on the full PR diff (upstream bot bar).
3. **Post-push monitor** — after every push to a branch with an open PR, wait 5 minutes for bot reviewers, then surface unresolved threads + next-push reminder.

Wired in Claude Code via `~/.claude/settings.json` and Cursor via `~/.cursor/hooks.json`. Terminal/Codex use `~/.local/bin/git` stderr wrapper.

Rubric: [cold-pr-review-rubric.md](./cold-pr-review-rubric.md)

---

## Full court press (escalate when bot thrash must die)

**Name:** *full court press* — keep it. Alternatives ("dual-model cold", "bot-thrash kill") describe the mechanism; this name signals **intensity + rarity**. Do not rename without operator OK.

**What it is:** above the normal pre-PR / fork-stage cold path, run **two sequential cold code reads by separate Cursor agent peers** on the feature worktree tip. Goal: **minimize HAPI Bot / Codex review back-and-forth** on `tiann/hapi`.

**Why it exists:** the moment an upstream PR is opened (or undrafted), **HAPI Bot / Codex attacks the tip**. Full court press is the estate paying for two high-effort colds *before that trigger*, so the first bot pass sees a tip that already survived Claude + Sol. Opening the PR early defeats the entire pattern — you paid for the press and still get public bot thrash on the uncooked tip.

**Hard order (do not reorder):**

```text
Claude cold → FIX Blocker/Major → Sol cold → FIX Blocker/Major → THEN open PR
                                                                    (bot sees it here)
```

| Step | Who | Model / action |
|------|-----|----------------|
| 1 | Cold peer | `claude-opus-5-thinking-high` — full-diff cold on private tip |
| 2 | Implementer | Fix **all** Blocker / Major; tip SHA advances; **freeze**; **stop** |
| 3 | Cold peer | `gpt-5.6-sol-high` — full-diff cold on that frozen post-fix tip only |
| 4 | Implementer | Fix residual Blocker / Major from Sol; freeze again |
| 5 | Implementer / orchestrator | **`gh pr create` / undraft** — first time upstream bot is allowed to see this work |

**Forbidden (kill the press if you do these):**
- **`gh pr create` / undraft / force-push-to-open-PR before step 5** — including "just so we have a URL for a comment". Bot does not care about your sequencing story.
- Spawning Sol before pass-1 fixes are on the tip Sol will read
- Tip moving during a cold peer's run (freeze tip → cold → fix → next cold; no mid-flight retargets as a habit)
- Public human asks (#1462 notes, etc.) that require a PR URL **before** step 5 — if you need a URL for continuum narrative, wait or use the issue (#1465) until the PR exists post-press

**Incident (2026-08-09):** #1467 was opened at pre-cold tip `e2aa7f901` so continuum/#1462 could link a URL. Bot saw uncooked tip within minutes (Majors filed). Full court press then ran anyway — Claude + Sol + retargets + bot threads = **token burn for no sequencing win**. That is recovery theater, not the pattern. Do not repeat. If you need a public handle before press-complete, use the **issue** (#1465), never the PR.

**Who spawns:** orchestrator (or Meta), **not** the implementer session. Same worktree directory; different sessions; models set on machine spawn (`model` slug matching `agent models`). Rubric: [cold-pr-review-rubric.md](./cold-pr-review-rubric.md). Example brief: [`docs/plans/peer-briefings/2026-08-09-peer-a2a-p3-cold-reviews.md`](../plans/peer-briefings/2026-08-09-peer-a2a-p3-cold-reviews.md) (A2A P3 #1465 dogfood of the pattern).

### When to invoke

Operator says "full court press", or the work is in this class:

- Cross-cutting hub/schema / A2A ledger / sync contracts
- Recovery from a public fuckup (emit-without-capture class)
- First landing of a multi-phase RFC slice where bot churn would muddy the continuum story
- Anything where a second public push cycle is politically or socially expensive

### When NOT to invoke

Default remains: verification + one cold + fork-stage `cold-review-clean` ([below](#what-cold-review-clean-means-and-what-it-doesnt)). Full court press is **expensive** (two high-effort peers + fix loops). Kill criteria for *skipping* it:

- Typo / docs / single-file low-blast tip
- Already bot-clean upstream tip with no substantive delta
- Operator explicitly wants speed over polish

**Friction:** two models still share blind spots (same rubric, same tip). Full court press reduces thrash; it does not replace CI, dogfood, or reading the bot when it does fire. If pass 2 finds nothing but pass 1 was shallow, you paid for theater — require both passes to run `bun typecheck && bun run test` before verdict.

### Provider cyber-flag recovery (standing)

If a cold peer dies with OpenAI / Cursor **"flagged … high-risk cybersecurity activity"** / "less sensitive prompt" (or Anthropic cyber-policy equivalent that hard-stops the session):

1. **Do not** retry the same model with the same brief. Tip stays frozen; archive the spent cold.
2. **Default alt:** spawn the replacement cold on **`cursor-grok-4.5-high`** (Grok). Operator standing preference (2026-08-09): Grok does not trip the same cyber filter; use it for the recovery pass.
3. Prefer a **defensive authz / correctness** brief (provenance holds? client-claimable source id?) over threat-model word salad when the tip itself is auth-boundary work — but still use Grok as the model, not Claude-by-default and not Sol-retry.
4. Verdict from the Grok alt gates the press the same as Sol would have. Ready YES → proceed to PR step; Ready NO → implementer fixes → freeze → next cold (Grok again if OpenAI still radioactive on that tip).

**Incident (2026-08-09):** #1203 pass2e Sol (`f61a4617`) cyber-flagged mid-review after the forge-ladder tip. Recovery should have been Grok; that wave used Claude alt before this rule landed. Do not invent a third Sol pass.

---

## Part 1 — Pre-PR Gate

### Purpose

Agents have session familiarity with code they just wrote. This creates blind spots.
Two skills exist to counter this:

- **`/verification-before-completion`** — forces the agent to run actual verification
  commands and read the output before making any success claim. No "should work",
  no partial checks.
- **`/requesting-code-review`** — dispatches a cold-read code review subagent that
  traces every state mutation through the full lifecycle (connect → active →
  disconnect → reconnect) as if seeing the code for the first time.

Both must be run and findings addressed before a PR is filed.

**Target repo (fork vs upstream):** In the HAPI mirror clone, `gh repo view` defaults to **`tiann/hapi`**. Bare `gh pr create` therefore opens upstream PRs — wrong for `docs/tooling/`, `scripts/tooling/`, etc. Use:

- **Fork:** `hapi-pr-create-fork --title ... --body-file ...` (or `gh pr create --repo heavygee/hapi ...`)
- **Upstream product:** `hapi-pr-create --title ... --body-file ...`

The `~/.local/bin/gh` wrapper (install: `scripts/tooling/install-gh-wrapper.sh`) **refuses** `gh pr create` → `tiann/hapi` when the branch diff includes fork-only paths or the branch is `tooling/*`, `docs/*`, etc. Postmortem: accidental `tiann/hapi#971` (2026-06-24).

**`gh pr merge` + merge gate:** the wrapper only parses long `--repo owner/name` (not short `-R`). If you omit `--repo`, it falls back to `gh repo view` (often `tiann/hapi` in this mirror) and can gate/merge the wrong `#N`. For fork merges always pass `--repo heavygee/hapi`. Same landmine as #192 (2026-10-08).

### Claude Code enforcement: PreToolUse hook

In `~/.claude/settings.json`, a PreToolUse hook fires when `gh pr create` is about
to execute and injects a mandatory checklist into the model's context:

```json
"PreToolUse": [
  {
    "matcher": "Bash",
    "hooks": [
      {
        "type": "command",
        "if": "Bash(gh pr create*)",
        "command": "echo '{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"additionalContext\":\"STOP — MANDATORY PRE-PR CHECKLIST: Before creating this PR you MUST have run /verification-before-completion (all checks passing with evidence) AND /requesting-code-review (cold diff read, all findings addressed). If you have not done BOTH, do not proceed — stop and run the skills first.\"}}'"
      }
    ]
  }
]
```

The `additionalContext` message is injected into the model's context window before
the `gh pr create` command executes, forcing a pause and checklist confirmation.

### Cursor enforcement (global, `~/.cursor/hooks.json`)

| Event | Script | Behavior |
|-------|--------|----------|
| `beforeShellExecution` | `~/.cursor/hooks/pr-before-shell-gates.sh` | On `gh pr create`: pre-PR checklist via `agent_message`. On `git push origin <branch>` with open PR: cold-review STOP via `agent_message`. |
| `postToolUse` (matcher: `Shell`, timeout: 360s) | `~/.cursor/hooks/pr-post-push-check.sh` | After push: 5 min bot poll + unresolved threads + next-push reminder via `additional_context` |

Shared logic: `~/.local/bin/pr-open-push-lib.sh` and `~/.local/bin/pr-post-push-check-core.sh` — installed by [`install-hapi-operator-lock.sh`](../../scripts/tooling/install-hapi-operator-lock.sh) (see [`operator-lock.md`](./operator-lock.md)). Source of truth in fork: `scripts/tooling/lib/pr-open-push-lib.sh`, `scripts/tooling/pr-post-push-check-core.sh`.

Policy: `~/coding/AGENTS.local.md` (all agents). Wrappers: `~/.local/bin/gh` (pre-PR create), `~/.local/bin/git` (open-PR push stderr reminder).

**Cursor CLI / HAPI headless `agent`:** `beforeShellExecution` may not fire in `--output-format stream-json` sessions. Use `~/.local/bin/git` + AGENTS.local + manual cold review until hook parity lands.

---

## Part 2 — Pre-Push Cold Review (Open PR)

### Purpose

Upstream HAPI Bot re-reviews the **full PR diff** on every push. Session familiarity after your last push creates blind spots. Before each `git push origin` on a branch with an open PR:

1. `/requesting-code-review` on `origin/<base>...HEAD` ([rubric](./cold-pr-review-rubric.md))
2. `/verification-before-completion` on touched packages
3. Fix Blocker/Major before push

### Claude Code: PreToolUse on `git push origin*`

`~/.local/bin/pr-git-push-prehook-claude.sh` reads tool input, looks up open PR for branch, injects `additionalContext` STOP block.

### Cursor: `beforeShellExecution`

Same message via `agent_message` in `pr-before-shell-gates.sh`.

### Terminal / Codex

`~/.local/bin/git` prints the STOP block to stderr (non-blocking). Codex has no user-level PreToolUse hook — AGENTS.local + wrapper are the contract.

---

## Part 3 — Post-Push Comment Monitor

### Purpose

After pushing to a branch with an open PR, wait 5 minutes for bot reviewers to process
the new commits, then surface any unresolved threads and latest comments so the agent
sees them automatically without being asked.

### Claude Code Implementation

Claude Code supports **PostToolUse hooks** — shell commands that run after a tool
executes, with the ability to inject text into the model's context via JSON output.

#### Hook script: `~/.local/bin/pr-post-push-check`

```bash
#!/usr/bin/env bash
# PostToolUse hook: after git push to a branch with an open PR, wait 5 minutes
# then check for unresolved review threads and new comments.
# Outputs additionalContext JSON so Claude sees the results automatically.

set -euo pipefail

input=$(cat)
cmd=$(echo "$input" | jq -r '.tool_input.command // ""')

# Only trigger on git push to origin
[[ "$cmd" =~ ^git\ push\ origin ]] || exit 0

# Extract branch (last token after 'origin')
branch=$(echo "$cmd" | sed 's/.*origin[[:space:]]*//' | awk '{print $1}')
[ -z "$branch" ] && exit 0

# Find open PR for this branch
pr=$(gh pr list --head "$branch" --json number --jq '.[0].number' 2>/dev/null || true)
[ -z "$pr" ] || [ "$pr" = "null" ] && exit 0

echo "⏳ PR #$pr detected — waiting 5 minutes for bot review before checking comments..." >&2
sleep 300

# Count unresolved threads
owner_repo=$(gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>/dev/null || echo "")
owner=$(echo "$owner_repo" | cut -d/ -f1)
repo=$(echo "$owner_repo" | cut -d/ -f2)

unresolved_count=$(gh api graphql -f query="{
  repository(owner:\"$owner\", name:\"$repo\") {
    pullRequest(number: $pr) {
      reviewThreads(first: 50) {
        nodes { id isResolved }
      }
    }
  }
}" --jq '[.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false)] | length' 2>/dev/null || echo "?")

# Grab latest comments (last 40 lines)
latest=$(gh pr view "$pr" --comments 2>/dev/null | tail -40 || echo "(could not fetch comments)")

jq -n \
  --arg ctx "5-minute post-push check on PR #$pr: $unresolved_count unresolved thread(s).

UNRESOLVED THREADS: $unresolved_count — reply and resolve any findings before proceeding.

Latest comments:
$latest" \
  '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":$ctx}}'
```

#### Hook wiring: `~/.claude/settings.json`

Add to the `hooks` object:

```json
"PostToolUse": [
  {
    "matcher": "Bash",
    "hooks": [
      {
        "type": "command",
        "command": "cat | /home/heavygee/.local/bin/pr-post-push-check",
        "timeout": 360,
        "statusMessage": "Waiting 5 min for bot review on PR..."
      }
    ]
  }
]
```

The hook receives the full tool input on stdin as JSON:
```json
{ "tool_name": "Bash", "tool_input": { "command": "git push origin feat/my-branch" } }
```

The script filters on the command string, so non-push Bash commands exit 0 immediately
with no output.

`additionalContext` is injected into the model's next context window automatically —
Claude will see the unresolved thread count and comments without any user prompt.

---

### Manual fallback (no hook / CI-only)

If hooks are disabled, run the shared poll directly:
```bash
~/.local/bin/pr-post-push-check-core.sh <branch>
```

---

---

## What to do with findings

When the hook reports unresolved threads:

1. Read each finding carefully.
2. Make the code fix (new commit) -- or, if pushing back, prepare a one-line technical reason.
3. **Reply AND resolve in one step via the helper** (see [pr-reply.md](./pr-reply.md)):
   ```bash
   hapi-pr-reply [-R owner/repo] <pr_number> <comment_id> <fix_sha> "<one-line>"
   # discussion / disagreement instead of a fix:
   hapi-pr-reply <pr_number> <comment_id> --skip-sha "<technical reason>"
   ```
   `hapi-pr-reply` posts the REST reply and immediately calls `resolveReviewThread`. On any failure it aborts before resolving so you never leave drift.
4. Push again (which will trigger a new 5-minute wait).

**Rule:** A finding is not done until it is replied to AND resolved. Unresolved threads signal to maintainers that the issue is still open.

**NEVER respond via `gh pr comment` (top-level PR comments).** Top-level comments silently bypass the bot's review loop, do not mark threads as addressed, and obscure the conversation surface for the next reviewer. This is enforced by `~/.cursor/hooks/pr-before-shell-gates.sh`:

- `gh pr comment <pr>` / `gh issue comment <pr>` against a PR with any unresolved review threads -> `permission: "deny"`. Bypass for genuine standalone comments (release notes, scope-change summary, NOT review responses): `HAPI_ALLOW_TOPLEVEL_COMMENT=1`.
- `git push origin <branch>` when the branch's open PR has any unresolved threads -> `permission: "deny"`. Bypass for explicit mid-iteration WIP pushes: `HAPI_ALLOW_PUSH_WITH_UNRESOLVED=1`. Reply first with a "WIP: will address in next push" note (via `hapi-pr-reply --skip-sha`) before reaching for the bypass.

Bypass env-var names are deliberately ugly so they don't become muscle memory. Postmortem: `tiann/hapi#814` `#issuecomment-4639449666` (2026-06-06) - the orchestrator created a top-level comment instead of replying to the bot's review threads, hence these guards.

### Others' PRs (do not police)

Unsolicited top-level comments on **someone else's** upstream PR are an **operator decision**, not prepare-lane autonomy. Route soup/schema/rebase findings to the operator in-session. Do not dump estate jargon (soup, Meta, remat, lanes) onto contributors. Assume they are operating at their best; tests + the review bot catch real breakage. Full voice rules: [`docs/operator/AGENTS.md`](../operator/AGENTS.md) § Public GitHub voice. Incident: agent dump on `tiann/hapi#1115` `#issuecomment-5204453417` (operator corrected).

---

## Round control — read the verdict STAGE, not the headline

Added 2026-12-08 after **23 Approach rejections across 29 verdicts in six days** on
`tiann/hapi#2740` / `#2839`, in 23 of which the code was **never reviewed**. Full analysis:
[`docs/plans/retros/2026-12-08-archive-peer-23-round-postmortem.md`](../plans/retros/2026-12-08-archive-peer-23-round-postmortem.md).

Every upstream verdict reports three stages. **`⚠️ Needs changes` is not one situation** — the stage
that failed decides the remedy, and getting this wrong is what burns rounds:

| Verdict stage | Remedy | Expected rounds |
|---|---|---|
| `Code — Reviewed` + findings | **auto-fix** — concrete, file:line, converges | 1–2 |
| `Approach — Needs changes` | **no auto-fix.** Redesign once against *every* prior objection, or re-scope | 1 |
| `Code — Not reviewed` **twice running** | **stop and re-scope.** The reviewer refuses to look at the code; every further line is unreviewed | — |

An auto-fix loop against an Approach rejection re-presents a variant of the same design and draws a
variant of the same objection. Eleven rounds of `#2740` were exactly that.

### Before building a guard or invariant (pre-round-0, costs minutes)

1. **Enumerate the writers.** `git grep -lE "<the field>" -- hub/src cli/src | grep -v '\.test\.'`
   More than one component → it is a **prerequisite PR**, not part of the feature. On `#2740` this
   was 5 files across 3 components and would have produced the right plan on day one.
2. **For any "prove X" requirement, read the signature of whatever must supply the proof.** If it
   cannot carry the evidence, the requirement needs a **protocol change** — say so immediately
   rather than designing around it. `stopRunnerSession(): Promise<'stopped'|'already_gone'|'still_alive'|'unknown'>`
   returns a bare status and can never identify the generation it stopped; two mechanisms were
   designed and rejected before anyone read that line.
3. **A required-evidence parameter proves presence, not truth.** Mint evidence at the point of
   observation (branded witness), never let the caller assemble the label.

### On every tightening

4. **Name the currently-working case it now refuses.** If you cannot, you have not finished
   designing it. Tightening removed working behaviour twice on `#2740`, once leaving sessions
   killed by a hub restart archived by **nothing**.
5. **A failing golden/snapshot is a question, not a chore.** Only re-record when you can state the
   behaviour change in **one sentence** and defend it. *"Sessions killed by a hub restart are no
   longer archived"* fails instantly. Check the fixture-vs-production ratio on every red→green flip:
   ```bash
   git diff --name-only <red> <green> \
     | awk '{ if ($0 ~ /corpus|golden|\.test\.|fixture|snapshot/) t++; else p++ }
            END { print "test/fixture: " t+0 "  production: " p+0 }'
   ```
   Mostly-fixture-deletions with little production change is a **lowered bar, not a fix** — on
   `#2839` one round went green via 1,940 golden deletions and 3 lines of harness code.
6. **Name tests for the behaviour, not the function.** Both capability regressions were caught only
   because a test was called *"keeps an unconfirmed resume fenced until archive proves Runner
   termination"*. A vaguely named test gets edited away.

### Directing another session

7. **A correction that reverses an instruction must be steered, not queued.** If the target is idle
   and cannot be steered, assume the prior instruction is already executing and plan the revert.
   Two rounds were lost this way.
8. **Test your prescription against the full list of prior rejections before issuing it.** Four
   rounds came from watcher-seat prescriptions that reintroduced an earlier-rejected inference in a
   narrower form.
9. **Set a round limit up front and honour it.** Two consecutive Approach rejections after a
   re-scope → **maintainer judgement, not another tip.** The seat set a limit at ~round 19 and
   over-ran it once by authorising a "narrowing" that was really another design round.

### Classifying findings (measurement traps)

10. **Inline threads attach *after* the verdict body posts.** A thread count of zero taken at the
    verdict's timestamp is not yet zero — wait ~45s, or match threads by the verdict's timestamp.
    Freeze-vs-push turns entirely on this, and it has been misread in both directions.
11. **Tip-matched pass + gate 3 genuinely clean + Minors body-only → FREEZE and report.** You are
    Ready; another tip is pure downside. Open threads → fix and push.

---

## Counts are for description; verdicts are for decisions

> **Any gate keyed on a finding COUNT is non-deterministic across resamples. Key on the reviewer's stated verdict instead.**

A resample of `tiann/hapi#2967` moved the finding count **9 Minor → 10 Minor on byte-identical code**. No commit, no edit — the reviewer simply looked again. So a predicate of the form "findings > 0 ⇒ not clean" can flip between two reads of the same tree, which is the definition of a gate you cannot trust.

This is why `**✅ All stages passed** (9 Minor)` is a pass and `**⚠️ Needs changes** (1 Major)` is not, *regardless of either number*. The verdict is the reviewer's judgement; the counts describe what they saw while forming it.

Two consequences already realised:

- `hapi-pr-status` gate 3 keyed on findings-count and reported a Ready PR as ❌ — fixed 2026-12-19 (`247fb7253`) by asking the structured parser for `verdict`/`clean` instead. That fix was made because the predicate was wrong on its own terms, and is **incidentally immune** to the drift above.
- The PR chip carried findings without saying what happened to them — see `heavygee/hapi#398`.

Generalisation credited to the PR watcher.

## `codex-review:pass` is eventually consistent — read the verdict, not the label

**The authoritative source is the tip-matched verdict. The label is a snapshot and has a recurring false-negative window.** The connector removes `codex-review:pass` when a resample starts and restores it when the resample finishes, so a passing PR carries no pass label for the duration — with no code change anywhere.

Measured on `tiann/hapi#2967` (2026-12-19):

```
13:44:19Z  review posted    "✅ All stages passed" (9 Minor, 1 Nit)   mode: follow-up after new commits
13:44:22Z  labeled          codex-review:pass
14:24:17Z  referenced       (PR cross-referenced from elsewhere)
14:33:54Z  unlabeled        codex-review:pass        <- label OFF
14:40:16Z  review posted    "✅ All stages passed" (10 Minor)         mode: follow-up after CONTEXT CHANGES
14:40:19Z  labeled          codex-review:pass        <- label back ON
```

**A 6m25s window with no pass label on a passing PR**, and the resample drifted the finding count (9 Minor → 10 Minor) on byte-identical code.

**The trigger appears to be a `ReferencedEvent` — a COMMIT whose message names the PR**, not a push to it and not a body edit.

> REST's timeline calls two different things `referenced`. GraphQL separates them: **`ReferencedEvent`** is a *commit* naming the issue/PR; **`CrossReferencedEvent`** is an *issue or PR* linking it. Reading the shared REST label and assuming the second is the same text-vs-target error as counting a symbol in prose — an API event name that covers two causes.

Verified on `#2967` (GraphQL `timelineItems`, 2026-12-19):

```
00:50:29Z  ReferencedEvent       25bc4b33c
01:28:54Z  ReferencedEvent       fe9663f37
12:18:50Z  ReferencedEvent       45c8c027f
13:34:56Z  CrossReferencedEvent  #3003
14:24:17Z  ReferencedEvent       247fb7253   <- preceded the 14:40 resample
16:20:09Z  ReferencedEvent       0be1befb9
```

**So a fork commit message citing an upstream PR creates a `ReferencedEvent` on it.** Five of the entries above are fork commits from one session's tooling work.

**Causation is NOT established, and a controlled check weakened it further.** The `0be1befb9` reference at `16:20:09Z` was followed by **no resample at all** — checked 23 minutes later, against observed lags of 7 minutes to workflow start and 16 to review on the `14:24` reference, with no confounding references in between (the commits after it deliberately cite no PR number):

```
16:20:09Z  ReferencedEvent 0be1befb9
16:43Z     newest review still 14:40:16Z · codex-review:pass on continuously since 14:40:19Z
```

So **a `ReferencedEvent` is not sufficient to trigger a resample.** Two of three correlated (`12:18` → review at `12:36`; `14:24` → review at `14:40`), one did not. The `CrossReferencedEvent` from `#3003` predates the earlier verdict, so it is not the cause either. Something else gates it — a schedule, a debounce, or a condition not visible from the timeline. Treat a reference as a cost that **may** land, not a mechanism.

> Note the near-miss in measuring this: the first check ran **1 minute** after the reference and showed no resample. That is not evidence — it is an input that has not had time to produce the effect, and it reads exactly like a negative result. Size the observation window against the known lag *before* believing an absence.

### The practice cost, and who pays it

Citing the PR where a defect was found is good provenance — it is how someone later finds *why* a tool changed. But the cost lands on a **different seat**: a resample makes the owning seat reply to and resolve display-only threads, and on `#2967` the count drifted 9 Minor → 10 Minor on byte-identical code.

**Cheaper habit with the same provenance: cite the ISSUE rather than the PR.** `heavygee/hapi#395` records the same finding without poking a PR under active review. Reserve the PR citation for when the PR genuinely is the record a reader needs.

### What this does and does not affect

Swept every label read in `scripts/` (2026-12-19). **No tooling keys on `codex-review:*`** — the only match in the tree is a comment in `pr-emoji-core.sh`. The label reads that do exist target `cold-review-clean` and `dogfooded`, neither of which the connector removes, and `hapi-pr-status` reads the verdict text rather than the label.

So the window does **not** currently produce a wrong automated verdict. It misleads a **person or agent reading labels by eye**, which is the common case during a promote decision. If anything new keys on `codex-review:*`, it inherits this defect — check the verdict instead.

### Keep this separate from the findings-vs-clean defect

`hapi-pr-status` separately reported *findings present* as *not clean*, so a verdict whose own headline was "✅ All stages passed" rendered the PR ❌ (fixed 2026-12-19, `247fb7253`). **These are two independent defects and fixing one does not touch the other** — one is a label-consistency window, the other was a predicate choice. Filing them as a single "review status is unreliable" item loses both.

## What `cold-review-clean` means (and what it doesn't)

The `cold-review-clean` label on a fork PR is the operator's explicit signal that the **fork-side bot pass is satisfactory** - either the bot found nothing actionable, or the operator explicitly accepts/defers what it did find. `hapi-pr-create` requires this signal (or `--skip-fork-stage`) before opening the upstream PR.

**Fork-stage PR must be NON-DRAFT.** The `chatgpt-codex-connector` triggers on open / ready-for-review / `@codex review` — it does **not** review drafts. Opening the fork-stage PR with `--draft` produces a dead gate (no review arrives; `hapi-pr-status` stays UNKNOWN). Prefer a normal open PR titled `[cold-review] …` with body "Fork-side cold-review stage PR. Not for merge." If you already opened a draft, undraft or `@codex review`. Incident: draft #303 sat ~10 days with no bot; exit reflection on #2362.

### Important: fork bot and upstream bot are TWO DIFFERENT PRODUCTS

This was misdocumented as "same vendor, different stochastic samples" until 2026-06-06. Corrected reality:

| | Fork (`heavygee/hapi`) | Upstream (`tiann/hapi`) |
|---|---|---|
| Bot login | `chatgpt-codex-connector[bot]` | `github-actions[bot]` (**same login for formal review + inline findings** — not a second bot) |
| Product | **ChatGPT Codex Cloud Connector** (SaaS, configured at chatgpt.com/codex) | **`openai/codex-action@v1`** (GitHub Action) + in-repo publisher |
| Runs on | OpenAI's infrastructure, triggered by chatgpt.com integration | GitHub Actions runner using THIS repo's `OPENAI_API_KEY` secret |
| Config | Whatever the operator's ChatGPT Codex Cloud account sets (black-box from repo's POV) | `.github/workflows/codex-pr-review.yml` + `.github/prompts/codex-pr-review.md` (in-repo, version-controlled) |
| Model | Set in chatgpt.com (unknown to repo) | `gpt-5.5` via `vars.OPENAI_MODEL` (upstream config) |
| Repo access | Restricted SaaS view (line-range diff focus) | Full repo checkout (`fetch-depth: 0` of `refs/pull/N/merge`) |
| Output format | `### 💡 Codex Review` markdown (P1/P2 badge threads) | **Staged review** (prompt `feat(ci): review PR requirements…`, 2026-09): formal review body is Requirement → Evidence → Approach → Evidence → Code → Testing; code defects also land as **inline** `github-actions[bot]` threads. Clean Code often says `No reportable code issues found.` Older tips may still show legacy `**Findings**` / `- None.` |
| Quota | Operator's ChatGPT Plus subscription | Repo's OpenAI API billing |

**Reading upstream reviews (Ready YES):** one product, two surfaces. Treat `github-actions[bot]` review **body** (stage Pass / needs_changes / Code findings summary) and its **inline threads** as the same HAPI Bot pass. `hapi-pr-status` / `pec_bot_body_findings_clean` already match both legacy Findings and staged “No reportable (code) issues” phrasing; unresolved inline threads still block Ready YES.

**Why this matters:** the workflow + prompt + AGENTS.md alignment work done on 2026-06-06 (commits `978bb7f1`, `92ade7ad`) was based on the wrong mental model. Those files are **only consumed by the upstream bot**. The fork bot uses chatgpt.com's settings and ignores those repo files entirely. The alignment work still helps - when our PRs reach upstream, upstream's bot will see the same AGENTS.md context as before - but it has near-zero effect on the fork bot.

### Why we don't have parity (and why it's accepted)

True parity would require running `openai/codex-action@v1` on `heavygee/hapi` too, which requires:

1. `OPENAI_API_KEY` secret (separate billing from ChatGPT Plus)
2. `OPENAI_BASE_URL` secret  
3. `OPENAI_MODEL = gpt-5.5` repo variable
4. Disabling the chatgpt-codex-connector for the fork (or running both)

Operator declined the OpenAI API spend (ChatGPT Plus subscription only). So **we accept "best effort with the SaaS connector locally"** as the fork-stage gate. The `Codex PR Review` and `Codex Mention Response` GitHub Actions workflows remain **enabled** on heavygee/hapi per operator preference, even though they will fail on every fork PR with `ENOENT /home/runner/.codex/<id>.json` due to the missing `OPENAI_API_KEY` secret. Side effect: fork PRs show `mergeStateStatus=UNSTABLE` even when the SaaS bot review is clean. Treat the `pr-review` check FAILURE as expected infra noise; the actual review signal is `chatgpt-codex-connector[bot]`'s review comments.

### What `cold-review-clean` actually means now

**A cold-review-clean fork PR DOES mean:**

- The ChatGPT Codex Cloud Connector found nothing actionable on **this tip** (or operator accepts/defers what it did find on a **tip-matched** wave)
- `test` / `oos-linux/test` CI checks pass on the fork
- Zero unresolved review threads on the fork PR

**It does NOT mean "ignore Codex forever."** After every tip push, agents must re-check live Codex activity (`hapi-pr-status --repo heavygee/hapi`). The label cannot greenwash tip-ahead-of-Codex or usage-limit stalls — see § Fork Codex debt.
- The operator has explicitly signed off (label is operator-applied, not bot-auto-applied)

**It DOES NOT mean:**

- The upstream bot will say nothing on promotion. The upstream bot is a **completely different product** (`openai/codex-action@v1` with `gpt-5.5` + full repo checkout). Empirically (2026-06-06 batch of fork PRs #31 #32 #33 -> upstream #823 #825 #826): the fork-stage SaaS bot caught 8 findings (1 P1 + 7 P2). The upstream action-based bot then caught 1-3 NEW findings per PR after promotion.
- Integration collisions in files outside the diff are caught - the upstream bot has full repo checkout and may reach for impacted-but-undiffed code; the SaaS bot does not.
- The PR is merge-ready without further iteration.

**Operational implication:** budget for 1-3 upstream-bot rounds on every promoted PR. The fork-stage SaaS gate compresses what would be 3-5 upstream rounds down to 1-3 — that is the value, not zero upstream rounds. It is a **second cold read by a different reviewer**, not a parity check.

### Full green + your own COMMENTED rows is not review

Two states look like "reviewed" and are not. Both were hit on `tiann/hapi#2481` (2026-11-17) and neither is exotic.

**1. Replying in-thread creates a review row under *your* login.** Answering a bot's review comment produces a review with state `COMMENTED` attributed to you. #2481 finished with **four `heavygee: COMMENTED` rows** that were purely reply artifacts, `reviewDecision` empty, and the only other reviewer `github-actions[bot]`. Anything counting non-bot review rows reads that as four human reviews. It was zero.

Check outside review explicitly — `prt_external_review_count` in [`lib/pr-review-threads.sh`](../../scripts/tooling/lib/pr-review-threads.sh) excludes bots **and** estate logins — or read `reviewDecision`, which stays empty until someone actually reviews.

**2. "All checks settled" fires on no data, and before the finding generator exists.** A watcher that decides settled from a pending-count of zero passes vacuously when `gh pr checks` returns **zero rows** (there is such a window right after a push), and again when checks arrive in waves and every *visible* check has finished while `pr-review` has not been created. On 2026-11-17 two sessions wrote that loop independently, within an hour, watching the same PR — both fired early, one reporting `ALL CHECKS SETTLED, BLOCKING=0` against a commit whose checks did not yet exist.

Use `prt_checks_settled` (same lib): it requires a non-empty rollup, zero pending, **and** `pr-review` present *and finished* — and prints the head SHA so a verdict against a superseded commit is visible rather than silent. Note "settled" means **finished, not passed**; read the conclusions yourself.

**Rule of thumb:** `mergeStateStatus=CLEAN` describes the merge lane, not mergeability and not review (see [PR chip mismeaning, #334](https://github.com/heavygee/hapi/issues/334)). Before any green claim: thread count from a paginated fetch, checks from `prt_checks_settled`, review from `reviewDecision` or an external-reviewer count — and re-read all three **after** CI settles, never before.

### Levers we have / don't have

| Lever | Status |
|---|---|
| Same workflow files | Aligned (SHA-identical fork ↔ upstream) - useful only if/when fork action is enabled |
| Same prompt files | Aligned (SHA-identical) - same caveat |
| Same `AGENTS.md` | Aligned (commit `978bb7f1`) - helps upstream bot when our PRs reach it; near-zero effect on fork SaaS bot |
| Same model | **NOT aligned** - upstream uses `gpt-5.5`; fork SaaS bot uses whatever ChatGPT Codex Cloud sets (likely `gpt-5.5-codex` per its UI default; possibly different) |
| Same API credentials | **NOT aligned and won't be** - operator declined OpenAI API spend |
| Same bot product | **Different products entirely** - this is the structural constraint |

If the operator ever moves to an OpenAI API plan, re-enabling `Codex PR Review` workflow on heavygee/hapi (`gh workflow enable "Codex PR Review" --repo heavygee/hapi`) plus setting `OPENAI_API_KEY`/`OPENAI_BASE_URL` secrets + `OPENAI_MODEL=gpt-5.5` variable would close the gap to true parity. Until then, the fork-stage gate is a useful but architecturally distinct second cold read.

### Fork Codex debt (do not burn reviews for free)

`chatgpt-codex-connector` reviews **every** open `heavygee/hapi` PR. Unresolved P1/P2 threads with no owning HAPI babysit chip are pure quota waste.

**Rules (2026-10-10; tip-match hardened 2026-10-13):**

1. **Chip within the same turn as `gh pr create` / `hapi-pr-create-fork`.** `hapi link-pr` is not optional garnish.
2. **Owned debt:** Meta chip `needs_work` / ⚠️ + peer must clear unresolved Codex threads (or apply `cold-review-clean` with a written accept/defer reason) before merge.
3. **Every tip push re-opens Codex attention.** Do not claim Ready YES / CLEAN from a stale `cold-review-clean` label alone. Wait for a tip-matched `chatgpt-codex-connector` wave (`Reviewed commit` = HEAD) or clear the new P1/P2 threads. Zero-findings often lands as an **issue comment** (not a formal review) — `hapi-pr-status` merges both timelines by time. It FAILS bot dimension when tip is ahead of the latest Reviewed commit, even with the label.
4. **Usage limits are not a clean pass.** A "You have reached your Codex usage limits" comment without a tip-matched review → not Ready YES; park or wait quota — do not rubber-stamp with the label.
5. **Cold-review stage PRs** (`[cold-review]` title or body "Not for merge") are **temporary**. Close them after the upstream PR opens or the pass finishes — do not leave them open for weeks.
6. **Inventory:** `hapi-fork-codex-debt.sh` (Meta hourly surfaces the top of this list). `--close-cold-review-corpses` closes abandoned stage PRs.
7. **Bot-verdict accuracy:** fork clean signal may be a PR-level 👍 — see heavygee/hapi#245 (`hapi-pr-status` must honor it).

Kill criterion: any open non-draft fork PR with unresolved non-outdated Codex threads and no chip owner for >48h → Meta soup escalates; cold-review corpses get closed. Agents that report Ready YES while tip-ahead of Codex or while live P1/P2 threads sit open are process-broken — Meta PR watcher must refuse.

### What re-fires the Codex review (and what doesn't)

`.github/workflows/codex-pr-review.yml` triggers on:

```yaml
pull_request_target:
  types: [opened, reopened, ready_for_review, synchronize, edited]
```

**`edited` means a title or body change re-runs the whole review — on an unchanged commit.** Rule 3 above covers `synchronize` (every tip push); this is the trigger people miss, because nothing about editing a description *feels* like asking for a re-judgement.

**Resolving a review thread fires nothing.** Thread resolution is not a `pull_request` event, so it cannot trigger that workflow. Neither can posting a comment.

**The operational pair:**

- **Resolving threads is safe — do it freely.** It cannot cost you a verdict.
- **Editing title or body re-judges everything.** Do it once, deliberately, and **never while holding a clean verdict you want to keep.**

Both halves cost real time on 2026-11-29, in opposite directions:

- **#2664** held a clean `✅ All stages passed`, then cleared its last threads *and* edited the body in the same window. The re-review flipped it to Needs-changes on an unchanged commit. The verdict was lost to the body edit, not to the thread resolution — a true observation with a false cause, which is worse than no diagnosis, because two sessions were told the wrong rule.
- **#2147** then waited for a re-judgement that *could never arrive*: its owner had posted rebuttals as **comments**, which trigger nothing. It would have waited indefinitely. Moving the rebuttals into the body fixed it — which is both the right place for them and the thing that fires the review. Verified: run started within 15 seconds, unchanged commit.

So if you need a re-judgement without a new commit, a deliberate body edit is the lever. If you have a verdict worth keeping, leave the description alone.

Credit: raised as a Promote candidate by [session-attached jobs + wake](/sessions/6e70f97b-24c6-49bd-907f-98ce9bfc8b8f) in `docs/plans/retros/2026-11-30-session-jobs-exit.md`; gap confirmed and mechanism corrected by the Meta PR watcher.

### Upstream's real trigger is `workflow_run: Test completed`, not `synchronize` directly — `@codex review` is inert there

A push to `tiann/hapi#2251` once sat ~90 minutes with no visible review, during which an `@codex review` comment was posted and a formal review landed ~26 minutes later — logged here at the time as evidence the comment re-fired the reviewer. **That conclusion was wrong, corrected by the Meta PR watcher with the actual workflow triggers:**

```yaml
workflow_run: {workflows: [Test], types: [completed]}   # the primary path
schedule:     cron '*/10 * * * *'                        # sweep, skips codex-review:error
workflow_dispatch: {inputs: {pr_number}}                 # manual, also retries codex-review:error
```

**None of these is `issue_comment`.** `@codex review` fires the separate `codex-mention-response.yml` workflow, which listens for `@tiann`, not `@codex review` — the mention workflow runs and is then *skipped* (corroborated independently from run logs by the `#2953` seat). So the ~26-minute review was very likely the 10-minute schedule sweep catching up, coincidentally close to the comment's timing, not caused by it.

**This also means the reviewer *does* gate on CI, just not on CI passing.** `workflow_run: ... types: [completed]` fires on Test finishing either way (pass or fail), so a red Test run still produces a verdict — but no Test run yet means no verdict yet. Read `mergeStateStatus: UNSTABLE` as "Test is in flight, waiting is correct," not as a stall to work around.

**If a review genuinely seems stuck** (Test has actually completed — check `gh pr checks` — and still nothing after a schedule-sweep interval or two): `gh workflow run "Codex PR Review" --repo tiann/hapi -f pr_number=<N>` is the real manual retrigger (`workflow_dispatch`). A comment is not.

---

## Finding thread / comment IDs

`hapi-pr-reply` looks up the GraphQL thread id from the REST comment id internally. To list candidate review-comment ids for a PR:

```bash
gh api repos/<owner>/<repo>/pulls/<pr>/comments \
  --jq '.[] | "\(.id) \(.path):\(.line) \(.user.login) \(.body[:80])"'
```

Lower-level GraphQL (only needed if the helper is unavailable):

```bash
gh api graphql -f query='{
  repository(owner:"tiann",name:"hapi") {
    pullRequest(number: 692) {
      reviewThreads(first: 50) {
        nodes {
          id
          isResolved
          comments(first: 1) {
            nodes { databaseId body }
          }
        }
      }
    }
  }
}' --jq '.data.repository.pullRequest.reviewThreads.nodes[]
  | select(.isResolved == false)
  | {threadId: .id, commentId: .comments.nodes[0].databaseId, body: .comments.nodes[0].body[:80]}'
```

## KNOWN GAP (logged 2026-12-09, not yet fixed): the gate's word for inherited red

The **chip** excuses inherited-red CI; the **merge gate** does not, and that is
deliberate — but the gate's *message* names the wrong condition.

Verified citations, not recalled:

- chip HAS it — `hapi-pr-emoji-batch.sh:293-295`: *"Is the `test` gate already red
  on the PR's OWN base tip? Then a red head is inherited and the branch cannot fix
  it"*, with `_base_checks_failing` printing **0 on any uncertainty**.
- gate has NONE — `hapi-pr-merge-gate.sh:165` is
  `|| fail "checks not green on head ${HEAD:0:9}: …"`. Zero references to base or
  inherited anywhere in its green logic (`grep -ciE 'base_check|inherited|base tip'`
  → 0).

Live case when logged: `tiann/hapi#2741`. `ios-simulator` red, and the sole failing
assertion
(`ComposerMentionPresentationTests.testProgrammaticPrefillAndSlashCommandKeepTheCaretAtTheEnd`)
also fails on `upstream/main`'s own run at `2b625d3bc`; `app-build` is red purely
as the cascade from "require both platform jobs to succeed".

**Do NOT copy the chip's excusal into the gate.** Same verifier-vs-gate distinction
that produced the `pec_bot_body_findings_clean` veto scoping (6412c6ce1):

- the chip answers *"what should this session do?"* — excusing inherited red is
  right, because sending someone to fix the unfixable is pure waste
- the gate answers *"may this merge?"* — inherited red still means **this merge
  ships with red CI**. That is a real risk and an operator's call to accept.
  Auto-excusing it would quietly convert a human judgement into a tool's
  assumption, which is worse than a block.

**Keep the verdict, change the word.** `checks not green on head …` reads as a
fixable defect. It should distinguish red-on-head-AND-red-on-base as *inherited,
not fixable on this branch; accepting it is an operator judgement* and still BLOCK.
Same failure shape as the sentinel's `queued`-vs-`unknown` bug fixed in
`a882c64b4`: a truthful-sounding word naming the wrong condition is more dangerous
than a wrong answer, because nobody re-reads it.

Must inherit the chip's uncertainty discipline: if the base state cannot be
established, say "not green" and nothing more — never imply inherited without
evidence.

Priority when logged: below the chip rejection counters and below `clarify`
handling. It costs a sharper message, not a changed decision, and no PR was held
up by it. Credit: PR watcher session, who recommended against their own first
instinct.
