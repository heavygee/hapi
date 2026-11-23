import { describe, expect, it, vi } from 'vitest'
import { Future } from '@/utils/future'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { BaseLocalLauncher, type LocalLauncherOptions } from './BaseLocalLauncher'

function createLauncher(queue: MessageQueue2<string>) {
    const handlers = new Map<string, () => Promise<void>>()
    const launch = vi.fn(async (signal: AbortSignal) => {
        await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true })
        })
    })
    const options = {
        label: 'test-local',
        failureLabel: 'test-local failed',
        queue: queue as unknown as LocalLauncherOptions['queue'],
        rpcHandlerManager: {
            registerHandler: (method: string, handler: () => Promise<void>) => {
                handlers.set(method, handler)
            }
        } as unknown as LocalLauncherOptions['rpcHandlerManager'],
        launch,
        sendFailureMessage: vi.fn(),
        recordLocalLaunchFailure: vi.fn()
    }
    const launcher = new BaseLocalLauncher(options)
    return { launcher, handlers, launch }
}

async function startedLauncher(queue: MessageQueue2<string>) {
    const { launcher, handlers, launch } = createLauncher(queue)
    const runPromise = launcher.run()
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1))
    return { launcher, handlers, launch, runPromise }
}

type Handler = () => Promise<void> | void

function createHarness(opts?: { queueSize?: number }) {
    const handlers = new Map<string, Handler>()
    let onMessage: ((...args: unknown[]) => void) | null = null
    let size = opts?.queueSize ?? 0
    const abortLog: AbortSignal[] = []

    const queue = {
        size: () => size,
        reset: () => {
            size = 0
        },
        setOnMessage: (callback: ((...args: unknown[]) => void) | null) => {
            onMessage = callback
        },
        push: () => {
            size += 1
            onMessage?.('follow-up', {})
        }
    }

    const rpcHandlerManager = {
        registerHandler: (method: string, handler: Handler) => {
            handlers.set(method, handler)
        }
    }

    return {
        handlers,
        queue,
        rpcHandlerManager,
        abortLog,
        launchStarted: new Future<void>(),
        finishLaunch: new Future<void>(),
        async launch(signal: AbortSignal) {
            abortLog.push(signal)
            this.launchStarted.resolve(undefined)
            await new Promise<void>((resolve) => {
                if (signal.aborted) {
                    resolve()
                    return
                }
                const onAbort = () => resolve()
                signal.addEventListener('abort', onAbort, { once: true })
                void this.finishLaunch.promise.then(() => {
                    signal.removeEventListener('abort', onAbort)
                    resolve()
                })
            })
        }
    }
}

describe('BaseLocalLauncher Abort queue preservation', () => {
    it('keeps pending queued messages with localIds/order/mode intact across Abort (switch to remote)', async () => {
        const queue = new MessageQueue2<string>((mode) => mode)
        const { handlers, runPromise } = await startedLauncher(queue)

        queue.push('A', 'mode-a', 'id-a')
        queue.push('B', 'mode-a', 'id-b')

        const abort = handlers.get(RPC_METHODS.Abort)
        expect(abort).toBeDefined()
        await abort!()
        await runPromise

        expect(queue.size()).toBe(2)
        expect(queue.pendingLocalIds()).toEqual(['id-a', 'id-b'])
        const first = await queue.waitForMessagesAndGetAsString()
        expect(first?.items).toEqual([{ message: 'A', localId: 'id-a' }, { message: 'B', localId: 'id-b' }])
    })

    it('preserves the queue across repeated Abort', async () => {
        const queue = new MessageQueue2<string>((mode) => mode)
        const { handlers, runPromise } = await startedLauncher(queue)

        queue.push('A', 'mode-a', 'id-a')

        const abort = handlers.get(RPC_METHODS.Abort)!
        await abort()
        await abort()
        await runPromise

        expect(queue.pendingLocalIds()).toEqual(['id-a'])
    })

    it('preserves the queue across exit (control: exit never reset the queue)', async () => {
        const queue = new MessageQueue2<string>((mode) => mode)
        const { launcher, runPromise } = await startedLauncher(queue)

        queue.push('A', 'mode-a', 'id-a')
        launcher.control.requestExit()
        await runPromise

        expect(queue.pendingLocalIds()).toEqual(['id-a'])
    })

    it('does not abort the local process when a hub message arrives mid-launch', async () => {
        const harness = createHarness()
        const launcher = new BaseLocalLauncher({
            label: 'local',
            failureLabel: 'failed',
            queue: harness.queue,
            rpcHandlerManager: harness.rpcHandlerManager,
            launch: (signal) => harness.launch(signal),
            sendFailureMessage: () => {},
            recordLocalLaunchFailure: () => {}
        })

        const runPromise = launcher.run()
        await harness.launchStarted.promise
        harness.queue.push()

        expect(harness.abortLog[0]?.aborted).toBe(false)

        harness.finishLaunch.resolve(undefined)
        await expect(runPromise).resolves.toBe('switch')
        expect(harness.queue.size()).toBe(1)
    })

    it('still switches immediately when messages are already queued before launch', async () => {
        const harness = createHarness({ queueSize: 1 })
        const launch = vi.fn(async () => {})
        const launcher = new BaseLocalLauncher({
            label: 'local',
            failureLabel: 'failed',
            queue: harness.queue,
            rpcHandlerManager: harness.rpcHandlerManager,
            launch,
            sendFailureMessage: () => {},
            recordLocalLaunchFailure: () => {}
        })

        await expect(launcher.run()).resolves.toBe('switch')
        expect(launch).not.toHaveBeenCalled()
    })

    // RESTATED (absorb 9a4822484). This was 'keeps Abort RPC abort-and-reset
    // behavior' and asserted queue.size() === 0. The merge-base reset the queue in
    // doAbort and the fork inherited that; upstream has since removed the reset
    // deliberately — a plain Stop in local mode means "switch to remote", and the
    // queue is shared with the remote launcher that takes over, so dropping it
    // loses messages the operator already sent. The fork made no competing edit
    // here, it simply never changed base, and upstream covers the new contract
    // with three tests ('keeps pending queued messages … across Abort',
    // 'preserves the queue across repeated Abort', 'preserves the queue across
    // exit'). Kept this test for its still-valid assertion that Abort really does
    // abort the process, with the queue expectation moved to the live contract.
    it('aborts the process via the Abort RPC and preserves the queue for the remote launcher', async () => {
        const harness = createHarness()
        const launcher = new BaseLocalLauncher({
            label: 'local',
            failureLabel: 'failed',
            queue: harness.queue,
            rpcHandlerManager: harness.rpcHandlerManager,
            launch: (signal) => harness.launch(signal),
            sendFailureMessage: () => {},
            recordLocalLaunchFailure: () => {}
        })

        const runPromise = launcher.run()
        await harness.launchStarted.promise
        harness.queue.push()
        await harness.handlers.get(RPC_METHODS.Abort)?.()
        harness.finishLaunch.resolve(undefined)

        await expect(runPromise).resolves.toBe('switch')
        expect(harness.abortLog[0]?.aborted).toBe(true)
        expect(harness.queue.size()).toBe(1)
    })

    it('keeps Switch RPC abort-and-keep-queue behavior', async () => {
        const harness = createHarness()
        const launcher = new BaseLocalLauncher({
            label: 'local',
            failureLabel: 'failed',
            queue: harness.queue,
            rpcHandlerManager: harness.rpcHandlerManager,
            launch: (signal) => harness.launch(signal),
            sendFailureMessage: () => {},
            recordLocalLaunchFailure: () => {}
        })

        const runPromise = launcher.run()
        await harness.launchStarted.promise
        harness.queue.push()
        await harness.handlers.get(RPC_METHODS.Switch)?.()
        harness.finishLaunch.resolve(undefined)

        await expect(runPromise).resolves.toBe('switch')
        expect(harness.abortLog[0]?.aborted).toBe(true)
        expect(harness.queue.size()).toBe(1)
    })

    it('exits when the local process finishes with an empty queue', async () => {
        const harness = createHarness()
        const launcher = new BaseLocalLauncher({
            label: 'local',
            failureLabel: 'failed',
            queue: harness.queue,
            rpcHandlerManager: harness.rpcHandlerManager,
            launch: (signal) => harness.launch(signal),
            sendFailureMessage: () => {},
            recordLocalLaunchFailure: () => {}
        })

        const runPromise = launcher.run()
        await harness.launchStarted.promise
        harness.finishLaunch.resolve(undefined)
        await expect(runPromise).resolves.toBe('exit')
    })
})
