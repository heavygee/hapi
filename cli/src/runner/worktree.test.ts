import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorktree, removeWorktree } from './worktree';

const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, args: string[]) {
    execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'], env: gitEnv });
}

describe('createWorktree', () => {
    const roots: string[] = [];

    afterEach(() => {
        while (roots.length > 0) {
            const root = roots.pop();
            if (root) {
                rmSync(root, { recursive: true, force: true });
            }
        }
    });

    it('creates an isolated linked worktree with its own branch', async () => {
        const main = mkdtempSync(join(tmpdir(), 'hapi-wt-main-'));
        roots.push(main);
        git(main, ['init']);
        writeFileSync(join(main, 'README'), 'x\n');
        git(main, ['add', 'README']);
        git(main, ['commit', '-m', 'init']);

        const result = await createWorktree({ basePath: main, nameHint: 'peer-feature' });
        expect(result.ok).toBe(true);
        if (!result.ok) {
            return;
        }

        roots.push(join(dirname(main), `${basename(main)}-worktrees`));
        expect(result.info.worktreePath).not.toBe(main);
        expect(result.info.basePath).toBe(main);

        const removed = await removeWorktree({
            repoRoot: result.info.basePath,
            worktreePath: result.info.worktreePath,
        });
        expect(removed.ok).toBe(true);
    });

    // Added from upstream's independently-authored worktree.test.ts (add/add
    // conflict). No test names overlap, so both sets are kept.

    it('refuses a worktree directory outside the workspace roots before creating it', async () => {
        const parent = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-worktree-roots-')))
        const repo = join(parent, 'repo')
        const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' }
        try {
            execFileSync('git', ['init', repo], { stdio: 'ignore', env })
            writeFileSync(join(repo, 'README'), 'x\n')
            execFileSync('git', ['add', 'README'], { cwd: repo, stdio: 'ignore', env })
            execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore', env })
            const checked: string[] = []
            const result = await createWorktree({
                basePath: repo,
                allowsPath: async (path) => { checked.push(path); return path.startsWith(repo + '/') || path === repo }
            })
            expect(result.ok).toBe(false)
            expect(checked).toEqual([join(parent, 'repo-worktrees')])
            expect(existsSync(join(parent, 'repo-worktrees'))).toBe(false)
        } finally {
            rmSync(parent, { recursive: true, force: true })
        }
    })
    it('returns a structured failure when the worktree directory cannot be created', async () => {
        const parent = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-worktree-mkdir-')))
        const repo = join(parent, 'repo')
        const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' }
        try {
            execFileSync('git', ['init', repo], { stdio: 'ignore', env })
            writeFileSync(join(repo, 'README'), 'x\n')
            execFileSync('git', ['add', 'README'], { cwd: repo, stdio: 'ignore', env })
            execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore', env })
            writeFileSync(join(parent, 'repo-worktrees'), 'a file squats here')
            const result = await createWorktree({ basePath: repo })
            expect(result.ok).toBe(false)
        } finally {
            rmSync(parent, { recursive: true, force: true })
        }
    })
});
