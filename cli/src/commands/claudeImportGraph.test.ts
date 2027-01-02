import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { buildTestChildEnv, TEST_OWNED_MARKER_KEY } from '../test/integrationEnv'
import { reapTestOwnedProcesses } from '../test/auditTestProcesses'

it('loads the runner-side Claude runtime without terminal UI or other launchers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hapi-import-graph-'))
    try {
        const snapshot = join(home, 'modules.json')
        // Mocking isRunnerRunningCurrentlyInstalledHappyVersion to true below
        // sends this exercised code path down the same branch as a real
        // fleet handoff, which can spawn a detached replacement runner as a
        // side effect of what is otherwise a pure module-import assertion.
        // That detached child outlives execFileSync's own timeout (it only
        // bounds the immediate bun -e harness, not a grandchild it spawns
        // detached) and previously carried every env var unchanged from
        // `process.env` — HAPI_API_URL included. Under the project's own
        // `bun run test` this is the suite's isolated ephemeral hub (setup.ts
        // overrides it before any test file runs), but this test's env was
        // built by hand rather than via buildTestChildEnv, so a direct
        // `vitest run` invocation or a hand-rolled repro of this same
        // bun -e script — with no setupFiles in the picture at all — would
        // carry through whatever HAPI_API_URL the calling shell happens to
        // export for everyday `hapi` CLI convenience, registering a brand
        // new ghost machine against a REAL hub, dev or production. Route
        // through buildTestChildEnv for the marker (HAPI_TEST_MARKER) so the
        // reap below — and, as a backstop, any other test-process audit —
        // can find and kill such a child even after it reparents to PID 1.
        const childEnv = buildTestChildEnv({ ...process.env, HAPI_HOME: home })
        execFileSync('bun', ['-e', `
            if (process.stdin.isTTY || process.stdout.isTTY) throw new Error('expected headless stdio')
            const { mock } = await import('bun:test')
            const { writeFileSync } = await import('node:fs')
            const { resolveCommand } = await import('./src/commands/registry')
            await resolveCommand(process.argv.slice(1))
            const atResolution = Object.keys(require.cache)
            const control = await import('./src/runner/controlClient')
            mock.module('./src/runner/controlClient', () => ({
                ...control, isRunnerRunningCurrentlyInstalledHappyVersion: async () => true
            }))
            await import('./src/commands/resume')
            mock.module('./src/claude/sdk/query', () => ({
                query({ options }) {
                    if (!options.forkSession) return (async function* () {})()
                    writeFileSync(process.env.SNAPSHOT, JSON.stringify([atResolution, Object.keys(require.cache)]))
                    process.exit(0)
                }
            }))
            process.env.HAPI_CLAUDE_PATH = process.execPath
            const { runCli } = await import('./src/commands/runCli')
            await runCli()
        `, '--', 'claude', '--started-by', 'runner', '--fork-session'], {
            cwd: fileURLToPath(new URL('../../', import.meta.url)),
            env: { ...childEnv, SNAPSHOT: snapshot },
            encoding: 'utf8',
            timeout: 15_000,
            maxBuffer: 4 * 1024 * 1024
        })
        const [command, runtime] = (JSON.parse(readFileSync(snapshot, 'utf8')) as string[][])
            .map(paths => paths.map(path => path.split('\\').join('/')))
        const otherFlavor = /\/cli\/src\/(?:commands\/)?(?:agy|codex|copilot|cursor|dsh|grok|kimi|opencode|pi)(?:\/|\.ts$)/
        expect(command.some(path => path.endsWith('/commands/claude.ts'))).toBe(true)
        expect(command.filter(path => otherFlavor.test(path))).toEqual([])
        for (const file of ['claude/runClaude', 'claude/loop', 'claude/claudeRemoteLauncher', 'modules/common/remote/RemoteLauncherBase', 'commands/resume']) {
            expect(runtime.some(path => path.endsWith('/src/' + file + '.ts'))).toBe(true)
        }
        expect(runtime.filter(path =>
            /\/node_modules\/(?:react|ink)\/|\/(?:hub|web)\/src\/|\/commands\/hub\.ts$|\/ui\/ink\/(?:RemoteModeDisplay|ResumeSessionPicker)\.|\/claude\/claudeLocalLauncher\./.test(path)
            || (otherFlavor.test(path) && /(?:Launcher|\/loop|\/run[A-Z]\w*|\/shared\/(?:frontend|runtime))\.tsx?$|\/commands\//.test(path))
        )).toEqual([])
    } finally {
        // Belt + suspenders for the detached-spawn risk noted above: reap by
        // marker regardless of whether this run actually triggered a spawn,
        // so a survivor is a loud test failure rather than a silent leak.
        const survivors = await reapTestOwnedProcesses(`${TEST_OWNED_MARKER_KEY}=${home}`)
        rmSync(home, { recursive: true, force: true })
        if (survivors.length > 0) {
            throw new Error(
                `[claudeImportGraph] ${survivors.length} test-owned process(es) survived reap:\n`
                + survivors.map((p) => `  pid=${p.pid} ppid=${p.ppid} rss=${p.rssKb}KB ${p.command}`).join('\n')
            )
        }
    }
})

it('imports the headless OpenCode loop without loading its display or local launcher', () => {
    const output = execFileSync('bun', ['-e', `
        await import('./src/opencode/loop')
        console.log(JSON.stringify(Object.keys(require.cache)))
    `], { cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8' })
    const paths = (JSON.parse(output) as string[]).map(path => path.split('\\').join('/'))
    expect(paths.some(path => path.endsWith('/opencode/opencodeRemoteLauncher.ts'))).toBe(true)
    expect(paths.filter(path => /\/node_modules\/(?:react|ink)\/|\/(?:OpencodeDisplay|opencodeLocalLauncher)\./.test(path))).toEqual([])
})
