#!/usr/bin/env bash
# hapi-cursor-store-watch-host — fix a host's Cursor store visibility the moment
# that host becomes reachable, instead of waiting for someone to notice again.
#
# WHY THIS EXISTS (2026-12-22)
#   OOS-WIN10 and OOS-VR2 hold 11 Cursor sessions that are almost certainly
#   stranded by the CURSOR_CONFIG_DIR relocation (heavygee/hapi#412), and both
#   boxes are powered off. Nothing notifies anyone when a blocked thing becomes
#   unblocked, so "fix it when the box is back" means "wait for the operator to
#   hit the same wall a third time and ask again". This closes that loop.
#
# WHAT IT DOES
#   Reachable + ssh works  -> runs the audit with --apply --use-git-exclude
#   Reachable, ssh refused -> records SSH_UNAVAILABLE and stops retrying blindly
#   Not reachable          -> records HOST_DOWN and exits 0 quietly
#
#   The three outcomes are recorded DISTINCTLY on purpose. "Could not check" and
#   "checked, nothing wrong" are different facts, and collapsing them is how a
#   host sits broken for days looking fine — see
#   docs/plans/2026-12-19-cursor-session-resume-postmortem.md.
#
# WHY IT CANNOT JUST BE A LOOP IN AN AGENT SESSION
#   A poller dies with its host. This is designed to be driven by cron so it
#   outlives any agent, any restart, and any remat.
#
# Usage:
#   hapi-cursor-store-watch-host.sh --host OOS-WIN10 --stat-via oos-win10 [--apply]
#   (without --apply it audits and records, but changes nothing)
#
# Cron example (every 15 min, quiet unless something happens):
#   */15 * * * * /work/coding/hapi/scripts/tooling/hapi-cursor-store-watch-host.sh \
#                  --host OOS-WIN10 --stat-via oos-win10 --apply >/dev/null 2>&1
#
# Exit: 0 always (cron hygiene — state goes to the log, not the exit code)
set -uo pipefail

HOST=""; STAT_VIA=""; APPLY=0
LOG="${HAPI_STORE_WATCH_LOG:-$HOME/.hapi/cursor-store-watch.log}"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --host) HOST="${2:-}"; shift 2 ;;
        --stat-via) STAT_VIA="${2:-}"; shift 2 ;;
        --apply) APPLY=1; shift ;;
        --log) LOG="${2:-}"; shift 2 ;;
        -h|--help) sed -n '1,34p' "$0"; exit 0 ;;
        *) echo "unknown argument: $1" >&2; exit 0 ;;
    esac
done
[[ -n "$HOST" && -n "$STAT_VIA" ]] || { echo "--host and --stat-via required" >&2; exit 0; }

mkdir -p "$(dirname "$LOG")" 2>/dev/null
say() { printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$HOST" "$*" >> "$LOG"; }

# Reachability. A ping failure alone is not proof the host is down (ICMP is
# often filtered on Windows), so ssh is the real test and ping is only a cheap
# pre-filter that avoids a 30s hang on every cron tick.
if ! ping -c1 -W3 "$STAT_VIA" >/dev/null 2>&1; then
    # Still try ssh once: ICMP-filtered but ssh-reachable is a real combination.
    if ! timeout 20 ssh -o BatchMode=yes -o ConnectTimeout=10 "$STAT_VIA" 'exit 0' >/dev/null 2>&1; then
        say "HOST_DOWN (no icmp, no ssh)"
        exit 0
    fi
fi

if ! timeout 25 ssh -o BatchMode=yes -o ConnectTimeout=10 "$STAT_VIA" 'exit 0' >/dev/null 2>&1; then
    # Up but not sshable. Worth saying loudly ONCE per state change rather than
    # every 15 minutes: it needs a human to install/start sshd, and a silent
    # retry forever is indistinguishable from "we are handling it".
    if ! tail -5 "$LOG" 2>/dev/null | grep -q "SSH_UNAVAILABLE"; then
        say "SSH_UNAVAILABLE — host answers ICMP but not ssh; needs sshd before this can ever run"
    fi
    exit 0
fi

say "REACHABLE — running store visibility audit"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
args=(--host "$HOST" --stat-via "$STAT_VIA")
[[ "$APPLY" == "1" ]] && args+=(--apply --use-git-exclude)
out="$("$here/hapi-cursor-store-visibility-audit.sh" "${args[@]}" 2>&1)"; rc=$?

# Record the tally, not the whole dump; the audit's own coverage self-test is
# what guarantees the tally describes every session rather than a partial run.
tally="$(printf '%s\n' "$out" | awk 'NR>1 {print $1}' | sort | uniq -c | tr '\n' ' ')"
say "audit exit=$rc tally: $tally"
if [[ "$rc" -ne 0 ]]; then
    say "AUDIT INCOMPLETE — treat the tally above as unproven"
fi
printf '%s\n' "$out"
exit 0
