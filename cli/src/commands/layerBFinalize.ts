/**
 * Layer B finalize — restart + /health verify + automatic rollback (#359).
 *
 * Invoked via `hapi layer-b-finalize` from a systemd-run oneshot so the helper
 * survives the hub service cgroup stop. Must work when `process.execPath` is
 * the compiled single-file binary (not Bun + .ts).
 */
import chalk from 'chalk'
import type { CommandDefinition, CommandContext } from './types'

export const layerBFinalizeCommand: CommandDefinition = {
    name: 'layer-b-finalize',
    requiresRuntimeAssets: false,
    run: async (_context: CommandContext) => {
        try {
            const { runHubLayerBFinalize } = await import('hapi-hub/upgrade/hubLayerBRuntime')
            const result = await runHubLayerBFinalize()
            console.log(JSON.stringify(result))
            if (
                result.status === 'applied'
                || result.status === 'already-current'
                || result.status === 'skipped'
            ) {
                process.exit(0)
            }
            process.exit(1)
        } catch (error) {
            console.error(
                chalk.red('layer-b-finalize:'),
                error instanceof Error ? error.message : String(error),
            )
            process.exit(1)
        }
    },
}
