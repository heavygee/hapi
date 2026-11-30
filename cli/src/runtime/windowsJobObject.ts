/** Win32 Job handles are loaded lazily by the Runner and its Windows child entry point. */
import { dlopen, FFIType as T, ptr } from 'bun:ffi'

const PROCESS_TERMINATE = 0x0001
const PROCESS_SET_QUOTA = 0x0100
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const JOB_OBJECT_ASSIGN_PROCESS = 0x0001
const JOB_OBJECT_QUERY = 0x0004
const JOB_OBJECT_TERMINATE = 0x0008
const BASIC_ACCOUNTING_INFORMATION = 1
const ERROR_ALREADY_EXISTS = 183
const FILETIME_EPOCH = 116_444_736_000_000_000n

const { symbols: win } = dlopen('kernel32.dll', {
    CreateJobObjectW: { args: [T.ptr, T.ptr], returns: T.ptr },
    OpenJobObjectW: { args: [T.u32, T.i32, T.ptr], returns: T.ptr },
    CloseHandle: { args: [T.ptr], returns: T.i32 },
    GetLastError: { args: [], returns: T.u32 },
    AssignProcessToJobObject: { args: [T.ptr, T.ptr], returns: T.i32 },
    IsProcessInJob: { args: [T.ptr, T.ptr, T.ptr], returns: T.i32 },
    QueryInformationJobObject: { args: [T.ptr, T.i32, T.ptr, T.u32, T.ptr], returns: T.i32 },
    TerminateJobObject: { args: [T.ptr, T.u32], returns: T.i32 },
    OpenProcess: { args: [T.u32, T.i32, T.u32], returns: T.ptr },
    GetProcessTimes: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
})

type NativeHandle = NonNullable<ReturnType<typeof win.OpenProcess>>

export type SessionJob = {
    counts(): { total: number; active: number } | null
    containsProcess(pid: number, expectedMarker?: string): boolean
    joinCurrentProcess(): boolean
    terminate(): boolean
    close(): void
}

function namedJob(name: string): Buffer | null {
    // Internal names are random, session-local, and never constructed from a user PID.
    if (!/^Local\\hapi-session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name)) return null
    return Buffer.from(name + '\0', 'utf16le')
}

function openProcess(pid: number, access: number): NativeHandle | null {
    return Number.isInteger(pid) && pid > 0 && pid <= 0xffffffff ? win.OpenProcess(access, 0, pid) : null
}

function readMarker(processHandle: NativeHandle): string | null {
    const times = Buffer.alloc(32)
    if (!win.GetProcessTimes(processHandle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) return null
    const ticks = times.readBigUInt64LE() - FILETIME_EPOCH
    if (ticks < 0n) return null
    // Match Win32_Process.CreationDate: CIM truncates FILETIME to microseconds.
    const date = new Date(Number(ticks / 10_000n)).toISOString()
    return date.slice(0, -1) + String((ticks % 10_000n) / 10n).padStart(3, '0') + '0Z'
}

export function readWindowsProcessIdentity(pid: number): string | null {
    const processHandle = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION)
    if (!processHandle) return null
    try { return readMarker(processHandle) } finally { win.CloseHandle(processHandle) }
}

function useHandle(initial: NativeHandle): SessionJob {
    let handle: NativeHandle | null = initial
    const counts = () => {
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: 4x LARGE_INTEGER, then 4x DWORD.
        const accounting = Buffer.alloc(48)
        if (!handle || !win.QueryInformationJobObject(handle, BASIC_ACCOUNTING_INFORMATION, ptr(accounting), accounting.length, null)) return null
        return { total: accounting.readUInt32LE(36), active: accounting.readUInt32LE(40) }
    }
    return {
        counts,
        containsProcess(pid, expectedMarker) {
            if (!handle) return false
            const proc = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION)
            if (!proc) return false
            try {
                const result = Buffer.alloc(4)
                return !!win.IsProcessInJob(proc, handle, ptr(result)) && result.readInt32LE() !== 0
                    && (expectedMarker === undefined || readMarker(proc) === expectedMarker)
            } finally { win.CloseHandle(proc) }
        },
        joinCurrentProcess() {
            if (!handle) return false
            const proc = openProcess(process.pid, PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION)
            if (!proc) return false
            try {
                return !!win.AssignProcessToJobObject(handle, proc)
            } finally { win.CloseHandle(proc) }
        },
        terminate: () => !!handle && !!win.TerminateJobObject(handle, 1),
        close() {
            if (!handle) return
            win.CloseHandle(handle)
            handle = null
        },
    }
}

export function createSessionJob(name: string): SessionJob | null {
    const encoded = namedJob(name)
    if (!encoded) return null
    const handle = win.CreateJobObjectW(null, ptr(encoded))
    if (!handle) return null
    if (win.GetLastError() === ERROR_ALREADY_EXISTS) {
        win.CloseHandle(handle)
        return null
    }
    // Closed Runner handles must not terminate detached sessions. Do not set
    // KILL_ON_JOB_CLOSE, BREAKAWAY_OK or SILENT_BREAKAWAY_OK on this job.
    return useHandle(handle)
}

export function openSessionJob(name: string, forChild = false): SessionJob | null {
    const encoded = namedJob(name)
    if (!encoded) return null
    const access = forChild ? JOB_OBJECT_ASSIGN_PROCESS : JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE
    const handle = win.OpenJobObjectW(access, 0, ptr(encoded))
    return handle ? useHandle(handle) : null
}
