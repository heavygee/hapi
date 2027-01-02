import { describe, expect, it, vi } from 'vitest'
import {
    chooseMuseaiPeerToolText,
    formatMuseaiPeerToolInstructions,
    museaiAssistantTextAfterLastUser,
    parseMuseaiPeerToolCalls,
    prependMuseaiPeerToolInstructions,
    runMuseaiPeerToolCalls,
    shouldOfferMuseaiPeerTools
} from './museaiPeerTools'

describe('shouldOfferMuseaiPeerTools', () => {
    it('offers peer tools on a cloud_muse turn and leaves slash commands alone', () => {
        expect(shouldOfferMuseaiPeerTools('cloud_muse', 'Tell the overseer the pairing decision')).toBe(true)
        expect(shouldOfferMuseaiPeerTools('cloud_muse', '/status')).toBe(false)
        expect(shouldOfferMuseaiPeerTools('cloud_muse', '  /mode local_coding')).toBe(false)
        expect(shouldOfferMuseaiPeerTools('local_coding', 'Tell the overseer the pairing decision')).toBe(false)
    })
})

describe('prependMuseaiPeerToolInstructions', () => {
    it('prepends the peer-tool instructions to a cloud_muse prompt', () => {
        const text = prependMuseaiPeerToolInstructions('cloud_muse', 'Ping the overseer')
        expect(text.startsWith(formatMuseaiPeerToolInstructions())).toBe(true)
        expect(text.endsWith('Ping the overseer')).toBe(true)
        expect(text).toContain('mcp__hapi__ping_peer')
        expect(text).toContain('spawn_peer')
        expect(text).toContain('archive_peer')
        expect(text).toContain('display_image')
        expect(text).not.toContain('spawn_peer and archive_peer are not available here')
    })

    it('leaves slash commands and local_coding prompts unchanged', () => {
        expect(prependMuseaiPeerToolInstructions('cloud_muse', '/status')).toBe('/status')
        expect(prependMuseaiPeerToolInstructions('local_coding', 'Ping the overseer')).toBe('Ping the overseer')
    })
})

describe('parseMuseaiPeerToolCalls', () => {
    it('reads allowed peer tool tags and keeps their order', () => {
        const text = [
            'I will look first.',
            '<muse_tool name="mcp__hapi__list_peers">{"limit": 5}</muse_tool>',
            '<muse_tool name="inspect_peer">{"sessionIdPrefix":"c88d8c52-f702-410a-97b3-c624ae86260a"}</muse_tool>',
            '<muse_tool name="mcp__hapi__ping_peer">{"sessionIdPrefix":"c88d8c52-f702-410a-97b3-c624ae86260a","message":"Pairing stays with G."}</muse_tool>'
        ].join('\n')
        expect(parseMuseaiPeerToolCalls(text)).toEqual([
            { name: 'list_peers', arguments: { limit: 5 }, error: null },
            { name: 'inspect_peer', arguments: { sessionIdPrefix: 'c88d8c52-f702-410a-97b3-c624ae86260a' }, error: null },
            {
                name: 'ping_peer',
                arguments: {
                    sessionIdPrefix: 'c88d8c52-f702-410a-97b3-c624ae86260a',
                    message: 'Pairing stays with G.'
                },
                error: null
            }
        ])
    })

    it('accepts spawn and archive calls, and rejects malformed or unknown calls', () => {
        const text = [
            '<muse_tool name="mcp__hapi__spawn_peer">{"directory":"/tmp","message":"go"}</muse_tool>',
            '<muse_tool name="archive_peer">{"sessionIdPrefix":"abc"}</muse_tool>',
            '<muse_tool name="mcp__hapi__ping_peer">{not json}</muse_tool>',
            '<muse_tool name="write_file">{"path":"x"}</muse_tool>'
        ].join('\n')
        const calls = parseMuseaiPeerToolCalls(text)
        expect(calls.map((call) => call.name)).toEqual(['spawn_peer', 'archive_peer', 'ping_peer', 'write_file'])
        expect(calls[0]?.error).toBeNull()
        expect(calls[1]?.error).toBeNull()
        expect(calls[2]?.error).toMatch(/JSON/)
        expect(calls[3]?.error).toMatch(/write_file/)
    })

    it('returns no calls when the reply has no tool tags', () => {
        expect(parseMuseaiPeerToolCalls('Yes, he does, and it is passed along now.')).toEqual([])
    })

    it('does not treat a truncated streamed tag as a complete call', () => {
        expect(parseMuseaiPeerToolCalls('<muse_tool name="mcp__h\n\n_Note: local tool tags are not executed in `cloud_muse` mode._\n')).toEqual([])
    })
})

describe('museaiAssistantTextAfterLastUser', () => {
    it('keeps assistant text from the current turn and ignores earlier tool tags', () => {
        const text = museaiAssistantTextAfterLastUser([
            { seq: 1, role: 'user', text: 'Earlier request' },
            { seq: 2, role: 'assistant', text: '<muse_tool name="mcp__hapi__ping_peer">{"sessionIdPrefix":"old","message":"stale"}</muse_tool>' },
            { seq: 3, role: 'user', text: 'List the other sessions.' },
            { seq: 4, role: 'assistant', text: 'Checking what I actually have access to here.' },
            { seq: 5, role: 'assistant', text: '<muse_tool name="mcp__hapi__list_peers">{"limit":30}</muse_tool>' }
        ])
        expect(text).toContain('Checking what I actually have access to here.')
        expect(text).toContain('<muse_tool name="mcp__hapi__list_peers">{"limit":30}</muse_tool>')
        expect(text).not.toContain('stale')
        expect(parseMuseaiPeerToolCalls(text)).toEqual([
            { name: 'list_peers', arguments: { limit: 30 }, error: null }
        ])
    })
})

describe('chooseMuseaiPeerToolText', () => {
    it('uses the side-chat reply when the streamed text cut the tool tag off', () => {
        const streamed = '<muse_tool name="mcp__h\n\n_Note: local tool tags are not executed in `cloud_muse` mode._\n'
        const history = [
            'Checking what I actually have access to here.',
            '<muse_tool name="mcp__hapi__list_peers">{"limit":30}</muse_tool>'
        ].join('\n\n')
        expect(chooseMuseaiPeerToolText(streamed, history)).toBe(history)
    })

    it('keeps a complete streamed tag instead of rereading history', () => {
        const streamed = '<muse_tool name="mcp__hapi__list_peers">{"limit":5}</muse_tool>'
        const history = '<muse_tool name="mcp__hapi__list_peers">{"limit":30}</muse_tool>'
        expect(chooseMuseaiPeerToolText(streamed, history)).toBe(streamed)
    })
})

describe('runMuseaiPeerToolCalls', () => {
    it('lists peers without asking, and reports a ping only after the hub accepts it', async () => {
        const list = vi.fn(async () => 'peer list')
        const inspect = vi.fn(async () => 'peer detail')
        const ping = vi.fn(async () => 'Accepted for peer-1')
        const approve = vi.fn(async () => true)
        const results = await runMuseaiPeerToolCalls(
            parseMuseaiPeerToolCalls([
                '<muse_tool name="mcp__hapi__list_peers">{}</muse_tool>',
                '<muse_tool name="mcp__hapi__ping_peer">{"sessionIdPrefix":"peer-1","message":"Decision recorded."}</muse_tool>'
            ].join('\n')),
            {
                permissionMode: 'default',
                callerSessionId: 'self-session',
                approve,
                listPeers: list,
                inspectPeer: inspect,
                pingPeer: ping
            }
        )
        expect(approve).toHaveBeenCalledTimes(1)
        expect(approve).toHaveBeenCalledWith('ping_peer', {
            sessionIdPrefix: 'peer-1',
            message: 'Decision recorded.'
        })
        expect(list).toHaveBeenCalledWith({ limit: 30, includeInactive: false, callerSessionId: 'self-session' })
        expect(ping).toHaveBeenCalledWith({
            sessionIdPrefix: 'peer-1',
            message: 'Decision recorded.',
            authenticatedSourceSessionId: 'self-session'
        })
        expect(results).toEqual([
            { name: 'list_peers', ok: true, text: 'peer list' },
            { name: 'ping_peer', ok: true, text: 'Accepted for peer-1' }
        ])
    })

    it('does not ping when approval is denied', async () => {
        const ping = vi.fn(async () => 'Accepted for peer-1')
        const results = await runMuseaiPeerToolCalls(
            parseMuseaiPeerToolCalls('<muse_tool name="ping_peer">{"sessionIdPrefix":"peer-1","message":"Hello"}</muse_tool>'),
            {
                permissionMode: 'default',
                callerSessionId: 'self-session',
                approve: async () => false,
                listPeers: async () => 'unused',
                inspectPeer: async () => 'unused',
                pingPeer: ping
            }
        )
        expect(ping).not.toHaveBeenCalled()
        expect(results).toEqual([
            { name: 'ping_peer', ok: false, text: 'ping_peer was not approved, so no message was sent.' }
        ])
    })

    it('inspects a peer without asking when the permission mode is Yolo', async () => {
        const inspect = vi.fn(async () => 'peer detail')
        const approve = vi.fn(async () => false)
        const results = await runMuseaiPeerToolCalls(
            parseMuseaiPeerToolCalls('<muse_tool name="mcp__hapi__inspect_peer">{"sessionIdPrefix":"peer-1"}</muse_tool>'),
            {
                permissionMode: 'yolo',
                callerSessionId: 'self-session',
                approve,
                listPeers: async () => 'unused',
                inspectPeer: inspect,
                pingPeer: async () => 'unused'
            }
        )
        expect(approve).not.toHaveBeenCalled()
        expect(inspect).toHaveBeenCalledWith({ sessionIdPrefix: 'peer-1', messageLimit: undefined })
        expect(results).toEqual([
            { name: 'inspect_peer', ok: true, text: 'peer detail' }
        ])
    })

    it('sends a ping without asking when the permission mode auto-approves it', async () => {
        const ping = vi.fn(async () => 'Accepted for peer-1')
        const approve = vi.fn(async () => false)
        await runMuseaiPeerToolCalls(
            parseMuseaiPeerToolCalls('<muse_tool name="ping_peer">{"sessionIdPrefix":"peer-1","message":"Hello","wake":true}</muse_tool>'),
            {
                permissionMode: 'yolo',
                callerSessionId: 'self-session',
                approve,
                listPeers: async () => 'unused',
                inspectPeer: async () => 'unused',
                pingPeer: ping
            }
        )
        expect(approve).not.toHaveBeenCalled()
        expect(ping).toHaveBeenCalledWith({
            sessionIdPrefix: 'peer-1',
            message: 'Hello',
            wake: true,
            authenticatedSourceSessionId: 'self-session'
        })
    })

    it('runs spawn_peer when the permission mode auto-approves it', async () => {
        const spawn = vi.fn(async () => 'Spawned peer-2')
        const results = await runMuseaiPeerToolCalls(
            parseMuseaiPeerToolCalls('<muse_tool name="spawn_peer">{"directory":"/tmp","message":"go"}</muse_tool>'),
            {
                permissionMode: 'yolo',
                callerSessionId: 'self-session',
                approve: async () => false,
                listPeers: async () => 'unused',
                inspectPeer: async () => 'unused',
                pingPeer: async () => 'unused',
                runTool: spawn
            }
        )
        expect(spawn).toHaveBeenCalledWith('spawn_peer', { directory: '/tmp', message: 'go' })
        expect(results).toEqual([
            { name: 'spawn_peer', ok: true, text: 'Spawned peer-2' }
        ])
    })

    it('does not spawn a peer when approval is denied', async () => {
        const spawn = vi.fn(async () => 'Spawned peer-2')
        const results = await runMuseaiPeerToolCalls(
            parseMuseaiPeerToolCalls('<muse_tool name="spawn_peer">{"directory":"/tmp","message":"go"}</muse_tool>'),
            {
                permissionMode: 'default',
                callerSessionId: 'self-session',
                approve: async () => false,
                listPeers: async () => 'unused',
                inspectPeer: async () => 'unused',
                pingPeer: async () => 'unused',
                runTool: spawn
            }
        )
        expect(spawn).not.toHaveBeenCalled()
        expect(results[0]?.ok).toBe(false)
        expect(results[0]?.text).toMatch(/spawn_peer/)
    })
})
