import packageJson from '../../package.json'
import { captureInvokedCwd } from '@/utils/invokedCwd'
import { clearInheritedCursorOrigin } from '@/agent/cursorOriginEnv'
import { getCliArgs } from '@/utils/cliArgs'
import { ensureLoopbackProxyBypass } from '@/utils/proxyEnv'
import { printCliHelp } from './help'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import crossSpawn from 'cross-spawn'

/**
 * Subcommands that intentionally inherit HAPI_CURSOR_ORIGIN_SESSION_ID from a
 * Cursor parent (stdio bridge / shell paint). Default is to **clear** at CLI
 * entry for every other command: forgetting to clear silently paints into a
 * stranger's chat, while clearing too much only yields a printed refusal that
 * names the variable. Keep this exemption list tiny (mcp + display-links) —
 * do not flip it back into an eleven-flavour allowlist of wrappers.
 * `doctor inline-media` also keeps the origin: it diagnoses the visible chat
 * and does not paint. `ping-peer` only reads it, to check a `From:` line
 * against the owning chat.
 */
const PRESERVE_CURSOR_ORIGIN_COMMANDS = new Set([
    'mcp',
    'display-links',
    'ping-peer',
])

/** Wait for delegated child exit; reject on spawn error so caller can clear the marker. */
export function waitForDelegatedRunner(child: ChildProcess): Promise<number> {
    // Already-settled children (detached launcher exit already awaited) must not
    // hang on a fresh 'exit' listener that will never fire again.
    if (child.signalCode != null) {
        return Promise.resolve(1)
    }
    if (child.exitCode != null) {
        return Promise.resolve(child.exitCode)
    }
    return new Promise<number>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (status, signal) => {
            if (signal) {
                resolve(1)
                return
            }
            resolve(status ?? 1)
        })
    })
}

/**
 * After spawning a durable upgrade target, require a live runner before
 * treating the marker as successful. Spawn-only success still restart-loops
 * under Restart=always when the target dies before publishing runner state.
 *
 * Uses waitForRunnerHandoff(wrapperPid): Windows .cmd shims make child.pid the
 * cmd.exe wrapper, while the real runner PID is a grandchild.
 *
 * Detached `runner start` launches start-sync then exits; racing that launcher
 * exit against readiness falsely clears the durable marker. For that path,
 * wait for a clean launcher exit, then for the grandchild — and do not
 * force-kill the process group (grandchild may still be connecting).
 */
export async function settleDurableDelegate(options: {
    child: ChildProcess
    wrapperPid: number
    useProcessGroup: boolean
    /** True when argv is `runner start` (detached launcher, not start-sync). */
    detachedLauncher?: boolean
    timeoutMs?: number
    waitForExit?: (child: ChildProcess) => Promise<number>
    waitForReady?: (
        oldPid: number,
        opts?: { timeoutMs?: number },
    ) => Promise<boolean>
    killChild?: (child: ChildProcess, force?: boolean) => Promise<boolean>
    readState?: () => Promise<{ pid?: number } | null>
    isAlive?: (pid: number) => boolean
}): Promise<
    | { ready: true; exitCode: number }
    | { ready: false; safeToFallback: boolean }
> {
    const waitForExit = options.waitForExit ?? waitForDelegatedRunner
    const waitForReady = options.waitForReady ?? (async (oldPid, opts) => {
        const { waitForRunnerHandoff } = await import('@/runner/controlClient')
        return waitForRunnerHandoff(oldPid, opts)
    })
    const killChild = options.killChild ?? (async (child, force) => {
        const { killProcessByChildProcess } = await import('@/utils/process')
        return killProcessByChildProcess(child, force)
    })
    const readState = options.readState ?? (async () => {
        const { readRunnerState } = await import('@/persistence')
        return readRunnerState()
    })
    const isAlive = options.isAlive ?? ((pid: number) => {
        try {
            process.kill(pid, 0)
            return true
        } catch {
            return false
        }
    })
    const timeoutMs = options.timeoutMs ?? 30_000

    if (options.detachedLauncher) {
        const exitCode = await waitForExit(options.child)
        if (exitCode !== 0) {
            return { ready: false, safeToFallback: true }
        }
        const ready = await waitForReady(options.wrapperPid, { timeoutMs })
        if (ready) {
            return { ready: true, exitCode }
        }
        // Launcher exited; only suppress fallback while a different live PID is
        // still connecting. A dead grandchild must clear the marker and fall through.
        const state = await readState()
        const replacementAlive = Boolean(
            state
            && typeof state.pid === 'number'
            && state.pid !== options.wrapperPid
            && isAlive(state.pid),
        )
        return { ready: false, safeToFallback: !replacementAlive }
    }

    const exitPromise = waitForExit(options.child)
    const outcome = await Promise.race([
        waitForReady(options.wrapperPid, { timeoutMs }).then(
            (ready) => (ready ? 'ready' as const : 'timeout' as const),
        ),
        exitPromise.then(() => 'exited' as const),
    ])
    if (outcome === 'ready') {
        return { ready: true, exitCode: await exitPromise }
    }
    if (outcome === 'exited') {
        return { ready: false, safeToFallback: true }
    }
    // Timeout: force-kill tree. Only fall back to current CLI when the
    // candidate is confirmed gone — otherwise it can still take the lock later.
    const stopped = await killChild(options.child, true).catch(() => false)
    await Promise.race([
        exitPromise.catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
    ])
    return { ready: false, safeToFallback: stopped }
}

/**
 * Spawn the durable upgrade-target binary for runner restart.
 * Windows npm shims (.cmd/.bat) use cross-spawn — never shell:true — so
 * preserved argv (e.g. --workspace-root with cmd metacharacters) stays one arg.
 */
export async function spawnDurableUpgradeDelegate(
    upgradePath: string,
    args: readonly string[],
    options: {
        platform?: NodeJS.Platform
        env?: NodeJS.ProcessEnv
        spawnImpl?: typeof spawn
        crossSpawnImpl?: typeof crossSpawn
        canDisclaimForChildren?: () => boolean
        softLimit?: number
        hardLimit?: number
    } = {},
): Promise<ChildProcess> {
    // Lazy: spawnHappyCLI / responsibility pull Configuration via logger and
    // projectPath. --help/--version must stay loadable when HAPI_HOME is unwritable.
    const { applyNofileBump } = await import('@/utils/spawnHappyCLI')
    const { DISCLAIM_RESPONSIBILITY_ENV, shouldDisclaimResponsibility } = await import('@/runtime/disclaimExec')
    const { canDisclaimForChildren } = await import('@/runtime/responsibility')
    const platform = options.platform ?? process.platform
    const env = options.env ?? process.env
    const spawnImpl = options.spawnImpl ?? spawn
    const crossSpawnImpl = options.crossSpawnImpl ?? crossSpawn
    const useProcessGroup = platform !== 'win32'
    const isWindowsShim = platform === 'win32' && /\.(cmd|bat)$/i.test(upgradePath)
    // Same detached macOS handoff as spawnHappyCLI: the wrapper exits after
    // readiness, so the durable runner must become its own responsible process.
    const disclaimResponsibility = shouldDisclaimResponsibility(
        platform,
        useProcessGroup,
        options.canDisclaimForChildren ?? canDisclaimForChildren,
    )
    const childEnv: NodeJS.ProcessEnv = {
        ...env,
        HAPI_CLI_EXECUTABLE: upgradePath,
    }
    if (disclaimResponsibility) {
        childEnv[DISCLAIM_RESPONSIBILITY_ENV] = String(process.pid)
    } else {
        delete childEnv[DISCLAIM_RESPONSIBILITY_ENV]
    }
    const spawnOptions: SpawnOptions = {
        stdio: 'inherit',
        env: childEnv,
        detached: useProcessGroup,
    }
    // Hub-artifact targets are compiled binaries. A source/Bun wrapper can
    // survive launchd's low RLIMIT_NOFILE, then the compiled child dies at
    // init unless we raise the limit in-process the same way spawnHappyCLI does.
    const bumped = isWindowsShim
        ? { command: upgradePath, args: [...args] }
        : applyNofileBump(upgradePath, [...args], {
            platform,
            softLimit: options.softLimit,
            hardLimit: options.hardLimit,
        })
    return (isWindowsShim ? crossSpawnImpl : spawnImpl)(
        bumped.command,
        bumped.args,
        spawnOptions,
    ) as ChildProcess
}

export async function maybeDelegateRunnerStart(args: string[]): Promise<boolean> {
    // Cheap argv gate first so ordinary `hapi claude` never loads upgradeTarget
    // (Configuration mkdirSync). --help/--version already returned above.
    if (!(args[0] === 'runner' && (args[1] === 'start' || args[1] === 'start-sync'))) {
        return false
    }
    const handoffFrom = process.env.HAPI_RUNNER_HANDOFF_FROM_PID?.trim()
    const cliExecutable = process.env.HAPI_CLI_EXECUTABLE?.trim()
    if (handoffFrom && cliExecutable) {
        return false
    }

    // Lazy: upgradeTarget / logger / controlClient pull Configuration.
    const {
        clearUpgradeTarget,
        isUpgradeTargetStaleRelativeToCli,
        readUpgradeTarget,
        shouldDelegateToUpgradeTarget,
    } = await import('@/upgrade/upgradeTarget')

    const { logger } = await import('@/ui/logger')
    const upgradeTarget = readUpgradeTarget()
    if (!upgradeTarget) {
        return false
    }

    // A later npm/binary install can leave an older hub-artifact marker behind.
    // Clear it so Restart=always does not keep launching the stale generation.
    // Also clear when the target path is gone: shouldDelegate returns false for
    // missing paths, and falling through without clearing would leave
    // targetGeneration advertised from a deleted binary (false-current skew).
    const targetMissing = !upgradeTarget.path || !existsSync(upgradeTarget.path)
    if (targetMissing) {
        clearUpgradeTarget()
        logger.debug('[UPGRADE] Cleared durable target whose path is missing', {
            markerVersion: upgradeTarget.targetVersion,
            markerPath: upgradeTarget.path,
        })
        return false
    }
    if (isUpgradeTargetStaleRelativeToCli(upgradeTarget)) {
        clearUpgradeTarget()
        logger.debug('[UPGRADE] Cleared durable target older than current CLI', {
            markerVersion: upgradeTarget.targetVersion,
            currentVersion: packageJson.version,
        })
        return false
    }
    if (!shouldDelegateToUpgradeTarget(upgradeTarget)) {
        return false
    }

    // Unix: new process group so SIGTERM under KillMode=process reaches the
    // npm shim AND its execFileSync grandchild runner, not just the shim PID.
    const useProcessGroup = process.platform !== 'win32'
    const child = await spawnDurableUpgradeDelegate(upgradeTarget.path, args)
    let shutdownRequested = false
    const forward = (signal: NodeJS.Signals): void => {
        shutdownRequested = true
        try {
            if (useProcessGroup && child.pid) {
                process.kill(-child.pid, signal)
            } else {
                child.kill(signal)
            }
        } catch {
            // child may already be gone
        }
    }
    process.on('SIGTERM', forward)
    process.on('SIGINT', forward)
    try {
        const settled = await settleDurableDelegate({
            child,
            wrapperPid: process.pid,
            useProcessGroup,
            // `runner start` exits after spawning start-sync; do not treat
            // that launcher exit as target failure (grandchild still connecting).
            detachedLauncher: args[0] === 'runner' && args[1] === 'start',
        })
        if (!settled.ready) {
            if (shutdownRequested) {
                // Stop was requested while the candidate was still connecting.
                // Do not clear the durable marker or relaunch the old runner.
                logger.debug('[UPGRADE] Shutdown during durable handoff; exiting without fallback')
                process.exit(0)
                return true
            }
            if (!settled.safeToFallback) {
                // Candidate may still hold or acquire the runner lock —
                // wait it out; do not clear the marker and start a second runner.
                logger.debug('[UPGRADE] Durable target still alive after failed handoff; waiting')
                await waitForDelegatedRunner(child).catch(() => undefined)
                return true
            }
            clearUpgradeTarget()
            logger.debug('[UPGRADE] Durable target never became ready; using current CLI')
            return false
        }
        process.exit(settled.exitCode)
        return true
    } catch (error) {
        if (shutdownRequested) {
            // Exit may not terminate (or may throw). Keep the durable marker
            // and do not relaunch the current CLI.
            logger.debug('[UPGRADE] Shutdown during durable handoff; exiting without fallback', error)
            process.exit(0)
            return true
        }
        clearUpgradeTarget()
        logger.debug('[UPGRADE] Durable target failed to spawn; using current CLI', error)
        return false
    } finally {
        process.off('SIGTERM', forward)
        process.off('SIGINT', forward)
    }
}

export async function runCli(): Promise<void> {
    captureInvokedCwd()
    const args = getCliArgs()

    if (args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
        printCliHelp()
        return
    }

    if (args[0] === '-v' || args[0] === '--version') {
        console.log(`hapi version: ${packageJson.version}`)
        return
    }

    // Hub-artifact binaries are runner-only (empty embedded web). Only redirect
    // systemd `runner start` / `start-sync` so `hapi hub` / doctor stay on the
    // general-purpose entrypoint.
    // Spawn (not spawnSync) and forward SIGTERM/SIGINT so KillMode=process still
    // stops the upgraded runner when systemd signals the wrapper PID.
    // During an authorized handoff the child is already the candidate binary —
    // do not bounce it back to a previous durable marker target.
    if (await maybeDelegateRunnerStart(args)) {
        return
    }

    if (args.length === 0) {
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
            console.error('Agent selection requires an interactive terminal. Run: hapi <agent> [options]')
            printCliHelp()
            process.exitCode = 1
            return
        }

        const { selectAgent } = await import('@/ui/selectAgent')
        const selection = await selectAgent()
        if (selection.type === 'exit') {
            process.exitCode = selection.exitCode
            return
        }
        args.push(selection.agent)
    }

    const { resolveCommand } = await import('./registry')
    const resolved = await resolveCommand(args)
    if (!resolved) {
        console.error(`Unknown ${args[0].startsWith('-') ? 'option' : 'command'}: ${args[0]}`)
        console.error('Run hapi to choose an agent, or use hapi <agent> [options]. See hapi --help.')
        process.exitCode = 1
        return
    }

    ensureLoopbackProxyBypass()
    const { isBunCompiled } = await import('@/projectPath')
    if (isBunCompiled()) {
        process.env.DEV = 'false'
    }

    const { command, context } = resolved

    // Once, before this process stamps anything: drop a parent's Cursor origin
    // unless this command is an intentional stamp consumer (mcp / display-links).
    // Static import from dependency-free cursorOriginEnv (not hapiSessionEnv):
    // that module pulls Configuration's module-scope mkdirSync(HAPI_HOME).
    const preserveDoctorOrigin = command.name === 'doctor' && context.commandArgs[0] === 'inline-media'
    if (!PRESERVE_CURSOR_ORIGIN_COMMANDS.has(command.name) && !preserveDoctorOrigin) {
        clearInheritedCursorOrigin()
    }

    if (command.requiresRuntimeAssets) {
        const { ensureRuntimeAssets } = await import('@/runtime/assets')
        await ensureRuntimeAssets()
        const { logger } = await import('@/ui/logger')
        logger.debug('Starting hapi CLI with args: ', args)
    }

    await command.run(context)
}
