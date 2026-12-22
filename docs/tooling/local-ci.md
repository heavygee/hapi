# Local CI for `heavygee/hapi` (oos-linux)

## Why this exists

Around **2026-10-08**, GitHub stopped dispatching Actions for `heavygee/hapi`
(`workflow_dispatch` → HTTP 422 **Actions has been disabled for this repository**).
Repo settings still report `actions/permissions.enabled: true`. Sibling personal
repos (e.g. `heavygee/upvrt`) and **Heavygee-Projects** org repos still run.

That is a **GitHub-controlled disable**, not a YAML bug. Self-hosted runners
cannot pull jobs until dispatch works again — the listener stays idle.

Meanwhile we still need a gate. This estate already has:

| Piece | Location |
|-------|----------|
| Self-hosted runner | `oos-linux-hapi-ci` → `~/actions-runner-hapi` |
| systemd unit | `actions.runner.heavygee-hapi.oos-linux-hapi-ci.service` |
| Labels | `self-hosted`, `Linux`, `X64`, `hapi` |
| Soup redeploy workflow | already `runs-on: [self-hosted, hapi]` |

## Two layers

### 1. Workflows prefer local runners (when Actions wakes up)

`Test` / `fixtures` use owner-conditional `runs-on`:

- `heavygee` → `[self-hosted, Linux, X64, hapi]`
- everyone else (upstream) → `ubuntu-latest`

Windows-hosted `windows-codex-mcp` is skipped on the fork; the same file runs
inside the Linux `test` job.

This avoids GitHub-hosted **minutes** once dispatch works. Public repos stay
free for Actions compute; the disable we hit was still account/repo gated.

### 2. Local CI bridge (works while Actions is dead)

`scripts/tooling/hapi-local-ci.sh` clones each candidate SHA on oos-linux, runs
the Test-equivalent suite, and posts **commit status** context `oos-linux/test`
via the Statuses API (that API still works when Actions dispatch does not).

The script **exports `GH_HOST=github.com`**. Estate boxes with
`github-app-identity` on PATH default unresolved-host `gh api` calls to
Lockhouse GHE (`lhs.ghe.com`); without the pin, status poll/post silently
404s against the wrong host (systemd has no github.com git cwd to infer from).

```bash
# oneshot (main tip only)
hapi-local-ci.sh --once

# main + PRs updated in last 3 days
hapi-local-ci.sh --once --prs

# force tip
hapi-local-ci.sh --sha "$(GH_HOST=github.com gh api repos/heavygee/hapi/commits/main --jq .sha)"

# faster smoke
HAPI_LOCAL_CI_SKIP_E2E=1 hapi-local-ci.sh --once
```

Install the user timer (oos-linux) — needs a logged-in user session
(`XDG_RUNTIME_DIR=/run/user/$(id -u)`):

```bash
install -m 755 scripts/tooling/hapi-local-ci.sh ~/.local/bin/hapi-local-ci
mkdir -p ~/.config/systemd/user
cp scripts/tooling/systemd/hapi-local-ci.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now hapi-local-ci.timer
systemctl --user list-timers hapi-local-ci.timer
```

The unit runs `hapi-local-ci --once --prs` every 5 minutes; successes are
skipped on later ticks.

Logs: `/work/hapi-local-ci/logs/<sha>.log`

## errexit: why `run_sha` re-asserts `set -e`

**Fixed 2026-12-05. Before that, this gate could post green for a red tip** —
and it is the fork's only pre-merge signal, so that green was load-bearing.

`process_sha` wants the suite runner's exit *code*, not an abort. But every way
of capturing a status disables errexit for that call, and **a subshell inherits
the disabled state**. Measured, all three shapes:

**It takes BOTH halves to be safe**: `set -e` inside the subshell *and* a
capture that is not `||`. Either alone is blind. The full matrix, measured:

| inner `set -e` | capture at the call site | post-failure suite | rc |
|---|---|---|---|
| no | `set +e; run_sha; rc=$?` | **ran** | **0** ← the original defect |
| no | `run_sha \|\| rc=$?` | **ran** | **0** ← reads cleaner, equally blind |
| **yes** | `run_sha \|\| rc=$?` | **ran** | **0** ← inner `set -e` DEFEATED by `\|\|` |
| yes | `set +e; run_sha; rc=$?` | did not run | 1 ← current, correct |

So the suites ran in sequence with no errexit, and the subshell's status was
just `test:cli:integration`'s. A failing `bun typecheck`, `test:e2e` or
`bun run test` was masked. Four PRs (#353, #346, #309, #300) merged with a
green `oos-linux/test` that only ever attested to the final suite.

Row 3 is the trap, because it defeats the obvious reading of row 4. The inner
`set -e` does **not** make the capture style cosmetic: errexit suppression on
the left of `||` overrides an explicit `set -e` inside the subshell. Swapping
`set +e; run_sha; rc=$?` for the tidier `run_sha || rc=$?` silently restores
the whole defect even with the guard line still sitting there.

You do not have to take that on trust. `hapi-local-ci.test.sh` drives
`process_sha` end to end rather than `run_sha` in isolation, so it fails on
that exact mutation — verified by making the change on a copy and watching
case 2 report `posted success`.

A `set +e` wrapping a subshell is only safe when the subshell's commands are
`&&`-joined, since the failure then short-circuits into the subshell's status —
that is why `flaky-quarantine-gate.sh:54` has the same shape and is fine.

`run_sha` also records the current suite to `<sha>.step`, so a red status reads
`failed at: typecheck` instead of making you open the log.

Regression test: `scripts/tooling/hapi-local-ci.test.sh` (stubs every external,
drives the real `process_sha`). It asserts red-on-early-failure *and*
green-when-all-pass — the second case is not redundant, it stops an
always-red implementation from passing.

## Operator unlock checklist (restore real GHA)

1. Open https://github.com/settings/billing → **Budgets and alerts** — raise or
   clear any Actions stop-budget (personal free plans hard-stop).
2. Open https://github.com/heavygee/hapi/settings/actions — confirm Actions
   enabled (API already says yes; UI may still show GitHub-controlled disable).
3. If still 422 on dispatch: **GitHub Support** (docs call this out explicitly).
4. Optional nuclear: transfer fork to `Heavygee-Projects` (org Actions are
   healthy today) and re-register `oos-linux-hapi-ci` against the new URL —
   high blast radius; do not do from an agent shell without operator TTY.

## Related

- Issue: `heavygee/hapi#243`
- Estate inventory: `~/coding/server-setup/docs/runbooks/github-self-hosted-runners.md`

## Diagnosing a stuck `oos-linux/test` — fingerprints, not a process hunt

A run that never posts and a run that is patiently waiting look **identical from
outside**: `state=pending`, a static log, no processes. Two independent paths
produce that artefact, and telling them apart by guessing has misfired twice
(2026-12-17: the symptom was read correctly and the mechanism named wrongly,
by two separate sessions, from the same artefacts).

Diagnose with **one status count plus one grep**:

| Fingerprint | Path | What happened |
|---|---|---|
| `statuses=0` | **defer** | Never started. `hapi-local-ci.sh:237-243` sees `hapi-driver-status` exit 75 (busy), prints `defer … retrying next tick` and returns **before** the `pending` post at `:143` — the silence is deliberate and commented at `:225` ("Deliberately BEFORE any post_status"). |
| `statuses=1` (`pending`) **+ `exit=143`** in the job log | **supersession** | It started and was **SIGTERMed by a successor** taking the same `local-ci-<pr>` job key. It then *tried* to record the failure and the framework **rejected the write**: `failed to mark job failed: Job run mismatch: expectedRunId does not match the current run`. Not unreported — refused. |
| `statuses=2` | ran and reported | Normal: `pending` then `success`/`failure`. |
| `statuses=2` **`failure` at a step whose test file no longer exists** | false red | A named filter outliving its file. vitest exits 1 on "No test files found", so after `set -e` landed (`a72152ff7`) every tip that cleared unit suites went red there. Found 2026-12-17 for `cli/src/codex/utils/codexMcpProxy.test.ts`, deleted upstream in `175b768ff`; fixed in `97c0cf6fb`. **Do not re-add named test-file filters to this script** — a path is a claim about another repo's layout, and it fails closed-looking (red) rather than absent. |

```bash
gh api "repos/heavygee/hapi/commits/<sha>/statuses" --jq 'length'
grep -l 'exit=143' /tmp/hapi-local-ci-*<sha>*.log
# FIRST: rule out a run that is simply still going. The installed binary is
# ~/.local/bin/hapi-local-ci — NO `.sh` — so `pgrep -af hapi-local-ci.sh` misses
# every timer-launched run and reports a live one as absent. (That probe misread
# an in-flight run as a silent defer on 2026-12-17.) An unfinished run has no
# history entry yet, which is indistinguishable from defer on the status count
# alone.
pgrep -af 'local-ci'            # match the INSTALLED name, not the repo one
cat /work/hapi-local-ci/logs/<sha>.step
```

### Read the right artefact — there are three log locations

This is what defeated both diagnoses. A healthy run looks dead if you read the
wrong file:

- `/tmp/hapi-local-ci-<pr>-<sha>.log` — a **previous** run's wrapper log. Static
  because it finished, not because anything is stuck.
- `/tmp/hapi-local-ci-<pr>-relaunch-<sha>.log` — the current wrapper log. Small
  (~300 bytes) and barely grows; it holds the job registration, not progress.
- `/work/hapi-local-ci/logs/<sha>.log` — **the actual test output.** Check this
  one for progress, with `<sha>.step` for the current stage.

### `defer` and the scheduler — CORRECTED 2026-12-17

**An earlier revision of this section claimed there is no scheduler at all. That
was wrong, and the way it was wrong is worth more than the claim.**

`hapi-local-ci.timer` is **enabled and running** on the **user** bus:

```
~/.config/systemd/user/hapi-local-ci.timer                      exists (Oct 10)
~/.config/systemd/user/timers.target.wants/hapi-local-ci.timer  -> enabled
loginctl show-user heavygee -p Linger                           yes
systemd --user                                                  running (pid 1402)
```

The original probe ran `systemctl list-timers` (system bus) and
`systemctl --user list-units` from an **agent shell with no `XDG_RUNTIME_DIR` and
no `DBUS_SESSION_BUS_ADDRESS`** — so `--user` could not reach the user manager and
returned empty. Empty was read as absent.

A positive control was quoted at the time ("18 timers on the box") and it did not
help, because it exercised the **system** bus — the axis that worked — while the
claim lived on the **user** bus. **A positive control only counts if it runs
through the same channel as the negative claim.** Check enablement from a bus-less
shell via the `timers.target.wants/` symlink, as above.

So `defer`'s "retrying next tick" *is* backed by a tick. The defer path is a
delay, not a permanent drop — materially less severe than first reported.

Fixing only the defer path converts a silent non-run into a visible non-run and
relocates the blindness to supersession. Any fix needs both halves: post a
terminal status on defer, **and** stop the runId mismatch swallowing a
superseded run's own failure (either the superseded run keeps the right to
report, or the successor adopts the status).

### Install skew — the timer runs a COPY, not the repo script

`hapi-local-ci.timer` executes `~/.local/bin/hapi-local-ci`, which is a `cp` of
`scripts/tooling/hapi-local-ci.sh` (the unit comment says so: *"Installed copy —
sync from scripts/tooling/hapi-local-ci.sh after merge"*). The copy drifts.

Found 2026-12-17: `origin/main` carried the stale-filter fix (`97c0cf6fb`) while
the installed bin was still the **Dec 7** copy, so the timer kept producing the
false red every tick and dozens of `*.step` files still read `cli codexMcpProxy`.
A `--once` already running keeps the **old script in memory** for that pass even
after the bin is refreshed.

So a fix to this tool has **three** places it must reach, and "done" at any one
of them looks identical from the others:

1. committed  →  2. pushed to `origin/main`  →  3. synced to `~/.local/bin/`

All three failed separately in one evening. Sync step:

```bash
cp scripts/tooling/hapi-local-ci.sh ~/.local/bin/hapi-local-ci
# RULE: grep the invocation, never the name (see
# docs/plans/2026-12-11-text-vs-target-guard-sweep.md, eighth instance).
# Match the INVOCATION, not the name: the fix leaves an explanatory comment that
# mentions codexMcpProxy, so `grep -c 'codexMcpProxy'` returns 1 on a correctly
# patched file and reads as failure. (This recipe shipped wrong for an hour.)
grep -c 'step "cli codexMcpProxy"' ~/.local/bin/hapi-local-ci   # expect 0
```

A symlink would remove step 3 permanently; the `cp` exists for a reason worth
re-checking before changing it (a running `--once` reading a file that changes
underneath it is the usual argument), but as it stands the drift is unbounded
and silent.

### "cli N passed" is silent about the two integration tests

`cli/vitest.config.ts:15-16` excludes them from the default unit run:

```
'**/runner.integration.test.ts',
'**/lateRunnerWebhook.integration.test.ts',
```

They are reached only via `test:cli:integration` → `cd cli && bun run
test:integration` (the `cli integration` step at `hapi-local-ci.sh:197`).

So a quoted unit total — "cli 7278 passed" — has **never** been evidence about
either, in any direction. It means *everything except the two tests most likely
to interact with this estate's live runner and hub*, which is precisely the layer
that keeps failing here. Quote e2e and units as what they are; say integration
separately or not at all. Two seats spent 2026-12-17 reading unit totals as
broad coverage of a PR whose only real failure lived in the excluded set.

### RETRACTED: "same tip, opposite results depending on who launched it"

**This section previously claimed that an agent-launched run inherited
`HAPI_DISABLE_VERSION_HANDOFF` and skipped the version-mismatch test while the
timer did not. That was wrong and is retracted.** It is kept because the way it
was wrong is a reusable error.

Refuted directly: a run launched exactly that way (`job run … local-ci-389`) has
the test **running and failing** in its suite log —
`× [takes 1 minute to run] should detect version mismatch and kill old runner`,
`expected '0.37.3' to be '0.0.0-integration-test-…'`. The single skip in that
file is the stress test (`runner.integration.test.ts:648`, gated on
`HAPI_RUN_STRESS_TESTS !== 'true'`), not this one. And `history.log` records
**no success after 2026-12-05** (six on that day, the last at `12:15:39Z`), so no
green timer-era run exists to support the claim either.

**The correct and sufficient account:** `git log -S` shows the variable was never
in this script before `bcd137f36`, so **no** local-ci path carried it — timer or
agent — the test ran everywhere, and it failed deterministically because a live
`0.37.3` runner answers the assertion. The 5½-hour-old wrapper that showed the
variable carries it from **its own** lineage (a Cursor agent under a runner unit
that sets it); that explains one process and generalises to nothing.

**The error:** one process's `/proc/<pid>/environ` was read as a rule about a
class of launch paths. Evidence for a single instance, asserted as a mechanism
for a category — and it was written into this file as fact within the hour.
Before claiming a launcher/environment asymmetry, find a run on each path and
compare their suite logs; an environ sample from one process is not that.

### The handoff export does NOT fix upstream-based PR tips

`bcd137f36` exports `HAPI_DISABLE_VERSION_HANDOFF=1` so the version-mismatch test
takes its `skipIf` branch. **That guard is fork-local.**

```
fork origin/main :917   it.skipIf(process.env.HAPI_DISABLE_VERSION_HANDOFF === '1')(…)
upstream/main    :910   it('[takes 1 minute to run] should detect version mismatch…', …)
```

So the export only helps tips that **carry** the guard — fork-main SHAs. A
cold-review stage PR branched from `upstream/main` still runs the test and still
fails it deterministically, because a live `0.37.3` runner answers the assertion.
Verified 2026-12-17 on `1152b1b6f` after the fix: e2e and units green, that test
executed and failed. The green run quoted as proof (`d0c978985`) was a fork-main
SHA; it proved the propagation, not the coverage of the fix.

**Do not "fix" this with a harness-side file or test-name exclusion.** That makes
the gate green by making the loss unobservable — there is no skipped count for a
test that was filtered out — and excluding the file costs the other 24 runner
lifecycle tests. The whole reason `skipIf` is acceptable is that it reports
`2 skipped`.

The real fix is to get the guard onto the tip: it gates an env var upstream
already documents (`docs/guide/configuration.md`, `cli/README.md`) and already
sets for its own spawned child at `:278`, so it is an upstream change, not a
fork shim.

### RESOLVED 2026-12-18: gate 2 now passes on an upstream-based tip

The limitation above was real and is now closed **for tips carrying the guard**.
`heavygee/hapi#389` (branched from `upstream/main`) added the one-line `skipIf` as
a separable commit, and with the harness export in place:

```
bcb86cb85  success (2 statuses)
c15944ff9  success (2 statuses)   <- current tip, after a comment reword
runner.integration.test.ts : 24 passed | 2 skipped
full run                   : 6480 passed | 40 skipped
"should detect version mismatch and kill old runner" in log : 0 occurrences
```

Zero occurrences is the mechanism check that matters: the test **did not execute**,
rather than executing and happening to pass. Harness export plus in-tree guard is
therefore proven end to end on an upstream-based tip — the claim nobody could make
while the guard existed only on fork main.

**Still outstanding:** every upstream-based branch needs the guard in-tree until it
lands upstream, which is what `heavygee/hapi#393` exists for. Until then, treat a
version-mismatch failure on a stage PR as a missing guard, not a regression — check
`grep -c 'skipIf(process.env.HAPI_DISABLE_VERSION_HANDOFF' <tip>:cli/src/runner/runner.integration.test.ts`
before investigating anything else.
