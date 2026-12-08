import chalk from 'chalk'
import { parseGithubPrInput } from '@hapi/protocol'
import { buildAttachedGithubPrRefs } from '@hapi/protocol/attachGithubPrRef'
import type { GithubPrExternalRef } from '@hapi/protocol'
import { upsertSessionExternalRef } from '@/api/upsertSessionExternalRef'
import { HAPI_SESSION_ID_ENV } from '@/agent/hapiSessionEnv'
import { initializeToken } from '@/ui/tokenInit'
import type { CommandDefinition } from './types'

// This file used to PUT /external-refs with a single ref built from
// `existingRefs: []`. That route is the explicit "really replace" API
// (syncEngine.setSessionExternalRefs → mutateSessionExternalRefs(() => refs)),
// so `hapi link-pr` replaced the session's ENTIRE ref list — discarding any
// linked issue or secondary PR on the session. That is the failure mode ledger
// row A6 exists for (the 2026-07-30 chip wipe), and A6 names PUT as the
// deliberate replace path, so the bug was the caller, not the route.
// POST /external-refs/upsert adds this one ref and leaves the others alone.

export const linkPrCommand: CommandDefinition = {
    name: 'link-pr',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        const input = commandArgs[0]
        if (!input || commandArgs.includes('--help') || commandArgs.includes('-h')) {
            console.log('Usage: hapi link-pr <url|owner/repo#N>')
            console.log('Requires HAPI_SESSION_ID (exported into agent shells) and CLI_API_TOKEN.')
            console.log('Hub setting githubPrAwareness must be enabled.')
            console.log('Classifies PR health into the chip on attach (Meta batch / gh).')
            process.exit(input ? 0 : 2)
        }

        // Before any hub call: getAuthToken() reads a token this command never
        // initialized, so without this `hapi link-pr` failed on an unauthenticated
        // shell instead of loading the CLI token like every other command.
        await initializeToken()

        const sessionId = process.env[HAPI_SESSION_ID_ENV]?.trim()
        if (!sessionId) {
            console.error(chalk.red('Error:'), `${HAPI_SESSION_ID_ENV} is not set (run inside a HAPI session).`)
            process.exit(2)
        }

        const parsed = parseGithubPrInput(input)
        if (!parsed.ok) {
            console.error(chalk.red('Error:'), parsed.error)
            process.exit(2)
        }

        try {
            // Hub preserveGithubPrStatusCache keeps prior status if classify fails
            // on an idempotent same-PR re-link. `url` carries the forge host so an
            // Enterprise PR is not rewritten to github.com.
            const externalRefs = await buildAttachedGithubPrRefs({
                repo: parsed.repo,
                number: parsed.number,
                url: parsed.url,
                role: 'primary',
                source: 'agent',
                linkedAt: Date.now(),
                existingRefs: []
            })

            const response = await upsertSessionExternalRef(
                sessionId,
                externalRefs[0] as GithubPrExternalRef
            )
            if (response.status === 403) {
                console.error(chalk.red('Error:'), 'GitHub PR awareness is disabled on the hub (enable in Settings → General).')
                process.exit(1)
            }
            if (!response.ok) {
                console.error(chalk.red('Error:'), response.error ?? `HTTP ${response.status}`)
                process.exit(1)
            }
            const status = (externalRefs[0] as { status?: string } | undefined)?.status
            const suffix = status ? ` (chip ${status})` : ' (chip status pending Meta/gh)'
            console.log(chalk.green(`Linked ${parsed.repo}#${parsed.number} to session ${sessionId}${suffix}`))
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'request failed')
            process.exit(1)
        }
    }
}
