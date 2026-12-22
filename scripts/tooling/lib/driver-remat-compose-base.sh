#!/usr/bin/env bash
# Validate manifest compose base after fetch (sourced by hapi-driver-rebuild).
#
# Codex #213: stale origin/main (unfetched / local main ahead unpushed) must
# refuse remat — not silently compose on an old base after layers were retired.
#
# Exit contract (see lib/driver-remat-exit.sh): refuse → 75 (not 0, not 1).

# shellcheck source=driver-remat-exit.sh
source "$(dirname "${BASH_SOURCE[0]}")/driver-remat-exit.sh"

# driver_remat_validate_compose_base <repo> <base_ref>
# Returns 0 when base is safe to compose. Prints Base: line to stdout.
# Returns 75 with REMAT_EXIT on stderr when base is missing or local main is
# ahead of an origin/* base (unpushed fork tip) — precondition refuse.
driver_remat_validate_compose_base() {
    local repo="${1:?}"
    local base_ref="${2:?}"

    if [[ "$base_ref" == origin/* ]]; then
        if ! git -C "$repo" rev-parse --verify "${base_ref}^{commit}" >/dev/null 2>&1; then
            echo "ERROR: manifest base '$base_ref' did not resolve after fetch origin" >&2
            echo "       Push/fetch the fork tip, or fix config/driver-manifest.yaml base:." >&2
            driver_remat_refuse compose_base_missing "$base_ref unresolved after fetch"
            return $?
        fi
        if git -C "$repo" show-ref --verify --quiet refs/heads/main; then
            local stale_ahead
            stale_ahead="$(git -C "$repo" rev-list --count "${base_ref}..main" 2>/dev/null || echo 0)"
            if [[ "${stale_ahead:-0}" -gt 0 ]]; then
                echo "ERROR: local main is ${stale_ahead} commit(s) ahead of $base_ref" >&2
                echo "       Push fork main (git push origin main) before remat so the" >&2
                echo "       compose base includes those commits — layers may already" >&2
                echo "       have been retired on the assumption the base supplies them." >&2
                driver_remat_refuse currency_ahead "local main ${stale_ahead} ahead of $base_ref"
                return $?
            fi
        fi
    fi

    # The manifest spells its base `upstream/main`, which git resolves against
    # refs/heads FIRST — so a local branch of that name shadows the
    # remote-tracking ref. One sat two commits stale in the shared repo on
    # 2026-11-23, announced only by an ambiguity warning on stderr. Resolve
    # through the fully-qualified remote ref while still reporting the
    # manifest's own spelling, so the Base: line stays comparable to the
    # manifest and the compose cannot be backdated. The fallback below never
    # fired in that situation: the shadow made the generic resolve SUCCEED.
    local resolve_ref="$base_ref"
    if [[ "$base_ref" == "upstream/main" ]] \
        && git -C "$repo" rev-parse --verify 'refs/remotes/upstream/main^{commit}' >/dev/null 2>&1; then
        resolve_ref='refs/remotes/upstream/main'
    fi

    if git -C "$repo" rev-parse --verify "${resolve_ref}^{commit}" >/dev/null 2>&1; then
        echo "Base: $base_ref @ $(git -C "$repo" log -1 --oneline "$resolve_ref")"
        return 0
    fi

    echo "ERROR: manifest base '$base_ref' does not resolve" >&2
    driver_remat_refuse compose_base_missing "$base_ref does not resolve"
    return $?
}
