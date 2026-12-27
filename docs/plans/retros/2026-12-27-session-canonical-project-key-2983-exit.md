# Exit reflection: session-canonical-project-key (#2983)

## Shipped as

- PR(s): tiann/hapi#2983 (merged f2d59f1c0, squash, 2026-12-27T01:01:35Z), for tiann/hapi#2978
- Absorber (if superseded): n/a
- Session: ff5bdbeb-dbc0-44c7-8912-8003df9b8942

## Non-code residue

- tiann/hapi#3000 filed: shared-Codex RPC gateway sources `workingDirectory` from request params; who can act as a client is unverified. Not resolved, filed-not-fixed deliberately.
- tiann/hapi#3043 filed, still OPEN: parity harness's discovery-fence isolation defeated by a colon-bearing `TMPDIR`; harness-only, declined in-PR, tracked there.
- tiann/hapi#2996 (pre-existing, referenced not created): command-scope `GIT_CONFIG_COUNT` channel this PR's allowlist can't honor; declined every round, same reasoning.
- `config/driver-manifest.yaml`'s `driver/session-canonical-project-key` layer is still an active `- branch:` entry — NOT yet redundant, since the driver's current base doesn't contain `f2d59f1c0` via upstream/main yet. Retire once a soup rebase absorbs a post-merge upstream main.
- `hapi-pr-merge-gate.sh` had no concept of the `#398` disposition ruling (a verdict with standing `[Major]` text but every finding marked at its site) and blocked this PR unconditionally for ~3 days after all five other gates passed. Fixed in the gate itself before this merge landed — not left for a future PR to rediscover.

## Promote?

- [x] `tooling issue` — already resolved (the gate learned to read `#398` markers before this merge), so nothing further to file; noting it here so the fix's motivating case is attached to a real PR rather than only the incident write-up.
- [ ] `none`

## Open questions / landmines

- Squash merges break the `git merge-base --is-ancestor <old-tip> <new-main>` check that ancestry-based verification elsewhere in this session relied on — it reports false on a PR that genuinely landed. Verify a squash-merged PR by **content** (grep the merged symbols/markers on the new base), not ancestry. Bit twice tonight by assuming ancestry generalizes across merge strategies.
- A driver-soup layer's sentinel must discriminate against the **previous cut**, not against `upstream/main` — a symbol already present in the prior composed tree reports "present" regardless of whether the new cut landed. Caught mid-cut this round; the lesson is now written into the manifest's own comments for this layer, but it's a reusable rule for any future re-cut.
- The gate's own design intent (`hapi-pr-merge-gate.sh`'s header) is "impossible to get wrong again by machine" — a seat that is confident a hard gate is wrong is still not authorized to bypass it. True belief + correct evidence + no authority is the dangerous combination precisely because the reasoning for bypassing is sound. Escalated instead both times this came up; both times the escalation was the correct and only move.
