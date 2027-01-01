import { describe, expect, it } from 'bun:test'
import { RpcRegistry, rpcKey } from './rpcRegistry'

function fakeSocket(id: string) {
    return { id } as any
}

const SPAWN = 'spawn-happy-session'

/**
 * Upstream #3093 replaced the fork's first-wins `register` (returned a boolean,
 * refused to overwrite another socket's method) with last-write-wins plus a
 * `hasAccess` predicate re-asked on every lookup, and scoped the keys via
 * rpcKey(). The fork capitulated on 2026-12-31 (config/open-yields.yaml,
 * id: rpc-registry-first-wins), so the old first-wins assertions are gone
 * rather than merely adjusted -- they asserted the opposite rule.
 *
 * What remains fork-only is `hasMethod`, kept because authorization and
 * membership are now different questions: getSocketIdForMethod can return null
 * for an entry that still exists.
 */
describe('RpcRegistry', () => {
    it('last write wins: a second authorized socket takes the method', () => {
        const reg = new RpcRegistry()
        const key = rpcKey('machine', 'machine-1', SPAWN)
        reg.register(fakeSocket('sock-a'), key, () => true)
        reg.register(fakeSocket('sock-b'), key, () => true)
        expect(reg.getSocketIdForMethod(key)).toBe('sock-b')
    })

    it('refuses an unauthorized registration outright, leaving no entry', () => {
        const reg = new RpcRegistry()
        const key = rpcKey('machine', 'machine-1', SPAWN)
        reg.register(fakeSocket('sock-a'), key, () => false)
        expect(reg.hasMethod(key)).toBe(false)
        expect(reg.getSocketIdForMethod(key)).toBeNull()
    })

    it('stops resolving when access lapses, but keeps the entry', () => {
        const reg = new RpcRegistry()
        const key = rpcKey('session', 'session-1', SPAWN)
        let allowed = true
        reg.register(fakeSocket('sock-a'), key, () => allowed)
        expect(reg.getSocketIdForMethod(key)).toBe('sock-a')

        allowed = false
        expect(reg.getSocketIdForMethod(key)).toBeNull()
        // The registration itself is untouched -- this is the distinction
        // hasMethod exists to express.
        expect(reg.hasMethod(key)).toBe(true)
    })

    it('scopes keys so a session and a machine sharing an id do not collide', () => {
        const reg = new RpcRegistry()
        const asSession = rpcKey('session', 'same-id', SPAWN)
        const asMachine = rpcKey('machine', 'same-id', SPAWN)
        reg.register(fakeSocket('sock-session'), asSession, () => true)
        reg.register(fakeSocket('sock-machine'), asMachine, () => true)
        expect(reg.getSocketIdForMethod(asSession)).toBe('sock-session')
        expect(reg.getSocketIdForMethod(asMachine)).toBe('sock-machine')
    })

    it('releases a socket\'s methods on unregisterAll', () => {
        const reg = new RpcRegistry()
        const key = rpcKey('machine', 'machine-1', SPAWN)
        const a = fakeSocket('sock-a')
        reg.register(a, key, () => true)
        reg.unregisterAll(a)
        expect(reg.hasMethod(key)).toBe(false)

        reg.register(fakeSocket('sock-b'), key, () => true)
        expect(reg.getSocketIdForMethod(key)).toBe('sock-b')
    })
})
