import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { SessionJob } from '../runtime/windowsJobObject'

export type WindowsJobState = 'alive' | 'exited' | 'unknown'
export type WindowsJobReservation = { name: string; job: SessionJob }

type WindowsJobBinding = {
    pid: number
    marker: string
    name: string
    state: 'pending' | 'bound' | 'exited'
    sessionIds?: string[]
}

export interface WindowsJobAdapter {
    createSessionJob(name: string): SessionJob | null
    openSessionJob(name: string): SessionJob | null
    readWindowsProcessIdentity(pid: number): string | null
}

const generationKey = (pid: number, marker: string) => `${pid}:${marker}`
const validMarker = (marker: unknown): marker is string => typeof marker === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(marker)

function isBinding(value: unknown): value is WindowsJobBinding {
    if (!value || typeof value !== 'object') return false
    const row = value as Partial<WindowsJobBinding>
    return typeof row.pid === 'number' && Number.isInteger(row.pid) && row.pid > 0 && row.pid <= 0xffffffff
        && validMarker(row.marker) && typeof row.name === 'string'
        && /^Local\\hapi-session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.name)
        && (row.state === 'pending' || row.state === 'bound' || row.state === 'exited')
        && (row.sessionIds === undefined || (Array.isArray(row.sessionIds) && row.sessionIds.length <= 2
            && row.sessionIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512)))
}

/** Windows-only ownership, independent of root-PID and ordinary session-id tombstones. */
export class WindowsSessionJobs {
    private readonly entries = new Map<string, { binding: WindowsJobBinding; handle?: SessionJob }>()
    private dirty = false

    constructor(private readonly win: WindowsJobAdapter, private readonly path: string, private readonly log: (e: unknown) => void) {
        try {
            const rows: unknown = JSON.parse(readFileSync(path, 'utf8'))
            if (Array.isArray(rows)) {
                for (const binding of rows.filter(isBinding)) {
                    this.entries.set(generationKey(binding.pid, binding.marker), { binding })
                }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log(error)
        }
    }

    reserve(): WindowsJobReservation | null {
        const name = `Local\\hapi-session-${randomUUID()}`
        const job = this.win.createSessionJob(name)
        return job ? { name, job } : null
    }

    register(pid: number, reservation: WindowsJobReservation, requestedId?: string): string | null {
        const marker = this.win.readWindowsProcessIdentity(pid)
        if (!validMarker(marker)) {
            reservation.job.close()
            return null
        }
        const key = generationKey(pid, marker)
        // Never replace a generation with a second Job (including its exit proof).
        if (this.entries.has(key)) {
            reservation.job.close()
            return null
        }
        this.entries.set(key, {
            binding: { pid, marker, name: reservation.name, state: 'pending',
                ...(requestedId && requestedId.length <= 512 ? { sessionIds: [requestedId] } : {}), },
            handle: reservation.job,
        })
        this.dirty = true
        this.flush()
        return marker
    }

    tracks(pid: number, marker?: string): boolean {
        return validMarker(marker) && this.entries.has(generationKey(pid, marker))
    }

    associate(pid: number, marker: string, sessionId: string): void {
        const row = this.entries.get(generationKey(pid, marker))
        if (!row || row.binding.state !== 'bound' || !sessionId || sessionId.length > 512) return
        const ids = row.binding.sessionIds ??= []
        if (ids.length >= 2 || ids.includes(sessionId)) return
        ids.push(sessionId)
        this.dirty = true
        this.flush()
    }

    generationsForSession(sessionId: string): Array<{ pid: number; marker: string }> {
        const result: Array<{ pid: number; marker: string }> = []
        for (const { binding } of this.entries.values()) {
            if (binding.state !== 'exited' && binding.sessionIds?.includes(sessionId)) {
                result.push({ pid: binding.pid, marker: binding.marker })
            }
        }
        return result
    }

    ownsWrapper(pid: number, marker: string): boolean {
        return !!this.entries.get(generationKey(pid, marker))?.handle?.containsProcess(pid, marker)
    }

    observe(pid: number, marker: string): WindowsJobState {
        const row = this.entries.get(generationKey(pid, marker))
        if (!row) return 'unknown'
        const binding = row.binding
        if (binding.state === 'exited') return 'exited'
        if (!row.handle) {
            const reopened = this.win.openSessionJob(binding.name)
            // A persisted name is not a handle. Rebind only if the same root
            // generation still holds membership; a recreated name is unsafe.
            if (!reopened?.containsProcess(pid, marker)) {
                reopened?.close()
                return 'unknown'
            }
            row.handle = reopened
        }
        const job = row.handle
        if (!job) return 'unknown' // Lost name/ACL is not exit evidence.
        if (binding.state === 'pending') {
            // A newly created empty Job proves nothing. Check PID and FILETIME
            // against the same OS process handle before trusting any Job state.
            if (!job.containsProcess(pid, marker)) return 'unknown'
            binding.state = 'bound'
            this.dirty = true
        }
        const counts = job.counts()
        if (!counts || counts.total === 0) return 'unknown'
        if (counts.active > 0) return 'alive'
        binding.state = 'exited'
        job.close()
        row.handle = undefined
        this.dirty = true
        return 'exited'
    }

    async stop(pid: number, marker: string, canStop: () => boolean, timeoutMs = 5_000): Promise<WindowsJobState> {
        const state = this.observe(pid, marker)
        this.flush()
        if (state !== 'alive') return state
        if (!canStop()) return 'unknown'
        const row = this.entries.get(generationKey(pid, marker))
        if (!row?.handle?.terminate()) return 'unknown'
        const deadline = performance.now() + Math.max(0, timeoutMs)
        for (;;) {
            const current = this.observe(pid, marker)
            this.flush()
            if (current !== 'alive' || performance.now() >= deadline) return current
            await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(0, deadline - performance.now()))))
        }
    }

    refresh(pid?: number): void {
        for (const { binding } of this.entries.values()) {
            if (pid === undefined || binding.pid === pid) this.observe(binding.pid, binding.marker)
        }
        this.flush()
    }

    flush(): void {
        if (!this.dirty) return
        // Bound records may still own live processes, so never evict them just
        // because the root exited. Bound the historical proof, not live state.
        const exited = [...this.entries].filter(([, row]) => row.binding.state === 'exited')
        for (const [key] of exited.slice(0, Math.max(0, exited.length - 512))) this.entries.delete(key)
        const tmp = `${this.path}.${process.pid}.tmp`
        try {
            writeFileSync(tmp, JSON.stringify([...this.entries.values()].map(row => row.binding)), { mode: 0o600 })
            renameSync(tmp, this.path)
            this.dirty = false
        } catch (error) {
            this.log(error)
        }
    }

    close(): void {
        this.refresh()
        for (const row of this.entries.values()) {
            row.handle?.close()
            row.handle = undefined
        }
    }
}

export async function loadWindowsSessionJobs(path: string, log: (error: unknown) => void): Promise<WindowsSessionJobs | undefined> {
    if (process.platform !== 'win32' || !process.versions.bun) return undefined
    try {
        return new WindowsSessionJobs(await import('../runtime/windowsJobObject'), path, log)
    } catch (error) {
        log(error)
        return undefined
    }
}
