import { existsSync } from 'node:fs'
import { Hono } from 'hono'
import { z } from 'zod'
import {
    FLEET_UPGRADE_POLICIES,
    inferMachineArch,
    machineTrailsUpgradeOffer,
    type HubUpgradeOffer,
} from '@hapi/protocol/upgradeChannel'
import type { WebAppEnv } from '../middleware/auth'
import { ensureCliArtifact, findArtifactMetaBySha256 } from '../../upgrade/cliArtifact'
import { defaultHubPackageRoot, resolveUpgradeOffer } from '../../upgrade/resolveUpgradeOffer'
import {
    listSoupAvailablePlatforms,
    resolveOfferPlatformArch,
} from '../../upgrade/offerPlatform'
import {
    attachSoupTipKnowledge,
    ensureSoupCliArtifact,
    preferPublishedSoupTip,
    readPublishedSoupTip,
    soupTipToUpgradeOffer,
} from '../../upgrade/soupArtifact'
import { attachTipKnowledgeOrFetchedNotes } from '../../upgrade/soupReleaseNotesFetch'
import {
    getEffectiveFleetUpgradePolicy,
    getFleetUpgradeMachinePolicies,
    getFleetUpgradePolicy,
    setFleetUpgradeMachinePolicy,
    setFleetUpgradePolicy,
} from '../../upgrade/fleetUpgradePolicy'
import {
    buildFleetUpgradeCurrencyView,
    continuousIdleMsFromCurrency,
    fleetUpgradeHubLocalMachineId,
    getFleetUpgradeCurrency,
    listFleetUpgradeCurrency,
} from '../../upgrade/fleetUpgradeCurrency'
import { cancelFleetUpgradeNotice } from '../../upgrade/fleetUpgradeOrchestrator'
import {
    getFleetUpgradeDrainState,
} from '../../upgrade/fleetUpgradeDrain'
import {
    evaluateFleetUpgradeSchedule,
    resolveFleetUpgradeScheduleKnobs,
} from '../../upgrade/fleetUpgradeSchedule'
import {
    hubInstallTrailsStagedTip,
    resolveHubDataPaths,
} from '../../upgrade/hubLayerBRuntime'
import { buildPreMigrateSnapshotView } from '../../upgrade/preMigrateDbSnapshot'
import { getConfiguration } from '../../configuration'
import { constantTimeEquals } from '../../utils/crypto'
import { parseAccessToken } from '../../utils/accessToken'
import type { SyncEngine } from '../../sync/syncEngine'

const bearerSchema = z.string().regex(/^Bearer\s+(.+)$/i)

function offerPlatformArchFromRequest(c: {
    req: {
        query: (key: string) => string | undefined
        header: (key: string) => string | undefined
    }
}): { platform: string; arch: string } {
    return resolveOfferPlatformArch({
        queryPlatform: c.req.query('platform'),
        queryArch: c.req.query('arch'),
        headerPlatform: c.req.header('x-hapi-platform'),
        headerArch: c.req.header('x-hapi-arch'),
    })
}

function resolveOfferFallback(platform: string, arch: string): HubUpgradeOffer {
    let fallback = resolveUpgradeOffer({
        hubPackageRoot: defaultHubPackageRoot(),
        execPath: process.execPath,
    })
    // HAPI_UPGRADE_CHANNEL=off is a hard kill — do not re-arm via soup tip
    // overlay (#360 P1). Knowledge (tag + notes) is a separate read that never
    // changes channel or attaches an artifact (#335).
    if (fallback.channel === 'off') {
        return attachSoupTipKnowledge(fallback, readPublishedSoupTip())
    }
    // Overlay sealed/published tip whenever prefer-soup is on — pets may detect
    // as npm channel yet still serve hub-artifact tip + NOTES (#304 follow-up).
    if (preferPublishedSoupTip()) {
        const tip = readPublishedSoupTip()
        if (tip) {
            const soupOffer = soupTipToUpgradeOffer(tip, platform, arch, fallback)
            if (soupOffer) {
                return soupOffer
            }
        }
    }
    if (platform !== process.platform || arch !== process.arch) {
        return { ...fallback, artifact: undefined }
    }
    return fallback
}

async function upgradeOfferResponse(offer: HubUpgradeOffer) {
    // Prefer-soup still owns availablePlatforms inventory; knowledge attach runs
    // even when prefer is off so channel=off / unsubscribed hosts still get
    // tip identity + notes for the banner (#335). When no local tip exists,
    // read the public GitHub release body for the running digest (#335 fetch).
    const tip = readPublishedSoupTip()
    const withKnowledge = await attachTipKnowledgeOrFetchedNotes(offer, tip)
    return {
        offer: withKnowledge,
        policy: getFleetUpgradePolicy(),
        ...(preferPublishedSoupTip() && tip
            ? { availablePlatforms: listSoupAvailablePlatforms(tip) }
            : {}),
    }
}

/**
 * Web (JWT) routes: upgrade offer for the UI.
 */
export function createUpgradeRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/upgrade/offer', async (c) => {
        const { platform, arch } = offerPlatformArchFromRequest(c)
        const engine = getSyncEngine()
        const offer = engine?.getHubUpgradeOffer(platform, arch)
            ?? resolveOfferFallback(platform, arch)
        return c.json(await upgradeOfferResponse(offer))
    })

    const policyBody = z.object({ policy: z.enum(FLEET_UPGRADE_POLICIES as unknown as [string, ...string[]]) })

    app.put('/upgrade/policy', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Fleet upgrade policy is only available in the default namespace' }, 403)
        }
        const parsed = policyBody.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) {
            return c.json({ error: 'Invalid policy' }, 400)
        }
        try {
            await setFleetUpgradePolicy(parsed.data.policy as (typeof FLEET_UPGRADE_POLICIES)[number])
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to update fleet upgrade policy'
            return c.json({ error: message }, 500)
        }
        return c.json({ policy: getFleetUpgradePolicy() })
    })

    app.get('/upgrade/machine-policies', (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Fleet upgrade machine policies are only available in the default namespace' }, 403)
        }
        return c.json({
            hubPolicy: getFleetUpgradePolicy(),
            machines: getFleetUpgradeMachinePolicies(),
        })
    })

    const machinePolicyBody = z.object({
        policy: z.union([
            z.enum(FLEET_UPGRADE_POLICIES as unknown as [string, ...string[]]),
            z.null(),
        ]),
    })

    app.put('/upgrade/machine-policies/:machineId', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Fleet upgrade machine policies are only available in the default namespace' }, 403)
        }
        const machineId = c.req.param('machineId')
        const parsed = machinePolicyBody.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) {
            return c.json({ error: 'Invalid policy (silent|alert|auto|null)' }, 400)
        }
        try {
            const machines = await setFleetUpgradeMachinePolicy(
                machineId,
                parsed.data.policy as (typeof FLEET_UPGRADE_POLICIES)[number] | null,
            )
            return c.json({
                machineId,
                policy: parsed.data.policy,
                effective: getEffectiveFleetUpgradePolicy(machineId),
                machines,
            })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to update machine policy'
            return c.json({ error: message }, 500)
        }
    })

    const pushBody = z.object({
        machineIds: z.array(z.string().min(1)).min(1),
        forceAlert: z.boolean().optional(),
    })

    /**
     * A6.5 currency surface (#359 req 6). Auditors assert gap without
     * reimplementing the clock. `currencyUnknown: true` while trailing means
     * the clock is missing — never treat as current.
     */
    app.get('/upgrade/currency', (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Fleet upgrade currency is only available in the default namespace' }, 403)
        }
        const nowMs = Date.now()
        const knobs = resolveFleetUpgradeScheduleKnobs()
        const drain = getFleetUpgradeDrainState()
        const engine = getSyncEngine()
        const namespace = c.get('namespace')

        // Enumerate known machines + hub-local independently of stored clocks
        // so trailing-without-clock surfaces as currencyUnknown (#360 P2).
        type Candidate = { machineId: string; trailing: boolean; tipKey: string | null; isWorking: boolean }
        const candidates: Candidate[] = []
        const seen = new Set<string>()

        const hubTrail = hubInstallTrailsStagedTip()
        const hubId = fleetUpgradeHubLocalMachineId()
        candidates.push({
            machineId: hubId,
            trailing: hubTrail.trailing,
            tipKey: hubTrail.trailing ? hubTrail.tipKey : null,
            isWorking: engine?.hasAnyWorkingSessions() ?? false,
        })
        seen.add(hubId)

        for (const machine of engine?.getMachines() ?? []) {
            if (machine.namespace !== namespace) continue
            const mid = machine.id
            if (seen.has(mid)) continue
            seen.add(mid)
            // engine?.getMachines() does not narrow `engine` — keep optional
            // chains here (soup absorb typecheck against current upstream base).
            const offer = engine?.getHubUpgradeOffer(
                machine.metadata?.platform ?? undefined,
                machine.metadata?.arch ?? inferMachineArch(machine.metadata?.platform) ?? undefined,
            )
            let trailing = false
            let tipKey: string | null = null
            if (offer && offer.channel !== 'off') {
                trailing = machineTrailsUpgradeOffer(
                    offer,
                    machine.metadata?.happyCliVersion,
                    machine.metadata?.capabilities,
                    machine.metadata?.cliArtifactGeneration,
                    { machinePlatform: machine.metadata?.platform },
                )
                tipKey = trailing
                    ? `${offer.channel}:${offer.targetVersion}:${offer.targetGeneration ?? ''}`
                    : null
            }
            const workingIds = engine?.listWorkingSessionIdsOnMachine(mid, namespace) ?? []
            candidates.push({
                machineId: mid,
                trailing,
                tipKey,
                isWorking: workingIds.length > 0,
            })
        }

        // Also include any currency rows for machines no longer in cache
        // (auditor should still see the clock until cleared).
        for (const row of listFleetUpgradeCurrency()) {
            if (seen.has(row.machineId)) continue
            seen.add(row.machineId)
            candidates.push({
                machineId: row.machineId,
                trailing: true,
                tipKey: row.tipKey,
                isWorking: false,
            })
        }

        const rows = candidates
            .filter((cnd) => cnd.trailing || getFleetUpgradeCurrency(cnd.machineId))
            .map((cnd) => {
                const row = getFleetUpgradeCurrency(cnd.machineId)
                const decision = evaluateFleetUpgradeSchedule({
                    nowMs,
                    newerAvailableSinceMs: row?.newerAvailableSinceMs ?? null,
                    continuousIdleMs: continuousIdleMsFromCurrency(row, nowMs, cnd.isWorking),
                    isWorking: cnd.isWorking,
                    noticeArmedAtMs: row?.noticeArmedAtMs ?? null,
                    cooldownUntilMs: row?.cooldownUntilMs ?? null,
                    noticeCancelled: false,
                    knobs,
                })
                return buildFleetUpgradeCurrencyView({
                    machineId: cnd.machineId,
                    trailing: cnd.trailing,
                    tipKey: cnd.tipKey ?? row?.tipKey ?? null,
                    nowMs,
                    isWorking: cnd.isWorking,
                    phase: decision.phase,
                    knobs,
                })
            })
        // #361 — operator-visible "is this box protected?" without SSH.
        let dataDir: string | null = null
        try {
            dataDir = getConfiguration().dataDir
        } catch {
            dataDir = resolveHubDataPaths().dataDir
        }
        const preMigrateDbSnapshot = buildPreMigrateSnapshotView(dataDir, nowMs)

        return c.json({
            at: new Date(nowMs).toISOString(),
            deadlineDays: knobs.deadlineDays,
            hardCeilingDays: 14,
            upgradeDrain: drain,
            preMigrateDbSnapshot,
            machines: rows,
        })
    })

    app.post('/upgrade/currency/:machineId/cancel-notice', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Fleet upgrade currency is only available in the default namespace' }, 403)
        }
        const machineId = c.req.param('machineId')
        const cancelled = cancelFleetUpgradeNotice(machineId, Date.now())
        if (!cancelled) {
            return c.json({ error: 'No notice window armed for this machine' }, 404)
        }
        return c.json({ cancelled: true, machineId })
    })

    /** Operator-initiated fan-out. Does not run on keepalive. */
    app.post('/fleet/push-upgrade', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Fleet push is only available in the default namespace' }, 403)
        }
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }
        const parsed = pushBody.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) {
            return c.json({ error: 'Invalid body; expected { machineIds: string[], forceAlert?: boolean }' }, 400)
        }
        const { results } = await engine.pushFleetUpgrade({
            namespace: c.get('namespace'),
            machineIds: parsed.data.machineIds,
            forceAlert: parsed.data.forceAlert,
        })
        return c.json({ results })
    })

    return app
}

type CliEnv = {
    Variables: {
        namespace: string
    }
}

/**
 * CLI-token routes: binary artifact download for runner-self-upgrade.
 * Mounted at `/cli` (same auth as other CLI HTTP routes).
 */
export function createUpgradeCliRoutes(): Hono<CliEnv> {
    const app = new Hono<CliEnv>()

    app.use('/upgrade/*', async (c, next) => {
        const raw = c.req.header('authorization')
        if (!raw) {
            return c.json({ error: 'Missing Authorization header' }, 401)
        }
        const parsed = bearerSchema.safeParse(raw)
        if (!parsed.success) {
            return c.json({ error: 'Invalid Authorization header' }, 401)
        }
        const token = parsed.data.replace(/^Bearer\s+/i, '')
        const configuration = getConfiguration()
        const parsedToken = parseAccessToken(token)
        if (!parsedToken || !constantTimeEquals(parsedToken.baseToken, configuration.cliApiToken)) {
            return c.json({ error: 'Invalid token' }, 401)
        }
        c.set('namespace', parsedToken.namespace)
        await next()
        return
    })

    /** CLI-token offer — same platform selection as JWT GET /api/upgrade/offer (#284). */
    app.get('/upgrade/offer', async (c) => {
        const { platform, arch } = offerPlatformArchFromRequest(c)
        return c.json(await upgradeOfferResponse(resolveOfferFallback(platform, arch)))
    })

    app.get('/upgrade/cli-artifact', async (c) => {
        const config = getConfiguration()
        const version = c.req.query('version')
        const { platform, arch } = offerPlatformArchFromRequest(c)

        const baseOffer = resolveUpgradeOffer({
            hubPackageRoot: defaultHubPackageRoot(),
            execPath: process.execPath,
        })
        // Kill switch before soup overlay — otherwise a published tip turns
        // channel=off into hub-artifact and this 403 never fires (#360 P1).
        if (baseOffer.channel === 'off') {
            return c.json({ error: 'Fleet upgrade disabled' }, 403)
        }
        let effectiveOffer = baseOffer
        if (preferPublishedSoupTip()) {
            const tip = readPublishedSoupTip()
            if (tip) {
                const soupOffer = soupTipToUpgradeOffer(
                    tip,
                    platform,
                    arch,
                    baseOffer,
                )
                if (soupOffer) {
                    effectiveOffer = soupOffer
                }
            }
        }
        const targetVersion = version || effectiveOffer.targetVersion

        if (effectiveOffer.channel === 'off') {
            return c.json({ error: 'Fleet upgrade disabled' }, 403)
        }

        // Only serve the hub's current offer version — prevents arbitrary-version
        // compiles and keeps path tokens aligned with a known semver / soup tag.
        if (targetVersion !== effectiveOffer.targetVersion) {
            return c.json({ error: 'Unsupported artifact version' }, 400)
        }

        try {
            const wantedSha = c.req.query('sha256')
            if (wantedSha) {
                // Digest-pinned offer: serve the retained bytes only. Do not
                // rebuild — a newer generation would fail the runner's sha check.
                const retained = findArtifactMetaBySha256(wantedSha, config.dataDir, {
                    preferVersion: targetVersion,
                })
                if (!retained || !existsSync(retained.path)) {
                    // Soup tip may not yet be mirrored into upgrade-artifacts —
                    // materialize on demand when the digest matches the tip.
                    if (
                        preferPublishedSoupTip()
                        && effectiveOffer.targetVersion.startsWith('hapi-soup-v')
                    ) {
                        const tip = readPublishedSoupTip()
                        if (tip && tip.tag === effectiveOffer.targetVersion) {
                            const meta = ensureSoupCliArtifact({
                                tip,
                                platform,
                                arch,
                                dataDir: config.dataDir,
                            })
                            if (meta.sha256 === wantedSha.trim().toLowerCase() && existsSync(meta.path)) {
                                return new Response(Bun.file(meta.path), {
                                    headers: {
                                        'Content-Type': 'application/octet-stream',
                                        'Content-Disposition': `attachment; filename="hapi-${meta.version}"`,
                                        'X-Hapi-Artifact-Sha256': meta.sha256,
                                        'X-Hapi-Artifact-Version': meta.version,
                                    },
                                })
                            }
                        }
                    }
                    return c.json({ error: 'Artifact not retained for digest' }, 404)
                }
                // Digest is identity. An older soup-tag sidecar with the same SHA
                // must not 400 (Teemo/homelab 2026-10-06: reused linux/win bytes
                // across hapi-soup-v* tags). PreferVersion already picks the
                // current tag when present; leftover mismatch still serves.
                if (retained.version !== targetVersion) {
                    console.warn(
                        '[fleet-upgrade] serving reused digest under older sidecar version',
                        { retained: retained.version, offer: targetVersion, sha256: wantedSha },
                    )
                }
                return new Response(Bun.file(retained.path), {
                    headers: {
                        'Content-Type': 'application/octet-stream',
                        'Content-Disposition': `attachment; filename="hapi-${retained.version}"`,
                        'X-Hapi-Artifact-Sha256': retained.sha256,
                        'X-Hapi-Artifact-Version': retained.version,
                    },
                })
            }

            // Unpinned: soup tip → retain published bytes; else compile from tree.
            const tip = preferPublishedSoupTip()
                && targetVersion.startsWith('hapi-soup-v')
                ? readPublishedSoupTip()
                : null
            const meta = tip && tip.tag === targetVersion
                ? ensureSoupCliArtifact({
                    tip,
                    platform,
                    arch,
                    dataDir: config.dataDir,
                })
                : await ensureCliArtifact({
                    version: targetVersion,
                    platform,
                    arch,
                    dataDir: config.dataDir,
                    hubPackageRoot: defaultHubPackageRoot(),
                })
            if (!existsSync(meta.path)) {
                return c.json({ error: 'Artifact missing on disk' }, 404)
            }

            return new Response(Bun.file(meta.path), {
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'Content-Disposition': `attachment; filename="hapi-${meta.version}"`,
                    'X-Hapi-Artifact-Sha256': meta.sha256,
                    'X-Hapi-Artifact-Version': meta.version,
                },
            })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to build artifact'
            if (message.startsWith('Invalid artifact ')) {
                return c.json({ error: message }, 400)
            }
            return c.json({ error: message }, 503)
        }
    })

    return app
}
