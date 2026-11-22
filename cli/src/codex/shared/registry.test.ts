import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ home: '', auth: 'token', processes: new Map<number, string | undefined>() }));
vi.mock('@/configuration', () => ({ configuration: { get happyHomeDir() { return state.home; }, apiUrl: 'hub', get cliApiToken() { return state.auth; } } }));
vi.mock('@/utils/process', () => ({ isProcessAlive: (pid: number) => state.processes.has(pid), getProcessStartMarker: (pid: number) => state.processes.get(pid) }));
import { findAttachedBinding, findColdBinding, findRuntime, readRuntimes, runtimeAlive, runtimeAuthHash, runtimeMayBeAlive, saveRuntime, withThreadOwnership, type CodexRuntimeRecord } from './registry';

const directories: string[] = [];
afterEach(async () => { state.processes.clear(); state.auth = 'token'; await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture(): Promise<CodexRuntimeRecord> {
    const home = await mkdtemp(join(tmpdir(), 'hapi-owner-')); directories.push(home); state.home = join(home, 'hapi');
    return { id: 'owner', pid: 1111, marker: 'worker-start', serverPid: 2222, serverMarker: 'server-start', command: 'codex', args: [],
        codexHome: join(home, 'codex'), endpoint: 'unix://private', hub: 'hub', authHash: runtimeAuthHash(),
        sessions: { sid: { threadId: 'thread', namespace: 'ns', active: true } } };
}
describe('shared runtime ownership', () => {
    it('distinguishes PID reuse from an unknown generation and a live orphan engine', async () => {
        const owner = await fixture(); state.processes.set(1111, 'different-start');
        expect(runtimeAlive(owner)).toBe(false); expect(runtimeMayBeAlive(owner)).toBe(false);
        state.processes.set(1111, undefined); expect(runtimeMayBeAlive(owner)).toBe(true);
        state.processes.delete(1111); state.processes.set(2222, 'server-start'); expect(runtimeMayBeAlive(owner)).toBe(true);
        await saveRuntime(owner);
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {})).rejects.toThrow('orphaned');
    });
    it('protects one native store even across HAPI homes and scopes attach by authentication', async () => {
        const owner = await fixture(); state.processes.set(1111, owner.marker); await saveRuntime(owner);
        expect(await findRuntime('sid')).toMatchObject({ id: owner.id });
        state.auth = 'other'; expect(await findRuntime('sid')).toBeUndefined();
        state.home = join(directories[0], 'different-hapi');
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {})).rejects.toThrow('hapi resume sid');
        state.processes.clear(); expect(await withThreadOwnership(owner.codexHome, 'thread', 'new', async () => 'safe')).toBe('safe');
    });
    it('fails closed on corrupt records and unknown thread IDs after a creation timeout', async () => {
        const owner = await fixture(); owner.pendingCreations = ['unbound']; state.processes.set(1111, owner.marker); await saveRuntime(owner);
        await expect(withThreadOwnership(owner.codexHome, 'unknown-thread', 'new', async () => {})).rejects.toThrow('unconfirmed creation');
        const directory = join(owner.codexHome, 'hapi-runtime-owners'); await mkdir(directory, { recursive: true });
        await writeFile(join(directory, 'broken.json'), '{');
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {})).rejects.toThrow('Cannot verify');
    });
    it('readRuntimes({ strict: true }) fails closed on corrupt hub registry files', async () => {
        // Soft [] would let stopSession argv-sweep tree-kill shared wrappers (#1911).
        const owner = await fixture();
        const directory = join(state.home, 'codex-runtimes');
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, 'broken.json'), '{');
        expect(await readRuntimes()).toEqual([]);
        await expect(readRuntimes({ strict: true })).rejects.toThrow('Cannot verify');
    });
});

async function attachedFixture(): Promise<CodexRuntimeRecord> {
    const owner = await fixture();
    return { ...owner, kind: 'attached', command: '', serverPid: undefined, serverMarker: undefined,
        nativeEndpoint: 'unix:///private/engine.sock', attachedAt: Date.now() };
}
describe('external bridge ownership', () => {
    it('never permits owned cold resume of an attached thread, even after detach or worker death', async () => {
        const owner = await attachedFixture(); owner.sessions.sid.active = false; await saveRuntime(owner);
        expect(await findColdBinding(owner.codexHome, 'thread')).toBeUndefined();
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {})).rejects.toThrow('use hapi attach');
        expect(await withThreadOwnership(owner.codexHome, 'different', 'new', async () => 'independent')).toBe('independent');
    });
    it('rejects implicit migration of a detached owned binding into an attached view', async () => {
        const owner = await fixture(); owner.sessions.sid.active = false; await saveRuntime(owner);
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {}, undefined, 'attached')).rejects.toThrow('no automatic migration');
    });
    it('excludes a live or unverifiable attached generation across HAPI homes, but allows a dead worker to reattach', async () => {
        const owner = await attachedFixture(); state.processes.set(owner.pid, owner.marker); await saveRuntime(owner);
        state.home = join(directories[0], 'another-hapi');
        const attach = () => withThreadOwnership(owner.codexHome, 'thread', 'new', async () => 'ok', undefined, 'attached');
        await expect(attach()).rejects.toThrow('another Codex runtime');
        state.processes.set(owner.pid, undefined); await expect(attach()).rejects.toThrow('another Codex runtime');
        state.processes.clear(); expect(await attach()).toBe('ok');
        expect(runtimeMayBeAlive({ ...owner, serverPid: 9999 }, new Map([[9999, 'external']]))).toBe(false);
    });
    it('reattaches one stable view and only retires it after an explicit new-view reservation is saved', async () => {
        const owner = await attachedFixture(); owner.sessions.sid.active = false; await saveRuntime(owner);
        expect(await findAttachedBinding(owner.codexHome, 'thread')).toBe('sid');
        state.auth = 'other-namespace'; expect(await findAttachedBinding(owner.codexHome, 'thread')).toBeUndefined();
        state.auth = 'token';
        await saveRuntime({ ...owner, id: 'replacement', supersedes: 'sid', sessions: { fresh: { ...owner.sessions.sid } } });
        expect(await findAttachedBinding(owner.codexHome, 'thread')).toBe('fresh');
        expect(await findColdBinding(owner.codexHome, 'thread')).toBeUndefined();
    });
    it('fails closed if an attached record contains an owned process or executable', async () => {
        const owner = await attachedFixture(); await saveRuntime({ ...owner, serverPid: 2222 });
        await expect(readRuntimes({ strict: true })).rejects.toThrow('Cannot verify');
    });
});
