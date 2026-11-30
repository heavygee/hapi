import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WindowsSessionJobs } from './windowsSessionJobs'

const disk = vi.hoisted(() => new Map<string, string>())
vi.mock('node:fs', () => ({
    readFileSync: (key: string) => {
        if (!disk.has(key)) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        return disk.get(key)
    },
    writeFileSync: (key: string, value: string) => disk.set(key, value),
    renameSync: (from: string, to: string) => disk.set(to, disk.get(from)!),
}))

const PID = 123
const MARKER = '2026-11-30T01:02:03.4567890Z'
const REUSED = '2026-11-30T01:02:03.4567900Z'

function setup() {
    let owner: string | null = null
    let counters: { total: number; active: number } | null = { total: 0, active: 0 }
    const job = {
        counts: vi.fn(() => counters),
        containsProcess: vi.fn((pid: number, marker?: string) => pid === PID && owner !== null && marker === owner),
        joinCurrentProcess: vi.fn(() => false),
        terminate: vi.fn(() => { counters = { total: 3, active: 0 }; return true }),
        close: vi.fn(),
    }
    const win = {
        createSessionJob: vi.fn(() => job),
        openSessionJob: vi.fn((): typeof job | null => job),
        readWindowsProcessIdentity: vi.fn(() => MARKER),
    }
    const reload = () => new WindowsSessionJobs(win, 'jobstate.json', vi.fn())
    const registry = reload()
    expect(registry.register(PID, registry.reserve()!, 'session-a')).toBe(MARKER)
    return { registry, reload, win, job, state(marker: string | null, counts: typeof counters) { owner = marker; counters = counts } }
}

beforeEach(() => disk.clear())

describe('Runner Windows Job evidence', () => {
    it('cannot use a pending empty or populated job without matching wrapper generation', () => {
        const { registry, state, job } = setup()
        expect(registry.observe(PID, MARKER)).toBe('unknown')
        state(REUSED, { total: 3, active: 0 })
        expect(registry.observe(PID, MARKER)).toBe('unknown')
        expect(registry.observe(PID, REUSED)).toBe('unknown')
        expect(job.terminate).not.toHaveBeenCalled()
    })

    it('tracks late descendants after wrapper exit and persists only generation-scoped full-tree proof', () => {
        const { registry, state, reload, win } = setup()
        state(MARKER, { total: 1, active: 1 })
        registry.refresh(PID)
        expect(registry.observe(PID, MARKER)).toBe('alive')
        state(null, { total: 3, active: 1 })
        expect(registry.observe(PID, MARKER)).toBe('alive')
        state(null, { total: 3, active: 0 })
        registry.refresh()
        win.openSessionJob.mockReturnValue(null)
        expect(reload().observe(PID, MARKER)).toBe('exited')
        expect(reload().observe(PID, REUSED)).toBe('unknown')
    })

    it('reopens only while the original wrapper can prove membership', () => {
        const { registry, state, reload, win } = setup()
        state(MARKER, { total: 2, active: 2 })
        registry.close()
        expect(reload().observe(PID, MARKER)).toBe('alive')
        state(REUSED, { total: 2, active: 0 })
        expect(reload().observe(PID, MARKER)).toBe('unknown')
        win.openSessionJob.mockReturnValue(null)
        expect(reload().observe(PID, MARKER)).toBe('unknown')
    })

    it('signalls the verified Job, not a PID, and honours the last-moment veto', async () => {
        const { registry, state, job } = setup()
        state(MARKER, { total: 2, active: 2 })
        registry.refresh()
        state(null, { total: 3, active: 1 })
        expect(await registry.stop(PID, MARKER, () => false)).toBe('unknown')
        expect(await registry.stop(PID, REUSED, () => true)).toBe('unknown')
        expect(job.terminate).not.toHaveBeenCalled()
        expect(await registry.stop(PID, MARKER, () => true)).toBe('exited')
        expect(job.terminate).toHaveBeenCalledTimes(1)
        expect(registry.generationsForSession('session-a')).toEqual([])
    })

    it('does not turn a failed accounting query into exit evidence or send a signal', async () => {
        const { registry, state, job } = setup()
        state(MARKER, null)
        expect(await registry.stop(PID, MARKER, () => true)).toBe('unknown')
        expect(job.terminate).not.toHaveBeenCalled()
    })
})
