/**
 * Fleet-upgrade policy: hub default + optional per-machine overrides.
 *
 * Steady-state apply is a **pull** (box watches seal / local offer) — see
 * docs/plans/2026-10-13-fleet-seal-contract.md. Hub default (Settings) is
 * silent/alert/auto for banner UX and as the fallback when a machine has no
 * override. Default is `auto` (#292): joining the fleet is consent. Effective
 * `auto` (hub default or per-machine override) keepalive / machine-updated
 * pull-applies once the live self-upgrade RPC is registered; deliberate
 * `POST /fleet/push-upgrade` remains available. Opt down to alert/silent in
 * Settings when a host should not auto-converge.
 */
import {
    DEFAULT_FLEET_UPGRADE_POLICY,
    isFleetUpgradePolicy,
    type FleetUpgradePolicy,
} from '@hapi/protocol/upgradeChannel'
import { getSettingsFile, updateSettings } from '../config/settings'

let cachedPolicy: FleetUpgradePolicy = DEFAULT_FLEET_UPGRADE_POLICY
let cachedMachinePolicies: Record<string, FleetUpgradePolicy> = {}
let dataDir: string | null = null

export function normalizeMachinePolicies(raw: unknown): Record<string, FleetUpgradePolicy> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {}
    }
    const out: Record<string, FleetUpgradePolicy> = {}
    for (const [machineId, policy] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof machineId === 'string' && machineId.length > 0 && isFleetUpgradePolicy(policy)) {
            out[machineId] = policy
        }
    }
    return out
}

/** Seed the cache from persisted settings on hub startup. */
export function initFleetUpgradePolicy(options: {
    dataDir: string
    persisted?: unknown
    persistedMachinePolicies?: unknown
}): void {
    dataDir = options.dataDir
    cachedPolicy = isFleetUpgradePolicy(options.persisted)
        ? options.persisted
        : DEFAULT_FLEET_UPGRADE_POLICY
    cachedMachinePolicies = normalizeMachinePolicies(options.persistedMachinePolicies)
}

export function getFleetUpgradePolicy(): FleetUpgradePolicy {
    return cachedPolicy
}

export function getFleetUpgradeMachinePolicies(): Record<string, FleetUpgradePolicy> {
    return { ...cachedMachinePolicies }
}

/** Effective policy for one machine: override if set, else hub default. */
export function getEffectiveFleetUpgradePolicy(machineId: string): FleetUpgradePolicy {
    return cachedMachinePolicies[machineId] ?? cachedPolicy
}

/** Update the hub-default cache and persist to settings.json. */
export async function setFleetUpgradePolicy(policy: FleetUpgradePolicy): Promise<void> {
    if (!dataDir) {
        cachedPolicy = policy
        return
    }
    const file = getSettingsFile(dataDir)
    await updateSettings(file, (settings) => ({
        settings: { ...settings, fleetUpgradePolicy: policy },
        result: undefined,
    }))
    cachedPolicy = policy
}

/** Set or clear a per-machine override (`null` removes the override). */
export async function setFleetUpgradeMachinePolicy(
    machineId: string,
    policy: FleetUpgradePolicy | null,
): Promise<Record<string, FleetUpgradePolicy>> {
    const id = machineId.trim()
    if (!id) {
        throw new Error('machineId required')
    }
    if (!dataDir) {
        const next = { ...cachedMachinePolicies }
        if (policy === null) {
            delete next[id]
        } else {
            next[id] = policy
        }
        cachedMachinePolicies = next
        return { ...cachedMachinePolicies }
    }
    const file = getSettingsFile(dataDir)
    // Build next from settings inside the lock — concurrent machine updates must
    // not both snapshot the same cached map and drop each other's write (#360 P2).
    const next = await updateSettings(file, (settings) => {
        const merged = normalizeMachinePolicies(settings.fleetUpgradeMachinePolicies)
        if (policy === null) {
            delete merged[id]
        } else {
            merged[id] = policy
        }
        return {
            settings: {
                ...settings,
                fleetUpgradeMachinePolicies: Object.keys(merged).length > 0 ? merged : undefined,
            },
            result: merged,
        }
    })
    cachedMachinePolicies = next
    return { ...cachedMachinePolicies }
}

/** Test-only reset so suites don't leak cached state across cases. */
export function resetFleetUpgradePolicyForTests(): void {
    cachedPolicy = DEFAULT_FLEET_UPGRADE_POLICY
    cachedMachinePolicies = {}
    dataDir = null
}
