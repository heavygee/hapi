# Guards that match command text instead of their target

Swept 2026-12-11 after the same defect turned up in two unrelated tools in one
evening. Five instances found, three fixed, one checked clean, one deliberately
left with reasoning.

**Text-vs-target turned out to be a subspecies.** The general class is below;
read it first, because it makes the next instance findable by inspection
instead of by incident.

## The general class: one predicate standing in for two facts

A predicate is asked one question and answers a different, broader one. Two
materially different situations both make it true, the caller needs to tell them
apart, and it cannot.

Four instances, same night, four unrelated files:

| Predicate | Asked | Also true when |
|-----------|-------|----------------|
| `hapi-restart-hub --cancel` | this process **is** the target | it merely **mentions** the target |
| daily ✅ queue grep | the PR **is in** this state | the chip **renders** this wording |
| `mw_branch_absent` | the ref **is gone** | **git could not be asked** |
| `mw_broom_latch` | **nothing to delete** | **work is still owed** |

The diagnostic question, which takes seconds to ask of any predicate:

> **What two different situations make this true, and does the caller care
> which?**

If the caller acts destructively, dispatches work, or routes on the answer, it
cares. If it cares and cannot distinguish, that is the defect — before any
incident.

**Every one of these fails quietly, and that is the expensive property.** A
kill of a bystander, a PR dropped from a queue, a false clean, a cancelled
archive. None of them produces an error, a log line, or any output
distinguishable from correct operation. The system looks like it is working,
which is why three of the four were found by accident rather than by review,
and why the fourth sat behind a "latent, harmless" label until someone refused
it.

The fixes share a shape too: stop asking a proxy and ask the thing.

- program identity by basename, not a substring of the command line
- a machine-readable state field, not the rendered text beside it
- the exit code that separates "absent" (1) from "unaskable" (128)
- two tokens split apart, because "nothing owed" and "work owed" are opposites
  that had been sharing a bucket

How this class was actually found, since it is a better method note than the
class itself. The sentence "those two tokens share a bucket and are opposites"
was written about `mw_broom_latch` specifically, while reading that one
function. The Meta PR watcher then noticed it described the other three
findings too, and that text-vs-target was therefore a subspecies rather than
the family. Neither half gets there alone: the generalisation needed one
instance understood properly first, and the instance needed someone holding the
other three in view to be recognised as general.

Both of us initially credited the other with the whole thing, which is its own
small lesson about attribution in a fleet — the record should say what happened,
not be generous.

## The text-vs-target subspecies

A guard or detector decides "is this the dangerous thing?" by testing whether a
name appears **anywhere** in a command string or a joined `/proc` cmdline. The
test then matches text that merely *mentions* the name — an argument, a
`--wake-prompt`, a commit message, a loop list, a comment.

Every instance failed in a direction that looked legitimate:

- a refusal that reads exactly like a correct refusal
- a liveness count that reads exactly like real liveness

Neither says "I matched prose", so the reader believes the system rather than
checking the match. That is what makes this class expensive: the output is
indistinguishable from the output of a working guard.

## What this estate writes into command lines

The reason this class is not theoretical here:

```
hapi job run <full-session-uuid> dogfood-2741 --wake-prompt="… After any
hapi-restart-hub: verify this job meter + poller survived …"
```

Peer instructions, wake-prompts and job labels routinely contain tool names,
flags, session UUIDs and file paths — and those processes live for 48h. Any
detector keyed on text will match them.

## Inventory

| Site | Verdict |
|------|---------|
| `hapi-restart-hub.sh` stacking guard + `--cancel` | **FIXED** `827c3e29c` |
| `lib/driver-status.sh` stale-switch autoclear | **FIXED** `a8c77b45f` |
| `lib/driver-dist-guard-patterns.sh` stack-switch class | **FIXED** `502bc150a` |
| `hapi-meta-daily.sh` ✅ queue split on chip phrases | **FIXED** (below) |
| `hapi-cull-orphan-test-hubs.sh:144` | checked — **not exploitable** |
| `lib/driver-remat-hold.sh:397` lease liveness | **left, bounded** (below) |
| `lib/driver-dist-guard-patterns.sh:55` rebuild-without-`--build-web` | **FOUND 2026-12-17, not yet fixed** (below) |
| `hapi-pr-status.sh:386` upstream `cold-review-clean` | **FOUND + FIXED 2026-12-17** (below) |

### Found 2026-12-17: the sixth instance, in a file this sweep already fixed

This sweep narrowed the *stack-switch* class in
`lib/driver-dist-guard-patterns.sh` to invocation. It did not touch the
**rebuild-without-`--build-web`** class twelve lines earlier in the same file,
and that class has the same defect in milder form:

```sh
if printf '%s' "$lc" | grep -qE '(^|[[:space:]|&;])hapi-driver-rebuild([[:space:]]|$)'; then
    if ! printf '%s' "$lc" | grep -qF -- '--build-web'; then
```

The boundary anchors look like a narrowing, and they are — they rule out
`foo-hapi-driver-rebuild-bar`. What they cannot rule out is the tool name in
**argument** position, because after a space an argument is indistinguishable
from a command. `pgrep -f hapi-driver-rebuild` is refused as "a full manifest
rebuild", and so is any `grep`, `echo`, comment or loop list naming the tool
without `--build-web` beside it.

Hit live while this seat was checking whether a rebuild was still running
during the 2026-12 absorb — a read-only liveness probe, refused as a production
mutation. The guard's own note ("re-run the operation as a single minimal
command") is what unblocked it, which is the note earning its place; the fix was
to ask `hapi-driver-status` instead, which is the better probe anyway.

**Deliberately not fixed in the same turn it was found.** The remedy is the one
already written for the sibling class — match command position after stripping
env assignments and wrappers — but this is a production safety guard whose
failure mode on the permissive side is the #921 partial-merge disaster it
exists to prevent. It gets its own red/green pass, not a side edit during an
absorb with a rebuild in flight.

The generalisable bit, which is why this is worth a section rather than a row:
**a guard narrowed once is not a narrowed guard.** The 2026-12-11 pass fixed
the class that had just bitten and left its neighbour in the same file, exactly
as the 2026-11-29 pass had narrowed the git class and left the stack-switch
class for this sweep to find. Each pass fixes the instance that produced the
incident. Enumerate every class in the file instead.

### Fixed: a queue split keyed on display text

Raised by the Meta PR watcher after reading the dogfood-renderer change, and
they were right. The ✅ branch of the daily decided which queue a PR belongs to
by grepping its chip **action string** for `dogfooded countdown` and
`self-merge eligible` — text that exists for a human to read, in a field whose
whole purpose is to be rewritten when the wording improves.

It is the same shape as the drain detector matching a `--wake-prompt`, with the
same silent failure: the first person to improve the phrasing drops PRs out of
the Meta queue, and nothing says so. The renderer work earlier that night
*increased* the risk, because it made the wording easy to change in one place.

`hapi-pr-emoji-batch.sh` now emits `dogfoodState` (`waiting` / `ready` /
`unknown`) beside the rendered action, conditionally, next to the `mergeLane`
field that was already there and unused. The daily reads it into
`PR_BY_REPO_DOGFOOD` and keys the split on it.

The phrase grep stays as a **fallback**, deliberately: the chip cache holds
records written by an older emoji-batch which carry no `dogfoodState`, and
keying only on the field would silently drop exactly those — the failure this
change exists to prevent. Remove the fallback once no pre-field record can
still be in the cache, not before.

Note `Meta/operator may merge` and `wait on Meta/operator` are still
phrase-matched in the same `case`. They come from `pmp_action_for_lane`, not
from the dogfood path, so they want the same treatment via `mergeLane` — which
is already emitted and still unread. That is a separate change and is not done
here.

### Fixed: the drain detectors

One bug, three symptoms, because two tools carried the same substring test:

1. every patient restart exited 2 ("a drain is already running, 9360s
   elapsed") for 10+ hours while the serving hub stayed behind the soup tip;
2. `--cancel` — the remedy the refusal itself prints — would have SIGTERMed two
   live 48h dogfood windows;
3. the stale-`switch` autoclear could never heal, and a stale switch status
   blocks remats.

Now one predicate in `lib/restart-drain-identity.sh`, shared by both consumers:
program identity by basename (argv[0] is the script, or argv[0] is a shell and
argv[1] is the script), flags compared as whole argv fields, subshells excluded
by a one-level parent check.

### Fixed: the stack-switch guard class

`grep -nE 'pgrep' scripts/tooling/hapi-watch-activate-driver.sh` was refused as
a stack switch — a read of a file whose *name* is a tool name. The git class in
the same file had been narrowed to targets on 2026-11-29 after four false
positives in one night; this class never was, so it stayed the last pure text
match and fired hardest against the seat whose job is reading that tooling.

Narrowed to invocation, with indirection (`bash -c`, `eval`, `xargs`, `ssh`,
`source`) deliberately keeping mention-is-enough because the real first word is
hidden there. The `--activate` flag and `HAPI_STACK_SWITCH_YES` also stay
mention-based: a flag and an env var are not filenames, so blocking them as
text costs no legitimate read.

### Checked, not exploitable: the orphan test-hub cull

`hapi-cull-orphan-test-hubs.sh:144` prefilters on `*hub/src/index.ts*` in the
joined cmdline and then kills. But the kill is gated behind
`looks_like_test_hub`, which requires `HAPI_TEST_MARKER`, a `HAPI_HOME` under
`/tmp/hapi-test-*`, or a non-3006 loopback `HAPI_LISTEN_PORT`. A process that
merely names the path carries none of those, so prose cannot reach the kill.

Worth knowing anyway: condition three classifies **any** non-3006 loopback hub
as a test hub, which includes peer-stack hubs. That is a different question from
this sweep and is not a text-matching bug.


### Found and fixed 2026-12-17: a merge gate that failed toward CLEAN

Raised by the Meta PR watcher, who measured it rather than inferred it, and who
held their PR as bot-dimension unverified regardless of what the tool said.

`hapi-pr-status.sh` has two surfaces. The **fork** branch gated the operator's
`cold-review-clean` label correctly:

```sh
elif [[ "$HAS_CLEAN_LABEL" == "true" ]] && $TIP_MATCHED; then
```

The **upstream** branch did not gate it at all:

```sh
if [[ "$HAS_CLEAN_LABEL" == "true" ]]; then
```

and that was the **first** condition in the chain, so it pre-empted everything
after it — including the "no bot review found → UNKNOWN" arm. `TIP_MATCHED` was
never even computed on that path, so the condition could not have been written
without adding the comparison first.

The predicate conflated **"the label exists"** with **"the label applies to this
tip"**. Failing silently is the usual property of this class; failing silently
**toward PASS on a merge gate** is worse, because the output is what peers hand
up as bot-dimension evidence. One did exactly that an hour before the report —
in good faith, having *disclosed* that the tip-matched re-review was missing —
and the tool told them CLEAN anyway.

The sharpest detail: **this file's own header had the rule the whole time.**
Lines 24-25 say the label applies "only after a tip-matched wave" and "does NOT
excuse a tip" ahead; line 192 repeats it. The documentation was correct and only
one of the two code paths implemented it. A rule stated in a comment and
implemented in one branch of two is indistinguishable, from the outside, from a
rule that is enforced.

Fixed by computing the tip-match on the upstream path from the review's
**`commit_id`** — the authoritative association for a formal review, not the
"Reviewed commit" prose, which upstream reviews need not carry — and then
gating. When the label is stale the dimension now FAILS and names the
actionable fact rather than printing a bare FAIL:

```
✗ cold-review-clean label present but STALE — it does not apply to this tip
  reviewed 282fead02d72, tip ae8d0fa26361
→ FAIL (label does not excuse a tip that moved past the bot)
```

Proved on the pre-fix state, per this doc's own standard that a guard which no
longer matches the defect is indistinguishable from a tree that no longer has
it: `tiann/hapi#2968` printed `✅ CLEAN` before and `❌ NOT clean` after, with
the same SHAs the reporter measured. Two positive controls confirm the blast
radius is contained — an upstream PR without the label still reaches
`UNKNOWN`, and the fork path still parses its Codex comment unchanged.

Open question the reporter raised and I have not answered: how long the
upstream branch has been passing on the label alone, and whether it predates
`pr-review-loop.md:473` being written. Worth knowing, because it bounds how much
historical "bot dimension CLEAN" evidence is worthless.

### Found 2026-12-17: a verification recipe that caught itself

The eighth instance, and the only one where the ambiguous predicate was written
**to catch damage caused by an ambiguous predicate**.

`hapi-local-ci.sh` had a stale named test filter (`step "cli codexMcpProxy"`) for
a file deleted upstream; vitest exits 1 on "No test files found", so under
`set -e` every tip clearing unit suites went red there. The fix removed the step
and left a comment explaining why not to re-add it — a comment that necessarily
**names** `codexMcpProxy`.

`docs/tooling/local-ci.md` then shipped this as the install check:

```bash
grep -c 'codexMcpProxy' ~/.local/bin/hapi-local-ci   # expect 0
```

On a **correctly patched** file that returns `1`, because the explanation
matches. Measured:

```
grep -c 'codexMcpProxy'            -> 1   (the comment; reads as FAIL)
grep -c 'step "cli codexMcpProxy"' -> 0   (the invocation; correct)
```

**Two seats hit it independently within minutes**, both on a correct install, and
one was drafting a message reporting the bin as stale. Neither was careless: the
token genuinely appears in both prose and code, and nothing in the recipe said
which one mattered.

**Rule, stated generally because the specific fix keeps regenerating this bug:**
**grep the invocation, never the name.** A detector for "is this code present"
must match the *call* — `step "cli codexMcpProxy"`, `registerTool('x'`,
`--text ` — not the identifier, because the identifier also appears in the
comment that explains the code's absence, in the test that asserts it, and in the
doc that forbids it. The better the explanation, the more false positives a
name-matching detector produces: **a well-documented fix is indistinguishable
from an unapplied one** to any grep keyed on the name.

## Left in place: remat lease liveness

`lib/driver-remat-hold.sh:397` is `pgrep -f "$sid"`, so any process carrying a
session UUID makes that session look live — and the dogfood job command lines
carry full UUIDs for 48h.

Not fixed, deliberately. The refusal requires **both** conditions:

```sh
if [[ "$live" -eq 1 && "$hb_epoch" -gt 0 && "$age" -lt "$HAPI_REMAT_LEASE_STALE_SEC" ]]
```

A dead holder stops heartbeating, so after the 30-minute stale window the lease
is stealable regardless of phantom liveness. The false positive therefore
delays a steal by at most the stale window; it cannot block remats
indefinitely, which is what made the other two serious.

Against that bounded cost: this is the single-writer guarantee for soup
mutation, shared by every session that rebuilds. Changing how it decides a
holder is alive is precisely where a well-intentioned narrowing lets two
sessions remat at once. The file's own comment at :373 already records that
lease liveness is "a weak proxy" and that `driver-status.json` is the hard
signal — so the better fix is to lean on the hard signal, which is a design
change and deserves its own pass, not a late-night edit.

## Three predicates that look sound and are not

All three were my own first instinct while fixing the instances above, and all
three were killed by measuring rather than reasoning. Kept because each would
look correct in review.

**`rev-parse --git-dir` does not detect an unusable repo.** It returned **0**
against a deleted directory, because discovery walks *upward* — so an ancestor
being a repo satisfies it. As a precheck for "can I ask git about this
worktree?" it is worthless. The usable discriminator is the query's own exit
code: `show-ref --verify --quiet` gives **1** for genuine absence and **128**
for could-not-ask.

**A directory's presence cannot discriminate forks from upstream.** `-d
scripts/tooling` fails as a fork-vs-upstream test because upstream main carries
**1** file under that path against the fork's **408**. The directory exists at
both bases; only its contents differ. Same measurement error as counting
exports instead of counting consumers — presence is not population.

**A function body cannot tell you whether an omission is a defect.**
`mw_merged_nothing_owed` has no archive check, which reads as a hole until you
open its only caller: the watch-only / third-party path, where there is no peer
to archive and the omission is correct. The body looked wrong; the call site
proved it right.

## A guard built from known instances inherits their blind spots

The drift guard in `lib/dogfood-countdown.test.sh` was written from the five
sites in the original report, so its patterns only covered phrasings already
known. It passed while `hapi-meta-daily.sh:1356` still said "not yet mergeable
**(48h + laneb)**" — the same sequence error in shorthand, in a comment, ten
lines from a site I had just fixed.

Two patterns added for the *shape* ("window AND grant") rather than for the
wordings seen: `48h \+ laneb` and `window \+ laneb`. Both verified to fire on
the pre-fix tree and to be clean now, because a drift pattern that no longer
matches the defect is indistinguishable from a tree that no longer has it.

## What to do instead, when writing a detector

Test the **thing**, not the **text**:

- process → program identity (argv[0]/argv[1] basename), or a pidfile
- command → the first word of each command, after stripping env assignments and
  wrappers
- intent → an env marker or a file the actor must have created

And when a guard refuses, make it name the rule that fired. The guard fixed
here gained `Matched rule:` on 2026-12-07 for exactly that reason; this seat's
own worktree was 357 commits behind and therefore still running the version
without it, which is why tonight's diagnosis began with filesystem archaeology
instead of reading the refusal. A stale checkout of your own tooling is a
blindness with no symptom of its own.

via [HAPI](https://hapi.run)
