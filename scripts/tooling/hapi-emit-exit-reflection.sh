#!/usr/bin/env bash
# hapi-emit-exit-reflection — POST a first-class peer-exit-reflection channel SystemEvent
#
# Fork-local Overseer prep (soup): lives on :3006 via feat/contrib-state-channel-ingest.
# Not an upstream tiann/hapi surface. Canon:
#   docs/plans/2026-08-08-peer-exit-reflection-events.md
#   docs/tooling/feature-work-lifecycle.md § Exit reflection
#
# Usage:
#   hapi-emit-exit-reflection --session <id|prefix> --retro <path> \
#       [--pr <n>] [--repo owner/name] [--judgment applied|none|pending|skip] \
#       [--promote tooling-doc|high-signal|issue|none] [--commit <sha>] [--dry-run]
#   hapi-emit-exit-reflection --session <id> --skip '<reason>' [--judgment skip] ...
#
# Meta MUST call this (or equivalent POST) when closing Gate A' — markdown alone is
# not enough for the Overseer improve loop. Idempotent on session×PR×path/skip hash.
#
# Env: HAPI_HOST (default http://127.0.0.1:3006), HAPI_SETTINGS (~/.hapi/settings.json)
set -euo pipefail

HAPI_HOST="${HAPI_HOST:-http://127.0.0.1:3006}"
SETTINGS="${HAPI_SETTINGS:-$HOME/.hapi/settings.json}"
CURL_BIN="${CURL_BIN:-curl}"

SESSION_ARG=""
RETRO=""
SKIP=""
PR=""
REPO="tiann/hapi"
JUDGMENT="pending"
PROMOTE="none"
META_COMMIT=""
DRY_RUN=0
PROVENANCE="peer-exit-reflection@meta"

die() { echo "hapi-emit-exit-reflection: $*" >&2; exit 2; }

while [[ $# -gt 0 ]]; do
    case "$1" in
        --session) SESSION_ARG="${2:-}"; shift 2 ;;
        --retro) RETRO="${2:-}"; shift 2 ;;
        --skip) SKIP="${2:-}"; shift 2 ;;
        --pr) PR="${2:-}"; shift 2 ;;
        --repo) REPO="${2:-}"; shift 2 ;;
        --judgment) JUDGMENT="${2:-}"; shift 2 ;;
        --promote) PROMOTE="${2:-}"; shift 2 ;;
        --commit) META_COMMIT="${2:-}"; shift 2 ;;
        --provenance) PROVENANCE="${2:-}"; shift 2 ;;
        --dry-run) DRY_RUN=1; shift ;;
        --help|-h) sed -n '2,24p' "$0"; exit 0 ;;
        *) die "unexpected arg: $1" ;;
    esac
done

[[ -n "$SESSION_ARG" ]] || die "missing --session"
if [[ -n "$RETRO" && -n "$SKIP" ]]; then
    die "use --retro OR --skip, not both"
fi
if [[ -z "$RETRO" && -z "$SKIP" ]]; then
    die "missing --retro <path> or --skip <reason>"
fi
case "$JUDGMENT" in
    applied|none|pending|skip) ;;
    *) die "--judgment must be applied|none|pending|skip" ;;
esac

[[ -f "$SETTINGS" ]] || die "settings not found: $SETTINGS"
RAW_TOKEN=$(jq -r '.cliApiToken // empty' "$SETTINGS")
[[ -n "$RAW_TOKEN" ]] || die "no cliApiToken in $SETTINGS"

JWT=$(curl -sS --max-time 5 -X POST -H 'Content-Type: application/json' \
    -d "$(jq -cn --arg t "$RAW_TOKEN:default" '{accessToken:$t}')" \
    "$HAPI_HOST/api/auth" | jq -r '.token // empty')
[[ -n "$JWT" ]] || die "auth failed against $HAPI_HOST"

# Resolve session by prefix
SESSIONS_JSON=$(curl -sS --max-time 10 -H "Authorization: Bearer $JWT" \
    "$HAPI_HOST/api/sessions?limit=200")
SESSION_ID=$(printf '%s' "$SESSIONS_JSON" | jq -r --arg p "$SESSION_ARG" '
    (.sessions // .)[] | select(.id | startswith($p)) | .id' | head -1)
[[ -n "$SESSION_ID" ]] || die "no session matching prefix: $SESSION_ARG"

ARTIFACT_KEY="$RETRO"
[[ -n "$SKIP" ]] && ARTIFACT_KEY="skip:$SKIP"
HASH=$(printf '%s' "$ARTIFACT_KEY" | sha256sum | awk '{print $1}')
PR_PART="${PR:-0}"
# The ROLE is part of the dedupe identity, not decoration. Canon requires TWO
# emits per reflection — the peer's on writing the retro (judgment defaults
# `pending`) and Meta's judgment (`--judgment applied`). Keyed on session+PR
# alone they collide, so Meta's emit deduped against the peer's and was silently
# suppressed: the tool printed `judgment=applied` from its own local variable
# while the stored row kept `Meta bar: pending` forever, because SUMMARY is only
# written when the event is created, not on a dedupe hit.
# One key standing in for two distinct facts — "a reflection was written" and
# "Meta judged it" — failing silently, in the tool whose whole job is closing
# that loop. Found by the Meta PR watcher while closing Gate A' on #2735.
# NOTE this does NOT clear the back-catalogue: rows already written with
# judgment=pending also carry operatorActionRequired=1, and nothing retroactively
# clears them. Doing that needs dedupe-hit UPDATE semantics (summary, judgment,
# attentionCandidate, operatorActionRequired) hub-side — /api/system-events has
# no PATCH route today — or an improve-loop query that prefers the meta row.
# Role comes from the judgment VALUE, not from whether --judgment was passed:
# the peer's skip path passes `--judgment skip` explicitly (see usage above), so
# "was the flag given" does not separate the two emitters. `pending` and `skip`
# are peer states; `applied` and `none` are Meta's verdict on the retro.
case "$JUDGMENT" in
    applied|none) ROLE="meta" ;;
    *)            ROLE="peer" ;;
esac
# BOTH keys carry the role. The hub dedupes on idempotencyKey — the store's
# getByIdempotencyKey/findByIdempotencyKey is what returns `deduped` — so roling
# only the dedupeKey (my first attempt at this fix) changed nothing: IDEM was
# still session+PR+content-hash, identical for both emitters whenever the retro
# text is identical, which is the normal case when Meta judges a retro it did not
# rewrite. That also explains why two reflections with identical flags behaved
# differently minutes apart: the hash derives from the artifact text, so a Meta
# emit whose text happened to differ got a fresh row while an identical one was
# suppressed. The observable symptom was a tool printing judgment=applied while
# the stored row kept "Meta bar: pending".
IDEM="exit-reflection:${SESSION_ID}:${PR_PART}:${ROLE}:${HASH}"
DEDUPE="exit-reflection:${SESSION_ID}:${PR_PART}:${ROLE}"

# Taxonomy (plan): skip/none → completed + attention 0 unless Meta marked applied
# promote ≠ none → attention 1; operatorActionRequired while judgment=pending
ATTENTION=0
OAR=0
EVENT_TYPE="completed"
case "$PROMOTE" in
    none|skip|"")
        ATTENTION=0
        ;;
    *)
        ATTENTION=1
        if [[ "$JUDGMENT" == "pending" ]]; then
            EVENT_TYPE="needs_decision"
            OAR=1
        fi
        ;;
esac
if [[ -n "$SKIP" ]]; then
    JUDGMENT="skip"
    PROMOTE="none"
    ATTENTION=0
    OAR=0
    EVENT_TYPE="completed"
fi

if [[ -n "$SKIP" ]]; then
    SUMMARY="Exit reflection skip: $SKIP — session ${SESSION_ID:0:8} | Meta: $JUDGMENT"
else
    SUMMARY="Exit reflection${PR:+ #$PR}: promote=$PROMOTE — $RETRO | Meta bar: $JUDGMENT"
fi
# clamp ≤280
SUMMARY=$(printf '%s' "$SUMMARY" | head -c 280)

FILLER=false
[[ "$JUDGMENT" == "none" && "$PROMOTE" == "none" && -z "$SKIP" ]] && FILLER=true

ARTIFACT_JSON='[]'
if [[ -n "$PR" ]]; then
    ARTIFACT_JSON=$(jq -n \
        --arg repo "$REPO" \
        --argjson num "$PR" \
        --arg url "https://github.com/${REPO}/pull/${PR}" \
        '[{
            kind: "github_pr",
            url: $url,
            repo: $repo,
            number: $num,
            target_id: (if ($repo|startswith("tiann/")) then "upstream" else "fork" end),
            control: (if ($repo|startswith("tiann/")) then "theirs" else "ours" end),
            github_state: "merged",
            source: "external"
        }]')
fi

BODY=$(jq -n \
    --arg sid "$SESSION_ID" \
    --arg summary "$SUMMARY" \
    --arg prov "$PROVENANCE" \
    --arg idem "$IDEM" \
    --arg dedupe "$DEDUPE" \
    --arg et "$EVENT_TYPE" \
    --argjson att "$ATTENTION" \
    --argjson oar "$OAR" \
    --arg judgment "$JUDGMENT" \
    --arg promote "$PROMOTE" \
    --arg retro "$RETRO" \
    --arg skip "$SKIP" \
    --arg commit "$META_COMMIT" \
    --argjson filler "$FILLER" \
    --argjson arts "$ARTIFACT_JSON" \
    '{
        sourceKind: "channel",
        sourceRef: ("peer-exit-reflection:" + $sid),
        provenance: $prov,
        eventType: $et,
        attentionCandidate: $att,
        operatorActionRequired: $oar,
        summary: $summary,
        relatedSessionId: $sid,
        artifactRefs: $arts,
        payload: {
            promote: (if $promote == "none" or $promote == "" then [] else [$promote] end),
            highSignal: ($promote == "high-signal"),
            metaJudgment: $judgment,
            metaCommit: (if $commit == "" then null else $commit end),
            filler: $filler,
            retroPath: (if $retro == "" then null else $retro end),
            skip: (if $skip == "" then null else $skip end)
        },
        tags: ["exit-reflection", "gate-a-prime"],
        idempotencyKey: $idem,
        dedupeKey: $dedupe,
        severity: 2
    }')

if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "$BODY" | jq .
    exit 0
fi

RESP=$(curl -sS --max-time 15 -X POST \
    -H "Authorization: Bearer $JWT" \
    -H 'Content-Type: application/json' \
    -d "$BODY" \
    "$HAPI_HOST/api/system-events") || die "POST transport failed"

if ! printf '%s' "$RESP" | jq -e '.event.id' >/dev/null 2>&1; then
    die "POST rejected: $(printf '%s' "$RESP" | jq -c '.' 2>/dev/null || echo "$RESP")"
fi

EID=$(printf '%s' "$RESP" | jq -r '.event.id')
DEDUPED=$(printf '%s' "$RESP" | jq -r '.deduped // false')
echo "hapi-emit-exit-reflection: OK event=$EID deduped=$DEDUPED session=${SESSION_ID:0:8} judgment=$JUDGMENT promote=$PROMOTE"
printf '%s\n' "$RESP" | jq -c '{id:.event.id, deduped, sourceRef:.event.sourceRef, eventType:.event.eventType, summary:.event.summary}'
