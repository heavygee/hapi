import { z } from 'zod'
import { rpcKey, type RpcRegistry } from '../../rpcRegistry'
import type { CliSocketWithData } from '../../socketTypes'
import type { AccessResult } from './types'

const rpcRegisterSchema = z.object({
    method: z.string().min(1)
})

const rpcUnregisterSchema = z.object({
    method: z.string().min(1)
})

export type RpcHandlersDeps = {
    rpcRegistry: RpcRegistry
    /** Session and machine the socket connected for, from its handshake. */
    sessionId: string | null
    machineId: string | null
    resolveSessionAccess: (sessionId: string) => AccessResult<unknown>
    resolveMachineAccess: (machineId: string) => AccessResult<unknown>
}

export function registerRpcHandlers(socket: CliSocketWithData, deps: RpcHandlersDeps): void {
    const { rpcRegistry, sessionId, machineId, resolveSessionAccess, resolveMachineAccess } = deps

    socket.on('rpc-register', (data: unknown, ack?: (response: { registered: boolean }) => void) => {
        const parsed = rpcRegisterSchema.safeParse(data)
        if (!parsed.success) {
            ack?.({ registered: false })
            return
        }
        // The CLI connects only after the hub has the row, so an unknown target is refused too.
        const { method } = parsed.data
        let registered = false
        if (sessionId) {
            const key = rpcKey('session', sessionId, method)
            rpcRegistry.register(socket, key, () => resolveSessionAccess(sessionId).ok)
            registered = registered || rpcRegistry.hasMethod(key)
        }
        if (machineId) {
            const key = rpcKey('machine', machineId, method)
            rpcRegistry.register(socket, key, () => resolveMachineAccess(machineId).ok)
            registered = registered || rpcRegistry.hasMethod(key)
        }
        // The ack is NOT optional decoration: RpcHandlerManager emits this with a
        // socket.io ack callback and rejects with "RPC handlers not acknowledged
        // within 30000ms" if it never fires. The runner's connectUntilRpcReady()
        // (#288) is gated on that, so a hub that registers correctly but stays
        // silent makes every runner FATAL after 30s and crash-loop under systemd.
        ack?.({ registered })
    })

    socket.on('rpc-unregister', (data: unknown) => {
        const parsed = rpcUnregisterSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        const { method } = parsed.data
        if (sessionId) {
            rpcRegistry.unregister(socket, rpcKey('session', sessionId, method))
        }
        if (machineId) {
            rpcRegistry.unregister(socket, rpcKey('machine', machineId, method))
        }
    })
}
