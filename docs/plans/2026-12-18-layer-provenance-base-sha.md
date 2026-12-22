# Layer provenance: record the base SHA, don't build a content detector

**Status:** scoped, owned by tooling/meta, deliberately not built. Policy half is
with the operator (heavygee/hapi#394).

## The gap

A `dogfooded` label plus an elapsed 48h countdown *is* merge authorisation. Three
signals look green and none of them close the loop:

- the **sentinel** proves the layer *composed*
- **CI** runs against the **PR**
- the tip-matched bot verdict compares the review to the **PR head**

**Nothing compares layer to head.** So a countdown can complete with every signal
green while the evidence describes older or narrower code. Confirmed instance:
`tiann/hapi#2967` — its layer was cut 2026-12-17 and the PR gained a day of
correctness fixes on the 18th, so those commits cannot be in the layer.

**Prevalence is unknown.** An earlier five-of-seven figure was withdrawn (see
below). Quote it as "at least one, undetected, prose-discriminated" — not a number.

## Why a mechanical content check is WRONG, not merely hard

Two independent reasons, both measured:

1. **Dates don't order separate lineages.** A driver layer is *deliberately* a
   different lineage from its PR branch — thinned or cherry-picked onto the live
   soup tip. The manifest says so for the exact entries first flagged, e.g.
   `#2968` is a documented holding fix tracking the same content on soup lineage.
   A date comparison therefore **fires on correct re-thins and stays silent on
   real divergence** — the worst available shape, because it teaches people to
   dismiss the signal.
2. **A layer is often a deliberate SUBSET of its PR.** Commit `9d9446d16` is
   `"thin #2966 anonymous-only blocker resolution + teardown guard"`, and **6**
   manifest entries describe an intentional narrowing ("anonymous-only",
   "read-side only", …). The content *should* differ. A checker comparing effect
   would report divergence on at least six correctly-maintained layers, and the
   intent that justifies each narrowing exists only in prose.

Text comparison is out (cherry-picks change SHAs and context). Effect comparison
is out (can't distinguish "narrower on purpose" from "behind"). **Do not scope the
"good version of the cheap check" — it is a week-long trap.**

## The design (this is the whole mechanism)

**Record the base SHA at cut time; a human judges the delta.** That makes exactly
one question mechanically answerable — *has the PR moved since X?* — and a person
decides whether what moved matters. Provenance plus judgement is the design, not a
stepping stone.

The argument for it over a detector is **correctness, not enforceability**:
provenance, when recorded, yields a correct answer to the one question that
matters; the content detector yields a wrong answer every time it runs.

## Implementation

**Home:** `hapi-manifest-drop-gate.sh`, `staged` mode — already invoked from
`scripts/tooling/git-hooks/pre-commit`, already diffs the staged manifest against
HEAD.

**Forward-only by construction:** inspect only `- branch:` lines the diff *adds*.
Measured 2026-12-18: 94 branch lines, ~20 carrying provenance-style comments — so
a retroactive requirement would fail roughly three quarters of entries and is dead.
Forward-only converges as entries are next touched.

**Warn, not block.** A pre-commit gate that refuses a layer add will be hit at 3am
during an urgent fix, and a guard that refuses legitimate use is still a defect.

**Make compliance cheaper than skipping it** — this is the part that matters most,
and it is what rescues a warn-only hook from relying on goodwill at the worst
moment. At cut time the hook usually *knows* the answer: the worktree is checked
out, the layer branch exists, and the comment convention already records the PR.
**Suggest or pre-fill the base SHA rather than asking for it.** Then the compliant
path is the path of least resistance and bypass stops being a judgement call.

## Not in scope

Whether a lagging layer may carry a countdown at all, and under what bound — that
is the operator's policy call on #394. Do not ship a bound that could refuse a
merge before it is answered.

## Provenance of this document

Found and measured by `/sessions/04c8e16c` (upstream issue/pr discovery); the
withdrawn prevalence figure, the subset argument, and the pre-fill suggestion are
theirs. Spot-checks, the feasibility measurement and the warn/block call are
tooling/meta's. **Both of the evening's wrong answers were caught by the other
seat, not the one holding them** — the useful norm is not "be more careful" but
"publish the number in a form that invites a hostile check".
