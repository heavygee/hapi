import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    buildAgyHooksJson,
    buildHookSettings,
    buildReadRule,
    buildReadRules,
    cleanupHookSettingsFile,
    generateHookSettingsFile
} from '@/modules/common/hooks/generateHookSettings';
import { resolveHapiToolingRoot } from '@/modules/common/hooks/resolveHapiToolingRoot';

function makeFakeHapiTree(): { root: string; worktree: string } {
    const root = mkdtempSync(join(tmpdir(), 'hapi-hook-test-'));
    const tooling = join(root, 'scripts', 'tooling');
    mkdirSync(tooling, { recursive: true });
    writeFileSync(join(tooling, 'hapi-production-mutation-guard.sh'), '#!/usr/bin/env bash\n');
    writeFileSync(join(tooling, 'hapi-claude-pretooluse-guard.sh'), '#!/usr/bin/env bash\n');
    const worktree = join(root, 'worktrees', 'vitest-hook-settings');
    mkdirSync(worktree, { recursive: true });
    return { root, worktree };
}

describe('buildHookSettings', () => {
    it('registers only SessionStart by default', () => {
        const settings = buildHookSettings('forward-cmd');
        expect(Object.keys(settings.hooks)).toEqual(['SessionStart']);
        expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('forward-cmd');
    });

    it('adds permission-mode-carrying hooks when trackPermissionMode is set', () => {
        const settings = buildHookSettings('forward-cmd', undefined, true)
        expect(settings.hooks.UserPromptSubmit?.[0].hooks[0].command).toBe('forward-cmd')
        expect(settings.hooks.PreToolUse?.[0].matcher).toBe('*')
        expect(settings.hooks.PreToolUse?.[0].hooks[0].command).toBe('forward-cmd')
        expect(settings.hooks.PostModelSwitch?.[0].hooks[0].command).toBe('forward-cmd')
    })
})


describe('buildHookSettings PTY approvals', () => {
    it('adds a long-lived PreToolUse hook when includePreToolUse is set', () => {
        // includePreToolUse is the 7th parameter: the absorb moved this fork-only
        // flag after upstream's includeLocalPermissions/readableDirectories so
        // upstream's positional calls would not shift.
        const settings = buildHookSettings('forward-cmd', undefined, false, false, undefined, undefined, true);
        expect(settings.hooks.PreToolUse?.[0].matcher).toBe('*');
        expect(settings.hooks.PreToolUse?.[0].hooks[0]).toEqual({
            type: 'command',
            command: 'forward-cmd',
            timeout: 3600
        });
    });
});

describe('buildHookSettings local approvals', () => {
    it('adds a long-lived PermissionRequest hook and observation-only lifecycle hooks', () => {
        // includeLocalPermissions is the 4th parameter, unchanged by the absorb.
        // The 7th-position fix belongs to the PreToolUse test above; applying it
        // here set the wrong flag and left this test asserting a path it never
        // enabled.
        const settings = buildHookSettings('forward-cmd', undefined, false, true);
        expect(settings.hooks.PermissionRequest?.[0].matcher).toBe('*');
        expect(settings.hooks.PostToolUse).toBeDefined();
        expect(settings.hooks.PostToolUseFailure).toBeDefined();
        expect(settings.hooks.SessionEnd).toBeDefined();
        expect(settings.hooks.PermissionRequest?.[0].hooks[0]).toEqual({
            type: 'command',
            command: 'forward-cmd',
            timeout: 3600
        });
    });
});

describe('generateHookSettingsFile', () => {
    const created: string[] = [];
    let fakeHapiRoot: string | null = null;
    let cleanupWorktree: string | null = null;

    afterEach(() => {
        for (const path of created.splice(0)) {
            cleanupHookSettingsFile(path, 'test');
        }
        if (cleanupWorktree) {
            rmSync(cleanupWorktree, { recursive: true, force: true });
            cleanupWorktree = null;
        }
        if (fakeHapiRoot) {
            rmSync(fakeHapiRoot, { recursive: true, force: true });
            fakeHapiRoot = null;
        }
    });

    it('adds PreToolUse soup guard when workingDirectory is under hapi', () => {
        const liveRoot = resolveHapiToolingRoot(process.cwd());
        const { root, worktree } = liveRoot
            ? { root: liveRoot, worktree: join(liveRoot, 'worktrees', '.vitest-hook-settings') }
            : makeFakeHapiTree();
        fakeHapiRoot = liveRoot ? null : root;
        if (liveRoot) {
            mkdirSync(worktree, { recursive: true });
            cleanupWorktree = worktree;
        }

        const guardScript = join(root, 'scripts', 'tooling', 'hapi-claude-pretooluse-guard.sh');
        expect(existsSync(guardScript)).toBe(true);

        const path = generateHookSettingsFile(12345, 'test-token', {
            filenamePrefix: 'test-hook',
            logLabel: 'test',
            workingDirectory: worktree
        });
        created.push(path);

        const settings = JSON.parse(readFileSync(path, 'utf8')) as {
            hooks: {
                SessionStart: unknown[];
                PreToolUse?: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
            };
        };

        expect(settings.hooks.SessionStart).toHaveLength(1);
        expect(settings.hooks.PreToolUse).toHaveLength(1);
        // Bash alone is not enough: context-mode executes arbitrary code in a
        // subprocess, so a matcher that omits it leaves every runner-spawned
        // session able to reach production mutations without passing a guard.
        const matcher = settings.hooks.PreToolUse?.[0]?.matcher ?? '';
        expect(matcher.split('|')).toEqual([
            'Bash',
            'mcp__plugin_context-mode_context-mode__ctx_execute',
            'mcp__plugin_context-mode_context-mode__ctx_execute_file',
            'mcp__plugin_context-mode_context-mode__ctx_batch_execute'
        ]);
        expect(settings.hooks.PreToolUse?.[0]?.hooks[0]?.command).toContain(
            'hapi-claude-pretooluse-guard.sh'
        );
    });

    it('shell-quotes guard command paths with whitespace', () => {
        const spacedRoot = mkdtempSync(join(tmpdir(), 'hapi hook test '));
        fakeHapiRoot = spacedRoot;
        const tooling = join(spacedRoot, 'scripts', 'tooling');
        mkdirSync(tooling, { recursive: true });
        writeFileSync(join(tooling, 'hapi-production-mutation-guard.sh'), '#!/usr/bin/env bash\n');
        writeFileSync(join(tooling, 'hapi-claude-pretooluse-guard.sh'), '#!/usr/bin/env bash\n');
        const spacedWorktree = join(spacedRoot, 'worktrees', 'vitest-hook-settings');
        mkdirSync(spacedWorktree, { recursive: true });

        const path = generateHookSettingsFile(12345, 'test-token', {
            filenamePrefix: 'test-hook-space',
            logLabel: 'test',
            workingDirectory: spacedWorktree
        });
        created.push(path);

        const settings = JSON.parse(readFileSync(path, 'utf8')) as {
            hooks: {
                PreToolUse?: Array<{ hooks: Array<{ command: string }> }>;
            };
        };

        const guardCommand = settings.hooks.PreToolUse?.[0]?.hooks[0]?.command ?? '';
        expect(guardCommand).toContain('"');
        expect(guardCommand).toContain('hapi-claude-pretooluse-guard.sh');
    });

    it('omits PreToolUse outside hapi repo', () => {
        const path = generateHookSettingsFile(12345, 'test-token', {
            filenamePrefix: 'test-hook-outside',
            logLabel: 'test',
            workingDirectory: '/tmp/not-hapi-project'
        });
        created.push(path);

        const settings = JSON.parse(readFileSync(path, 'utf8')) as {
            hooks: { PreToolUse?: unknown[] };
        };

        expect(settings.hooks.PreToolUse).toBeUndefined();
    });

    it('ignores HAPI_PRIMARY when workingDirectory is outside hapi', () => {
        const { root } = makeFakeHapiTree();
        fakeHapiRoot = root;
        const prev = process.env.HAPI_PRIMARY;
        process.env.HAPI_PRIMARY = root;
        try {
            expect(resolveHapiToolingRoot('/tmp/not-hapi-project')).toBeNull();
            const path = generateHookSettingsFile(12345, 'test-token', {
                filenamePrefix: 'test-hook-primary-outside',
                logLabel: 'test',
                workingDirectory: '/tmp/not-hapi-project'
            });
            created.push(path);
            const settings = JSON.parse(readFileSync(path, 'utf8')) as {
                hooks: { PreToolUse?: unknown[] };
            };
            expect(settings.hooks.PreToolUse).toBeUndefined();
        } finally {
            if (prev === undefined) {
                delete process.env.HAPI_PRIMARY;
            } else {
                process.env.HAPI_PRIMARY = prev;
            }
        }
    });
});

describe('buildAgyHooksJson', () => {
    it('produces a valid agy hooks.json with PreToolUse for all tools', () => {
        const parsed = JSON.parse(buildAgyHooksJson({
            preToolUseCommand: 'hapi hook-forwarder --port 12345 --token abc',
            preInvocationCommand: 'hapi hook-forwarder --port 12345 --token abc --event pre-invocation'
        })) as Record<string, { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string; timeout: number }> }> }>;
        const group = Object.values(parsed)[0];
        expect(group.PreToolUse[0].matcher).toBe('*');
        expect(group.PreToolUse[0].hooks[0].command).toContain('hook-forwarder');
        expect(group.PreToolUse[0].hooks[0].timeout).toBeGreaterThanOrEqual(600);
    });

    it('accepts a custom hook name and omits Claude-only type on the PreToolUse entry', () => {
        const parsed = JSON.parse(buildAgyHooksJson({
            preToolUseCommand: 'cmd',
            preInvocationCommand: 'cmd --event pre-invocation',
            hookName: 'my-hook'
        })) as Record<string, { PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }> }>;
        expect(parsed['my-hook']).toBeDefined();
        expect('type' in parsed['my-hook'].PreToolUse[0].hooks[0]).toBe(false);
    });

    it('registers PreInvocation as a FLAT array — agy silently ignores the {matcher,hooks} wrapper for this event', () => {
        const parsed = JSON.parse(buildAgyHooksJson({
            preToolUseCommand: 'cmd-pre-tool-use',
            preInvocationCommand: 'cmd-pre-invocation'
        })) as Record<string, {
            PreInvocation: Array<{ type: string; command: string; timeout?: number; matcher?: string; hooks?: unknown }>
        }>;
        const group = Object.values(parsed)[0];
        expect(Array.isArray(group.PreInvocation)).toBe(true);
        const entry = group.PreInvocation[0];
        expect(entry).not.toHaveProperty('matcher');
        expect(entry).not.toHaveProperty('hooks');
        expect(entry.type).toBe('command');
        expect(entry.command).toBe('cmd-pre-invocation');
    });

    it('gives PreInvocation a short timeout — it blocks the agent loop synchronously, unlike the long PreToolUse approval wait', () => {
        const parsed = JSON.parse(buildAgyHooksJson({
            preToolUseCommand: 'cmd-pre-tool-use',
            preInvocationCommand: 'cmd-pre-invocation'
        })) as Record<string, {
            PreInvocation: Array<{ timeout?: number }>
            PreToolUse: Array<{ hooks: Array<{ timeout?: number }> }>
        }>;
        const group = Object.values(parsed)[0];
        const preInvocationTimeout = group.PreInvocation[0].timeout ?? Infinity;
        const preToolUseTimeout = group.PreToolUse[0].hooks[0].timeout ?? Infinity;
        expect(preInvocationTimeout).toBeLessThanOrEqual(10);
        expect(preInvocationTimeout).toBeLessThan(preToolUseTimeout);
    });

    it('omits the PreInvocation block entirely when preInvocationCommand is not given (self-detach state)', () => {
        const parsed = JSON.parse(buildAgyHooksJson({
            preToolUseCommand: 'cmd-pre-tool-use'
        })) as Record<string, { PreToolUse: unknown; PreInvocation?: unknown }>;
        const group = Object.values(parsed)[0];
        expect(group.PreToolUse).toBeDefined();
        expect('PreInvocation' in group).toBe(false);
    });
});
describe('buildHookSettings readable directories', () => {
    let root: string

    beforeEach(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-read-rules-')))
    })

    afterEach(() => {
        rmSync(root, { recursive: true, force: true })
    })

    it('grants read-only access and nothing else', () => {
        const directory = join(root, 'hapi-blobs')
        const settings = buildHookSettings('forward-cmd', undefined, true, true, [directory])
        expect(settings.permissions).toEqual({ allow: [buildReadRule(directory)] })
    })

    it('also covers the real location when the parent is a symlink', () => {
        mkdirSync(join(root, 'real'))
        symlinkSync(join(root, 'real'), join(root, 'link'), 'junction')
        expect(buildReadRules(join(root, 'link', 'hapi-blobs'))).toEqual([
            buildReadRule(join(root, 'link', 'hapi-blobs')),
            buildReadRule(join(root, 'real', 'hapi-blobs'))
        ])
    })

    it('does not follow a symlink in place of the directory itself', () => {
        mkdirSync(join(root, 'elsewhere'))
        const directory = join(root, 'hapi-blobs')
        symlinkSync(join(root, 'elsewhere'), directory, 'junction')
        expect(buildReadRules(directory)).toEqual([buildReadRule(directory)])
    })

    it('keeps the literal rule when the parent cannot be resolved', () => {
        const directory = join(root, 'missing', 'hapi-blobs')
        expect(buildReadRules(directory)).toEqual([buildReadRule(directory)])
    })

    it('omits permissions when no directory is given', () => {
        expect(buildHookSettings('forward-cmd')).not.toHaveProperty('permissions')
    })

    it.each([
        ['/var/folders/l2/abc/T/hapi-blobs', 'Read(//var/folders/l2/abc/T/hapi-blobs/**)'],
        ['/tmp/hapi-blobs/', 'Read(//tmp/hapi-blobs/**)'],
        ['C:\\Users\\me\\AppData\\Local\\Temp\\hapi-blobs', 'Read(//c/Users/me/AppData/Local/Temp/hapi-blobs/**)']
    ])('anchors %s as an absolute rule', (directory, rule) => {
        expect(buildReadRule(directory)).toBe(rule)
    })
})
