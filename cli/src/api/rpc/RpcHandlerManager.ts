/**
 * Generic RPC handler manager for session and machine clients
 * Manages RPC method registration and handler execution (no encryption).
 */

import { logger as defaultLogger } from '@/ui/logger'
import type { RpcHandler, RpcHandlerConfig, RpcHandlerMap, RpcRequest } from './types'
import type { Socket } from 'socket.io-client'

function safeJsonParse(value: string): unknown {
    try {
        return JSON.parse(value) as unknown
    } catch {
        return null
    }
}

function isAbortError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError')
}

export class RpcHandlerManager {
    private handlers: RpcHandlerMap = new Map()
    private readonly scopePrefix: string
    private readonly logger: (message: string, data?: any) => void
    private socket: Socket | null = null
    private registerRetryTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
    private registrationWaiters = new Map<string, {
        promise: Promise<void>
        resolve: () => void
        settled: boolean
    }>()
    /** While true, keepalive and reconnect must not reclaim methods (#288). */
    private registrationSuspended = false
    private readonly inFlightRequests = new Map<string, AbortController>()

    constructor(config: RpcHandlerConfig) {
        this.scopePrefix = config.scopePrefix
        this.logger = config.logger || ((msg, data) => defaultLogger.debug(msg, data))
    }

    registerHandler<TRequest = any, TResponse = any>(
        method: string,
        handler: RpcHandler<TRequest, TResponse>
    ): void {
        const prefixedMethod = this.getPrefixedMethod(method)

        this.handlers.set(prefixedMethod, handler)

        if (this.socket && !this.registrationSuspended) {
            this.emitRegister(prefixedMethod)
        }
    }

    async handleRequest(request: RpcRequest): Promise<string> {
        const requestId = request.requestId
        const abortController = requestId ? new AbortController() : null
        if (requestId && abortController) {
            this.inFlightRequests.get(requestId)?.abort()
            this.inFlightRequests.set(requestId, abortController)
        }

        try {
            const handler = this.handlers.get(request.method)
            if (!handler) {
                this.logger('[RPC] [ERROR] Method not found', { method: request.method })
                return JSON.stringify({ error: 'Method not found' })
            }

            const params = safeJsonParse(request.params)
            const result = await handler(params as any, abortController?.signal)
            return JSON.stringify(result)
        } catch (error) {
            if (isAbortError(error)) {
                return JSON.stringify({ error: 'Request aborted' })
            }

            const details = error instanceof Error
                ? { message: error.message, stack: error.stack }
                : { error: String(error) }
            this.logger('[RPC] [ERROR] Error handling request', details)
            return JSON.stringify({
                error: error instanceof Error ? error.message : 'Unknown error'
            })
        } finally {
            if (requestId && abortController && this.inFlightRequests.get(requestId) === abortController) {
                this.inFlightRequests.delete(requestId)
            }
        }
    }

    cancelRequest(requestId: string): boolean {
        const controller = this.inFlightRequests.get(requestId)
        if (!controller) {
            return false
        }

        controller.abort()
        return true
    }

    onSocketConnect(socket: Socket): void {
        this.socket = socket
        this.reregisterAll()
    }

    /**
     * Re-emit every known handler as `rpc-register`. Safe to call from
     * keepalive: hub registration is idempotent per socket, and this heals
     * fire-and-forget drops after hub restart without waiting for a full
     * reconnect (machine-alive can keep the row "active" while the registry
     * is empty).
     */
    /**
     * Resolves when every currently registered handler has been acknowledged
     * by the hub. Connect alone is not enough: ownership conflicts retry
     * asynchronously (#288).
     */
    async whenHandlersRegistered(timeoutMs: number): Promise<void> {
        const pending = [...this.handlers.keys()].map((method) => this.waiterFor(method).promise)
        if (pending.length === 0) {
            return
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new Error(`RPC handlers not acknowledged within ${timeoutMs}ms`))
            }, timeoutMs)
        })
        try {
            await Promise.race([Promise.all(pending), timeout])
        } finally {
            if (timer) clearTimeout(timer)
        }
    }

    /**
     * Drop hub ownership of every method this socket registered.
     * Version handoff must do this before the replacement waits for acks:
     * the hub refuses a second owner, and the old process will not exit
     * until the replacement writes hubReadyAt (#288).
     */
    releaseRegisteredMethods(): void {
        this.registrationSuspended = true
        const socket = this.socket
        if (!socket) {
            return
        }
        this.clearRegisterRetries()
        for (const method of this.handlers.keys()) {
            socket.emit('rpc-unregister', { method })
        }
    }

    /** End a handoff suspension and claim the methods again. */
    resumeRegistration(): void {
        this.registrationSuspended = false
        this.reregisterAll()
    }

    reregisterAll(): void {
        if (!this.socket || this.registrationSuspended) {
            return
        }
        this.clearRegisterRetries()
        for (const [prefixedMethod] of this.handlers) {
            this.emitRegister(prefixedMethod)
        }
    }

    onSocketDisconnect(): void {
        this.socket = null
        this.clearRegisterRetries()
        for (const controller of this.inFlightRequests.values()) {
            controller.abort()
        }
        this.inFlightRequests.clear()
    }

    getHandlerCount(): number {
        return this.handlers.size
    }

    hasHandler(method: string): boolean {
        const prefixedMethod = this.getPrefixedMethod(method)
        return this.handlers.has(prefixedMethod)
    }

    clearHandlers(): void {
        this.handlers.clear()
        this.clearRegisterRetries()
        this.logger('Cleared all RPC handlers')
    }

    private getPrefixedMethod(method: string): string {
        return `${this.scopePrefix}:${method}`
    }

    /**
     * Register with hub ack. If another socket still owns the method (reconnect
     * overlap), retry until accepted or this socket disconnects (#1473 Major).
     */
    private emitRegister(prefixedMethod: string, attempt = 0): void {
        if (this.registrationSuspended) {
            return
        }
        const socket = this.socket
        if (!socket) {
            return
        }
        const waiter = this.waiterFor(prefixedMethod)
        const onAck = (err: Error | null, response?: { registered?: boolean }) => {
            if (this.registrationSuspended || this.socket !== socket) {
                return
            }
            // No-ack emitters (unit mocks, older servers): treat as fire-and-forget ok.
            const registered = err
                ? false
                : response === undefined
                    ? true
                    : response.registered === true
            if (registered) {
                if (!waiter.settled) {
                    waiter.settled = true
                    waiter.resolve()
                }
                const pending = this.registerRetryTimers.get(prefixedMethod)
                if (pending) {
                    clearTimeout(pending)
                    this.registerRetryTimers.delete(prefixedMethod)
                }
                return
            }
            if (attempt >= 40) {
                this.logger('[RPC] register still busy after retries', { method: prefixedMethod })
                return
            }
            const delayMs = Math.min(250 * (attempt + 1), 2_000)
            const timer = setTimeout(() => {
                this.registerRetryTimers.delete(prefixedMethod)
                this.emitRegister(prefixedMethod, attempt + 1)
            }, delayMs)
            this.registerRetryTimers.set(prefixedMethod, timer)
        }

        const payload = { method: prefixedMethod }
        const withTimeout = typeof socket.timeout === 'function'
            ? socket.timeout(5_000)
            : socket
        withTimeout.emit('rpc-register', payload, onAck)
    }

    private waiterFor(prefixedMethod: string): {
        promise: Promise<void>
        resolve: () => void
        settled: boolean
    } {
        const existing = this.registrationWaiters.get(prefixedMethod)
        if (existing) {
            return existing
        }
        let resolve!: () => void
        const promise = new Promise<void>((done) => {
            resolve = done
        })
        const waiter = { promise, resolve, settled: false }
        this.registrationWaiters.set(prefixedMethod, waiter)
        return waiter
    }

    private clearRegisterRetries(): void {
        for (const timer of this.registerRetryTimers.values()) {
            clearTimeout(timer)
        }
        this.registerRetryTimers.clear()
    }
}

export function createRpcHandlerManager(config: RpcHandlerConfig): RpcHandlerManager {
    return new RpcHandlerManager(config)
}
