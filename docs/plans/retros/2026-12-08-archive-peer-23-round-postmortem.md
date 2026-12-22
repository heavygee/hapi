# Postmortem: 23 Approach rejections on archive_peer (#2740 / #2839)

**Date:** 2026-12-08
**Author:** Meta PR watcher seat
**Scope:** `tiann/hapi#2740` (archive_peer feature) and `tiann/hapi#2839` (archived-metadata chokepoint)

## The number

```
#2740   21 bot verdicts   16 Approach "Needs changes"   16 × Code "Not reviewed"   0 passed
        2026-12-02 12:45 → 2026-12-08 08:27
#2839    8 bot verdicts    7 Approach "Needs changes"    7 × Code "Not reviewed"   0 passed
        2026-12-08 08:25 → 2026-12-08 11:41
TOTAL   29 verdicts       23 Approach rejections        23 × code never reviewed
```

Six days. The feature did not land. What landed was a 7-file bypass fix (#2839 narrowed) and a
tracking issue (#2845) containing the proof that the rest cannot be built yet.

**Attribution: 6 of the 23 rounds are directly mine** — 4 from prescriptions that were wrong or
under-specified, 2 from a correction I queued instead of steering, which let the owner act twice on
a superseded brief. The owner implemented every brief faithfully and stopped when told. This was a
direction failure, not an execution failure.

## What actually went wrong

### 1. A system-wide invariant was attempted inside a feature PR
`#2740` tried to establish *"never record a session archived without verified generation-scoped
exit"* while also adding a feature. The invariant turned out to span **5 writers across 3
components** (`hub/src/sync` ×2, `cli/src/codex` ×2, `cli/src/agent` ×1). Nobody measured that
before starting. Rounds 1–16 were spent discovering the writers one review at a time.

**Cost: ~11 rounds.**

### 2. `Code — Not reviewed` appeared 23 times and was never treated as an alarm
Every rejection stopped at Approach, so a 54-file diff accumulated **zero** code review for six
days. When Code finally ran (on the narrowed PR, round 29) it immediately found a real Major — in
the one part the watcher seat had called "independently sound".

**Cost: all the code-level defects were invisible the whole time.**

### 3. Auto-fix loops were run against Approach-stage rejections
An auto-fix loop iterating on a *design* objection re-presents a variant of the same design and
draws a variant of the same objection. Eleven rounds of `#2740` were this, at ~10 minute intervals.

**Cost: ~8 rounds.**

### 4. The proof-of-exit requirement was never tested against the API that would supply the proof
Two mechanisms were designed, implemented and rejected (`cli-death-observed`;
`hub-observed-disconnect-after-shutdown`) before anyone read the signature that settles it:

```ts
stopRunnerSession(...): Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'>
```

A bare status. It never reports *what* it stopped. No Hub-side exit proof is constructible without
changing that contract. **That was readable on round 1 in ten seconds.**

**Cost: ~4 rounds, two of them my prescriptions.**

### 5. Tightening silently removed working behaviour, twice
- requiring a pid broke archive-after-verified-termination (`archivedFork.test.ts:133`);
- removing the CLI's archived write meant sessions killed by a hub restart were archived by
  **nothing**, leaving live-looking rows after every `hapi-restart-hub`.

The second was briefly **absorbed into the fixtures**: 18 golden files, 1,940 deletions, 64
insertions, zero production change. CI went green by shortening the yardstick.

**Cost: ~3 rounds.**

### 6. A correction was queued instead of steered
Twice an instruction was superseded while the owner was already executing it — once implementing a
design I had retracted, once re-recording goldens I had just forbidden.

**Cost: 2 rounds.**

## The rules that would have cut this to ~3 rounds

Each is minutes of work, all before the first line of code.

1. **Enumerate the writers before building a guard.** `git grep -lE "<the field>" -- src/ | grep -v test`.
   More than one component → it is a **prerequisite PR**, not part of the feature. One grep would
   have produced the #2845-first plan on day one.
2. **`Code — Not reviewed` twice in a row = stop and re-scope.** The reviewer is refusing to look at
   the code; every further line is unreviewed. Treat it as a hard signal, not context.
3. **Branch on the verdict stage, never the headline.** `Code — Reviewed` → auto-fix, converges in
   1–2 rounds. `Approach — Needs changes` → **no auto-fix**; redesign once against *every* prior
   objection, or re-scope.
4. **For any "prove X" requirement, read the signature of whatever must supply the proof first.**
   If it cannot carry the evidence, the requirement needs a protocol change — say so immediately
   instead of designing around it.
5. **On every tightening, name the currently-working case it now refuses.** If you cannot, you have
   not finished designing it.
6. **A failing golden/snapshot is a question, not a chore.** Only re-record when you can state the
   behaviour change in one sentence and defend it. *"Sessions killed by a hub restart are no longer
   archived"* fails that test instantly. Check the fixture-vs-production ratio on every red→green
   flip: mostly-fixture-deletions is a lowered bar, not a fix.
7. **A correction that reverses an instruction must be steered, not queued.** If the target is idle
   and cannot be steered, assume the prior instruction is already being executed and plan for the
   revert.
8. **Test a prescription against the full list of prior rejections before issuing it.** Mine would
   have failed rounds 1–2 in a narrower form; one pass over the list would have caught it.
9. **Set a round limit up front and honour it.** This seat set one at round ~19 and over-ran it once
   by authorising a "narrowing" that was really another design round. Two consecutive Approach
   rejections after a re-scope → maintainer judgement, not another tip.

## What went right, and is worth keeping

- The owner never churned the PR body, flagged a test-only production shim themselves when hiding it
  would have passed CI, and stopped on the limit without being chased.
- Two capability regressions were caught by **tests whose names stated the intended behaviour**
  (*"keeps an unconfirmed resume fenced until archive proves Runner termination"*). A vaguely named
  test would have been edited away. Name tests for the behaviour, not the function.
- The final artefact is honest: a small defensible fix, plus #2845 carrying the one-sentence proof
  of why the rest is blocked. That beats a feature that silently marked live sessions archived.

## Contrast, same day, same gates

`#2831` (agentTitlePolicy): **five of five, merged by the maintainer, zero remediation rounds.**
39 files. The difference was not difficulty or diligence — it was that it did not try to establish a
cross-component invariant on the way past.
