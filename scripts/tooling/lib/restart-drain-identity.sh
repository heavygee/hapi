#!/usr/bin/env bash
# restart-drain-identity.sh — "is this pid a patient hub drain?", in one place.
#
# Sourced by hapi-restart-hub.sh (stacking guard + --cancel) and
# lib/driver-status.sh (stale-switch autoclear).
#
# THIS IS THE ONLY DEFINITION. Both consumers previously carried their own
# substring test over the whole joined /proc cmdline, so any process whose
# ARGUMENTS merely mentioned hapi-restart-hub counted as a live drain. Two
# `hapi job run` dogfood pollers carry
#
#     After any hapi-restart-hub: verify this job meter + poller survived …
#
# in a --wake-prompt (argv field 12), which produced two different failures from
# one bug: every patient restart exited 2 for 10+ hours while the serving hub
# went stale, and the stale-switch autoclear refused to heal, which can block
# remats indefinitely. The --cancel path shared the test too, so the remedy the
# refusal prints would have SIGTERMed both 48h dogfood windows.
#
# The test is program IDENTITY by basename: argv[0] is the script (the
# ~/.local/bin symlink), or argv[0] is a shell and argv[1] is the script. A
# basename cannot be satisfied by prose the way a substring can — a
# --wake-prompt has no basename of its own. Flags are compared as whole argv
# fields for the same reason: `--cancel` turns up inside peer instructions all
# over this estate.
#
# See hapi-restart-hub.test.sh for the cases, positive control first.

# hapi_is_restart_drain PID → 0 if pid is a live patient drain
hapi_is_restart_drain() {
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
