import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
import { SyncEngine } from '../../sync/syncEngine'
import { RpcRegistry } from '../../socket/rpcRegistry'
import { createOverseerRoutes } from './overseer'
import type { WebAppEnv } from '../middleware/auth'

function buildApp(store: Store, namespace = 'default'): Hono<WebAppEnv> {
    const io = { of: () => ({ to: () => ({ emit: () => {}, timeout: () => ({ emit: () => {} }) }) }) } as never
    const engine = new SyncEngine(store, io, new RpcRegistry(), { broadcast: () => {} } as never)

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createOverseerRoutes(() => engine))
    return app
}

describe('overseer routes', () => {
    it('GET /overseer/identity returns Stage-2 identity + system prompt', async () => {
        const app = buildApp(new Store(':memory:'))
        const res = await app.request('/api/overseer/identity')
        expect(res.status).toBe(200)
        const body = await res.json() as {
            identity: { canDispatch: boolean; tools: unknown[] }
            systemPrompt: string
        }
        expect(body.identity.canDispatch).toBe(true)
        expect(body.identity.tools.length).toBe(12)
        expect(body.systemPrompt).toContain('Overseer')
    })

    it('POST /overseer/tools/record_disposition is gated off on the read-only HTTP surface (403)', async () => {
        const store = new Store(':memory:')
        const app = buildApp(store)
        const res = await app.request('/api/overseer/tools/record_disposition', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ itemId: 1, action: 'done' })
        })
        expect(res.status).toBe(403)
    })

    it('POST /overseer/tools/spawn_session is gated off on the read-only HTTP surface (403)', async () => {
        const app = buildApp(new Store(':memory:'))
        const res = await app.request('/api/overseer/tools/spawn_session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/x', message: 'hi' })
        })
        expect(res.status).toBe(403)
    })

    it('GET /overseer/voice returns prompt + backend descriptor', async () => {
        const app = buildApp(new Store(':memory:'))
        const res = await app.request('/api/overseer/voice')
        expect(res.status).toBe(200)
        const body = await res.json() as { systemPrompt: string; backends: unknown }
        expect(body.systemPrompt).toContain('Overseer')
        expect(Array.isArray(body.backends)).toBe(true)
    })

    it('POST /overseer/tools/query_events dispatches a read-only tool', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('r', { flavor: 'codex', path: '/tmp/web' }, null, 'default')
        store.events.insert({
            ts: Date.now(), sourceKind: 'worker', eventType: 'blocked', attentionCandidate: 1, severity: 4,
            summary: 'blocked event', relatedSessionId: session.id,
            payloadJson: JSON.stringify({ session: { project: 'web' } })
        })
        const app = buildApp(store)

        const res = await app.request('/api/overseer/tools/query_events', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ severityMin: 4 })
        })
        expect(res.status).toBe(200)
        const body = await res.json() as { tool: string; result: { events: Array<{ summary: string }> } }
        expect(body.tool).toBe('query_events')
        expect(body.result.events[0]?.summary).toBe('blocked event')
    })

    it('POST /overseer/tools/list_active_workers scopes to the JWT namespace', async () => {
        const store = new Store(':memory:')
        const def = store.sessions.getOrCreateSession('r-def', { flavor: 'codex', path: '/tmp/def', name: 'default-worker' }, null, 'default')
        const other = store.sessions.getOrCreateSession('r-other', { flavor: 'codex', path: '/tmp/other', name: 'other-worker' }, null, 'tenant-b')

        const defaultApp = buildApp(store, 'default')
        const defaultRes = await defaultApp.request('/api/overseer/tools/list_active_workers', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}'
        })
        expect(defaultRes.status).toBe(200)
        const defaultBody = await defaultRes.json() as { result: { workers: Array<{ sessionId: string }> } }
        expect(defaultBody.result.workers.map((w) => w.sessionId)).toEqual([def.id])

        const otherApp = buildApp(store, 'tenant-b')
        const otherRes = await otherApp.request('/api/overseer/tools/list_active_workers', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}'
        })
        expect(otherRes.status).toBe(200)
        const otherBody = await otherRes.json() as { result: { workers: Array<{ sessionId: string }> } }
        expect(otherBody.result.workers.map((w) => w.sessionId)).toEqual([other.id])
    })

    it('POST /overseer/tools rejects unknown tool (404) and bad args (400)', async () => {
        const app = buildApp(new Store(':memory:'))

        const unknown = await app.request('/api/overseer/tools/dispatch_now', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
        })
        expect(unknown.status).toBe(404)

        const bad = await app.request('/api/overseer/tools/explain_priority', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemId: -1 })
        })
        expect(bad.status).toBe(400)
    })

    it('POST /overseer/convo-turns persists a convo_turn event', async () => {
        const store = new Store(':memory:')
        const app = buildApp(store)
        const res = await app.request('/api/overseer/convo-turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ operatorText: 'who is blocked?', overseerText: 'peer-15 on CI auth' })
        })
        expect(res.status).toBe(200)
        const body = await res.json() as { event: { eventType: string; attentionCandidate: number } }
        expect(body.event.eventType).toBe('convo_turn')
        expect(body.event.attentionCandidate).toBe(0)
    })

    it('POST /overseer/convo-turns rejects an empty turn', async () => {
        const app = buildApp(new Store(':memory:'))
        const res = await app.request('/api/overseer/convo-turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ operatorText: '   ', overseerText: '' })
        })
        expect(res.status).toBe(400)
    })

    it('POST /overseer/convo-turns refuses tenant session-less and cross-ns writes (#360 P1)', async () => {
        const store = new Store(':memory:')
        const owner = store.sessions.getOrCreateSession(
            'owner-session-aaaaaaaa',
            { name: 'owner' },
            null,
            'default'
        )
        const tenantApp = buildApp(store, 'tenant-a')

        const sessionLess = await tenantApp.request('/api/overseer/convo-turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ operatorText: 'leak', overseerText: 'into owner history' })
        })
        expect(sessionLess.status).toBe(403)

        const crossNs = await tenantApp.request('/api/overseer/convo-turns', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                operatorText: 'attribute',
                overseerText: 'to owner session',
                relatedSessionId: owner.id
            })
        })
        expect(crossNs.status).toBe(403)

        expect(store.events.query({ eventType: 'convo_turn', limit: 10 }).events).toEqual([])
    })

    it('GET /overseer/brains reports profiles + a null active until one is set', async () => {
        const prev = process.env.OVERSEER_BRAIN_URL
        process.env.OVERSEER_BRAIN_URL = 'http://brain.test/v1'
        try {
            const app = buildApp(new Store(':memory:'))
            const res = await app.request('/api/overseer/brains')
            expect(res.status).toBe(200)
            const body = await res.json() as { profiles: Array<{ id: string }>; active: unknown }
            expect(body.profiles.some((p) => p.id === 'default')).toBe(true)
            expect(body.active).toBeNull()
        } finally {
            if (prev === undefined) delete process.env.OVERSEER_BRAIN_URL
            else process.env.OVERSEER_BRAIN_URL = prev
        }
    })

    it('PUT /overseer/brain/active rejects an unconfigured profile (400) and persists a known one', async () => {
        const prev = process.env.OVERSEER_BRAIN_URL
        process.env.OVERSEER_BRAIN_URL = 'http://brain.test/v1'
        try {
            const app = buildApp(new Store(':memory:'))

            const bad = await app.request('/api/overseer/brain/active', {
                method: 'PUT', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ profile: 'ghost' })
            })
            expect(bad.status).toBe(400)

            const ok = await app.request('/api/overseer/brain/active', {
                method: 'PUT', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ profile: 'default', model: 'main' })
            })
            expect(ok.status).toBe(200)
            const okBody = await ok.json() as { active: { profile: string; model: string | null } }
            expect(okBody.active).toEqual({ profile: 'default', model: 'main' })

            const get = await app.request('/api/overseer/brain/active')
            const getBody = await get.json() as { active: { profile: string; model: string | null } }
            expect(getBody.active).toEqual({ profile: 'default', model: 'main' })
        } finally {
            if (prev === undefined) delete process.env.OVERSEER_BRAIN_URL
            else process.env.OVERSEER_BRAIN_URL = prev
        }
    })

    it('PUT /overseer/brain/active persists across engine rebuilds on the same store', async () => {
        const prev = process.env.OVERSEER_BRAIN_URL
        process.env.OVERSEER_BRAIN_URL = 'http://brain.test/v1'
        try {
            const store = new Store(':memory:')
            const app = buildApp(store)
            await app.request('/api/overseer/brain/active', {
                method: 'PUT', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ profile: 'default', model: null })
            })
            const app2 = buildApp(store)
            const get = await app2.request('/api/overseer/brain/active')
            const body = await get.json() as { active: { profile: string; model: string | null } }
            expect(body.active).toEqual({ profile: 'default', model: null })
        } finally {
            if (prev === undefined) delete process.env.OVERSEER_BRAIN_URL
            else process.env.OVERSEER_BRAIN_URL = prev
        }
    })

    it('PUT /overseer/brain/active scopes the KV write to the JWT namespace', async () => {
        const prev = process.env.OVERSEER_BRAIN_URL
        process.env.OVERSEER_BRAIN_URL = 'http://brain.test/v1'
        try {
            const store = new Store(':memory:')
            store.settings.setActiveBrain({ profile: 'default', model: 'owner-main' }, 'default')

            const tenant = buildApp(store, 'tenant-a')
            const put = await tenant.request('/api/overseer/brain/active', {
                method: 'PUT', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ profile: 'default', model: 'tenant-model' })
            })
            expect(put.status).toBe(200)

            // Owner namespace must stay untouched; tenant writes its own KV key.
            expect(store.settings.getActiveBrain('default')).toEqual({
                profile: 'default',
                model: 'owner-main'
            })
            expect(store.settings.getActiveBrain('tenant-a')).toEqual({
                profile: 'default',
                model: 'tenant-model'
            })

            const owner = buildApp(store, 'default')
            const ownerGet = await owner.request('/api/overseer/brain/active')
            const ownerBody = await ownerGet.json() as { active: { profile: string; model: string | null } }
            expect(ownerBody.active).toEqual({ profile: 'default', model: 'owner-main' })
        } finally {
            if (prev === undefined) delete process.env.OVERSEER_BRAIN_URL
            else process.env.OVERSEER_BRAIN_URL = prev
        }
    })

    it('GET /overseer/brains clears a stale persisted profile that is no longer configured', async () => {
        const prevUrl = process.env.OVERSEER_BRAIN_URL
        const prevOpenAi = process.env.OVERSEER_BRAIN_PROFILE_OPENAI_URL
        process.env.OVERSEER_BRAIN_URL = 'http://brain.test/v1'
        delete process.env.OVERSEER_BRAIN_PROFILE_OPENAI_URL
        try {
            const store = new Store(':memory:')
            store.settings.setActiveBrain({ profile: 'openai', model: 'gpt-4o' })
            const app = buildApp(store)
            const res = await app.request('/api/overseer/brains')
            expect(res.status).toBe(200)
            const body = await res.json() as { active: unknown }
            expect(body.active).toBeNull()
            expect(store.settings.getActiveBrain()).toBeNull()
        } finally {
            if (prevUrl === undefined) delete process.env.OVERSEER_BRAIN_URL
            else process.env.OVERSEER_BRAIN_URL = prevUrl
            if (prevOpenAi === undefined) delete process.env.OVERSEER_BRAIN_PROFILE_OPENAI_URL
            else process.env.OVERSEER_BRAIN_PROFILE_OPENAI_URL = prevOpenAi
        }
    })
})
