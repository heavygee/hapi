import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    maybeDelegateRunnerStart,
    settleDurableDelegate,
    spawnDurableUpgradeDelegate,
    waitForDelegatedRunner,
} from './runCli'
import {
    __setUpgradeTargetBaseDirForTests,
    readUpgradeTarget,
    writeUpgradeTarget,
} from '@/upgrade/upgradeTarget'
import type { ChildProcess, SpawnOptions } from 'node:child_process'

describe('waitForDelegatedRunner', () => {
    it('rejects on asynchronous spawn error so the marker can be cleared', async () => {
        const child = new EventEmitter() as EventEmitter & ChildProcess
        const pending = waitForDelegatedRunner(child)
        queueMicrotask(() => {
            child.emit('error', new Error('ENOENT'))
        })
        await expect(pending).rejects.toThrow(/ENOENT/)
    })

    it('resolves with the exit code on clean exit', async () => {
        const child = new EventEmitter() as EventEmitter & ChildProcess
        const pending = waitForDelegatedRunner(child)
        queueMicrotask(() => {
            child.emit('exit', 7, null)
        })
        await expect(pending).resolves.toBe(7)
    })

    it('resolves immediately when the child has already exited', async () => {
        const child = Object.assign(new EventEmitter(), {
            exitCode: 0,
            signalCode: null,
        }) as EventEmitter & ChildProcess
        await expect(waitForDelegatedRunner(child)).resolves.toBe(0)
    })
})

describe('settleDurableDelegate', () => {
    it('clears the path when the child exits before hubReadyAt', async () => {
        const child = Object.assign(new EventEmitter(), {
            pid: 4242,
            kill: vi.fn(),
        }) as EventEmitter & ChildProcess & { kill: ReturnType<typeof vi.fn> }
        const waitForExit = vi.fn(async () => 1)
        const waitForReady = vi.fn(async () => {
            await new Promise((r) => setTimeout(r, 20))
            return true
        })

        const settled = await settleDurableDelegate({
            child,
            wrapperPid: 1,
            useProcessGroup: false,
            waitForExit,
            waitForReady,
            killChild: vi.fn(async () => true),
            timeoutMs: 50,
        })
        expect(settled).toEqual({ ready: false, safeToFallback: true })
    })

    it('does not hang forever when the child ignores SIGTERM after readiness timeout', async () => {
        const child = Object.assign(new EventEmitter(), {
            pid: 4242,
            kill: vi.fn(),
        }) as EventEmitter & ChildProcess & { kill: ReturnType<typeof vi.fn> }
        const waitForExit = vi.fn(
            () => new Promise<number>(() => {
                // never resolves — wedged target
            }),
        )
        const waitForReady = vi.fn(async () => false)
        const killChild = vi.fn(async () => true)

        const settled = await settleDurableDelegate({
            child,
            wrapperPid: 1,
            useProcessGroup: false,
            waitForExit,
            waitForReady,
            killChild,
            timeoutMs: 10,
        })
        expect(settled).toEqual({ ready: false, safeToFallback: true })
        expect(killChild).toHaveBeenCalledWith(child, true)
    }, 10_000)

    it('refuses fallback when force-kill cannot stop the timed-out candidate', async () => {
        const child = Object.assign(new EventEmitter(), {
            pid: 4242,
            kill: vi.fn(),
        }) as EventEmitter & ChildProcess & { kill: ReturnType<typeof vi.fn> }
        const waitForExit = vi.fn(
            () => new Promise<number>(() => {
                // never resolves — wedged target
            }),
        )
        const waitForReady = vi.fn(async () => false)
        const killChild = vi.fn(async () => false)

        const settled = await settleDurableDelegate({
            child,
            wrapperPid: 1,
            useProcessGroup: false,
            waitForExit,
            waitForReady,
            killChild,
            timeoutMs: 10,
        })
        expect(settled).toEqual({ ready: false, safeToFallback: false })
    }, 10_000)

    it('returns the exit code after readiness is confirmed', async () => {
        const child = Object.assign(new EventEmitter(), {
            pid: 4242,
            kill: vi.fn(),
        }) as EventEmitter & ChildProcess & { kill: ReturnType<typeof vi.fn> }
        let resolveExit!: (code: number) => void
        const waitForExit = vi.fn(
            () => new Promise<number>((resolve) => {
                resolveExit = resolve
            }),
        )
        const waitForReady = vi.fn(async () => true)

        const pending = settleDurableDelegate({
            child,
            wrapperPid: 1,
            useProcessGroup: false,
            waitForExit,
            waitForReady,
        })
        await Promise.resolve()
        resolveExit(0)
        await expect(pending).resolves.toEqual({ ready: true, exitCode: 0 })
        expect(child.kill).not.toHaveBeenCalled()
    })

    it('for detached runner start, waits for launcher exit then grandchild hubReadyAt', async () => {
        const child = Object.assign(new EventEmitter(), {
            pid: 4242,
            kill: vi.fn(),
        }) as EventEmitter & ChildProcess & { kill: ReturnType<typeof vi.fn> }
        const waitForExit = vi.fn(async () => 0)
        const waitForReady = vi.fn(async () => true)
        const killChild = vi.fn(async () => true)

        const settled = await settleDurableDelegate({
            child,
            wrapperPid: 1,
            useProcessGroup: true,
            detachedLauncher: true,
            waitForExit,
            waitForReady,
            killChild,
            timeoutMs: 50,
        })
        expect(settled).toEqual({ ready: true, exitCode: 0 })
        expect(waitForExit).toHaveBeenCalledTimes(1)
        expect(waitForReady).toHaveBeenCalledWith(1, { timeoutMs: 50 })
        expect(killChild).not.toHaveBeenCalled()
    })

    it('for detached runner start, does not treat clean launcher exit alone as ready', async () => {
        const child = Object.assign(new EventEmitter(), {
            pid: 4242,
            kill: vi.fn(),
        }) as EventEmitter & ChildProcess & { kill: ReturnType<typeof vi.fn> }
        const waitForExit = vi.fn(async () => 0)
        const waitForReady = vi.fn(async () => false)
        const killChild = vi.fn(async () => true)

        const settled = await settleDurableDelegate({
            child,
            wrapperPid: 1,
            useProcessGroup: true,
            detachedLauncher: true,
            waitForExit,
            waitForReady,
            killChild,
            timeoutMs: 10,
            readState: async () => ({ pid: 999 }),
            isAlive: () => true,
        })
        expect(settled).toEqual({ ready: false, safeToFallback: false })
        // Grandchild may still be connecting — do not kill the process group.
        expect(killChild).not.toHaveBeenCalled()
    })

    it('for detached runner start, falls back when grandchild never claimed a live PID', async () => {
        const child = Object.assign(new EventEmitter(), {
            pid: 4242,
            kill: vi.fn(),
        }) as EventEmitter & ChildProcess & { kill: ReturnType<typeof vi.fn> }
        const settled = await settleDurableDelegate({
            child,
            wrapperPid: 1,
            useProcessGroup: true,
            detachedLauncher: true,
            waitForExit: vi.fn(async () => 0),
            waitForReady: vi.fn(async () => false),
            killChild: vi.fn(async () => true),
            timeoutMs: 10,
            readState: async () => null,
            isAlive: () => false,
        })
        expect(settled).toEqual({ ready: false, safeToFallback: true })
    })

    it('for detached runner start, fails closed on non-zero launcher exit', async () => {
        const child = Object.assign(new EventEmitter(), {
            pid: 4242,
            kill: vi.fn(),
        }) as EventEmitter & ChildProcess & { kill: ReturnType<typeof vi.fn> }
        const waitForExit = vi.fn(async () => 1)
        const waitForReady = vi.fn(async () => true)
        const killChild = vi.fn(async () => true)

        const settled = await settleDurableDelegate({
            child,
            wrapperPid: 1,
            useProcessGroup: true,
            detachedLauncher: true,
            waitForExit,
            waitForReady,
            killChild,
        })
        expect(settled).toEqual({ ready: false, safeToFallback: true })
        expect(waitForReady).not.toHaveBeenCalled()
        expect(killChild).not.toHaveBeenCalled()
    })
})

describe('spawnDurableUpgradeDelegate', () => {
    it('routes Windows .cmd durable targets through cross-spawn without shell:true', async () => {
        const spawnImpl = vi.fn(
            (_command: string, _args: string[], _options: SpawnOptions) =>
                ({ pid: 1 }) as ChildProcess,
        )
        const crossSpawnImpl = vi.fn(
            (_command: string, _args: string[], _options: SpawnOptions) =>
                ({ pid: 99 }) as ChildProcess,
        )
        const upgradePath = 'C:\\Users\\me\\AppData\\Roaming\\npm\\hapi.cmd'
        const workspaceRoot = 'C:\\work\\A & B'
        const args = ['runner', 'start-sync', '--workspace-root', workspaceRoot]

        await spawnDurableUpgradeDelegate(upgradePath, args, {
            platform: 'win32',
            spawnImpl: spawnImpl as never,
            crossSpawnImpl: crossSpawnImpl as never,
        })

        expect(spawnImpl).not.toHaveBeenCalled()
        expect(crossSpawnImpl).toHaveBeenCalledTimes(1)
        const [command, passedArgs, options] = crossSpawnImpl.mock.calls[0]!
        expect(command).toBe(upgradePath)
        expect(passedArgs).toEqual(args)
        expect(passedArgs[3]).toBe(workspaceRoot)
        expect(options.shell).toBeUndefined()
        expect(options.env?.HAPI_CLI_EXECUTABLE).toBe(upgradePath)
    })

    it('uses plain spawn for non-shim Windows executables', async () => {
        const spawnImpl = vi.fn(
            (_command: string, _args: string[], _options: SpawnOptions) =>
                ({ pid: 42 }) as ChildProcess,
        )
        const crossSpawnImpl = vi.fn(
            (_command: string, _args: string[], _options: SpawnOptions) =>
                ({ pid: 99 }) as ChildProcess,
        )
        const upgradePath = 'C:\\Users\\me\\.hapi\\artifacts\\hapi.exe'

        await spawnDurableUpgradeDelegate(upgradePath, ['runner', 'start'], {
            platform: 'win32',
            spawnImpl: spawnImpl as never,
            crossSpawnImpl: crossSpawnImpl as never,
        })

        expect(crossSpawnImpl).not.toHaveBeenCalled()
        expect(spawnImpl).toHaveBeenCalledTimes(1)
        const [, , options] = spawnImpl.mock.calls[0]!
        expect(options.shell).toBeUndefined()
    })

    it('asks a detached macOS durable runner to disclaim wrapper responsibility', async () => {
        const spawnImpl = vi.fn(
            (_command: string, _args: string[], _options: SpawnOptions) =>
                ({ pid: 7 }) as ChildProcess,
        )
        const upgradePath = '/Users/me/.hapi/bin/hapi-0.27.3-deadbeefdeadbeef'

        await spawnDurableUpgradeDelegate(upgradePath, ['runner', 'start-sync'], {
            platform: 'darwin',
            spawnImpl: spawnImpl as never,
            canDisclaimForChildren: () => true,
            env: { PATH: '/usr/bin' },
        })

        expect(spawnImpl).toHaveBeenCalledTimes(1)
        const [, , options] = spawnImpl.mock.calls[0]!
        expect(options.detached).toBe(true)
        expect(options.env?.HAPI_DISCLAIM_RESPONSIBILITY).toBe(String(process.pid))
        expect(options.env?.HAPI_CLI_EXECUTABLE).toBe(upgradePath)
    })

    it('does not leak an inherited macOS disclaim request when the wrapper cannot hand responsibility on', async () => {
        const spawnImpl = vi.fn(
            (_command: string, _args: string[], _options: SpawnOptions) =>
                ({ pid: 8 }) as ChildProcess,
        )

        await spawnDurableUpgradeDelegate('/Users/me/.hapi/bin/hapi', ['runner', 'start'], {
            platform: 'darwin',
            spawnImpl: spawnImpl as never,
            canDisclaimForChildren: () => false,
            env: {
                PATH: '/usr/bin',
                HAPI_DISCLAIM_RESPONSIBILITY: '1',
            },
        })

        const [, , options] = spawnImpl.mock.calls[0]!
        expect(options.env && 'HAPI_DISCLAIM_RESPONSIBILITY' in options.env).toBe(false)
    })

    it('raises RLIMIT_NOFILE before launching a compiled durable target from a low-limit wrapper', async () => {
        const spawnImpl = vi.fn(
            (_command: string, _args: string[], _options: SpawnOptions) =>
                ({ pid: 9 }) as ChildProcess,
        )
        const upgradePath = '/home/me/.hapi/bin/hapi-0.27.3-cafebabecafebabe'
        const args = ['runner', 'start-sync']

        await spawnDurableUpgradeDelegate(upgradePath, args, {
            platform: 'linux',
            spawnImpl: spawnImpl as never,
            canDisclaimForChildren: () => false,
            softLimit: 2560,
            hardLimit: 1048576,
        })

        expect(spawnImpl).toHaveBeenCalledTimes(1)
        const [command, passedArgs] = spawnImpl.mock.calls[0]!
        expect(command).toBe('/bin/sh')
        expect(passedArgs[0]).toBe('-c')
        expect(passedArgs[1]).toContain('ulimit -n')
        expect(passedArgs.slice(3)).toEqual([upgradePath, ...args])
    })
})

describe('maybeDelegateRunnerStart shutdown', () => {
    let home: string
    const prevHandoff = process.env.HAPI_DISABLE_VERSION_HANDOFF

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'hapi-delegate-stop-'))
        __setUpgradeTargetBaseDirForTests(home)
        delete process.env.HAPI_DISABLE_VERSION_HANDOFF
    })

    afterEach(() => {
        __setUpgradeTargetBaseDirForTests(null)
        rmSync(home, { recursive: true, force: true })
        vi.restoreAllMocks()
        if (prevHandoff === undefined) delete process.env.HAPI_DISABLE_VERSION_HANDOFF
        else process.env.HAPI_DISABLE_VERSION_HANDOFF = prevHandoff
    })

    it('NEGATIVE: SIGTERM during durable handoff must not clear the marker or fall back', async () => {
        const target = join(home, 'hapi-candidate')
        writeFileSync(target, '#!/bin/sh\ntrap "exit 0" TERM INT\nsleep 30\n')
        chmodSync(target, 0o755)
        writeUpgradeTarget({
            path: target,
            targetVersion: '99.0.0',
            targetCapabilities: ['runner-self-upgrade'],
        })

        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
        const captured: Partial<Record<'SIGTERM' | 'SIGINT', NodeJS.SignalsListener>> = {}
        const originalOn = process.on.bind(process)
        vi.spyOn(process, 'on').mockImplementation(((event: string, listener: NodeJS.SignalsListener) => {
            if (event === 'SIGTERM' || event === 'SIGINT') {
                captured[event] = listener
                return process
            }
            return originalOn(event, listener)
        }) as typeof process.on)

        const pending = maybeDelegateRunnerStart(['runner', 'start-sync'])
        const deadline = Date.now() + 2_000
        while (!captured.SIGTERM && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(captured.SIGTERM).toBeTypeOf('function')
        captured.SIGTERM?.('SIGTERM')

        await expect(pending).resolves.toBe(true)
        expect(exit).toHaveBeenCalledWith(0)
        expect(readUpgradeTarget()?.path).toBe(target)
        expect(existsSync(join(home, 'bin', '.hapi-upgrade-target'))).toBe(true)
    })
})
