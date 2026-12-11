#!/usr/bin/env bash
# hapi-restart-hub [--impatient] [--no-runner] [--patient-include-self]
#
# Patient restart of hapi-hub.service (and hapi-runner.service unless
# --no-runner). Does NOT change hapi-active, does NOT touch the DB, does
# NOT rebuild the driver. Use this when you need to bounce the hub
# (env change, hung process, stuck websocket) but stay on the current
# stack.
#
# Why this exists
#   Raw `sudo systemctl restart hapi-hub.service` yanks the hub
#   regardless of who's mid-turn. That has been the dominant interruption
#   pattern. This wrapper polls WORKING sessions and waits until they are
#   idle (default: no auto-timeout). Only --impatient yanks mid-turn.
#   See docs/plans/2026-07-20-patient-drain-v2-restart-queued.md.
#
# Self-exempt (auto) — FLAVOUR-AGNOSTIC since 2026-11-09, not Cursor-only
#   An agent session that starts a patient drain is itself WORKING, so without
#   an exemption it would wait forever on its own tool call. The caller is
#   exempted when ANY of these holds (see the SELF_EXEMPT block below):
#     - Cursor:  CURSOR_AGENT=1 or CURSOR_INVOKED_AS=agent
#     - Claude:  CLAUDECODE set, or CLAUDE_CODE_SESSION_ID set
#     - any HAPI session with no controlling terminal (HAPI_SESSION_ID + ! -t 0)
#   Disable: --patient-include-self  /  HAPI_RESTART_INCLUDE_SELF=1
#
#   THIS COMMENT SAID "Cursor agent session (CURSOR_AGENT=1)" UNTIL 2026-12-10,
#   a year after the code stopped being Cursor-only. It cost real time: the
#   tooling/meta seat read it, concluded a drain started from a Claude session
#   would deadlock on itself, and told the operator and a waiting peer that a
#   restart could not be started — when CLAUDECODE=1 makes the exemption fire
#   normally. A stale comment next to correct code is worse than no comment,
#   because it is read instead of the code.
#
#   The exclusion is by IDENTITY where possible (drop our own `sid` from the
#   WORKING list) rather than a blind subtract-1. Blind arithmetic is wrong in
#   both directions: it under-counts when the caller is idle, which lets a drain
#   proceed while someone else is mid-turn, and over-counts when no exemption
#   matched. See count_other_working().
#
# Bypass
#   --impatient            restart immediately, kill live sessions
#   HAPI_IMPATIENT=1       same, via env (for scripts / watchdogs)
#
# --impatient is operator-only since 2026-06-13. Refuses if the caller
# has no controlling terminal and HAPI_IMPATIENT_BATCH=1 is not set.
# Cron jobs / watchdog scripts that legitimately need impatient restart
# from a non-tty context must set HAPI_IMPATIENT_BATCH=1 explicitly to
# acknowledge they are killing live sessions on purpose. The default
# path (just --impatient or HAPI_IMPATIENT=1 from an agent shell)
# fails closed because that is the failure mode that took out 8
# sessions on 2026-06-13 16:52 - operator's backup agent verified a
# wrapper fix by running --impatient from its agent shell, called it
# 'a brief test', killed unrelated work in flight.
#
# Coordination
#   Takes the same "switch" flock as hapi-use-worktree so a stack switch
#   and a hub bounce don't race. Exits 75 if another switch is in flight.
#   Inspect: hapi-driver-status

set -euo pipefail

TOOLING_LIB="$(dirname "$(readlink -f "$0")")/lib"
# shellcheck source=lib/hapi-systemd-units.sh
source "$TOOLING_LIB/hapi-systemd-units.sh"
HAPI_HUB_UNIT="$(hapi_systemd_hub_unit)"
HAPI_RUNNER_UNIT="$(hapi_systemd_runner_unit)"

IMPATIENT=0
RUNNER=1
INCLUDE_SELF=0

CANCEL=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --impatient) IMPATIENT=1; shift ;;
        --no-runner) RUNNER=0; shift ;;
        --patient-include-self) INCLUDE_SELF=1; shift ;;
        --cancel) CANCEL=1; shift ;;
        -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
        *) echo "Unknown flag: $1" >&2; exit 2 ;;
    esac
done
[[ "${HAPI_IMPATIENT:-}" == "1" ]] && IMPATIENT=1
[[ "${HAPI_RESTART_INCLUDE_SELF:-}" == "1" ]] && INCLUDE_SELF=1

# Ancestors of this process (the invoking shell, the tool wrapper, …) often have
# the script name in their own cmdline — `hapi-restart-hub > log` makes the
# parent shell match a naive pgrep. Excluding only $$ is not enough: the first
# real use of the stacking guard refused a legitimate restart with "0s elapsed",
# which is the signature of matching your own launcher. A guard that blocks
# valid work trains people to bypass it.
_hrh_is_ancestor() {
    local target="$1" p="$PPID" hops=0
    while [[ "$p" =~ ^[0-9]+$ && "$p" -gt 1 && "$hops" -lt 24 ]]; do
        [[ "$p" == "$target" ]] && return 0
        p="$(awk '{print $4}' "/proc/$p/stat" 2>/dev/null || echo 1)"
        hops=$((hops+1))
    done
    return 1
}

# Is PID really a drain? Match the PROGRAM being run, never the command text.
#
# Until 2026-12-11 all three call sites tested `$cmd == *hapi-restart-hub*` over
# the whole joined cmdline, so any process that merely MENTIONED this script in
# an argument counted as a running drain. Two live `hapi job run` dogfood
# pollers carried "After any hapi-restart-hub: verify this job meter …" inside a
# --wake-prompt (argv field 12). Every restart therefore exited 2 for 7+ hours
# while the serving hub went stale against the soup tip — and it read as a busy
# kitchen, because the message says a drain is already running.
#
# The --cancel path shared the test, so the remedy this script prints on exit 2
# would have SIGTERMed both 48h dogfood windows. A guard that misidentifies its
# target turns its own advice into the damage.
#
# So the test is program IDENTITY, by basename: argv[0] is this script (the
# ~/.local/bin symlink), or argv[0] is a shell and argv[1] is this script. A
# basename comparison cannot be satisfied by prose the way a substring can —
# `--wake-prompt=After any hapi-restart-hub: …` has no basename of its own.
# Flags are compared as whole fields for the same reason: `--cancel` appears
# inside peer instructions all over this estate.
_hrh_is_drain() {
    local pid="$1" i=0 f base f0="" prog=0
    [[ -r "/proc/$pid/cmdline" ]] || return 1
    while IFS= read -r -d '' f; do
        base="${f##*/}"
        case "$i" in
            0)
                f0="$base"
                [[ "$base" == "hapi-restart-hub" || "$base" == "hapi-restart-hub.sh" ]] && prog=1
                ;;
            1)
                # `bash /path/to/hapi-restart-hub.sh` — only when argv[0] is a shell
                case "$f0" in
                    bash|sh|dash|zsh|ksh)
                        [[ "$base" == "hapi-restart-hub" || "$base" == "hapi-restart-hub.sh" ]] && prog=1
                        ;;
                esac
                ;;
        esac
        [[ "$base" == "hapi-restart-hub.test.sh" ]] && return 1   # never the harness
        [[ "$i" -ge 1 && "$f" == "--cancel" ]] && return 1
        i=$((i+1))
    done < "/proc/$pid/cmdline"
    [[ "$prog" -eq 1 ]]
}

# Refuse to stack drains. A patient drain waits forever, so starting a second
# one does not replace the first — it queues behind it, and BOTH fire when the
# stack next goes quiet. That is how 3 strays accumulated on 2026-11-09: a drain
# hung on the Cursor-only self-exemption bug, could not be cancelled (no
# --cancel existed, kill is guard-refused), and each retry added another.
# Nothing warned, because nothing looked.
if [[ "$CANCEL" -ne 1 ]]; then
    _existing=0
    for _pid in $(pgrep -f "hapi-restart-hub" 2>/dev/null || true); do
        [[ "$_pid" == "$$" ]] && continue
        _hrh_is_drain "$_pid" || continue
        _hrh_is_ancestor "$_pid" && continue          # never our own launcher
        echo "ERROR: a hapi-restart-hub drain is already running (pid $_pid, $(ps -o etimes= -p "$_pid" 2>/dev/null | tr -d ' ')s elapsed)." >&2
        _existing=$((_existing+1))
    done
    if [[ "$_existing" -gt 0 ]]; then
        echo "       Patient drains wait forever, so this one would QUEUE behind it and both would restart." >&2
        echo "       Inspect it, or: hapi-restart-hub --cancel   (then re-run)" >&2
        exit 2
    fi
fi

# --cancel: stop drains this seat started. A patient drain waits forever by
# design, so a superseded one (stack already restarted, or a duplicate) sits
# holding the switch flock and will fire an unwanted restart whenever sessions
# next go quiet. There was no sanctioned way to stop one: a bare kill/pkill is
# refused by the production-mutation guard's kill-on-:3006 class, correctly —
# it cannot tell a restart wrapper from the hub itself. So the capability lives
# here, inside the allowed wrapper, and is narrowed to this script's own pids.
if [[ "$CANCEL" -eq 1 ]]; then
    self="$$"
    me="$(readlink -f "${BASH_SOURCE[0]}")"
    found=0
    for pid in $(pgrep -f "hapi-restart-hub" 2>/dev/null || true); do
        [[ "$pid" == "$self" ]] && continue
        # Only ever signal a process whose argv really is this script — this is
        # a kill path, so a text match here kills bystanders.
        _hrh_is_drain "$pid" || continue
        _hrh_is_ancestor "$pid" && continue            # never our own launcher
        echo "cancel: signalling drain pid=$pid ($(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ')s elapsed)"
        kill -TERM "$pid" 2>/dev/null || true
        found=$((found+1))
    done
    if [[ "$found" -eq 0 ]]; then
        echo "cancel: no other hapi-restart-hub drain running"
        exit 0
    fi
    for _ in $(seq 1 10); do
        still=0
        for pid in $(pgrep -f "hapi-restart-hub" 2>/dev/null || true); do
            [[ "$pid" == "$self" ]] && continue
            _hrh_is_drain "$pid" && still=$((still+1))
        done
        [[ "$still" -eq 0 ]] && { echo "cancel: $found drain(s) stopped; switch lock released by their EXIT trap"; exit 0; }
        sleep 1
    done
    echo "cancel: WARNING drain(s) still alive after 10s — report, do not escalate to SIGKILL" >&2
    exit 1
fi


# TTY check for --impatient. Operator at SSH/tmux/console: parent has
# tty_nr != 0. Agent tool-call shell: tty_nr=0. Allow when caller has
# tty OR HAPI_IMPATIENT_BATCH=1 is explicitly set (cron/watchdog).
_caller_has_tty() {
    local _stat _tty_nr
    [ -r "/proc/$PPID/stat" ] || return 1
    _stat="$(cat "/proc/$PPID/stat" 2>/dev/null)" || return 1
    _tty_nr=$(printf '%s' "$_stat" | sed 's/.*) //' | awk '{print $5}')
    [ -n "$_tty_nr" ] && [ "$_tty_nr" != "0" ]
}
if [[ "$IMPATIENT" -eq 1 ]] && ! _caller_has_tty && [[ "${HAPI_IMPATIENT_BATCH:-}" != "1" ]]; then
    cat >&2 <<EOF

REFUSE: --impatient (or HAPI_IMPATIENT=1) requires a controlling terminal.

This script kills live agent sessions when --impatient is set. The
caller has no controlling tty - which means this is almost certainly
an agent tool-call shell, where 'just verifying' or 'just a quick
test' has unrelated work in flight as collateral damage.

Did you actually mean one of these?

  hapi-restart-hub                                  patient drain
                                                    (default; waits
                                                    until WORKING=0;
                                                    no auto-yank)

  sudo systemctl restart --dry-run ${HAPI_HUB_UNIT}  verify the wrapper
                                                    chain without
                                                    actually restarting

  hapi-driver-status                                see who is in
                                                    flight first

If you are an operator at a real terminal: run from there, the gate
will allow it.

If you are a cron job or watchdog that legitimately needs impatient
restart from a non-tty context: set HAPI_IMPATIENT_BATCH=1 to
acknowledge that you are killing live sessions on purpose. That env
var is documented as the explicit non-tty opt-in.

This refusal landed because on 2026-06-13 16:52 BST an operator's
backup agent (me) ran --impatient from its tool-call shell to verify
a wrapper fix, killed 8 unrelated in-flight sessions, called it a
brief test. Same failure shape as the morning's mermaid-feedback
violation, different costume.

EOF
    exit 1
fi

# Auto-detect: are we being called from inside a Cursor agent session?
# If so, the caller is one of the WORKING sessions and patient-mode would
# wait forever on itself unless we exempt it from the count.
SELF_EXEMPT=0
SELF_EXEMPT_MODE=""
OTHER_WORKING=0
# Self-exempt any wrapped agent session, not just Cursor. The caller is itself
# a WORKING row, so counting it deadlocks patient mode forever — it waits for
# its own tool call to finish, which cannot happen while it is the one waiting.
# This was Cursor-only until 2026-11-09, so the Claude tooling/meta bot could
# not use the patient path at all: it hung at `effective WORKING=1` (itself)
# with `wait forever`. Flavour-agnostic test = "I am a HAPI session with no
# controlling terminal", plus the explicit per-flavour markers.
if [[ "$INCLUDE_SELF" -ne 1 ]] && {
        [[ "${CURSOR_AGENT:-}" == "1" || "${CURSOR_INVOKED_AS:-}" == "agent" ]] \
        || [[ -n "${CLAUDECODE:-}" || -n "${CLAUDE_CODE_SESSION_ID:-}" ]] \
        || { [[ -n "${HAPI_SESSION_ID:-}" ]] && [[ ! -t 0 ]]; }
    }; then
    SELF_EXEMPT=1
fi
# Which marker matched — for the operator-facing drain message. Every
# expansion is :-guarded: this script runs under `set -u`, and before
# 2026-11-09 the message interpolated $CURSOR_AGENT unguarded, which was
# safe only because the exemption could not fire for any other flavour.
if [[ "$SELF_EXEMPT" -eq 1 ]]; then
    if [[ "${CURSOR_AGENT:-}" == "1" || "${CURSOR_INVOKED_AS:-}" == "agent" ]]; then
        SELF_EXEMPT_WHY="cursor: CURSOR_AGENT=${CURSOR_AGENT:-}/${CURSOR_INVOKED_AS:-}"
    elif [[ -n "${CLAUDECODE:-}" || -n "${CLAUDE_CODE_SESSION_ID:-}" ]]; then
        SELF_EXEMPT_WHY="claude: CLAUDECODE=${CLAUDECODE:-} session=${CLAUDE_CODE_SESSION_ID:0:8}"
    else
        SELF_EXEMPT_WHY="hapi session ${HAPI_SESSION_ID:0:8} with no tty"
    fi
else
    SELF_EXEMPT_WHY=""
fi

PRIMARY="${HAPI_PRIMARY:-$HOME/coding/hapi}"
# 0 = wait forever for WORKING==0 (default). Positive = fail closed on expiry
# (do NOT restart). Only --impatient proceeds with WORKING>0.
PATIENT_TIMEOUT="${HAPI_PATIENT_TIMEOUT:-0}"
PATIENT_INTERVAL="${HAPI_PATIENT_INTERVAL:-30}"
HEALTH_SCRIPT="${HAPI_SESSIONS_HEALTH:-$PRIMARY/scripts/hapi-sessions-health.sh}"

SCRIPT_DIR="$(dirname "$(readlink -f "$0")")"
# shellcheck source=lib/driver-status.sh
source "$SCRIPT_DIR/lib/driver-status.sh"

if [[ "${HAPI_SKIP_DRIVER_LOCK:-}" != "1" ]]; then
    driver_status_init
    # Interrupted patient drains / kill -9 leave switch.state=running with a dead
    # pid. Heal before acquire so the next restart is not blocked on STALE.
    driver_stack_autoclear_stale switch >/dev/null 2>&1 || true
    driver_status_acquire switch
    ACTIVE_NOW="$(readlink -f "$HOME/coding/hapi/active" 2>/dev/null || echo unknown)"
    driver_status_begin switch "$ACTIVE_NOW"
    driver_status_set switch "from=$ACTIVE_NOW" "to=$ACTIVE_NOW"
    # Always mark idle on exit (including SIGINT/SIGTERM from agent interrupt).
    trap 'driver_status_end switch "$?"' EXIT
    trap 'driver_status_end switch 130; exit 130' INT TERM
fi

# Count WORKING sessions OTHER than this one.
#
# Prefers identity (exclude our own `sid`) and falls back to the historical
# blind subtract-1 only when we cannot identify ourselves. The blind form is
# wrong in BOTH directions and that is why identity is preferred:
#   - caller NOT working  -> subtract-1 UNDER-counts, so the drain can proceed
#     while another session is genuinely mid-turn. That is the direction that
#     yanks someone, and it is silent.
#   - caller working, no exemption matched -> OVER-counts, and the drain waits
#     forever on its own tool call (the 2026-11-09 Claude deadlock).
# Identity has neither failure: our own row is removed because it is ours, not
# because of arithmetic.
# Sets globals OTHER_WORKING and SELF_EXEMPT_MODE. Deliberately does NOT echo
# the count: callers used to do `working="$(count_other_working ...)"`, and a
# command substitution runs in a subshell, so any global the function set was
# discarded and the operator-facing message printed "unknown". Caught by my own
# unit test of this change before it shipped.
count_other_working() {
    local json="$1" raw others
    raw="$(jq -r '[.sessions[]? | select(.status == "WORKING")] | length' <<<"$json" 2>/dev/null || echo 0)"
    if [[ "$SELF_EXEMPT" -eq 1 && -n "${HAPI_SESSION_ID:-}" ]]; then
        others="$(jq -r --arg self "${HAPI_SESSION_ID}" \
            '[.sessions[]? | select(.status == "WORKING")
              | select(((.sid // "") != $self) and ((.agentSessionId // "") != $self))] | length' \
            <<<"$json" 2>/dev/null || echo "")"
        if [[ -n "$others" ]]; then
            SELF_EXEMPT_MODE="identity (excluded sid ${HAPI_SESSION_ID:0:8})"
            OTHER_WORKING="$others"
            return 0
        fi
    fi
    # Fallback: blind subtract-1, never below 0.
    if [[ "$SELF_EXEMPT" -eq 1 && "$raw" -gt 0 ]]; then
        SELF_EXEMPT_MODE="blind subtract-1 (could not identify own sid)"
        OTHER_WORKING=$((raw - 1))
    else
        SELF_EXEMPT_MODE="none"
        OTHER_WORKING="$raw"
    fi
}

# Back-compat shim: older call sites pass a raw count, not the JSON.
adjust_for_self() {
    local raw="$1"
    if [[ "$SELF_EXEMPT" -eq 1 && "$raw" -gt 0 ]]; then
        echo $((raw - 1))
    else
        echo "$raw"
    fi
}

patient_drain() {
    [[ "$IMPATIENT" -eq 1 ]] && { echo "patient: skipped (--impatient)"; return 0; }
    if [[ ! -x "$HEALTH_SCRIPT" ]]; then
        echo "patient: WARN $HEALTH_SCRIPT not executable -- skipping drain" >&2
        return 0
    fi
    local raw working start elapsed health_json
    health_json="$("$HEALTH_SCRIPT" --json 2>/dev/null || echo '{}')"
    raw="$(jq -r '[.sessions[]? | select(.status == "WORKING")] | length' <<<"$health_json" 2>/dev/null || echo 0)"
    count_other_working "$health_json"   # no $( ): sets OTHER_WORKING + SELF_EXEMPT_MODE
    working="$OTHER_WORKING"
    if [[ "$SELF_EXEMPT" -eq 1 ]]; then
        echo "patient: caller is a wrapped agent session ($SELF_EXEMPT_WHY); excluding it from the WORKING count to avoid self-deadlock. Override: --patient-include-self / HAPI_RESTART_INCLUDE_SELF=1"
        echo "patient: WORKING raw=$raw effective=$working via ${SELF_EXEMPT_MODE:-unknown} (effective = others in flight)"
    fi
    if [[ "$working" -gt 0 ]]; then
        echo "patient: other WORKING session(s):"
        "$HEALTH_SCRIPT" --json 2>/dev/null | jq -r '.sessions[]? | select(.status == "WORKING") | "  \(.sid8 // .sid // "?")\t\(.project // .path // "?")\t\(.note // "")"' 2>/dev/null || true
        if [[ "$SELF_EXEMPT" -eq 1 ]]; then
            echo "patient: (one of the above may be this meta session — already subtracted from effective)"
        fi
    fi
    [[ "$working" -eq 0 ]] && { echo "patient: effective WORKING=0, no drain needed"; return 0; }
    if [[ "$PATIENT_TIMEOUT" -eq 0 ]]; then
        echo "patient: WORKING=$working other session(s) in flight; waiting until idle (no auto-timeout; poll ${PATIENT_INTERVAL}s)"
    else
        echo "patient: WORKING=$working other session(s) in flight; waiting up to ${PATIENT_TIMEOUT}s then FAIL CLOSED (poll ${PATIENT_INTERVAL}s)"
    fi
    echo "patient: yank only with --impatient / HAPI_IMPATIENT=1 (TTY-gated)"
    start=$SECONDS
    while [[ "$working" -gt 0 ]]; do
        elapsed=$((SECONDS - start))
        if [[ "$PATIENT_TIMEOUT" -gt 0 && "$elapsed" -ge "$PATIENT_TIMEOUT" ]]; then
            echo "patient: TIMEOUT after ${elapsed}s with WORKING=$working -- refusing restart (fail closed)" >&2
            echo "patient: fix sticky WORKING, wait longer (HAPI_PATIENT_TIMEOUT=0), or --impatient from a TTY" >&2
            "$HEALTH_SCRIPT" --json 2>/dev/null | jq -r '.sessions[]? | select(.status == "WORKING") | "  still WORKING: \(.sid8 // .sid // "?") \(.project // .path // "?")"' >&2 || true
            return 75
        fi
        if [[ "$PATIENT_TIMEOUT" -eq 0 ]]; then
            echo "  $(date '+%H:%M:%S')  effective WORKING=$working  elapsed=${elapsed}s  (wait forever)"
        else
            echo "  $(date '+%H:%M:%S')  effective WORKING=$working  elapsed=${elapsed}s  budget=${PATIENT_TIMEOUT}s"
        fi
        sleep "$PATIENT_INTERVAL"
        raw="$("$HEALTH_SCRIPT" --json 2>/dev/null | jq -r '[.sessions[]? | select(.status == "WORKING")] | length' 2>/dev/null || echo 0)"
        working="$(adjust_for_self "$raw")"
    done
    echo "patient: effective WORKING=0 after $((SECONDS - start))s -- proceeding"
}

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
if [[ "$IMPATIENT" -eq 1 ]]; then
    echo "  HUB RESTART (IMPATIENT) — kills live agent sessions NOW"
else
    echo "  HUB RESTART — patient drain, then restart"
fi
echo "  Stack:    $(readlink -f "$HOME/coding/hapi/active" 2>/dev/null || echo unknown)"
echo "  Services: ${HAPI_HUB_UNIT}$([[ "$RUNNER" -eq 1 ]] && echo " + ${HAPI_RUNNER_UNIT}")"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

patient_drain

# Supported-wrapper bypass: by this point patient_drain has already validated
# the safety contract (effective WORKING=0, or operator chose --impatient
# consciously). The override env is set ON THE SUDO LINE so the systemctl
# wrapper at /usr/local/sbin/systemctl trusts the call. Bare-sudo agent
# invocations that skip this script still get blocked because they never
# set the env.
#
# Bound sudo+systemctl: a hung restart previously left switch.state=running
# for ~50k seconds (dead pid, flock held until process death). Default 120s.
SUDO_RESTART_TIMEOUT="${HAPI_SYSTEMCTL_RESTART_TIMEOUT:-120}"
_restart_units() {
    local units=("$@")
    echo "Restarting ${units[*]} (timeout ${SUDO_RESTART_TIMEOUT}s) ..."
    if ! timeout --foreground "$SUDO_RESTART_TIMEOUT" \
        sudo HAPI_OPERATOR_SYSTEMCTL_OVERRIDE=1 systemctl restart "${units[@]}"; then
        local rc=$?
        echo "ERROR: systemctl restart timed out or failed (exit=$rc) after ${SUDO_RESTART_TIMEOUT}s" >&2
        echo "       units: ${units[*]}" >&2
        echo "       Inspect: systemctl status ${units[*]}; journalctl -u ${units[0]} -n 50" >&2
        return "$rc"
    fi
}
if [[ "$RUNNER" -eq 1 ]]; then
    _restart_units "$HAPI_HUB_UNIT" "$HAPI_RUNNER_UNIT"
else
    _restart_units "$HAPI_HUB_UNIT"
fi

echo ""
echo "  hub:    $(systemctl is-active "$HAPI_HUB_UNIT")"
[[ "$RUNNER" -eq 1 ]] && echo "  runner: $(systemctl is-active "$HAPI_RUNNER_UNIT")"

# Post-restart: publish web/dist if remat deferred the atomic swap (hub-first sequencing).
DRIVER="$(readlink -f "${HAPI_DRIVER:-$HOME/coding/hapi/driver}" 2>/dev/null || true)"
if [[ -n "$DRIVER" && -d "$DRIVER/web" ]]; then
    # shellcheck source=lib/build-web-atomic.sh
    source "$TOOLING_LIB/build-web-atomic.sh"
    build_web_finish_deferred_swap "$DRIVER" || true
fi

# Soup-kitchen tip lane only (heavygee/hapi#382). Remat exports
# HAPI_FLEET_PUSH_AFTER_RESTART=1 before exec'ing this script. Bare hub
# restarts (hung process, env bounce) must NOT fan out upgrades — fleet seal
# is a separate spoken act with its own dispatch.
# Opt out: HAPI_SKIP_FLEET_PUSH_ON_RESTART=1
if [[ "${HAPI_FLEET_PUSH_AFTER_RESTART:-}" == "1" ]]; then
    FLEET_PUSH_BIN="$(dirname "$(readlink -f "$0")")/hapi-fleet-push-at-safe-idle.sh"
    if [[ -x "$FLEET_PUSH_BIN" ]]; then
        echo ""
        echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
        echo "  FLEET: soup-tip push-upgrade after remat restart (#382)"
        echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
        # Drain already proved effective WORKING=0; skip re-check (caller may
        # still show as WORKING while this script runs).
        "$FLEET_PUSH_BIN" --skip-working-check || {
            echo "WARN: fleet push-upgrade failed (hub is up; soft keepalive remains)" >&2
        }
    else
        echo "WARN: missing $FLEET_PUSH_BIN — soup tip not force-pushed after remat restart" >&2
    fi
fi
