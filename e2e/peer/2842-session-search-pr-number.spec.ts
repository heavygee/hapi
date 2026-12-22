/*
 * Peer-stack e2e for tiann/hapi#2842 — session list search indexes primary PR.
 * Fork main only — run via run-e2e-on-peer-stack.mjs --worktree <product worktree>.
 *
 * Evidence: PNG (still frame of filter results is enough; ranking is unit-tested).
 */

import { mkdirSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, resolve } from 'node:path'
import { test, expect, type Page } from '@playwright/test'

const hubUrl = (process.env.HAPI_PEER_WEB_URL ?? process.env.HAPI_PEER_HUB_URL ?? '').replace(/\/$/, '')
const accessToken = process.env.HAPI_PEER_CLI_TOKEN ?? process.env.HAPI_PEER_ACCESS_TOKEN ?? ''
const artifactRoot = process.env.HAPI_PEER_WORKTREE ?? process.cwd()

const SCREENSHOT_PATH = resolve(artifactRoot, 'localdocs/playwright-runs/2842-session-search-pr-number.png')
const PR_NUMBER = 2842
const QUERY = String(PR_NUMBER)

function requirePeerEnv(): void {
    if (!hubUrl || !accessToken) {
        throw new Error(
            'Missing peer stack env. Run hapi-peer-stack up then export vars from localdocs/peer-stack.env '
            + 'or use scripts/dev/run-e2e-on-peer-stack.mjs from fork main.'
        )
    }
}

async function authHeaders(): Promise<Record<string, string>> {
    const auth = await fetch(`${hubUrl}/api/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken }),
    })
    if (auth.ok) {
        const body = await auth.json() as { token?: string }
        if (body.token) {
            return { Authorization: `Bearer ${body.token}`, 'Content-Type': 'application/json' }
        }
    }
    return { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }
}

async function enableGithubPrAwareness(): Promise<void> {
    // Without this, hub strips metadata.externalRefs on create (awareness gate).
    const headers = await authHeaders()
    const res = await fetch(`${hubUrl}/api/features`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ githubPrAwareness: true }),
    })
    if (!res.ok) {
        throw new Error(`PATCH /api/features failed (${res.status}): ${await res.text()}`)
    }
}

async function createSession(input: {
    title: string
    path: string
    externalRefs?: Array<Record<string, unknown>>
}): Promise<string> {
    const res = await fetch(`${hubUrl}/cli/sessions`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            tag: `peer2842-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            metadata: {
                path: input.path,
                host: hostname(),
                flavor: 'cursor',
                name: input.title,
                ...(input.externalRefs ? { externalRefs: input.externalRefs } : {}),
            },
            agentState: { requests: {}, completedRequests: {} },
        }),
    })
    if (!res.ok) {
        throw new Error(`POST /cli/sessions failed (${res.status}): ${await res.text()}`)
    }
    const data = await res.json() as { session?: { id?: string } }
    const sessionId = data.session?.id
    if (!sessionId) {
        throw new Error(`unexpected /cli/sessions response: ${JSON.stringify(data)}`)
    }
    return sessionId
}

async function injectAuth(page: Page): Promise<void> {
    const storageKey = `hapi_access_token::${hubUrl}`
    await page.addInitScript(({ key, token }) => {
        try {
            localStorage.setItem(key, token)
            localStorage.setItem('hapi.fue.v1.disabled', '1')
            localStorage.setItem('hapi.onboarding.v1.shell-tour', '1')
        } catch {
            // about:blank
        }
    }, { key: storageKey, token: accessToken })
}

test.describe('session search primary PR number — peer stack (#2842)', () => {
    test.beforeAll(() => {
        requirePeerEnv()
    })

    test('filter by PR number surfaces the attached session above a path digit collision', async ({ page }) => {
        await enableGithubPrAwareness()

        const runId = Date.now()
        // Titles must not embed the PR digits — otherwise the decoy matches the query.
        const prTitle = `PR search linked alpha ${runId}`
        const pathTitle = `path collision beta ${runId}`
        const decoyTitle = `unrelated decoy gamma ${runId}`

        await createSession({
            title: prTitle,
            path: `/tmp/peer-pr-linked-${runId}`,
            externalRefs: [{
                kind: 'github_pr',
                repo: 'tiann/hapi',
                number: PR_NUMBER,
                url: `https://github.com/tiann/hapi/pull/${PR_NUMBER}`,
                role: 'primary',
                source: 'agent',
            }],
        })
        await createSession({
            title: pathTitle,
            path: `/tmp/build-${PR_NUMBER}-artifacts-${runId}`,
        })
        await createSession({
            title: decoyTitle,
            path: `/tmp/peer-pr-decoy-${runId}`,
        })

        await injectAuth(page)
        await page.goto('/sessions', { waitUntil: 'domcontentloaded', timeout: 60_000 })

        const openSearch = page.getByRole('button', { name: /^Search sessions/ })
        await expect(openSearch).toBeVisible({ timeout: 60_000 })
        await openSearch.click()

        // Locale string is sessions.search.placeholder (not the old "Search sessions…").
        const input = page.getByRole('searchbox').or(page.getByPlaceholder(/Search title\/path/i))
        await expect(input).toBeVisible({ timeout: 15_000 })
        await input.fill(QUERY)

        const linked = page.getByText(prTitle, { exact: false })
        const pathHit = page.getByText(pathTitle, { exact: false })
        const decoy = page.getByText(decoyTitle, { exact: false })

        await expect(linked).toBeVisible({ timeout: 15_000 })
        await expect(pathHit).toBeVisible({ timeout: 15_000 })
        await expect(decoy).toHaveCount(0)

        // Ranking: primary-PR hit must appear before the path digit collision.
        const linkedBox = await linked.first().boundingBox()
        const pathBox = await pathHit.first().boundingBox()
        expect(linkedBox && pathBox).toBeTruthy()
        expect(linkedBox!.y).toBeLessThan(pathBox!.y)

        mkdirSync(dirname(SCREENSHOT_PATH), { recursive: true })
        await page.screenshot({ path: SCREENSHOT_PATH, fullPage: false })
    })
})
