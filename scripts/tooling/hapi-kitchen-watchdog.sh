#!/usr/bin/env bash
# hapi-kitchen-watchdog — drag the responsible seat back to a dirty kitchen.
#
# Why this exists (2026-11-22, operator): the tooling/meta seat held a remat
# escalation for 41+ hours across several sessions while answering "am I done?"
# from memory instead of from the affordance that already existed. A seat that
# can quietly end its turn with a dirty kitchen will, repeatedly. So the check
# stops being a judgement call and becomes a poll with a ping attached.
#
# hapi-kitchen-status is the single source of truth. This adds nothing to its
# verdict — it only decides WHO to wake and says so.
#
# CADENCE (predecessor review, 2026-11-22): a flat ping every 20min against a
# legitimately long hold is ~120 identical fires over 41 hours, which becomes
# wallpaper — "if you leave flat :07/:27/:47 forever, the fix is already dying;
# you just have not felt the numbness yet." So:
#   * exit 76 during an OWNED hold is expected, not always an emergency
#   * age escalation instead of flat poll: T+0, then ~2h / 8h / 24h
#   * at >=24h the OPERATOR is pinged too — owner-only forever is how 41 hours
#     passes without a human smelling it
#   * state change (hold reason or remaining-conflict count moved) resets the
#     ladder, because that is progress and deserves silence
# State lives in ~/.local/state/hapi/kitchen-watchdog.state
#
# Reproducible check on the ladder (it was wrong once, in the direction of
# nagging the owner about their own progress reports):
#   S=$(mktemp -d)
#   r() { HAPI_KITCHEN_WATCHDOG_STATE_DIR="$S" bash hapi-kitchen-watchdog.sh --dry-run | tail -1; }
#   r   # 1st: no prior state  -> announces
#   r   # 2nd: unchanged       -> "unchanged ... staying quiet"
#   <change the hold reason>
#   r   # 3rd: state moved     -> "state MOVED ... staying quiet"
#   r   # 4th: unchanged       -> quiet again
#
# Exit codes (mirrors hapi-kitchen-status so a timer can alert on them):
#   0   kitchen green, or busy (75) which is not a hygiene failure
#   1   kitchen dirty and the owning seat was pinged
#   2   kitchen dirty but no owner could be resolved (needs a human)
#
# Usage:
#   hapi-kitchen-watchdog              # evaluate and ping the owner if dirty
#   hapi-kitchen-watchdog --dry-run    # print the verdict and target, ping nobody
#
# Intended to run from a timer (see hapi-runner-watchdog.timer for the pattern)
# or from an agent-side cron. Safe to run concurrently — it only reads state and
# sends one message.
set -uo pipefail

SCRIPT_DIR="$(dirname "$(readlink -f "$0")")"
PRIMARY="${HAPI_PRIMARY:-$HOME/coding/hapi}"
HOLD_FILE="${HAPI_REMAT_HOLD_FILE:-$HOME/.hapi/remat-hold.json}"
MANIFEST="$PRIMARY/config/meta-sessions.yaml"
DRY_RUN=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run|-n) DRY_RUN=1; shift ;;
        -h|--help) sed -n '2,46p' "$0"; exit 0 ;;
        *) echo "Unknown flag: $1" >&2; exit 64 ;;
    esac
done

status_line="$(bash "$SCRIPT_DIR/hapi-kitchen-status.sh" --quiet 2>/dev/null || true)"
bash "$SCRIPT_DIR/hapi-kitchen-status.sh" --quiet >/dev/null 2>&1
rc=$?

case "$rc" in
    0)
        echo "kitchen-watchdog: green — nothing owed"
        exit 0
        ;;
    75)
        # A rebuild in flight is the kitchen being USED, not dirty. Nagging here
        # would train the seat to ignore the ping, which is how a watchdog dies.
        echo "kitchen-watchdog: busy (rebuild/switch in progress) — not a hygiene failure"
        exit 0
        ;;
esac

# Dirty. Prefer the seat that actually owns the escalation; fall back to the
# seat whose standing remit this is.
owner=""
owner_src=""
if [[ -r "$HOLD_FILE" ]]; then
    owner="$(python3 -c "
import json,sys
try:
    d=json.load(open('$HOLD_FILE'))
    print(d.get('owner_session_prefix') or '')
except Exception:
    print('')
" 2>/dev/null)"
    [[ -n "$owner" ]] && owner_src="remat hold owner"
fi
if [[ -z "$owner" && -r "$MANIFEST" ]]; then
    owner="$(python3 -c "
import re
text=open('$MANIFEST').read()
m=re.search(r'^  tooling_meta:\s*$', text, re.M)
block=text[m.end():] if m else ''
n=re.search(r'^  \w+:\s*$', block, re.M)
block=block[:n.start()] if n else block
# key is 'id:', not 'session:' — the earlier regex matched nothing and the
# fallback silently never fired (masked by the hold file resolving first).
k=re.search(r'^\s*id:\s*([0-9a-fA-F-]{8,})', block, re.M)
print(k.group(1) if k else '')
" 2>/dev/null)"
    [[ -n "$owner" ]] && owner_src="meta-sessions.yaml tooling_meta"
fi

reason="exit $rc"
[[ "$rc" == "76" ]] && reason="remat escalation hold ACTIVE"
[[ "$rc" == "1" ]] && reason="mirror unclean / primary not on main"

# ---- age escalation ------------------------------------------------------
# Fire at T+0, then only when the hold crosses 2h / 8h / 24h, unless the state
# fingerprint changed (progress => stay quiet and reset the ladder).
STATE_DIR="${HAPI_KITCHEN_WATCHDOG_STATE_DIR:-$HOME/.local/state/hapi}"
STATE_FILE="$STATE_DIR/kitchen-watchdog.state"
mkdir -p "$STATE_DIR" 2>/dev/null || true

hold_set_at=""
if [[ -r "$HOLD_FILE" ]]; then
    hold_set_at="$(python3 -c "
import json
try: print(json.load(open('$HOLD_FILE')).get('set_at') or '')
except Exception: print('')
" 2>/dev/null)"
fi
age_h=0
if [[ -n "$hold_set_at" ]]; then
    age_h="$(python3 -c "
import datetime
try:
    t=datetime.datetime.fromisoformat('$hold_set_at'.replace('Z','+00:00'))
    now=datetime.datetime.now(datetime.timezone.utc)
    print(int((now-t).total_seconds()//3600))
except Exception: print(0)
" 2>/dev/null)"
fi

# Fingerprint: anything that means real movement. Remaining-conflict count is
# the honest progress signal; the hold reason catches a different failure.
remaining="?"
remat_wt="$(python3 -c "
import json
try: print(json.load(open('$HOLD_FILE')).get('remat_wt') or '')
except Exception: print('')
" 2>/dev/null)"
if [[ -n "$remat_wt" && -d "$remat_wt" ]]; then
    remaining="$(git -C "$remat_wt" diff --name-only --diff-filter=U 2>/dev/null | wc -l | tr -d ' ')"
fi
# Include the hold's OWN reason, not just the one derived from the exit code:
# a different failure behind the same code deserves a fresh ping, which is what
# "state change resets the ladder" has to mean.
hold_reason=""
if [[ -r "$HOLD_FILE" ]]; then
    hold_reason="$(python3 -c "
import json
try: print((json.load(open('$HOLD_FILE')).get('reason') or '').strip())
except Exception: print('')
" 2>/dev/null)"
fi
# 2026-12-31: `remaining` SATURATES. It counts unresolved conflicts, which hit
# zero roughly halfway through a remat — the owner then spends hours on
# typecheck/test fallout that this fingerprint cannot see at all. Observed
# exactly that: conflicts reached 0 at 15:07, the owner worked until ~15:50
# taking web from 208 type errors to 0, and every check in between logged
# "unchanged" and climbed the idle ladder as though nothing was happening.
#
# So add a signal that keeps moving for as long as anyone is editing: the
# newest mtime of any tracked file in the remat worktree. It changes on every
# save, costs one `find`, and needs no cooperation from the owner.
work_mtime=0
if [[ -n "$remat_wt" && -d "$remat_wt" ]]; then
    work_mtime="$(find "$remat_wt" -type f -newer "$remat_wt/.git" -not -path '*/node_modules/*' -not -path '*/.git/*' -printf '%T@\n' 2>/dev/null \
        | sort -rn | head -1 | cut -d. -f1)"
    [[ -z "$work_mtime" ]] && work_mtime=0
fi
# The remat worktree is not the only place the owner works. The 2026-12-31
# absorb was repaired in a SEPARATE worktree cut from the rolled-back tip, and
# every heal was committed and pushed to fork main — while this watchdog
# reported "no progress for 40m" the whole time, because it was watching a
# directory nobody was touching. Fork main's tip is flavour-agnostic evidence
# that work is landing, wherever it is being done.
main_tip="$(git -C "$PRIMARY" rev-parse --short refs/heads/main 2>/dev/null || echo none)"
fingerprint="rc=$rc|reason=$reason|hold=$hold_reason|remaining=$remaining|work=$work_mtime|main=$main_tip"

prev_fingerprint=""; prev_rung=""; prev_hold_set_at=""; prev_moved_at=""
if [[ -r "$STATE_FILE" ]]; then
    prev_fingerprint="$(sed -n '1p' "$STATE_FILE")"
    prev_rung="$(sed -n '2p' "$STATE_FILE")"
    prev_hold_set_at="$(sed -n '3p' "$STATE_FILE")"
    prev_moved_at="$(sed -n '4p' "$STATE_FILE")"
fi

# 2026-12-31: ladder on TIME SINCE PROGRESS, not hold age.
#
# Keyed on age_h, the ladder had two holes that between them produced near
# total silence:
#   (1) the first rung was 2h, so stopping work bought two hours of quiet;
#   (2) worse, once a hold aged past the last threshold the rung STOPPED
#       CHANGING, and `rung != prev_rung` is what breaks silence — so a hold
#       worked on for a few hours and then abandoned pinged NEVER AGAIN.
# The operator had to prompt manually three times in one night because of
# this. Hold age is not the question; "has anything moved lately" is.
now_epoch="$(date -u +%s)"
moved_at="$now_epoch"
if [[ -n "$prev_moved_at" && "$prev_fingerprint" == "$fingerprint" ]]; then
    moved_at="$prev_moved_at"      # unchanged since last check — carry the clock
fi
idle_min=$(( (now_epoch - moved_at) / 60 ))

rung=0
# 2026-12-31: 30 -> 120 left a 90-MINUTE silence after the first nudge, which is
# how an owner who was told once and then stopped went unnoticed for two hours.
# Tighten the early rungs; the long tail is unchanged.
for threshold in 30 60 120 240 480 1440; do
    (( idle_min >= threshold )) && rung=$threshold
done

notify_operator=0
should_ping=0
if [[ -z "$prev_fingerprint" ]]; then
    # First time this dirty state is seen at all — say so once.
    should_ping=1
elif [[ -n "$hold_set_at" && "$hold_set_at" != "$prev_hold_set_at" ]]; then
    # 2026-12-30: a BRAND-NEW hold must announce itself immediately.
    #
    # Before this branch, a new hold inherited the stale fingerprint of the
    # PREVIOUS dirty episode, so it fell into the "state MOVED" arm below and
    # was silenced — then waited for the 2h rung. Net effect: a fresh hold got
    # two hours of guaranteed silence. Observed exactly that on 12-30: the
    # remat hold was set at 21:34, the watchdog saw it correctly at 21:47 and
    # five times after ("DIRTY ... remaining=66"), and never pinged the owner,
    # who stopped work believing the kitchen would poke them.
    #
    # The `-z "$prev_fingerprint"` arm above was MEANT to cover this, but only
    # fires when no state file exists at all — i.e. never, once the watchdog
    # has run once. Hold identity (set_at), not fingerprint presence, is what
    # distinguishes "a new hold appeared" from "the hold I track moved".
    should_ping=1
elif [[ "$fingerprint" != "$prev_fingerprint" ]]; then
    # State MOVED. The header says progress deserves silence, and the first
    # implementation then pinged on every change anyway — which turned the
    # owner's own progress reports into a nag loop: each time the hold reason
    # was updated with fresh numbers the fingerprint changed and this fired,
    # three times in one working session, every one of them telling the owner
    # something they had just written themselves.
    #
    # So movement resets the ladder and stays QUIET. The ladder below is what
    # breaks silence, and a hold that is genuinely progressing re-earns its
    # quiet every time it moves.
    should_ping=0
elif (( rung > ${prev_rung:-0} )); then
    # Strictly INCREASING only. `!=` also fired when the ladder dropped back to
    # 0, i.e. on progress — the exact nagging this design exists to avoid. In
    # practice the "state MOVED" arm above catches real progress first, so that
    # was unreachable, but a guard that depends on an earlier branch to stay
    # correct is one refactor away from being wrong.
    # Nothing has moved for 30m / 2h / 8h / 24h. That is the signal. 30m is the
    # first rung on purpose: the timer runs every 20m, so an owner who stopped
    # hears about it within ~30-50m instead of the old 2h floor.
    should_ping=1
    (( rung >= 1440 )) && notify_operator=1
fi

printf '%s\n%s\n%s\n%s\n' "$fingerprint" "$rung" "$hold_set_at" "$moved_at" > "$STATE_FILE" 2>/dev/null || true

if [[ "$should_ping" -eq 0 ]]; then
    if [[ "$fingerprint" != "$prev_fingerprint" ]]; then
        echo "kitchen-watchdog: DIRTY ($reason) age=${age_h}h remaining=$remaining — state MOVED since the last check, ladder reset, staying quiet"
    else
        echo "kitchen-watchdog: DIRTY ($reason) age=${age_h}h remaining=$remaining — unchanged, already escalated at rung ${prev_rung}m (idle ${idle_min}m), staying quiet"
    fi
    exit 1
fi

msg="**Kitchen is DIRTY and you own it.** hapi-kitchen-status exits ${rc} (${reason}). Hold age **${age_h}h**, **no progress for ${idle_min}m**, unresolved conflicts **${remaining}**.

\`\`\`
${status_line}
\`\`\`

This is an automated poll, not a human asking. The seat's definition of done is
\`hapi-kitchen-status --quiet\` returning 0 (75 = busy is fine). Until it does,
there is work owed — either finish it, or hand the hold to someone who will and
say so explicitly.

If the hold is stale (the owning session is gone or the work was abandoned),
clear it rather than leaving the fleet blocked:
\`hapi-remat-hold status\` then clear as owner."

if [[ -z "$owner" ]]; then
    echo "kitchen-watchdog: DIRTY ($reason) but no owner resolved — needs a human" >&2
    echo "$status_line" >&2
    exit 2
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "kitchen-watchdog: DIRTY ($reason)"
    echo "  would ping: $owner  [$owner_src]"
    echo "  verdict:    $status_line"
    exit 1
fi

# A ping IS the wake: hapi-ping-peer resumes an inactive session via the runner
# (POST /sessions/:id/resume), polls until active, then POSTs the message — so
# delivery is what turns a dirty kitchen into an agent actually working it.
# That makes a silent send failure the worst bug this script can have.
#
# It had one. The first form passed `--delivery-mode auto`, which the BASH
# WRAPPER does not accept (`hapi-ping-peer: unexpected arg: auto`, exit 2) — the
# flag belongs to MCP ping_peer / `hapi ping-peer`, not to this wrapper. With
# `>/dev/null 2>&1` on both forms, that failure was invisible: every fire looked
# successful, and the only thing still reaching the owner was the positional
# fallback. Verified 2026-12-21: form 1 exit 2 every time, form 2 exit 0
# "OK - delivered".
#
# So: use the form the wrapper actually supports, and let a failure be LOUD.
# A watchdog whose notification silently no-ops is worse than no watchdog,
# because the quiet is read as "nothing to report".
send_ping() {
    local target="$1" body="$2" err=""
    if err="$(printf '%s' "$body" | hapi-ping-peer "$target" --message-file - 2>&1)"; then
        return 0
    fi
    echo "kitchen-watchdog: FAILED to ping $target — kitchen is dirty and nobody was told." >&2
    printf '%s\n' "$err" | tail -3 | sed 's/^/kitchen-watchdog:   /' >&2
    return 1
}

if command -v hapi-ping-peer >/dev/null 2>&1; then
    send_ping "$owner" "$msg" \
        || { echo "kitchen-watchdog: ping to $owner FAILED" >&2; exit 2; }
    echo "kitchen-watchdog: DIRTY ($reason) age=${age_h}h remaining=$remaining rung=${rung}m idle=${idle_min}m — pinged $owner [$owner_src]"

    # Owner-only forever is how 41 hours passes without a human smelling it.
    # At the 24h rung, escalate to the seat that reports to the operator.
    if [[ "$notify_operator" -eq 1 ]]; then
        escalate="$(python3 -c "
import re
text=open('$MANIFEST').read()
m=re.search(r'^  pr_watcher:\s*$', text, re.M)
block=text[m.end():] if m else ''
n=re.search(r'^  \w+:\s*$', block, re.M)
block=block[:n.start()] if n else block
k=re.search(r'^\s*id:\s*([0-9a-fA-F-]{8,})', block, re.M)
print(k.group(1) if k else '')
" 2>/dev/null)"
        if [[ -n "$escalate" && "$escalate" != "$owner" ]]; then
            send_ping "$escalate" "**Escalation: remat hold has been open ${age_h}h.** Owner \`${owner}\` has been pinged at every rung and the kitchen is still dirty (${reason}), ${remaining} conflicts unresolved.

\`\`\`
${status_line}
\`\`\`

Raising it with you because owner-only pings are how a 41-hour hold passed unnoticed once already. Not asking you to take the absorb — just that a second seat (and the operator) can see the age." \
                && echo "kitchen-watchdog: escalated to $escalate at ${age_h}h"
        fi
    fi
    exit 1
fi

echo "kitchen-watchdog: DIRTY ($reason) but hapi-ping-peer is not on PATH" >&2
exit 2
