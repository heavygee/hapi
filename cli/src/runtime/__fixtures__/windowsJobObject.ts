import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { createSessionJob, openSessionJob, readWindowsProcessIdentity } from '../windowsJobObject'
import { WINDOWS_SESSION_JOB_ENV, joinWindowsSessionJobAtEntry, windowsSessionWrapperMarker } from '../windowsJobEntry'

const fixture = process.argv[1]
const [role, name, inheritedName] = process.argv.slice(2)

function start(role: string, ...args: string[]): ChildProcess {
    return spawn(process.execPath, [fixture, role, ...args], { detached: true, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
}

async function readPid(child: ChildProcess): Promise<number> {
    const signal = AbortSignal.timeout(8_000)
    const chunks = await once(child.stdout!, 'data', { signal })
    const pid = Number(String(chunks[0]).trim())
    assert.ok(Number.isSafeInteger(pid) && pid > 0, `invalid fixture PID: ${chunks}`)
    return pid
}

if (role === 'grandchild') {
    setTimeout(() => {}, 25_000)
} else if (role === 'member' || role === 'keeper') {
    process.env[WINDOWS_SESSION_JOB_ENV] = name
    process.argv.push('--started-by', 'runner')
    await joinWindowsSessionJobAtEntry()
    const marker = windowsSessionWrapperMarker()
    assert.ok(marker)
    assert.equal(marker, readWindowsProcessIdentity(process.pid))
    assert.equal(process.env[WINDOWS_SESSION_JOB_ENV], undefined)
    const child = start('grandchild')
    console.log(child.pid)
    child.stdout?.destroy()
    child.unref()
    if (role === 'keeper') setTimeout(() => {}, 20_000)
} else if (role === 'runner-owner') {
    const job = createSessionJob(name)
    assert.ok(job)
    const wrapper = start('keeper', name)
    console.log(await readPid(wrapper))
    await Bun.sleep(20_000)
    job.close()
} else if (role === 'nested') {
    const parent = openSessionJob(inheritedName, true)
    assert.ok(parent && parent.joinCurrentProcess())
    parent.close()
    const child = start('member', name)
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(8_000) })
    console.log(await readPid(child))
    assert.deepEqual(await exited, [0, null])
} else if (name === 'crash') {
    const jobName = `Local\\hapi-session-${randomUUID()}`
    const owner = start('runner-owner', jobName)
    const exited = once(owner, 'exit', { signal: AbortSignal.timeout(8_000) })
    try {
        const grandchildPid = await readPid(owner)
        assert.ok(owner.kill(), 'only the fixture Runner owner is stopped')
        await exited
        const recovered = openSessionJob(jobName)
        assert.ok(recovered?.containsProcess(grandchildPid), 'recover membership after an actual owner process exit')
        recovered?.close()
    } finally {
        owner.kill()
        const recovered = openSessionJob(jobName)
        recovered?.terminate()
        recovered?.close()
    }
} else {
    const scenario = name ?? 'ordinary'
    const jobName = `Local\\hapi-session-${randomUUID()}`
    const parentName = `Local\\hapi-session-${randomUUID()}`
    const job = createSessionJob(jobName)
    assert.ok(job)
    const outer = scenario === 'nested' ? createSessionJob(parentName) : null
    assert.ok(scenario !== 'nested' || outer)
    const control = start('grandchild')
    let root: ChildProcess | undefined
    try {
        assert.deepEqual(job.counts(), { total: 0, active: 0 })
        assert.equal(createSessionJob(jobName), null, 'an existing object must not be claimed by create')
        const recovery = scenario === 'recovery'
        root = scenario === 'nested' ? start('nested', jobName, parentName) : start(recovery ? 'keeper' : 'member', jobName)
        const rootExit = recovery ? null : once(root, 'exit', { signal: AbortSignal.timeout(8_000) })
        const grandchildPid = await readPid(root)
        if (rootExit) assert.deepEqual(await rootExit, [0, null])
        const counts = job.counts()
        assert.equal(counts?.active, recovery ? 2 : 1, 'grandchild stays in the Job independently of wrapper exit')
        assert.ok((counts?.total ?? 0) >= 2)
        assert.ok(job.containsProcess(grandchildPid))
        assert.ok(!job.containsProcess(control.pid!))
        assert.match(readWindowsProcessIdentity(grandchildPid) ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/)
        if (recovery) job.close()
        const reopened = openSessionJob(jobName)
        assert.ok(reopened && reopened.containsProcess(grandchildPid), 'a live wrapper holding the Job handle allows Runner recovery')
        try {
            assert.ok(reopened.terminate())
            const deadline = performance.now() + 5000
            while (reopened.counts()?.active !== 0 && performance.now() < deadline) await Bun.sleep(25)
            assert.equal(reopened.counts()?.active, 0)
            assert.ok(readWindowsProcessIdentity(control.pid!), 'terminating a Job must not kill the unrelated fixture process')
        } finally {
            reopened.close()
        }
    } finally {
        const pending = openSessionJob(jobName)
        pending?.terminate()
        pending?.close()
        outer?.terminate()
        outer?.close()
        root?.kill()
        control.kill()
        job.close()
    }
}
