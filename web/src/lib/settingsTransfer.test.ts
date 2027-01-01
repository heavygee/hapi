import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { exportSettings, importSettings, SETTINGS_STORAGE_KEYS } from './settingsTransfer'

/**
 * `hapi*` literals in storage code that are NOT settings: data, drafts, history,
 * per-session/per-path UI state, last-used values, dismissals, device-bound
 * state, credentials, and trust grants.
 */
const NOT_SETTINGS_KEYS = new Set([
    // Credentials, hub, device-bound state
    'hapi_access_token::',
    'hapi_passkey_session::',
    'hapi_hub_url',
    'hapi.push.disabled',
    'hapi.push.vapidKey',
    'hapi-sidebar-width',
    'hapi-static-',
    'hapi:static-cache-version',
    'hapi:hub-web-build',
    // Trust grant: an imported file must not be able to allow link schemes
    'hapi-allowed-schemes',
    // Data, drafts, history, last-used values
    'hapi.codexImportedSessions',
    'hapi.sessionReadState.v1:',
    'hapi.scratchlist.v1.',
    'hapi-recent-skills',
    'hapi:recentPaths',
    'hapi:lastMachineId',
    'hapi-board-selection',
    'hapi:newSession:agent',
    'hapi:newSession:yolo',
    'hapi:newSession:launchSettings:v1',
    'hapi-share-transfers',
    'hapi:composer-drafts',
    'hapi:ask-user-question-drafts',
    'hapi:new-session-form-draft',
    'hapi:queued-edit-recovery',
    'hapi:message-window:v2:',
    // Transient UI state and filters
    'hapi.closed-projects.v1:',
    'hapi.open-session-groups.v1:',
    'hapi.dissolve-unconfirmed.v1:',
    'hapi-dir-scroll-',
    'hapi-dir-expanded-',
    'hapi-file-candidate',
    'hapi-files-tab',
    'hapi-mention-inactive-collapsed',
    'hapi-session-list-machine-filter',
    'hapi.scratchlist-collapsed.v1.',
    'hapi.boardGroupCollapsed.v2.',
    // Share-preview chrome: fullscreen is a browser-local dialog preference,
    // same class as sidebar width. The other four strings are CSS class names
    // in ShareTurnDialog; the scanner sees them only because that file also
    // mentions STORAGE_KEY / localStorage.
    'hapi-share-preview-fullscreen',
    'hapi-share-hidden-content-spacer',
    'hapi-share-export-root',
    'hapi-share-preview-scroll',
    'hapi-share-preview-root',
    // Onboarding and dismissals
    'hapi.nativeAppPromo.v1',
    'hapi.fue.v1.',
    'hapi.fue.v1.scratchlist-toggle',
    'hapi-voice-context-notice',
    'hapi.scratchlist.v2.banner-dismissed.',
    'hapi.scratchlist.v2.migrated.',
    // ---- Fork-only keys (absorb 9a4822484) ----
    // settingsTransfer.ts and this test are UPSTREAM-ONLY; the fork has neither,
    // so this scan enumerates 16 storage keys that did not exist when upstream
    // wrote the classification. All are listed as NOT settings, which preserves
    // today's behaviour exactly — SETTINGS_STORAGE_KEYS never contained them, so
    // nothing starts or stops transferring because of this commit.
    //
    // FOR THE OPERATOR (ledger A15): four of these read like genuine preferences
    // someone would want carried to a new browser rather than local state —
    // 'hapi-blocked-alert-mode', 'hapi-fixed-session-order' and the two
    // show-agent-contract spellings. Moving them into SETTINGS_STORAGE_KEYS is a
    // product call about what a settings export should contain, so it is flagged
    // here rather than taken.
    'hapi-fixed-session-order',
    'hapi-show-agent-contract',
    'hapi:show-agent-contract',
    // Data and caches, like 'hapi.codexImportedSessions' above
    'hapi.claudeImportedSessions',
    // Transient UI state
    'hapi.boardGroupCollapsed.v2.',
    'hapi-board-selection',
    'hapi-operator-dock',
    // Onboarding, dismissals and acknowledgements
    'hapi_garden_seen_v1',
    'hapi.runnerSkew.minimized.v1',
    'hapi.runnerSkew.dismissUntil.v1',
    'hapi.fleetUpgrade.acknowledgedOffer.v1',
    'hapi.fue.v1.disabled',
    'hapi.onboarding.v1.shell-tour',
    // Event name, not a storage key
    'hapi:claude-imported-sessions-updated',
    // Not a storage key at all: a script FILENAME in source that this scan's
    // `hapi`-prefix match picks up. Worth knowing the scan over-matches.
    'hapi-meta-daily.sh',
    // Not storage keys: event names and the export file format tag
    'hapi-web-settings',
    'hapi-color-theme-change',
    'hapi-composer-toolbar-layout-change',
    'hapi-session-preview-limit-changed',
    'hapi-tool-card-display-mode-change',
    'hapi-transcription-providers-refresh',
    'hapi-voice-backends-refresh',
    'hapi-voice-input-change',
    'hapi.push.subscriptionChanged',
    'hapi.sessionReadState.changed',
    'hapi:codex-imported-sessions-updated',
])

/**
 * A `hapi*` literal assigned to a `*KEY*`/`*PREFIX*`/`*STORAGE*` constant, returned
 * from a function, or passed to a storage call. Class names and event names in the
 * same files do not match.
 */
const STORAGE_KEY_LITERAL =
    /(?:\b\w*(?:KEY|PREFIX|STORAGE)\w*\s*=\s*|\breturn\s+|Storage\.(?:get|set|remove)Item\(\s*)['"`](hapi[-._:][\w.:-]*)/g

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) return entry.name === 'test' ? [] : sourceFiles(path)
        return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
    })
}

describe('SETTINGS_STORAGE_KEYS', () => {
    it('classifies every hapi storage key as setting or not', () => {
        const roots = [resolve(__dirname, '..'), resolve(__dirname, '../../../shared/src')]
        const found = new Set<string>()
        const declared = new Set<string>()
        for (const file of roots.flatMap(sourceFiles)) {
            const source = readFileSync(file, 'utf8')
            if (!/localStorage|STORAGE_KEY/.test(source)) continue
            for (const match of source.matchAll(/['"`](hapi[-._:][\w.:-]*)/g)) found.add(match[1])
            for (const match of source.matchAll(STORAGE_KEY_LITERAL)) declared.add(match[1])
        }
        const settings = new Set(SETTINGS_STORAGE_KEYS)
        const unclassified = [...declared].filter((key) => !settings.has(key) && !NOT_SETTINGS_KEYS.has(key))
        expect(unclassified, 'Add new keys to SETTINGS_STORAGE_KEYS (settingsTransfer.ts) or NOT_SETTINGS_KEYS (this file)').toEqual([])
        expect(SETTINGS_STORAGE_KEYS.filter((key) => NOT_SETTINGS_KEYS.has(key))).toEqual([])
        expect(SETTINGS_STORAGE_KEYS.filter((key) => !found.has(key)), 'Stale settings keys').toEqual([])
    })
})

describe('settings export/import', () => {
    beforeEach(() => localStorage.clear())

    it('round-trips settings and ignores everything else', () => {
        localStorage.setItem('hapi-appearance', 'dark')
        localStorage.setItem('hapi-machine-labels', '{"m1":"Laptop"}')
        localStorage.setItem('hapi_access_token::https://hub', 'secret')
        localStorage.setItem('hapi_passkey_session::https://hub', 'secret')
        const file = exportSettings()
        expect(file.settings).toEqual({ 'hapi-appearance': 'dark', 'hapi-machine-labels': '{"m1":"Laptop"}' })

        localStorage.clear()
        localStorage.setItem('hapi-font-scale', '1.2')
        localStorage.setItem('hapi-tool-grouping-mode', 'classified') // legacy fallback must not survive import
        expect(importSettings(JSON.stringify({
            ...file,
            settings: { ...file.settings, 'hapi_hub_url': 'https://evil', 'hapi-lang': 42 },
        }))).toBe(2)
        expect(localStorage.getItem('hapi-appearance')).toBe('dark')
        expect(localStorage.getItem('hapi-machine-labels')).toBe('{"m1":"Laptop"}')
        expect(localStorage.getItem('hapi-font-scale')).toBeNull()
        expect(localStorage.getItem('hapi-tool-grouping-mode')).toBeNull()
        expect(localStorage.getItem('hapi_hub_url')).toBeNull()
        expect(localStorage.getItem('hapi-lang')).toBeNull()
    })

    it('rejects files that are not settings exports without touching storage', () => {
        localStorage.setItem('hapi-appearance', 'dark')
        expect(() => importSettings('{"settings":{}}')).toThrow()
        expect(() => importSettings('{"format":"hapi-web-settings","version":1,"settings":[]}')).toThrow()
        expect(() => importSettings('{"format":"hapi-web-settings","version":2,"settings":{}}')).toThrow()
        expect(() => importSettings('not json')).toThrow()
        expect(localStorage.getItem('hapi-appearance')).toBe('dark')
    })

})
