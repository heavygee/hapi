import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'vitest'

const fixture = fileURLToPath(new URL('./__fixtures__/windowsJobObject.ts', import.meta.url))
const exec = promisify(execFile)

describe.skipIf(process.platform !== 'win32')('native Windows Job membership', () => {
    it.each(['ordinary', 'nested', 'recovery', 'crash'])('contains a real descendant: %s', async (scenario) => {
        await exec(process.env.HAPI_BUN_EXEC || 'bun', [fixture, 'run', scenario], {
            windowsHide: true, timeout: 25_000,
        })
    }, 30_000)
})
