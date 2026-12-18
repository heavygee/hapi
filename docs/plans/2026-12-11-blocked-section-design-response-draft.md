# Draft: response to tiann on the Blocked section (→ tiann/hapi#2730)

**Status:** awaiting operator approval. Post as a comment on #2730.

---

I'll take the opt-in, off by default — with one amendment that I think dissolves the objection rather than parking it behind a flag.

## The amendment: an index, not a container

Today the section **moves** sessions. `blockedSectionIds` filters them out of the normal list, and the fix I made for this issue (`c5a663edf`) deliberately enforced one render location per session. That relocation *is* the second attention model you're describing — the list ends up organised two ways at once because a session can only be in one of them.

If the section instead renders **references** — pointers to rows that stay exactly where they are, under their leader — the group structure is untouched. Nothing is pulled out of anything. It stops being a parallel organisation and becomes an index into the single one.

That isn't how it works now, so it's real work rather than a flag. But it means your model stays whole: members always under their leader, roll-up on the leader row, one way of organising the list. The index is a shortcut into that, not a competitor to it.

## Why I want it at all

About a thousand sessions here, thirty or so active. At that size "what needs me?" has to be answerable without scanning. Four ways to get there, and why each stops short:

**Roll-up badge on the leader row** — members stay under their leader, and the leader's row carries a count when something inside needs a human. This is good, and I'd want it regardless. But it tells you a group contains something, not what or how urgent, so you open groups to find out — and you still have to spot the badge among every other leader row. It reduces the scan rather than removing it.

**Organise by project** — the existing structure: rows grouped by repository folder. It answers where work lives, which is a different question. Nothing aggregates attention, so finding what's waiting means reading rows.

**Two views, one by project and one by group** — a toggle between two clean organisations, each honest on its own axis. The problem is that attention then lives *inside* whichever view you picked, so something blocked in the view you're not in is invisible. You can't be in both at once, and the failure is silent — you don't learn you missed it.

**A blocked-only filter** — narrow the existing list down to what's waiting. This works, but only once you've thought to ask. An inbox's job is to tell you there's something to ask about; a filter answers a question you already had.

Each of those puts something between you and the signal — a scan, a mode, or a choice of view. An index pinned in one place is the only version that doesn't.

Off by default is fine. At a handful of sessions it earns nothing; it only starts paying somewhere in the hundreds.

## Two defects worth fixing regardless of the above

- **#2887** — archiving clears pending requests but not notify footers, so finished work keeps advertising that it needs a human. 27 archived sessions here are still blocked, 17 of them `needs_decision`.
- **#2888** — `blocked-ack` is web-only, so only a human can clear an entry. The producer is automated, the consumer is automated, only the reset is manual.

Together they make it an inbox that only fills, which is most of why the current one looks like a bad idea.

**They'd break a leader roll-up in exactly the same way** — a badge counting stale blocked members is wrong for the same reason. So they're worth fixing whichever direction you take, and they aren't an argument about the section.

## What I'm doing about it

I'm changing what I landed in #2520 rather than leaving it for someone else to reconcile. Specifically:

- the Blocked section becomes **opt-in, off by default**;
- it renders **references** to sessions that stay under their leader, instead of relocating them out of their group.

That'll go through my usual dogfood process first — run it on the live fleet, then open it as a PR with the evidence attached. If the shape above is wrong in some way I haven't seen, say so and I'll adjust before the PR rather than after. 🙂

## One ask

Thank you for engaging with this properly. 🙏 You could reasonably have treated #2730 as a rendering bug and taken the patch — instead you said the conflict was a design signal, and that reframing was worth considerably more to me than the fix was. It's also what produced this change rather than another round of patching.

Would you be open to using **GitHub Discussions** for this kind of thing? Design questions keep arriving disguised as bug reports, and an issue is an awkward venue for "here's how I actually run this, does the model still hold?" — it forces everything into defect shape and tends to close before the interesting part. I'd happily bring questions there instead, and I suspect I'm not the only contributor who would. 🎉
