# Two gaps found during the 2026-12-18 overnight remat

Both found while clearing a typecheck hold. Neither is urgent; both are the kind
that recur silently, so they are written down rather than remembered.

## 1. A composed-tree failure names the run, not the colliding pair

### What happened

`driver/2966-blocker-resolution` @ `1d0d8ef96` composed into the soup and failed
`typecheck:hub` with ten errors in `hub/src/sync/syncEngine.ts`:

- `TS2300 Duplicate identifier` ×3 at `:121-122` — `MetadataSchema`,
  `OpenCodeRewindOperation`, `OpenCodeRewindReport`
- `TS2339 Property 'inactivityTimer' does not exist` ×7 at `:646-688`

The rollback log said *"typecheck failed"* and the status file recorded
`reason: typecheck failed`. Neither named the layer. Finding it took a per-layer
blob sweep — four commands, by hand, at midnight.

### The part that makes it worth tooling

Measured against both parents:

| ref | `MetadataSchema` import lines | `private inactivityTimer` |
|---|---|---|
| `upstream/main` | 2 | 1 (`:370`) |
| `10845cec2` — the PR tip | 2 | 1 (`:399`) |
| `631215df7` — live soup base | 2 | 1 (`:416`) |
| `8fcefd635` | 2 | 1 (`:416`) |
| `1d0d8ef96` — the thin | **4** | **0** |

**Neither defect exists on either parent.** The base already imported
`MetadataSchema` (bundled with `upsertExternalRef`); the thin added the branch's
own import on top instead of reconciling. And the declaration is present on
*both* sides and absent from the merge — which no side-taking resolution can
produce.

> A line absent from the merge but present in both parents cannot be explained
> by taking either side. It is a graft defect, not a feature defect.

That distinction decides **who fixes it**. "Your layer has two defects" aims the
owner at a feature that typechecks fine on its own terms. The first two messages
sent to that owner said exactly that and had to be retracted.

### Proposal: `hapi-remat-blame <file> <symbol>`

The inputs are already in hand at rollback time — the failing file and the error
text. For the duplicate-identifier class the mapping is mechanical:

1. parse `Duplicate identifier 'X'` / `Property 'X' does not exist` out of the
   typecheck output
2. for each manifest layer, count `X` in that file at the layer tip
3. print the per-layer counts beside `origin/main`, the live tip, and the
   composed tip

That is the table above, generated. The composed-tip column is what convicts:
a per-layer sweep names a suspect, but only "composed matches layer on every
count" rules out the rest.

**Scope limit, stated so it is not oversold:** this is decisive for symbol
collisions and missing declarations. It will not explain a semantic conflict
where every count is correct. Warn, print, never block.

Credit: the parent-vs-thin framing is the PR watcher's
(`/sessions/1e32daba-7b7e-4955-9264-dde6e78723f3`), who caught it after the
single-layer diagnosis had already gone out.

## 2. `hapi-guest-db-backup.service` cannot satisfy its own cap

### Current state (2026-12-19T00:1xZ)

Failed since `2026-12-18T23:15:00Z`, exit 1 after **108ms** — a precheck refusal,
not a failed backup:

```
MIN_FREE_GB=25   /work had 23G free   ->  "REFUSING create"
```

The refusal is **correct**. The defect is that it had become unsatisfiable.

### Why the GFS prune cannot fix it

`prune_gfs` runs *before* the space guard, so it had already run. Its cap is
`MAX_DIR_GB=20`. The directory was **27G**:

| kind | owner | size |
|---|---|---|
| `hapi-guest-*.db` ×4 (3 uncompressed, hourly) | `heavygee` | ~19G |
| `hapi-homelab-pull-*.db.gz` ×3 | `heavygee` | ~7.9G |
| `hapi-homelab-pull-20261219000001.db` | **`root`** | 4.6G |

**The prune globs `hapi-guest-*.db` only.** ~12.5G of the directory comes from a
different producer it does not manage, so pruning everything it owns still cannot
reach a 20G directory cap. The cap and the glob disagree about what the
directory contains.

Compounding it: hourly dumps are published **uncompressed** at ~4.9G, while the
same data gzips to ~2.6G. `KEEP_HOURLY=3` alone is therefore ~15G of the 20G cap.

### Done tonight

`gzip -1` on the three older `hapi-guest-*.db` (keeping the `-latest` symlink
target uncompressed). The root-owned `hapi-homelab-pull-20261219000001.db` was
**left alone** — it had a live `-journal` from `00:00`, i.e. it was being written
at the time.

That is headroom, not a fix. It will recur on the next few hourly runs.

### DECISION NEEDED — who owns `hapi-homelab-pull-*` retention?

Not inventable at 00:10 from this seat, because the answer is a policy choice:

- **(a)** teach `prune_gfs` to manage `hapi-homelab-pull-*` too — one owner for
  the directory, but this script would then delete another job's output
- **(b)** give the homelab pull its own directory and its own retention — clean
  ownership, needs the other producer changed
- **(c)** gzip hourly dumps at publish time and keep the glob as-is — roughly
  halves the footprint and is the smallest change, but leaves two unmanaged
  producers sharing a volume

(c) is the smallest and fixes the recurrence; (b) is the correct shape. They are
not exclusive.

### Separate, smaller gap

The script's refusal messages go to stderr, but nothing appeared in
`journalctl -u hapi-guest-db-backup.service` — the journal carried *that* it
failed with no indication *why*. Diagnosis required reading the script's guards
and re-measuring by hand. Worth checking whether stderr is being captured at all.

### Not tracked in git

`/var/lib/hapi/backup-oos-hapi-db-guest.sh` has no copy in this repo. Machine
config, so arguably correct — but it means none of the above is reviewable, and
a reinstall loses the retention policy along with it.
