#!/usr/bin/env bun
/**
 * Detached Layer B finalize helper (#359).
 *
 * Spawned by armHubLayerBApply after put-in-place. Runs supervisor restart,
 * /health verify, and automatic rollback. Must outlive the hub process.
 *
 * Usage: bun hub/src/upgrade/hubLayerBHelper.ts
 * Env: HAPI_LAYER_B_MODE=finalize (required), HAPI_HUB_BIN, HAPI_LAYER_B_*
 */
import { runHubLayerBFinalize } from './hubLayerBRuntime'

async function main(): Promise<void> {
    if (process.env.HAPI_LAYER_B_MODE !== 'finalize') {
        console.error('hapi-layer-b-helper: set HAPI_LAYER_B_MODE=finalize')
        process.exit(2)
    }
    // Brief settle so the parent hub can exit before we restart the unit.
    await Bun.sleep(1_500)
    const result = await runHubLayerBFinalize()
    console.log(JSON.stringify(result))
    if (result.status === 'applied' || result.status === 'already-current' || result.status === 'skipped') {
        process.exit(0)
    }
    process.exit(1)
}

main().catch((err) => {
    console.error(err)
    process.exit(1)
})
