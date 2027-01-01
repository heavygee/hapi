import { describe, expect, it } from 'vitest'
import { AcpSdkBackend } from '@/agent/backends/acp'
import { createGrokbotBackend, grokbotDbusSessionBusOverlay, resolveGrokbotAcpCommand } from './grokbotBackend'

describe('resolveGrokbotAcpCommand', () => {
    it('defaults to grokbot-acp on PATH with no CLI args', () => {
        expect(resolveGrokbotAcpCommand({})).toEqual({ command: 'grokbot-acp', args: [] })
    })

    it('supports an absolute path override for a cloned checkout', () => {
        expect(resolveGrokbotAcpCommand({
            HAPI_GROKBOT_ACP_COMMAND: '/home/op/.grokbot-bridge/grokbot-acp'
        })).toEqual({ command: '/home/op/.grokbot-bridge/grokbot-acp', args: [] })
    })

    it('supports JSON args for a forked/patched adapter', () => {
        expect(resolveGrokbotAcpCommand({
            HAPI_GROKBOT_ACP_COMMAND: 'node',
            HAPI_GROKBOT_ACP_ARGS_JSON: '["/opt/grokbot-acp.mjs"]'
        })).toEqual({ command: 'node', args: ['/opt/grokbot-acp.mjs'] })
    })

    it('rejects malformed argument values', () => {
        expect(() => resolveGrokbotAcpCommand({ HAPI_GROKBOT_ACP_ARGS_JSON: 'not json' }))
            .toThrow('HAPI_GROKBOT_ACP_ARGS_JSON must be a JSON array of strings')
        expect(() => resolveGrokbotAcpCommand({ HAPI_GROKBOT_ACP_ARGS_JSON: '["ok", 1]' }))
            .toThrow('HAPI_GROKBOT_ACP_ARGS_JSON must be a JSON array of strings')
    })
})

describe('grokbotDbusSessionBusOverlay', () => {
    it('leaves an already-set DBUS_SESSION_BUS_ADDRESS untouched', () => {
        expect(grokbotDbusSessionBusOverlay({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/2000/bus' }))
            .toEqual({})
    })

    it('computes the real per-user default when unset', () => {
        const overlay = grokbotDbusSessionBusOverlay({})
        const uid = typeof process.getuid === 'function' ? process.getuid() : null
        if (uid === null) {
            expect(overlay).toEqual({})
        } else {
            expect(overlay).toEqual({ DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus` })
        }
    })
})

describe('createGrokbotBackend spawn configuration', () => {
    it('builds an AcpSdkBackend with elicitation forms enabled', () => {
        const backend = createGrokbotBackend({ PATH: '/usr/bin' })
        const options = (backend as unknown as {
            options: { env: Record<string, string | undefined>; flavor?: string; elicitationForm?: boolean }
        }).options

        expect(backend).toBeInstanceOf(AcpSdkBackend)
        expect(options.flavor).toBe('grokbot')
        expect(options.elicitationForm).toBe(true)
        expect(options.env.PATH).toBe('/usr/bin')
    })
})
