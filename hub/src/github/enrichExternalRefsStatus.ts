import {
    primaryGithubPrNeedingStatus,
    withGithubPrChipStatus
} from '@hapi/protocol'
import { classifyGithubPrChipStatus } from '@hapi/protocol/runPrEmojiBatch'
import type { ExternalRef } from '@hapi/protocol'
import type { SessionCache } from '@/sync/sessionCache'
import { getConfiguration } from '@/configuration'

export type EnrichExternalRefsStatusOptions = {
    /**
     * Test / caller override. When omitted, reads hub configuration
     * (fail-closed if uninitialized). Prefer this over mocking
     * `getConfiguration` — bun `mock.module` is process-global (#360).
     */
    githubPrAwareness?: boolean
}

/**
 * After an identity-only attach (Link PR dialog / failed CLI classify), fill
 * chip status via Meta's hapi-pr-emoji-batch when the primary still lacks it.
 * Fire-and-forget from mutateSessionExternalRefs — never blocks the PUT.
 */
export async function enrichSessionExternalRefsStatus(
    sessionCache: SessionCache,
    sessionId: string,
    options?: EnrichExternalRefsStatusOptions
): Promise<void> {
    // The four external-ref routes already gate on githubPrAwareness, but this
    // hangs off the cache layer underneath them: anything calling the cache
    // directly (tests, future callers) would otherwise execFile Meta's
    // hapi-pr-emoji-batch.sh with a 45s timeout. Fail closed, same shape as
    // stripExternalRefsWhenAwarenessDisabled (config may be uninitialized).
    let awarenessEnabled = options?.githubPrAwareness
    if (awarenessEnabled === undefined) {
        try {
            awarenessEnabled = getConfiguration().githubPrAwareness
        } catch {
            awarenessEnabled = false
        }
    }
    if (!awarenessEnabled) {
        return
    }

    const session = sessionCache.getSession(sessionId)
        ?? sessionCache.refreshSession(sessionId)
    if (!session) {
        return
    }

    const refs = (session.metadata?.externalRefs ?? []) as ExternalRef[]
    const needing = primaryGithubPrNeedingStatus(refs)
    if (!needing) {
        return
    }

    const fields = await classifyGithubPrChipStatus(needing.repo, needing.number)
    if (!fields) {
        return
    }

    // Merge into the *latest* refs after the await — a stale snapshot here
    // would clobber link/unlink that landed while the classifier ran (#360 P2).
    await sessionCache.mutateSessionExternalRefs(
        sessionId,
        (current) => {
            const stillAttached = current.some((ref) => (
                ref.kind === 'github_pr'
                && ref.number === needing.number
                && ref.repo === needing.repo
            ))
            if (!stillAttached) {
                return current
            }
            return withGithubPrChipStatus(current, needing.number, fields)
        },
        { skipStatusEnrichment: true },
    )
}
