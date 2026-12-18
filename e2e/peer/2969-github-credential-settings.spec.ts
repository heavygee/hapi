/*
 * Peer-stack e2e for tiann/hapi#2969 — dedicated Settings → GitHub page:
 * guidance toward a least-privilege token, validate-on-submit against the
 * real GitHub REST API, masked write-only field, manual recheck, Remove.
 * Fork main only — never commit into the upstream PR branch.
 *
 *   cd ~/coding/hapi && HAPI_PEER_RECORD_VIDEO=1 node scripts/dev/run-e2e-on-peer-stack.mjs \
 *     --worktree ~/coding/hapi/worktrees/github-credential-settings \
 *     --name github-credential-settings \
 *     e2e/peer/2969-github-credential-settings.spec.ts
 *
 * Evidence tier: PNG + MP4. The point is the save -> validate -> recheck ->
 * remove round trip, which a single still cannot show.
 *
 * Deliberately hits the REAL api.github.com with a bogus token rather than
 * stubbing the network — this is the dogfood artifact proving the actual
 * round trip (URL, headers, GitHub's error shape, our rendering of it), not
 * a unit test. The committed unit tests in hub/src/config/githubCredential.test.ts
 * stub the network instead; see that file's header for why (GitHub's
 * unauthenticated rate limit is 60/hour/IP — a committed unit test that hits
 * the real API would be flaky on any shared CI runner).
 */

import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test, expect, type Page } from '@playwright/test'

const hubUrl = (process.env.HAPI_PEER_WEB_URL ?? process.env.HAPI_PEER_HUB_URL ?? '').replace(/\/$/, '')
const accessToken = process.env.HAPI_PEER_CLI_TOKEN ?? process.env.HAPI_PEER_ACCESS_TOKEN ?? ''
const artifactRoot = process.env.HAPI_PEER_WORKTREE ?? process.cwd()

const HUMAN_DWELL_MS = 1000

async function dwellForHuman(page: Page, ms: number = HUMAN_DWELL_MS): Promise<void> {
    await page.waitForTimeout(ms)
}

async function clickForHuman(
    locator: import('@playwright/test').Locator,
    options: { waitFor?: () => Promise<unknown>; dwellMs?: number } = {}
): Promise<void> {
    await locator.click()
    if (options.waitFor) {
        await options.waitFor()
    }
    await dwellForHuman(locator.page(), options.dwellMs ?? HUMAN_DWELL_MS)
}

const PNG_GUIDANCE = resolve(artifactRoot, 'localdocs/playwright-runs/2969-github-credential-guidance.png')
const PNG_INVALID = resolve(artifactRoot, 'localdocs/playwright-runs/2969-github-credential-invalid.png')
const PNG_REMOVED = resolve(artifactRoot, 'localdocs/playwright-runs/2969-github-credential-removed.png')

function requirePeerEnv(): void {
    if (!hubUrl || !accessToken) {
        throw new Error(
            'Missing peer stack env. Run via run-e2e-on-peer-stack.mjs --worktree github-credential-settings'
        )
    }
}

async function gotoGithubSettings(page: Page): Promise<void> {
    const storageKey = `hapi_access_token::${hubUrl}`
    await page.addInitScript(({ key, token }) => {
        localStorage.setItem(key, token)
        localStorage.setItem('hapi.fue.v1.disabled', '1')
    }, { key: storageKey, token: accessToken })

    await page.goto('/settings/github', { waitUntil: 'domcontentloaded', timeout: 60_000 })

    const login = page.getByPlaceholder('Access token')
    if (await login.isVisible({ timeout: 3000 }).catch(() => false)) {
        await login.fill(accessToken)
        await page.getByRole('button', { name: /sign in|login|connect/i }).click()
        await page.waitForLoadState('domcontentloaded', { timeout: 60_000 })
        await page.goto('/settings/github', { waitUntil: 'domcontentloaded', timeout: 60_000 })
    }
}

test.describe('GitHub credential settings — peer stack (#2969)', () => {
    test.beforeEach(() => {
        requirePeerEnv()
    })

    test('guidance, validate-on-submit against real GitHub, recheck, and remove', async ({ page }) => {
        mkdirSync(dirname(PNG_GUIDANCE), { recursive: true })

        await page.setViewportSize({ width: 1280, height: 900 })
        await gotoGithubSettings(page)

        // 1. Not configured yet: in-page guidance toward a least-privilege
        // token, a link to GitHub's token creation page, and a write-only
        // input — this is the "page is the control" requirement.
        const guidanceTitle = page.getByText('Create a least-privilege token')
        await expect(guidanceTitle).toBeVisible({ timeout: 60_000 })
        await expect(page.getByText(/fine-grained personal access token/i)).toBeVisible()
        await expect(page.getByText(/Pull requests: Read-only and Issues: Read-only/i)).toBeVisible()
        const createLink = page.getByRole('link', { name: /Create a token on GitHub/i })
        await expect(createLink).toHaveAttribute('href', 'https://github.com/settings/personal-access-tokens/new')
        const tokenInput = page.getByLabel('Personal access token')
        await expect(tokenInput).toHaveAttribute('type', 'password')
        const saveButton = page.getByRole('button', { name: 'Validate and save' })
        await expect(saveButton).toBeDisabled()
        await dwellForHuman(page, 800)
        await page.screenshot({ path: PNG_GUIDANCE, fullPage: false })

        // 2. Submitting hits the real GitHub API. A deliberately bogus token
        // proves the full round trip end to end without needing a real PAT:
        // request shape, GitHub's 401, and our "invalid" rendering — one of
        // the five states this feature exists to keep distinct from a
        // collapsed boolean.
        await tokenInput.click()
        await tokenInput.fill('github_pat_11DEFINITELYNOTAREALTOKEN00000000000000000000000000000000000000000000000000')
        await dwellForHuman(page, 600)
        await clickForHuman(saveButton, {
            waitFor: () => page.getByText('GitHub rejected this token').waitFor({ state: 'visible', timeout: 30_000 }),
        })
        await expect(page.getByText(/••••/)).toBeVisible()
        await expect(page.getByRole('button', { name: 'Check now' })).toBeVisible()
        await expect(page.getByRole('button', { name: 'Remove' })).toBeVisible()
        await dwellForHuman(page, 1000)
        await page.screenshot({ path: PNG_INVALID, fullPage: false })

        // 3. Manual recheck round-trips through the hub's recheck endpoint
        // too (not just save) — same real GitHub call, same result.
        await clickForHuman(page.getByRole('button', { name: 'Check now' }), {
            waitFor: () => page.getByText('GitHub rejected this token').waitFor({ state: 'visible', timeout: 30_000 }),
        })
        await dwellForHuman(page, 800)

        // 4. Remove clears the credential back to the guidance/input state —
        // proves the write-only field's lifecycle is complete, not just save.
        page.once('dialog', (dialog) => { void dialog.accept() })
        await clickForHuman(page.getByRole('button', { name: 'Remove' }), {
            waitFor: () => page.getByText('Create a least-privilege token')
                .waitFor({ state: 'visible', timeout: 15_000 }),
        })
        await expect(page.getByLabel('Personal access token')).toHaveValue('')
        await dwellForHuman(page, 800)
        await page.screenshot({ path: PNG_REMOVED, fullPage: false })
    })
})
