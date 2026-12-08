import { describe, expect, it } from 'vitest'
import { ExternalRefSchema, ExternalRefsSchema, MetadataSchema } from './schemas'
import {
    buildGithubPrExternalRef,
    formatGithubPrChipLabel,
    getPrimaryGithubPrRef,
    githubPrChipStatusFromEmoji,
    parseGithubPrInput,
    preserveGithubPrStatusCache,
    primaryGithubPrNeedingStatus,
    resolveGithubPrChipDisplay,
    upsertGithubPrIntoExternalRefs,
    withGithubPrChipStatus
} from './externalRefs'
import { DEFAULT_PR_CHIP_DISPLAY, mergePrChipDisplayProfile } from './prChipDisplay'

// Shared fixtures. These sat inside describe('ExternalRefSchema') on the fork,
// where every test that used them lived too; the merge relocated some of
// those tests into describe('pr chip display profile') and they lost scope.
// Nothing mutates either one, so module scope is the honest home.
const validPr = {
    kind: 'github_pr' as const,
    repo: 'tiann/hapi',
    number: 1160,
    url: 'https://github.com/tiann/hapi/pull/1160',
    role: 'primary' as const
}

const base = { path: '/tmp', host: 'test' }

describe('ExternalRefSchema', () => {

    it('accepts a github_pr ref', () => {
        const parsed = ExternalRefSchema.safeParse(validPr)
        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.data).toEqual(validPr)
        }
    })

    it('accepts optional source and linkedAt provenance fields', () => {
        const parsed = ExternalRefSchema.safeParse({
            ...validPr,
            source: 'agent',
            linkedAt: 1_700_000_000_000
        })
        expect(parsed.success).toBe(true)
    })

    it('accepts forge snapshot + opaque estateCode (not Meta status enums)', () => {
        const parsed = ExternalRefSchema.safeParse({
            ...validPr,
            openState: 'open',
            checks: 'pass',
            merge: 'clean',
            statusCheckedAt: 1_700_000_000_000,
            estateCode: 'babysit.green'
        })
        expect(parsed.success).toBe(true)
        // ExternalRefSchema is a union since github_issue joined it, so the
        // PR-only forge fields need the discriminant first. They are
        // deliberately untyped (ledger A7) and reached through the index
        // signature, which only the github_pr member carries.
        if (parsed.success && parsed.data.kind === 'github_pr') {
            expect(parsed.data.merge).toBe('clean')
            expect(parsed.data.estateCode).toBe('babysit.green')
        }
    })

    it('keeps Meta status fields on the ref (operator decision, hapi#238)', () => {
        // Upstream strips these as non-protocol keys. The fork persists them:
        // the PR chip reads status/statusAction back off the ref
        // (preserveGithubPrStatusCache, githubPrChipStatusFromEmoji), so
        // stripping them here would empty the chip on every round-trip. See
        // 'preserves fork-tooling fields beyond the ones this schema
        // explicitly names' below for the same decision.
        const parsed = ExternalRefSchema.safeParse({
            ...validPr,
            status: 'needs_work',
            statusAction: 'wait on tiann'
        })
        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.data).toMatchObject({ status: 'needs_work', statusAction: 'wait on tiann' })
        }
    })

    it('carries an unrecognised forge value through rather than rejecting it (operator decision, hapi#238)', () => {
        // Upstream types `checks` as an enum and rejects anything outside it.
        // The fork cannot: hapi-meta-daily.sh writes 'passing' where upstream's
        // enum has 'pass', so typing the field would drop real estate data on
        // every metadata round-trip. It passes through instead.
        const parsed = ExternalRefSchema.safeParse({ ...validPr, checks: 'purple' })
        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.data).toMatchObject({ checks: 'purple' })
        }
    })

    it('rejects invalid repo shape', () => {
        expect(ExternalRefSchema.safeParse({ ...validPr, repo: 'not-a-repo' }).success).toBe(false)
        expect(ExternalRefSchema.safeParse({ ...validPr, repo: '/hapi' }).success).toBe(false)
        const overlongRepo = `${'a'.repeat(70)}/${'b'.repeat(71)}`
        expect(ExternalRefSchema.safeParse({
            ...validPr,
            repo: overlongRepo,
            url: `https://github.com/${overlongRepo}/pull/1160`
        }).success).toBe(false)
    })

    it('rejects non-positive PR numbers', () => {
        expect(ExternalRefSchema.safeParse({ ...validPr, number: 0 }).success).toBe(false)
        expect(ExternalRefSchema.safeParse({ ...validPr, number: -1 }).success).toBe(false)
    })

    it('rejects URLs that do not match the declared GitHub PR identity', () => {
        expect(ExternalRefSchema.safeParse({
            ...validPr,
            url: 'https://example.test/phish'
        }).success).toBe(false)
        expect(ExternalRefSchema.safeParse({
            ...validPr,
            url: 'https://github.com/other/repo/pull/1160'
        }).success).toBe(false)
        expect(ExternalRefSchema.safeParse({
            ...validPr,
            url: 'https://github.com/tiann/hapi/pull/999'
        }).success).toBe(false)
    })

    it('rejects unknown kinds', () => {
        expect(ExternalRefSchema.safeParse({ ...validPr, kind: 'gitlab_mr' }).success).toBe(false)
    })
})

describe('MetadataSchema.externalRefs', () => {

    it('accepts optional externalRefs array', () => {
        const parsed = MetadataSchema.safeParse({
            ...base,
            externalRefs: [{
                kind: 'github_pr',
                repo: 'owner/name',
                number: 42,
                url: 'https://github.com/owner/name/pull/42',
                role: 'secondary'
            }]
        })
        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.data.externalRefs).toHaveLength(1)
            expect(parsed.data.externalRefs?.[0]?.number).toBe(42)
        }
    })

    it('drops a malformed externalRefs entry rather than rejecting the metadata (operator decision, hapi#238)', () => {
        const parsed = MetadataSchema.safeParse({
            ...base,
            externalRefs: [{ kind: 'github_pr', repo: 'x', number: 1 }]
        })
        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.data.externalRefs).toEqual([])
        }
    })

    it('rejects more than one primary GitHub PR', () => {
        const primaryA = {
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1,
            url: 'https://github.com/tiann/hapi/pull/1',
            role: 'primary' as const
        }
        const primaryB = {
            ...primaryA,
            number: 2,
            url: 'https://github.com/tiann/hapi/pull/2'
        }
        expect(ExternalRefsSchema.safeParse([primaryA, primaryB]).success).toBe(false)
        expect(MetadataSchema.safeParse({
            ...base,
            externalRefs: [primaryA, primaryB]
        }).success).toBe(false)
    })

    it('rejects duplicate GitHub PR identities including repo casing variants', () => {
        const primary = {
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1163,
            url: 'https://github.com/tiann/hapi/pull/1163',
            role: 'primary' as const
        }
        const duplicateSecondary = {
            kind: 'github_pr' as const,
            repo: 'Tiann/Hapi',
            number: 1163,
            url: 'https://github.com/Tiann/Hapi/pull/1163',
            role: 'secondary' as const
        }
        expect(ExternalRefsSchema.safeParse([primary, duplicateSecondary]).success).toBe(false)
        expect(MetadataSchema.safeParse({
            ...base,
            externalRefs: [primary, duplicateSecondary]
        }).success).toBe(false)
    })

    it('rejects more than MAX_EXTERNAL_REFS entries', () => {
        const refs = Array.from({ length: 33 }, (_, index) => ({
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: index + 1,
            url: `https://github.com/tiann/hapi/pull/${index + 1}`,
            role: 'secondary' as const
        }))
        expect(ExternalRefsSchema.safeParse(refs).success).toBe(false)
    })
})

describe('getPrimaryGithubPrRef', () => {
    it('returns the primary github_pr ref', () => {
        const primary = {
            kind: 'github_pr' as const,
            repo: 'a/b',
            number: 1,
            url: 'https://github.com/a/b/pull/1',
            role: 'primary' as const
        }
        const secondary = {
            kind: 'github_pr' as const,
            repo: 'a/b',
            number: 2,
            url: 'https://github.com/a/b/pull/2',
            role: 'secondary' as const
        }
        expect(getPrimaryGithubPrRef([secondary, primary])).toEqual(primary)
    })

    it('returns null when no primary github_pr exists', () => {
        expect(getPrimaryGithubPrRef(undefined)).toBeNull()
        expect(getPrimaryGithubPrRef([])).toBeNull()
        expect(getPrimaryGithubPrRef([{
            kind: 'github_pr',
            repo: 'a/b',
            number: 9,
            url: 'https://github.com/a/b/pull/9',
            role: 'secondary'
        }])).toBeNull()
    })
})

describe('parseGithubPrInput', () => {
    it('parses owner/repo#N and canonical URLs', () => {
        expect(parseGithubPrInput('tiann/hapi#1162')).toEqual({
            ok: true,
            repo: 'tiann/hapi',
            number: 1162,
            url: 'https://github.com/tiann/hapi/pull/1162'
        })
        expect(parseGithubPrInput('https://github.com/tiann/hapi/pull/1162')).toEqual({
            ok: true,
            repo: 'tiann/hapi',
            number: 1162,
            url: 'https://github.com/tiann/hapi/pull/1162'
        })
    })

    it('rejects non-GitHub or malformed input', () => {
        expect(parseGithubPrInput('').ok).toBe(false)
        expect(parseGithubPrInput('https://gitlab.com/a/b/-/merge_requests/1').ok).toBe(false)
        expect(parseGithubPrInput('not-a-ref').ok).toBe(false)
        expect(parseGithubPrInput('https://ghe.com/a/b/pull/1').ok).toBe(false)
    })

    it('parses GHES hosts (*.ghe.com) and preserves the host in the URL', () => {
        expect(parseGithubPrInput('https://lhs.ghe.com/lockhouse/lockhouse/pull/42')).toEqual({
            ok: true,
            repo: 'lockhouse/lockhouse',
            number: 42,
            url: 'https://lhs.ghe.com/lockhouse/lockhouse/pull/42'
        })
    })

    // Review finding (hapi#2147, follow-up on the port-stripping identity
    // bug): the URL was rebuilt from `url.hostname`, discarding a
    // non-default port before the identity helpers ever saw it — every
    // entry point that reaches this parser (LinkPrDialog, `hapi link-pr`,
    // MCP `link_pr`) stored the port-stripped URL regardless of the
    // identity fix.
    it('preserves a non-default port when parsing a GHES PR URL', () => {
        expect(parseGithubPrInput('https://tenant.ghe.com:8443/acme/repo/pull/7')).toEqual({
            ok: true,
            repo: 'acme/repo',
            number: 7,
            url: 'https://tenant.ghe.com:8443/acme/repo/pull/7'
        })
    })
})

describe('buildGithubPrExternalRef', () => {
    it('builds a canonical primary ref', () => {
        expect(buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1162,
            source: 'agent',
            linkedAt: 42
        })).toEqual({
            kind: 'github_pr',
            repo: 'tiann/hapi',
            number: 1162,
            url: 'https://github.com/tiann/hapi/pull/1162',
            role: 'primary',
            source: 'agent',
            linkedAt: 42
        })
    })

    it('builds a GHES-hosted ref that passes ExternalRefsSchema', () => {
        const ref = buildGithubPrExternalRef({
            repo: 'lockhouse/lockhouse',
            number: 42,
            host: 'lhs.ghe.com',
            source: 'user',
            linkedAt: 1
        })
        expect(ref.url).toBe('https://lhs.ghe.com/lockhouse/lockhouse/pull/42')
        expect(ExternalRefsSchema.safeParse([ref]).success).toBe(true)
    })
})

describe('upsertGithubPrIntoExternalRefs', () => {
    it('upserting a primary into MAX_EXTERNAL_REFS secondaries exceeds the cap', () => {
        const secondaries = Array.from({ length: 32 }, (_, index) => ({
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: index + 1,
            url: `https://github.com/tiann/hapi/pull/${index + 1}`,
            role: 'secondary' as const
        }))
        const primary = buildGithubPrExternalRef({ repo: 'tiann/hapi', number: 99, role: 'primary' })
        const next = upsertGithubPrIntoExternalRefs(secondaries, primary)
        expect(ExternalRefsSchema.safeParse(next).success).toBe(false)
    })

    it('preserves cached health when re-linking the same PR', () => {
        const existing = buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1163,
            source: 'user',
            linkedAt: 100,
            openState: 'open',
            checks: 'pending',
            merge: 'unstable',
            statusCheckedAt: 200,
            estateCode: 'ci_pending'
        })
        const incoming = buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1163,
            source: 'agent',
            linkedAt: 300
        })
        expect(upsertGithubPrIntoExternalRefs([existing], incoming)).toEqual([{
            ...existing,
            source: 'agent',
            linkedAt: 300,
            role: 'primary'
        }])
    })

    it('matches the same PR when repo casing differs', () => {
        const existing = buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1163,
            source: 'user',
            linkedAt: 100,
            checks: 'pass',
            statusCheckedAt: 200
        })
        const incoming = buildGithubPrExternalRef({
            repo: 'Tiann/HAPI',
            number: 1163,
            source: 'agent',
            linkedAt: 300
        })
        expect(upsertGithubPrIntoExternalRefs([existing], incoming)).toEqual([{
            ...existing,
            source: 'agent',
            linkedAt: 300,
            role: 'primary'
        }])
    })

    it('drops a competing primary when linking a different PR', () => {
        const prior = buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1,
            linkedAt: 1,
            checks: 'pass'
        })
        const next = buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 2,
            linkedAt: 2
        })
        expect(upsertGithubPrIntoExternalRefs([prior], next)).toEqual([next])
    })

    it('preserves GHES host when re-linking the same PR', () => {
        const existing = buildGithubPrExternalRef({
            repo: 'lockhouse/lockhouse',
            number: 42,
            host: 'lhs.ghe.com',
            source: 'user',
            linkedAt: 100,
            checks: 'pass',
            statusCheckedAt: 200
        })
        const incoming = buildGithubPrExternalRef({
            repo: 'lockhouse/lockhouse',
            number: 42,
            host: 'lhs.ghe.com',
            source: 'agent',
            linkedAt: 300
        })
        expect(upsertGithubPrIntoExternalRefs([existing], incoming)).toEqual([{
            ...existing,
            source: 'agent',
            linkedAt: 300,
            role: 'primary'
        }])
    })

    it('treats same repo#N on different hosts as distinct identities', () => {
        const github = buildGithubPrExternalRef({
            repo: 'owner/repo',
            number: 42,
            role: 'secondary',
            checks: 'pass',
            statusCheckedAt: 100
        })
        const ghes = buildGithubPrExternalRef({
            repo: 'owner/repo',
            number: 42,
            host: 'acme.ghe.com',
            role: 'secondary',
            checks: 'fail',
            statusCheckedAt: 200
        })
        expect(ExternalRefsSchema.safeParse([github, ghes]).success).toBe(true)
        const next = upsertGithubPrIntoExternalRefs([github], ghes)
        expect(next).toHaveLength(2)
        expect(next).toEqual(expect.arrayContaining([github, ghes]))
        // Cached health must not bleed across hosts.
        const ghesStored = next.find(
            (ref) => ref.kind === 'github_pr' && ref.url.includes('acme.ghe.com')
        )
        expect(ghesStored?.kind).toBe('github_pr')
        if (ghesStored?.kind === 'github_pr') {
            expect(ghesStored.checks).toBe('fail')
            expect(ghesStored.statusCheckedAt).toBe(200)
        }
    })

    // Review finding (hapi#2147): host identity was derived via `.hostname`,
    // which strips the port — two distinct GHE instances on the same
    // hostname but different ports collapsed onto one identity, so linking
    // the second silently replaced the first instead of coexisting like the
    // different-hosts case above.
    it('treats same repo#N on different ports of the same host as distinct identities', () => {
        const port8443 = buildGithubPrExternalRef({
            repo: 'acme/repo',
            number: 7,
            host: 'ghe.example:8443',
            role: 'secondary',
            checks: 'pass',
            statusCheckedAt: 100
        })
        const port9443 = buildGithubPrExternalRef({
            repo: 'acme/repo',
            number: 7,
            host: 'ghe.example:9443',
            role: 'secondary',
            checks: 'fail',
            statusCheckedAt: 200
        })
        const next = upsertGithubPrIntoExternalRefs([port8443], port9443)
        expect(next).toHaveLength(2)
        expect(next).toEqual(expect.arrayContaining([port8443, port9443]))
        const port9443Stored = next.find((ref) => ref.url.includes(':9443'))
        expect(port9443Stored && 'checks' in port9443Stored ? port9443Stored.checks : undefined).toBe('fail')
        expect(port9443Stored && 'statusCheckedAt' in port9443Stored ? port9443Stored.statusCheckedAt : undefined).toBe(200)
    })
})

describe('pr chip display profile', () => {
    const baseRef = buildGithubPrExternalRef({
        repo: 'tiann/hapi',
        number: 1163,
        checks: 'pass',
        merge: 'clean',
        statusCheckedAt: 1_700_000_000_000
    })

    it('uses generic forge labels with no Meta prose by default', () => {
        const display = resolveGithubPrChipDisplay(baseRef, DEFAULT_PR_CHIP_DISPLAY, 1_700_000_000_000)
        expect(display.label).toBe('ready to merge')
        expect(display.emoji).toBe('')
        expect(display.action).toBeUndefined()
        expect(formatGithubPrChipLabel(baseRef, display)).toBe('PR#1163')
    })

    it('lets estateCodes override emoji and action terms', () => {
        const profile = mergePrChipDisplayProfile({
            estateCodes: {
                'babysit.green': {
                    emoji: '✅',
                    tone: 'ok',
                    label: 'clean',
                    action: 'full green — wait on tiann'
                }
            }
        })
        const ref = { ...baseRef, estateCode: 'babysit.green' }
        const display = resolveGithubPrChipDisplay(ref, profile, 1_700_000_000_000)
        expect(display.emoji).toBe('✅')
        expect(display.action).toBe('full green — wait on tiann')
        expect(formatGithubPrChipLabel(ref, display)).toBe('✅#1163')
    })

    it('mutes to ? when statusCheckedAt is older than staleMs', () => {
        const display = resolveGithubPrChipDisplay(
            baseRef,
            DEFAULT_PR_CHIP_DISPLAY,
            1_700_000_000_000 + DEFAULT_PR_CHIP_DISPLAY.staleMs + 1
        )
        expect(display.stale).toBe(true)
        expect(formatGithubPrChipLabel(baseRef, display)).toBe('?#1163')
    })

    it('accepts optional cached status fields (ADR D8)', () => {
        const parsed = ExternalRefSchema.safeParse({
            ...validPr,
            status: 'clean',
            statusCheckedAt: 1_700_000_000_000,
            statusAction: 'full green — wait on tiann'
        })
        expect(parsed.success).toBe(true)
        if (parsed.success && parsed.data.kind === 'github_pr') {
            expect(parsed.data.status).toBe('clean')
        }
    })

    it('accepts needs_operator hold status (babysit.hold)', () => {
        const parsed = ExternalRefSchema.safeParse({
            ...validPr,
            status: 'needs_operator',
            statusCheckedAt: 1_700_000_000_000,
            statusAction: 'HOLD @tiann: please trim'
        })
        expect(parsed.success).toBe(true)
        if (parsed.success && parsed.data.kind === 'github_pr') {
            expect(parsed.data.status).toBe('needs_operator')
        }
    })

    it('accepts a status value outside this project\'s own vocabulary (operator decision, hapi#238 schema reconciliation)', () => {
        // Regression: status used to be a hardcoded GithubPrStatusSchema enum
        // — this fork's own chip-emoji vocabulary, not a universal concept
        // every project embedding this schema shares. A project with its own
        // PR-workflow status values must be able to write them without the
        // wire schema rejecting the whole ref (and by extension the whole
        // metadata object) over a string it doesn't recognize.
        // GithubPrStatusSchema/GithubPrStatus still exist for this project's
        // own UI code to use as a *display* convenience, just not as the
        // wire-level validator.
        expect(ExternalRefSchema.safeParse({
            ...validPr,
            status: 'purple'
        }).success).toBe(true)
    })

    it('preserves fork-tooling fields beyond the ones this schema explicitly names (operator decision, hapi#238)', () => {
        // Regression: a plain z.object() with no .passthrough() silently
        // strips unrecognized keys on every parse — hapi-meta-daily.sh
        // writes estateCode/openState/checks/merge beyond what this schema
        // ever named, and those would vanish the moment metadata round-trips
        // through this schema without this.
        const parsed = ExternalRefSchema.safeParse({
            ...validPr,
            estateCode: 'fork',
            openState: 'open',
            checks: 'passing',
            merge: 'clean'
        })
        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.data).toMatchObject({ estateCode: 'fork', openState: 'open', checks: 'passing', merge: 'clean' })
        }
    })

    it('accepts a GHE-hosted PR url, not just github.com (operator decision, hapi#238)', () => {
        // A GHE-hosted project's PRs are exactly as valid a "connection" as a
        // github.com one — the board feature already supports GHE hosts for
        // issues; PRs are no more HAPI/github.com-specific.
        const parsed = ExternalRefSchema.safeParse({
            kind: 'github_pr',
            repo: 'lockhouse/repo',
            number: 9,
            url: 'https://lhs.ghe.com/lockhouse/repo/pull/9',
            role: 'primary'
        })
        expect(parsed.success).toBe(true)
    })

    it('still rejects a userinfo-deceptive url pointing at a different host than it displays', () => {
        const parsed = ExternalRefSchema.safeParse({
            ...validPr,
            url: 'https://github.com@evil.example/tiann/hapi/pull/1160'
        })
        expect(parsed.success).toBe(false)
    })

    it('drops a malformed externalRefs entry instead of rejecting the whole object', () => {
        const parsed = MetadataSchema.safeParse({
            ...base,
            externalRefs: [{ kind: 'github_pr', repo: 'x', number: 1 }]
        })
        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.data.externalRefs).toEqual([])
        }
    })

    it('preserves the rest of a session\'s metadata around a malformed ref (Codex review, hapi#238)', () => {
        const parsed = MetadataSchema.safeParse({
            ...base,
            name: 'My session',
            externalRefs: [{ kind: 'github_pr', repo: 'x', number: 1 }]
        })
        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.data.name).toBe('My session')
            expect(parsed.data.path).toBe(base.path)
            expect(parsed.data.host).toBe(base.host)
            expect(parsed.data.externalRefs).toEqual([])
        }
    })

    it('keeps Meta status fields on idempotent same-PR re-link', () => {
        const existing = [buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1205,
            role: 'primary',
            source: 'inferred',
            linkedAt: 100,
            status: 'needs_work',
            statusCheckedAt: 200,
            statusAction: 'CI failing'
        })]
        const relink = [buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1205,
            role: 'primary',
            source: 'agent',
            linkedAt: 300
        })]

        expect(preserveGithubPrStatusCache(existing, relink)).toEqual([{
            kind: 'github_pr',
            repo: 'tiann/hapi',
            number: 1205,
            url: 'https://github.com/tiann/hapi/pull/1205',
            role: 'primary',
            source: 'agent',
            linkedAt: 300,
            status: 'needs_work',
            statusCheckedAt: 200,
            statusAction: 'CI failing'
        }])
    })

    it('does not carry status onto a different PR', () => {
        const existing = [buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1205,
            status: 'clean',
            statusCheckedAt: 200,
            statusAction: 'green'
        })]
        const next = [buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 999,
            source: 'user',
            linkedAt: 300
        })]
        expect(preserveGithubPrStatusCache(existing, next)).toEqual(next)
    })

    it('lets an explicit incoming status win', () => {
        const existing = [buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1205,
            status: 'needs_work',
            statusCheckedAt: 200,
            statusAction: 'old'
        })]
        const next = [buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1205,
            status: 'clean',
            statusCheckedAt: 400,
            statusAction: 'full green'
        })]
        expect(preserveGithubPrStatusCache(existing, next)).toEqual(next)
    })

    it('keeps prior status but prefers incoming statusCheckedAt (Meta refresh clock)', () => {
        const existing = [buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 897,
            status: 'clean',
            statusCheckedAt: 200,
            statusAction: 'full green — wait on tiann'
        })]
        const refresh = [buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 897,
            source: 'inferred',
            linkedAt: 100,
            statusCheckedAt: 999
        })]
        expect(preserveGithubPrStatusCache(existing, refresh)).toEqual([{
            kind: 'github_pr',
            repo: 'tiann/hapi',
            number: 897,
            url: 'https://github.com/tiann/hapi/pull/897',
            role: 'primary',
            source: 'inferred',
            linkedAt: 100,
            status: 'clean',
            statusCheckedAt: 999,
            statusAction: 'full green — wait on tiann'
        }])
    })

    it('maps Meta emoji to chip fields and skips ?', () => {
        expect(githubPrChipStatusFromEmoji('✅', 'full green — wait on tiann', 42)).toEqual({
            status: 'clean',
            statusCheckedAt: 42,
            statusAction: 'full green — wait on tiann'
        })
        expect(githubPrChipStatusFromEmoji('🔁', 'CI running', 42)?.status).toBe('pending')
        expect(githubPrChipStatusFromEmoji('?', 'retry', 42)).toBeNull()
        expect(githubPrChipStatusFromEmoji('❓', 'stale', 42)).toBeNull()
    })

    it('detects primary needing first-attach status and applies fields', () => {
        const bare = [buildGithubPrExternalRef({
            repo: 'tiann/hapi',
            number: 1219,
            source: 'agent',
            linkedAt: 1
        })]
        expect(primaryGithubPrNeedingStatus(bare)?.number).toBe(1219)
        expect(primaryGithubPrNeedingStatus(withGithubPrChipStatus(
            bare,
            1219,
            { status: 'clean', statusCheckedAt: 99, statusAction: 'full green' }
        ))).toBeNull()
    })
})
