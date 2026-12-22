# Guest-local hub DB backup (oos-linux)

Hourly fast-restore copy of the live hub DB on oos-linux (prometheus-automation),
separate from the 4x-daily Borg offsite (`backup-oos-hapi-db-live.sh`, run from
the homelab orchestrator in `lockhouse-janus`, archives to proxmox).

Until 2026-12-20 this was machine config only, with no copy in git — see
[`docs/plans/2026-12-19-remat-blame-and-backup-ownership.md`](../plans/2026-12-19-remat-blame-and-backup-ownership.md)
for the incident that found it unreviewable and silently broken for ~30 hours.
The files under `scripts/tooling/` (`backup-oos-hapi-db-guest.sh`,
`systemd/hapi-guest-db-backup.{service,timer,service.d/priority.conf}`,
`install-oos-hapi-guest-backup.sh`) are now canonical. Edit here, then
`sudo bash scripts/tooling/install-oos-hapi-guest-backup.sh` to deploy.

## What it does

Every hour (`:15`), `VACUUM INTO`s `/var/lib/hapi/hapi.db` to a timestamped
copy in `/work/hapi-guest-backups/`, verifies it with `PRAGMA quick_check`,
repoints the `hapi-guest-latest.db` symlink, gzips the dump it just
superseded, then prunes under a GFS policy.

`VACUUM INTO` (not `.backup`) because `.backup` stalls `POST /api/auth` past
the MCP client's 10s timeout while copying — measured, see the comment above
the `sqlite3` call in the script. `VACUUM INTO` takes one read transaction;
WAL readers don't block writers.

## Retention

- `KEEP_HOURLY=2`, `KEEP_DAILY=2`, `KEEP_WEEKLY=1` (union, so up to 5 kept)
- Only the current `hapi-guest-latest.db` target stays uncompressed; everything
  it supersedes is gzipped immediately (not on a later pass)
- `MAX_DIR_GB=20` is a hard backstop (drops oldest keepers first) — with the
  counts above and dumps compressed, normal operation should never hit it
- `MIN_FREE_GB=25` precheck refuses to create a new dump rather than let
  `/work` (shared with Jessica CI, which needs >=20G free) run dry

These three numbers have to be mutually consistent or the service fails
silently for the exact reason recorded in the plan doc above: the old
3/3/2 + uncompressed-everything combination could keep up to ~40G against its
own 20G cap. If you change `KEEP_*`, re-run the arithmetic against `MAX_DIR_GB`
before deploying.

## Foreign producer sharing the directory

`backup-oos-hapi-db-live.sh` (repo: `lockhouse-janus`, runs on the homelab
orchestrator) stages a transient `hapi-homelab-pull-*.db` here via SSH, rsyncs
it out, then deletes it over SSH. It is not supposed to persist here at all —
the GFS retention above does not manage it. `prune_gfs` drops
`hapi-homelab-pull-*` leftovers older than `HAPI_GUEST_ORPHAN_AGE_SECONDS`
(default 4h) as orphans from a run whose remote cleanup step didn't complete.
If this directory keeps accumulating fresh (<4h old) `hapi-homelab-pull-*`
files, the bug is in that script's SSH cleanup step, not here.

## Locking

The script takes a non-blocking-with-30s-wait flock on
`/var/lib/hapi/locks/guest-db-backup.lock`. Two unlocked runs (timer + a
manual/debug invocation) were observed racing `prune_gfs` against each other
on 2026-12-20 — harmless (caught `OSError`s, both finished) but real. A second
run during the wait window skips with exit 0 rather than queuing a second
`VACUUM INTO`.

## Verifying health

`hapi-kitchen-status` reports `backup <age>` from the newest dump's mtime (or
`+stale-backup` past some threshold) — read-only signal, not wired to the
service's exit code. To actually confirm the service is healthy:

```
systemctl show hapi-guest-db-backup.service -p Result -p ExecMainStatus
ls -la /work/hapi-guest-backups/hapi-guest-latest.db
journalctl -u hapi-guest-db-backup.service -n 20 --no-pager
```

A green `hapi-kitchen-status` line plus a fresh `Result=success` is the bar —
one manual run exiting 0 is not ("fixed" lasted one cycle on 2026-12-19 before
the next scheduled run refused again; see the plan doc).

## Restore

```
gunzip -k hapi-guest-<stamp>.db.gz    # if compressed
sqlite3 hapi-guest-<stamp>.db 'PRAGMA integrity_check;'
```
Then swap in for `/var/lib/hapi/hapi.db` with the hub stopped, or use the
Borg offsite (`hapi-hub-db.borg` on proxmox) for anything older than this
directory's local retention window.
