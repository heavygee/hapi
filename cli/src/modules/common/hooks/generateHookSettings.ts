import { basename, dirname, join } from 'node:path';
import { writeFileSync, mkdirSync, unlinkSync, existsSync, realpathSync } from 'node:fs';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { getHappyCliCommand } from '@/utils/spawnHappyCLI';
import { shellJoin } from '@/modules/common/shellQuote';
import { LOCAL_PERMISSION_TIMEOUT_SECONDS } from '@/claude/utils/localPermissionProtocol';
import {
    hapiClaudePreToolUseGuardCommand,
    resolveHapiToolingRoot
} from '@/modules/common/hooks/resolveHapiToolingRoot';

/**
 * Tools the HAPI PreToolUse guard must see. Bash is the obvious one; the
 * context-mode tools matter because they execute arbitrary code in a
 * subprocess, which makes them a second shell. Until 2026-11-12 this matcher
 * was 'Bash' alone, so every runner-spawned session — i.e. most of the estate —
 * could reach production mutations through ctx_execute without passing a single
 * guard. A #987 peer ran a raw gradle build that way, past the estate lock.
 *
 * Keep in sync with the PreToolUse matcher in the hapi repo's
 * .claude/settings.json, which covers manually-launched sessions.
 */
const HAPI_GUARD_MATCHER = [
    'Bash',
    'mcp__plugin_context-mode_context-mode__ctx_execute',
    'mcp__plugin_context-mode_context-mode__ctx_execute_file',
    'mcp__plugin_context-mode_context-mode__ctx_batch_execute'
].join('|');

type HookCommandConfig = {
    matcher?: string;
    hooks: Array<{
        type: 'command';
        command: string;
        /** Per-command timeout in SECONDS (claude's hook schema). */
        timeout?: number;
    }>;
};

// PreToolUse bridges a tool approval to the web and blocks the (synchronous)
// hook until the user answers on their phone — which can take minutes. claude's
// default command-hook timeout is 60s; on timeout the decision is dropped and
// claude falls back to its own permission prompt (which renders in the TUI
// and stalls the chat flow). Give the PreToolUse hook a generous timeout so a
// human has time to respond.
const PRE_TOOL_USE_TIMEOUT_SECONDS = 3600;

type HookSettings = {
    hooksConfig?: {
        enabled?: boolean;
    };
    permissions?: {
        allow: string[];
    };
    hooks: {
        SessionStart: HookCommandConfig[];
        UserPromptSubmit?: HookCommandConfig[];
        PreToolUse?: HookCommandConfig[];
        PermissionRequest?: HookCommandConfig[];
        PostModelSwitch?: HookCommandConfig[];
        PostToolUse?: HookCommandConfig[];
        PostToolUseFailure?: HookCommandConfig[];
        SessionEnd?: HookCommandConfig[];
    };
};

export type HookSettingsOptions = {
    filenamePrefix: string;
    logLabel: string;
    hooksEnabled?: boolean;
    /**
     * Also forward UserPromptSubmit and PreToolUse hooks. Unlike SessionStart,
     * their payloads carry `permission_mode`, letting HAPI track the mode the
     * user picks inside the interactive TUI (shift+tab). PostModelSwitch
     * tracks /model switches for the local context window. Keep this off for
     * the remote SDK process: these hooks block Claude while the forwarder runs,
     * and remote permission state is owned by the hub/RPC path anyway.
     */
    trackPermissionMode?: boolean;
    /**
     * Register a PreToolUse hook (PTY mode only). The SDK path routes tool
     * approvals through the SDK's canUseTool callback, so it must NOT register
     * PreToolUse or every tool would be double-handled. PTY sessions have no
     * SDK callback, so they rely on this hook to bridge tool approvals to the
     * web. The same forwarder command serves both events; it branches on the
     * stdin `hook_event_name`.
     */
    includePreToolUse?: boolean;
    /** Mirror main-session permissions without suppressing the native dialog. Local only. */
    includeLocalPermissions?: boolean;
    /** When set and cwd resolves to hapi, inject project-scoped PreToolUse Bash guard. */
    workingDirectory?: string;
    /** Absolute directories Claude may read without asking. */
    readableDirectories?: string[];
};

/**
 * Claude's rule syntax anchors absolute paths with `//` and matches Windows
 * paths in POSIX form (`C:\Users` is `//c/Users`).
 */
export function buildReadRule(directory: string): string {
    const posixPath = directory
        .replace(/^([A-Za-z]):[\\/]/, (_, drive: string) => `/${drive.toLowerCase()}/`)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '');
    return `Read(/${posixPath}/**)`;
}

/**
 * An allow rule must match both the requested path and the file it resolves to,
 * so a directory under a symlinked parent (a relocated tmpdir) needs its real
 * location too. Only the parent is resolved: the directory may not exist yet,
 * and following a link planted in its place would grant access to the target.
 */
export function buildReadRules(directory: string): string[] {
    const directories = new Set([directory]);
    try {
        directories.add(join(realpathSync(dirname(directory)), basename(directory)));
    } catch (error) {
        logger.debug(`[generateHookSettings] Could not resolve parent of ${directory}: ${error}`);
    }
    return [...new Set([...directories].map(buildReadRule))];
}

/**
 * Build Claude Code hook settings.
 * Soup union: upstream trackPermissionMode + includeLocalPermissions +
 * readableDirectories, plus fork workingDirectory PreToolUse Bash guard when
 * cwd is under a hapi tree.
 */
export function buildHookSettings(
    command: string,
    hooksEnabled?: boolean,
    trackPermissionMode?: boolean,
    includeLocalPermissions?: boolean,
    readableDirectories?: string[],
    workingDirectory?: string,
    // Fork-only, LAST on purpose: upstream's tests call this positionally
    // (buildHookSettings('cmd', undefined, true, true, [dir])), so inserting a
    // fork param before readableDirectories would silently shift their 5th
    // argument into the wrong slot and still typecheck.
    includePreToolUse?: boolean
): HookSettings {
    const commandHook = {
        hooks: [
            {
                type: 'command' as const,
                command
            }
        ]
    };
    const hooks: HookSettings['hooks'] = {
        SessionStart: [{ matcher: '*', ...commandHook }]
    };
    if (trackPermissionMode || includeLocalPermissions) {
        hooks.UserPromptSubmit = [commandHook];
        hooks.PreToolUse = [{ matcher: '*', ...commandHook }];
        hooks.PostModelSwitch = [commandHook];
    }

    if (includePreToolUse) {
        hooks.PreToolUse = [
            {
                matcher: '*',
                hooks: [{ type: 'command', command, timeout: PRE_TOOL_USE_TIMEOUT_SECONDS }]
            }
        ];
    }

    if (includeLocalPermissions) {
        hooks.PermissionRequest = [{
            matcher: '*',
            hooks: [{ type: 'command', command, timeout: LOCAL_PERMISSION_TIMEOUT_SECONDS }]
        }];
        hooks.PostToolUse = [{ matcher: '*', ...commandHook }];
        hooks.PostToolUseFailure = [{ matcher: '*', ...commandHook }];
        hooks.SessionEnd = [{ matcher: '*', ...commandHook }];
    }

    const hapiRoot = workingDirectory ? resolveHapiToolingRoot(workingDirectory) : null;
    if (hapiRoot) {
        const guardScript = hapiClaudePreToolUseGuardCommand(hapiRoot);
        if (existsSync(guardScript)) {
            const guardCommand = shellJoin([guardScript]);
            const guardEntry: HookCommandConfig = {
                matcher: HAPI_GUARD_MATCHER,
                hooks: [
                    {
                        type: 'command',
                        command: guardCommand
                    }
                ]
            };
            hooks.PreToolUse = [...(hooks.PreToolUse ?? []), guardEntry];
            logger.debug(`[generateHookSettings] HAPI PreToolUse guard: ${guardCommand}`);
        }
    }

    const settings: HookSettings = { hooks };
    if (hooksEnabled !== undefined) {
        settings.hooksConfig = {
            enabled: hooksEnabled
        };
    }
    if (readableDirectories?.length) {
        settings.permissions = { allow: readableDirectories.flatMap(buildReadRules) };
    }

    return settings;
}

export function generateHookSettingsFile(
    port: number,
    token: string,
    options: HookSettingsOptions
): string {
    const hooksDir = join(configuration.happyHomeDir, 'tmp', 'hooks');
    mkdirSync(hooksDir, { recursive: true });

    const filename = `${options.filenamePrefix}-${process.pid}.json`;
    const filepath = join(hooksDir, filename);

    const { command, args } = getHappyCliCommand([
        'hook-forwarder',
        '--flavor', 'claude',
        '--port',
        String(port),
        '--token',
        token
    ]);
    const hookCommand = shellJoin([command, ...args]);

    const settings = buildHookSettings(
        hookCommand,
        options.hooksEnabled,
        options.trackPermissionMode,
        options.includeLocalPermissions,
        options.readableDirectories,
        options.workingDirectory,
        options.includePreToolUse
    );

    writeFileSync(filepath, JSON.stringify(settings, null, 4));
    logger.debug(`[${options.logLabel}] Created hook settings file: ${filepath}`);

    return filepath;
}

// ---------------------------------------------------------------------------
// agy hooks.json generation
//
// agy's hooks.json schema differs from claude's: it is a flat map of
// hookName → { <event>: [...] } entries. There is no SessionStart event in
// agy. Two events are registered:
//   - PreToolUse: GROUPED schema ({ matcher, hooks: [...] }), fires only when
//     a tool actually runs. Used for the permission bridge (fail-closed) and,
//     as a side effect, brain UUID discovery.
//   - PreInvocation: FLAT schema (handler objects directly in the array),
//     fires before every model call regardless of tool use. Used ONLY for
//     brain UUID discovery (fail-open) — see the agy hooks vault topic
//     (2026-06-13_agy-antigravity-cli-hooks.md) for why the grouped shape
//     silently fails to fire for this event.
// The format:
//   {
//     "<hookName>": {
//       "PreToolUse": [{ "matcher": "*", "hooks": [{ "command": "...", "timeout": N }] }],
//       "PreInvocation": [{ "type": "command", "command": "...", "timeout": N }]
//     }
//   }
// ---------------------------------------------------------------------------

// PreInvocation hook blocks the agent loop synchronously (unlike PreToolUse,
// which waits on a human approving on their phone), so its timeout must stay
// short: this is the worst-case added latency on every model call. Discovery
// is a nice-to-have, not worth a multi-second stall for.
const PRE_INVOCATION_TIMEOUT_SECONDS = 5;

type AgyHookEntry = {
    matcher: string;
    hooks: Array<{
        command: string;
        timeout?: number;
    }>;
};

type AgyFlatHookEntry = {
    type: 'command';
    command: string;
    timeout?: number;
};

type AgyHooksJson = {
    [hookName: string]: {
        PreToolUse: AgyHookEntry[];
        PreInvocation?: AgyFlatHookEntry[];
    };
};

export type BuildAgyHooksJsonOptions = {
    /** Command for the fail-closed permission bridge (PreToolUse). */
    preToolUseCommand: string;
    /**
     * Command for the fail-open discovery hook (PreInvocation). Omit to
     * build a hooks.json with PreToolUse only — used by agyPtyLauncher's
     * self-detach/respawn-reattach cycle (see agyHookCarrier.ts's
     * writeAgyHooksJsonAtomic) to drop the now-redundant discovery hook once
     * the brain UUID is confirmed, and restore it before every respawn.
     */
    preInvocationCommand?: string;
    hookName?: string;
};

/**
 * Build the JSON string for agy's hooks.json. The returned string is suitable
 * for writing into a workspace-local .agents/hooks.json carrier.
 *
 * agy's PreToolUse hooks do not use a `type` field (unlike claude, which
 * requires `"type": "command"`); PreInvocation hooks DO require it — the two
 * events use different schemas (grouped vs flat) entirely, see the module
 * docblock above. Timeouts are in seconds.
 *
 * Takes an options object (rather than positional string args) on purpose:
 * preToolUseCommand and preInvocationCommand are two adjacent same-typed
 * strings with opposite safety semantics (fail-closed 3600s permission gate
 * vs. fail-open 5s discovery hook) — a positional swap would silently turn
 * the permission bridge into a 5s fail-open hole and discovery into a
 * 3600s-blocking gate. Naming the args at the call site makes that swap
 * impossible.
 */
export function buildAgyHooksJson({
    preToolUseCommand,
    preInvocationCommand,
    hookName = 'hapi-bridge'
}: BuildAgyHooksJsonOptions): string {
    const content: AgyHooksJson = {
        [hookName]: {
            PreToolUse: [
                {
                    matcher: '*',
                    hooks: [{ command: preToolUseCommand, timeout: PRE_TOOL_USE_TIMEOUT_SECONDS }]
                }
            ],
            ...(preInvocationCommand
                ? {
                    PreInvocation: [
                        { type: 'command' as const, command: preInvocationCommand, timeout: PRE_INVOCATION_TIMEOUT_SECONDS }
                    ]
                }
                : {})
        }
    };
    return JSON.stringify(content, null, 4);
}

export function cleanupHookSettingsFile(filepath: string, logLabel: string): void {
    try {
        if (existsSync(filepath)) {
            unlinkSync(filepath);
            logger.debug(`[${logLabel}] Cleaned up hook settings file: ${filepath}`);
        }
    } catch (error) {
        logger.debug(`[${logLabel}] Failed to cleanup hook settings file: ${error}`);
    }
}
