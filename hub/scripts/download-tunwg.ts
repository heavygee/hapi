/**
 * Download pinned tunwg binaries for all platforms.
 *
 * Thin CLI wrapper around hub/src/upgrade/tunwgPin.ts.
 * Output directory: shared/tools/tunwg/
 *
 * To bump tunwg: change TUNWG_RELEASE_TAG / TUNWG_LICENSE_COMMIT and the
 * sha256 fields in TUNWG_PINS / TUNWG_LICENSE (lift from upstream
 * hub/scripts/download-tunwg.ts or `gh api repos/tiann/tunwg/releases/tags/<tag>`),
 * then verify with a real ensurePinnedTunwgBinary fetch.
 */

import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TUNWG_RELEASE_TAG, downloadPinnedTunwgAll } from '../src/upgrade/tunwgPin'

const isWindows = process.platform === 'win32'

async function main(): Promise<void> {
    let scriptDir: string
    if (isWindows) {
        const __filename = fileURLToPath(import.meta.url)
        scriptDir = dirname(__filename)
    } else {
        scriptDir = dirname(new URL(import.meta.url).pathname)
    }
    const toolsDir = join(scriptDir, '..', '..', 'shared', 'tools', 'tunwg')

    console.log(`Downloading pinned tunwg binaries (${TUNWG_RELEASE_TAG})...\n`)
    await downloadPinnedTunwgAll({ toolsDir })
    console.log('\nDone!')
}

if (import.meta.main) {
    main().catch((error) => {
        console.error(error)
        process.exit(1)
    })
}
