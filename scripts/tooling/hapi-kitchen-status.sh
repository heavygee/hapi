#!/usr/bin/env bash
# hapi-kitchen-status — one-line kitchen / soup hygiene snapshot (fork tooling).
#
# Aggregates driver coordination, remat hold/lease, mirror porcelain, and fork
# sync so agents (especially tooling meta-bot) can answer "how clean is the
# kitchen?" without shelling five commands.
#
# Usage:
#   hapi-kitchen-status              # human one-liner + detail block
#   hapi-kitchen-status --quiet      # one line only (for session titles / pings)
#   hapi-kitchen-status --json       # machine-readable object
#
# Exit codes (kitchen health, not driver busy):
#   0   green (idle, no hold, primary on main, mirror clean enough for sync/rebuild)
#   1   mirror unclean: tracked porcelain and/or primary not on main
#   76  remat-hold active
#   75  driver rebuild/switch busy (informational — not a hygiene fail)

set -euo pipefail

SCRIPT_DIR="$(dirname "$(readlink -f "$0")")"
PRIMARY="${HAPI_PRIMARY:-$HOME/coding/hapi}"
DRIVER="${HAPI_DRIVER:-$HOME/coding/hapi/driver}"
MODE=human

while [[ $# -gt 0 ]]; do
    case "$1" in
    --json) MODE=json; shift ;;
    --quiet|-q) MODE=quiet; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "Unknown flag: $1" >&2; exit 2 ;;
    esac
done

command -v jq >/dev/null 2>&1 || { echo "jq required" >&2; exit 1; }

# PATH install copies this script to ~/.local/bin without siblings — fall back
# to the primary mirror's tooling dir for driver-status / remat-hold.
TOOLING="$SCRIPT_DIR"
if [[ ! -f "$TOOLING/hapi-remat-hold.sh" ]]; then
    TOOLING="$PRIMARY/scripts/tooling"
fi

driver_q=0
driver_busy=0
if ! bash "$TOOLING/hapi-driver-status.sh" --quiet 2>/dev/null; then
    driver_q=$?
    driver_busy=1
fi

hold_active=0
hold_reason=""
if bash "$TOOLING/hapi-remat-hold.sh" check 2>/dev/null; then
    :
else
    hold_active=1
    # Only surface reason when the hold file says active (stale reasons linger after clear).
    hold_reason="$(jq -r 'if .active == true then (.reason // "?") else empty end' "$HOME/.hapi/remat-hold.json" 2>/dev/null || echo "?")"
    [[ -z "$hold_reason" ]] && hold_reason="?"
fi

driver_head="?"
driver_layers="?"
if git -C "$DRIVER" rev-parse --short HEAD >/dev/null 2>&1; then
    driver_head="$(git -C "$DRIVER" rev-parse --short HEAD)"
fi
if [[ -f "$PRIMARY/config/driver-manifest.yaml" ]]; then
    driver_layers="$(grep -c '^  - branch:' "$PRIMARY/config/driver-manifest.yaml" 2>/dev/null || echo "?")"
fi

mirror_dirty=0
mirror_wrong_branch=0
mirror_branch="?"
mirror_note="clean"
if [[ -d "$PRIMARY/.git" ]] || git -C "$PRIMARY" rev-parse --git-dir >/dev/null 2>&1; then
    mirror_branch="$(git -C "$PRIMARY" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "?")"
    if [[ "$mirror_branch" != "main" ]]; then
        mirror_wrong_branch=1
        mirror_note="branch=${mirror_branch} (want main)"
    fi
    porcelain="$(git -C "$PRIMARY" status --porcelain --untracked-files=no 2>/dev/null || true)"
    if [[ -n "$porcelain" ]]; then
        mirror_dirty=1
        dirt_n="$(printf '%s\n' "$porcelain" | wc -l | tr -d ' ')"
        if [[ "$mirror_wrong_branch" -eq 1 ]]; then
            mirror_note="branch=${mirror_branch} + dirty (${dirt_n} tracked)"
        else
            mirror_note="dirty (${dirt_n} tracked)"
        fi
    fi
    # grep exits 1 when no matches — must not trip set -o pipefail
    untracked="$(git -C "$PRIMARY" status --porcelain --untracked-files=all 2>/dev/null | grep '^??' | wc -l | tr -d ' ' || true)"
    [[ -z "$untracked" ]] && untracked=0
    if [[ "$untracked" -gt 0 && "$mirror_dirty" -eq 0 && "$mirror_wrong_branch" -eq 0 ]]; then
        mirror_note="clean (+${untracked} untracked)"
    fi
fi

fork_behind=0 fork_ahead=0
# refs/remotes/ is load-bearing — a local branch named `upstream/main` shadows
# the remote-tracking ref (git prefers refs/heads) and one sat two commits stale
# in the shared repo on 2026-11-23. This endpoint is polled for the kitchen
# chip, so a stale base reports fork sync debt that is quietly too small: the
# honest-reporting intent of the comment below was being defeated by the ref.
if git -C "$PRIMARY" rev-parse refs/remotes/upstream/main >/dev/null 2>&1; then
    # Count against the main ref (not HEAD) so a wrong-branch primary still
    # reports fork sync debt honestly.
    read -r fork_behind fork_ahead < <(git -C "$PRIMARY" rev-list --left-right --count refs/remotes/upstream/main...main 2>/dev/null || echo "0 0")
    : "${fork_behind:=0}" "${fork_ahead:=0}"
fi

# WORKING count: optional. Default off — GET /api/kitchen-status polls this often,
# and sessions-health is multi-second; nesting it here stacked load on oos-linux
# (2026-09-14). Set HAPI_KITCHEN_WORKING=1 to enable a timed probe.
working="?"
if [[ "${HAPI_KITCHEN_WORKING:-0}" == "1" ]]; then
    health="${HAPI_SESSIONS_HEALTH:-$PRIMARY/scripts/hapi-sessions-health.sh}"
    if [[ -x "$health" ]]; then
        ws="$(timeout 20 "$health" --json 2>/dev/null \
            | jq -r '[.sessions[]? | select(.status == "WORKING")] | length' 2>/dev/null || true)"
        [[ -n "$ws" && "$ws" != "null" ]] && working="$ws"
    fi
fi

# The lease lives in remat-owner.lease (HAPI_REMAT_LEASE_FILE in
# lib/driver-remat-hold.sh). This read used to hardcode a second path,
# ~/.hapi/remat-lease.json, which has never existed — so `jq .session` always
# came back empty and this field reported "unheld" unconditionally, including
# while THIS script's own caller held the lease mid-rebuild. Measured
# 2026-12-07: `hapi-remat-hold status` said HELD by cbd1073e with a fresh
# heartbeat while the kitchen one-liner said "lease unheld".
#
# That is the dangerous direction. Agents are told to run hapi-kitchen-status
# first every turn and trust it, so a false "unheld" invites a second concurrent
# remat onto the stack — the exact collision the lease exists to prevent. Honour
# the env override so a test fixture can point both readers at one file.
lease_file="${HAPI_REMAT_LEASE_FILE:-$HOME/.hapi/remat-owner.lease}"
lease_holder=""
lease_hb=""
if [[ -f "$lease_file" ]]; then
    lease_holder="$(jq -r '.session // empty' "$lease_file" 2>/dev/null | cut -c1-8)"
    lease_hb="$(jq -r '.heartbeat_at // empty' "$lease_file" 2>/dev/null)"
fi
lease_note="unheld"
if [[ -n "$lease_holder" ]]; then
    # A holder that stopped heartbeating is stale-stealable, not a live owner;
    # saying plain "held" for an abandoned lease blocks the next agent for
    # nothing. Same threshold as the lib's stale-steal rule.
    lease_stale_sec="${HAPI_REMAT_LEASE_STALE_SEC:-1800}"
    lease_note="held ${lease_holder}"
    if [[ -n "$lease_hb" ]]; then
        hb_epoch="$(date -d "$lease_hb" +%s 2>/dev/null || echo 0)"
        now_epoch="$(date +%s)"
        if [[ "$hb_epoch" -gt 0 ]] && (( now_epoch - hb_epoch > lease_stale_sec )); then
            lease_note="held ${lease_holder} (STALE $(( (now_epoch - hb_epoch) / 60 ))m — stealable)"
        fi
    fi
fi

rule_chopped=0
rule_path="$PRIMARY/.cursor/rules/hapi-session.mdc"
if [[ -f "$rule_path" ]] && ! grep -q 'Operator-facing session identity' "$rule_path" 2>/dev/null; then
    rule_chopped=1
fi

exit_code=0
if [[ "$hold_active" -eq 1 ]]; then
    exit_code=76
elif [[ "$mirror_dirty" -eq 1 || "$mirror_wrong_branch" -eq 1 ]]; then
    exit_code=1
fi

status_word=green
[[ "$hold_active" -eq 1 ]] && status_word=hold
[[ "$mirror_dirty" -eq 1 ]] && status_word=dirty
[[ "$mirror_wrong_branch" -eq 1 && "$status_word" == green ]] && status_word=wrong-branch
[[ "$mirror_wrong_branch" -eq 1 && "$status_word" == dirty ]] && status_word=dirty+wrong-branch
[[ "$driver_busy" -eq 1 && "$status_word" == green ]] && status_word=busy
[[ "$rule_chopped" -eq 1 ]] && status_word="${status_word}+rule-chop"

oneliner="kitchen: ${status_word} | driver ${driver_head} (${driver_layers} layers) | mirror ${mirror_note} | branch ${mirror_branch} | fork +${fork_ahead}/-${fork_behind} | WORKING=${working} | remat-hold=$([[ $hold_active -eq 0 ]] && echo off || echo "$hold_reason") | lease ${lease_note}"

case "$MODE" in
json)
    # driverLayers must stay valid JSON for --argjson even when the manifest
    # is missing or grep found nothing countable (driver_layers="?" then).
    driver_layers_json="$driver_layers"
    [[ "$driver_layers_json" =~ ^[0-9]+$ ]] || driver_layers_json=0
    jq -n \
        --arg status "$status_word" \
        --arg driverHead "$driver_head" \
        --argjson driverLayers "$driver_layers_json" \
        --arg mirror "$mirror_note" \
        --arg mirrorBranch "$mirror_branch" \
        --argjson mirrorDirty "$mirror_dirty" \
        --argjson mirrorWrongBranch "$mirror_wrong_branch" \
        --argjson forkAhead "$fork_ahead" \
        --argjson forkBehind "$fork_behind" \
        --arg working "$working" \
        --argjson holdActive "$hold_active" \
        --arg holdReason "$hold_reason" \
        --arg lease "$lease_note" \
        --argjson driverBusy "$driver_busy" \
        --argjson ruleChopped "$rule_chopped" \
        --arg oneliner "$oneliner" \
        '{status: $status, driverHead: $driverHead, driverLayers: $driverLayers, mirror: $mirror, mirrorBranch: $mirrorBranch, mirrorDirty: ($mirrorDirty == 1), mirrorWrongBranch: ($mirrorWrongBranch == 1), forkAhead: $forkAhead, forkBehind: $forkBehind, working: $working, holdActive: ($holdActive == 1), holdReason: $holdReason, lease: $lease, driverBusy: ($driverBusy == 1), ruleChopped: ($ruleChopped == 1), oneliner: $oneliner}'
    ;;
quiet)
    echo "$oneliner"
    ;;
human)
    echo "$oneliner"
    echo ""
    echo "Detail: hapi-driver-status | hapi-remat-hold status | git -C $PRIMARY status -sb"
    [[ "$mirror_wrong_branch" -eq 1 ]] && echo "WARN: primary not on main (branch=${mirror_branch}) — park feature work in a worktree, checkout main on ~/coding/hapi"
    [[ "$rule_chopped" -eq 1 ]] && echo "WARN: hapi-session.mdc missing identity section (overlay chop?) — git checkout -- .cursor/rules/hapi-session.mdc"
    ;;
esac

exit "$exit_code"
