# Guards that match command text instead of their target

Swept 2026-12-11 after the same defect turned up in two unrelated tools in one
evening. Five instances found, three fixed, one checked clean, one deliberately
left with reasoning.

## The class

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
