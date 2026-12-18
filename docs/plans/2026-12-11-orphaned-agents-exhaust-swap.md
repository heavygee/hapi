# Orphaned agent processes exhaust swap, and the symptom is "flaky gates"

Found 2026-12-11 while four remat attempts failed on different gates each run.
Recorded because the symptom and the cause look nothing alike, and because the
leak regenerates — this will happen again.

## The symptom

Four consecutive remats, identical inputs, failed on four different things:

```
run 1   hub test: applyHubSelfUpgrade pre-migrate DB restore (NEGATIVE CONTROL)
run 2   hub test: Store V8→V9 migration, V6 multi-hop            6.9s
run 3   dogfood:  hapi-session-open-smoke — 2 of 3 sessions OK, one composer=false
run 4   PASSED, with no code change at all
```

Each failure was DB-heavy or hub-live, each was slow, and each was a *different*
test. I called it "flaky under load" for two cycles, which described it without
explaining it.

## The cause

```
swap free      128 MiB   of 16383 MiB      <- effectively exhausted
load            30.04    on 8 CPUs
orphaned agent processes (ppid=1, >72h):  28, holding 2375 MiB
oldest                                    397944s  (4.6 days)
```

Terminating that 28-process cohort moved swap from **128 MiB to 5801 MiB** and
memory from 7.5 GiB to 11.3 GiB. The next remat passed every gate including the
`session-open-smoke` that had just failed. No code differed between the failing
and passing runs.

So the gates were not flaky. The machine could not allocate, and the first things
to suffer were SQLite-heavy tests and a live-hub probe with timeouts.

## Detection

```sh
# the cohort that cannot be live work: parentless and older than 72h
ps -eo pid,ppid,etimes,rss,args --no-headers |
  awk '$2==1 && $3>259200 && /local\/bin\/agent/ {n++; s+=$4}
       END {printf "%d processes, %d MiB\n", n, s/1024}'
```

Pair it with `SwapFree` from `/proc/meminfo`. Swap under ~1 GiB on this box is
the point where gates start lying.

**Safety, because this is a destructive remedy.** Exclude the hub explicitly —
`systemctl show -p MainPID --value hapi-hub-oos.service` is also `ppid=1`,
because systemd owns it, so an unqualified "parentless" sweep would kill the hub.
The >72h bound is what makes the cohort safe: a parentless agent process four
days old cannot be a live turn, whereas a one-hour-old one might be.

## It regenerates

Within the same hour as clearing 28, the box was back to **18 parentless agent
processes over 1h holding ~2 GiB**, and 10 of them already over 24h. The PR
watcher had separately cleared 56 orphaned MCP bridge processes (~4.8 GiB) a few
hours earlier the same day.

So this is not a one-off tidy-up. Something abandons agent processes routinely and
nothing reaps them, which means swap exhaustion recurs and presents each time as
unexplained gate failures. Two sessions independently spent cycles chasing it as
flakiness on the same day.

## What would fix it properly

Not decided here — it needs whoever owns the runner/agent lifecycle:

1. **Find the abandoner.** 4-day-old parentless `agent` processes mean a parent
   exited without reaping. That is a lifecycle bug, and clearing the children
   treats the symptom.
2. **Reap on a timer.** A sweep of the >72h cohort, with the hub exclusion above,
   is safe and could run from the existing watchdog.
3. **Make the remat state the real reason.** A gate that fails while swap is
   under 1 GiB should say so. `hapi-session-open-smoke` already reports loadavg
   on failure (added earlier the same day); swap belongs beside it, and the same
   line belongs on the test-gate failure path. A failure that names the machine
   stops the next person diagnosing the diff.

Of these, (3) is the cheapest and the one that would have saved today's cycles:
the information was one `/proc/meminfo` read away from the error message.

## The transferable lesson

When identical inputs fail on **different** tests across runs, the machine is a
better suspect than the change — and the next step is to measure the machine, not
to re-run. I re-ran twice before reading `SwapFree`.

via [HAPI](https://hapi.run)
