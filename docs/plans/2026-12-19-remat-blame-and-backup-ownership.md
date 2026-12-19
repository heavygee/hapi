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

### Correction: the foreign producer is not the only cause (measured 01:50Z)

The diagnosis above blames the unmanaged `hapi-homelab-pull-*` files for making
the 20G cap unreachable. That is true but incomplete, and the incomplete half
matters because it means fixing ownership alone would not fix this.

Measured after one successful run plus the 01:15 timer:

```
hapi-guest-20261211201501.db.gz   2535M
hapi-guest-20261218081500.db.gz   2685M
hapi-guest-20261218091500.db.gz   2686M
hapi-guest-20261218101501.db      4919M
hapi-guest-20261219004351.db      4980M
hapi-guest-20261219011500.db      4982M   <- hapi-guest-latest.db
                          total  22787M  = 22.8G
```

**The files the prune *does* manage already exceed its own 20G cap**, with no
foreign file counted. `KEEP_HOURLY=3 + KEEP_DAILY=3 + KEEP_WEEKLY=2` retains up
to **8** dumps; at ~4.9G uncompressed that is 20–40G against a 20G cap. The
retention policy and `MAX_DIR_GB` are mutually inconsistent by construction.

So option **(c)** — gzip at publish time — is not merely "the smallest change";
it is **necessary**. At ~2.6G compressed, 8 retained dumps come to ~21G, which
is still at the cap, so the keep-counts need lowering too. Options (a) and (b)
reassign ownership of ~12.5G and leave this intact.

### "Fixed" lasted exactly one cycle

The backup was verified working at 00:43Z (`Result=success`, `ExecMainStatus=0`,
fresh dump published). The 01:15Z timer then ran too, and the two new dumps
consumed ~9.9G, putting `/work` at **20G free against the 25G floor** — so the
next hourly refuses again. Compressing the two non-latest dumps buys it back.

**Each manual rescue buys roughly two hours.** Recording that explicitly because
"backup fixed, verified by running it" was true when written and false 32
minutes later, and a reader who sees only the first sentence will believe the
hourly is healthy.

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
