import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Soup merge once left TopFleetBanners AND the old status-stack mounts in App
 * (#381) — two skew banners superimposed. Fail closed if that residue returns.
 */
describe('App fleet banner mounts (#381)', () => {
    it('does not remount PWA/skew beside TopFleetBanners in the authenticated shell', () => {
        const appPath = join(dirname(fileURLToPath(import.meta.url)), 'App.tsx')
        const source = readFileSync(appPath, 'utf8')

        expect(source).toContain('TopFleetBanners')
        expect(source).not.toMatch(/<PwaUpdateBannerWithStatusOffset\b/)
        expect(source).not.toMatch(/<RunnerVersionSkewBanner\b/)
        // Login/unconfigured paths may still use a lone PwaUpdateBanner via withPwaBanner.
        expect(source).toMatch(/function withPwaBanner[\s\S]*?<PwaUpdateBanner\s*\/>/)
    })
})
