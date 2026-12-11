/**
 * How a hub offers CLI upgrades to connected runners.
 *
 * - npm: remotes install @twsxtd/hapi@targetVersion from the registry
 * - hub-artifact: remotes download a hub-built CLI binary (source/soup hubs)
 * - off: disabled via override
 */
export type UpgradeChannel = 'npm' | 'hub-artifact' | 'off'

export const NPM_PACKAGE_NAME = '@twsxtd/hapi'

export type DetectUpgradeChannelInput = {
    /** HAPI_UPGRADE_CHANNEL override (npm|hub-artifact|off). */
    envChannel?: string | null
    isCompiled: boolean
    /** process.execPath or resolved hapi entry. */
    execPath: string
    /** CLI projectPath() (directory containing cli package.json). */
    projectPath: string
    /** True when projectPath's parent looks like a hapi monorepo (hub/ + shared/). */
    monorepoRootExists: boolean
}

function normalizeOverride(raw: string | null | undefined): UpgradeChannel | null {
    if (raw == null) {
        return null
    }
    const value = raw.trim().toLowerCase()
    if (!value) {
        return null
    }
    if (value === 'npm' || value === 'hub-artifact' || value === 'off') {
        return value
    }
    // Fail closed: a typo must not fall through to npm/hub-artifact and defeat
    // an intended kill switch when fleet policy is `auto`.
    throw new Error(
        `Invalid HAPI_UPGRADE_CHANNEL="${raw.trim()}"; expected npm, hub-artifact, or off`,
    )
}

function pathLooksLikeNpmPackage(path: string): boolean {
    const normalized = path.replace(/\\/g, '/')
    return normalized.includes('/node_modules/@twsxtd/hapi')
        || normalized.includes('/node_modules/@twsxtd/hapi/')
}

/**
 * Pure detection of the hub upgrade channel from runtime facts.
 * Hub wires real fs/env into {@link DetectUpgradeChannelInput}.
 */
export function detectUpgradeChannel(input: DetectUpgradeChannelInput): UpgradeChannel {
    const override = normalizeOverride(input.envChannel)
    if (override) {
        return override
    }

    if (pathLooksLikeNpmPackage(input.execPath) || pathLooksLikeNpmPackage(input.projectPath)) {
        return 'npm'
    }

    if (input.monorepoRootExists) {
        return 'hub-artifact'
    }

    // Single-exe / unknown install without a monorepo → published package path.
    return 'npm'
}

export type HubUpgradeOffer = {
    channel: UpgradeChannel
    /** CLI package version the hub wants remotes to match. */
    targetVersion: string
    /** Capabilities the hub requires after upgrade. */
    targetCapabilities: readonly string[]
    /**
     * Build generation for hub-artifact (typically monorepo source fingerprint).
     * Same package version with a new soup rebuild changes this so remotes
     * still apply; omit/empty for npm or when unknown.
     */
    targetGeneration?: string
    npmPackage?: string
    /**
     * Soup tip tag when the offer tracks a published single-exe
     * (`hapi-soup-v…`). Same string as targetVersion for soup tips.
     */
    soupTag?: string
    /**
     * Human-readable release notes for the offered tip (markdown/plain).
     * Sourced from soup-artifacts `NOTES.md` (publish writes the same text
     * mirrored to GitHub Releases). Omit when unavailable.
     */
    releaseNotes?: string
    artifact?: {
        /** Absolute or hub-relative URL path, e.g. /api/upgrade/cli-artifact?... */
        url: string
        sha256: string
        platform: string
        arch: string
        sizeBytes: number
    }
}

/**
 * Compare HAPI package versions as major.minor.patch.
 * Returns -1 / 0 / 1, or null when either side is not a usable numeric semver.
 */
export function compareHapiVersions(left: string, right: string): number | null {
    const parse = (raw: string): [number, number, number] | null => {
        const cleaned = raw.trim().replace(/^v/i, '')
        const core = cleaned.split(/[-+]/, 1)[0] ?? ''
        const parts = core.split('.').map((part) => Number(part))
        if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) {
            return null
        }
        return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0]
    }
    const a = parse(left)
    const b = parse(right)
    if (!a || !b) {
        return null
    }
    for (let i = 0; i < 3; i++) {
        if (a[i]! < b[i]!) {
            return -1
        }
        if (a[i]! > b[i]!) {
            return 1
        }
    }
    return 0
}

export type MachineTrailsOptions = {
    /**
     * Soup / systemd hosts with `versionHandoffDisabled` never write an
     * upgrade-target marker, so they never advertise `cliArtifactGeneration`.
     * Treating that omission as generation drift makes the banner a permanent
     * false positive. Callers should set this for handoff-disabled machines.
     */
    ignoreGenerationDrift?: boolean
    /**
     * Runner OS (`linux` / `win32` / `darwin`). When this differs from
     * `offer.artifact.platform` (or the offer is tag-only), generation drift
     * compares soup **tag** identity only — digests are per-OS binaries and
     * must not false-positive the skew banner (#2857).
     */
    machinePlatform?: string | null
}

/** Soup tip identity: `hapi-soup-v…` or the tag before `:sha256`. */
export function soupGenerationTag(generation: string | null | undefined): string {
    if (typeof generation !== 'string') {
        return ''
    }
    const trimmed = generation.trim()
    if (!trimmed) {
        return ''
    }
    const colon = trimmed.indexOf(':')
    return colon === -1 ? trimmed : trimmed.slice(0, colon)
}

/** Normalize Node / soup / UA platform tokens for equality checks. */
export function normalizeMachinePlatform(raw: string | null | undefined): string | null {
    if (raw == null) {
        return null
    }
    const value = raw.trim().toLowerCase()
    if (!value) {
        return null
    }
    if (value === 'windows' || value === 'win' || value === 'win32') {
        return 'win32'
    }
    if (value === 'darwin' || value === 'macos' || value === 'osx') {
        return 'darwin'
    }
    if (value === 'linux') {
        return 'linux'
    }
    return value
}

/**
 * Whether advertised generation is current for this offer.
 * Same OS + both sides carry `tag:sha256` → full string match (same-tag refill).
 * Cross-OS or tag-only either side → soup tag identity only (#2857).
 */
export function soupArtifactGenerationsMatch(
    offerGeneration: string,
    machineGeneration: string | null | undefined,
    options?: { samePlatform?: boolean },
): boolean {
    const machine = typeof machineGeneration === 'string' ? machineGeneration.trim() : ''
    const offer = offerGeneration.trim()
    if (!offer) {
        return false
    }
    if (offer === machine) {
        return true
    }
    const offerHasDigest = offer.includes(':')
    const machineHasDigest = machine.includes(':')
    const compareTagsOnly = options?.samePlatform === false
        || !offerHasDigest
        || !machineHasDigest
    if (!compareTagsOnly) {
        return false
    }
    const offerTag = soupGenerationTag(offer)
    const machineTag = soupGenerationTag(machine)
    return offerTag.length > 0 && offerTag === machineTag
}

/**
 * Legacy runners omitted `metadata.arch`. Estate fleet is x64-only today; infer
 * so hub-artifact upgrades can proceed before remotes reconnect with fixed CLI.
 */
export function inferMachineArch(platform: string | null | undefined): string | undefined {
    if (!platform) {
        return undefined
    }
    switch (platform) {
        case 'linux':
        case 'win32':
        case 'darwin':
            return 'x64'
        default:
            return undefined
    }
}

/**
 * True when a runner advertising `version`/`capabilities`/`generation` is behind
 * `offer` and the hub should auto-nudge it to the hub's generation.
 *
 * Fires on EITHER pure semver drift (`version !== targetVersion`), a missing
 * target capability, OR hub-artifact generation drift (same semver, new soup
 * rebuild). Mirrors the CLI-side `shouldApplyUpgradeOffer` apply decision from
 * the hub's view of advertised metadata.
 *
 * Returns false when there's no meaningful target to chase: channel `off`, or
 * the hub could not resolve its own version (the `0.0.0` fallback). Never chase
 * a bogus target or push `@twsxtd/hapi@0.0.0`.
 */
export function machineTrailsUpgradeOffer(
    offer: HubUpgradeOffer,
    version: string | null | undefined,
    capabilities: readonly string[] | null | undefined,
    generation?: string | null | undefined,
    options?: MachineTrailsOptions,
): boolean {
    if (offer.channel === 'off') {
        return false
    }
    if (!offer.targetVersion || offer.targetVersion === '0.0.0') {
        return false
    }
    // Only "behind" counts — a newer runner must not be force-downgraded,
    // including via generationDrift or capability gaps against an older hub offer.
    const versionRelation = typeof version === 'string' && version.length > 0
        ? compareHapiVersions(version, offer.targetVersion)
        : null
    if (versionRelation !== null && versionRelation > 0) {
        return false
    }
    const advertised = new Set(capabilities ?? [])
    const missingCapability = offer.targetCapabilities.some((cap) => !advertised.has(cap))
    const versionBehind = versionRelation !== null && versionRelation < 0
    const offerPlatform = normalizeMachinePlatform(offer.artifact?.platform)
    const machinePlatform = normalizeMachinePlatform(options?.machinePlatform)
    const samePlatform = offerPlatform == null || machinePlatform == null
        || offerPlatform === machinePlatform
    const generationDrift = !options?.ignoreGenerationDrift
        && offer.channel === 'hub-artifact'
        && typeof offer.targetGeneration === 'string'
        && offer.targetGeneration.length > 0
        && !soupArtifactGenerationsMatch(offer.targetGeneration, generation, { samePlatform })
    return missingCapability || versionBehind || generationDrift
}

/**
 * Operator-facing fleet-management policy (3-pole switch in Settings):
 * - silent: hub neither alerts nor auto-upgrades drifted runners; Layer A
 *   seal poll does not materialize (#358)
 * - alert: hub surfaces the skew banner; Layer A **stages** the digest-new tip
 *   so the offer carries soupTag+releaseNotes (decision surface before Upgrade)
 *   and fires the pluggable external notify hook; keepalive does not auto-apply;
 *   operator upgrades manually
 * - auto: Layer A materializes digest-new tips; keepalive / machine-updated
 *   pull-apply when the live self-upgrade RPC is up; deliberate
 *   `POST /fleet/push-upgrade` applies immediately. Per-machine overrides can
 *   pin one host to alert/silent while the hub default stays auto (or the reverse).
 *
 * Orthogonal to {@link UpgradeChannel}: `HAPI_UPGRADE_CHANNEL=off` is a hard
 * kill (no upgrades at all); this policy governs banner vs push-apply behavior.
 *
 * Vocabulary: a *machine* is a host record in the hub registry; its *runner*
 * is the daemon (`hapi runner start`) that handles spawn + self-upgrade RPCs.
 * Skew banners list machines whose runners trail the hub offer.
 *
 * Default is `auto`: joining the fleet is consent to tip convergence. Opt down
 * to `alert`/`silent` in Settings (or per-machine override). Pet installer
 * already shipped `--fleet-policy=auto` as the install default (#257).
 */
export type FleetUpgradePolicy = 'silent' | 'alert' | 'auto'

export const FLEET_UPGRADE_POLICIES: readonly FleetUpgradePolicy[] = ['silent', 'alert', 'auto']

export const DEFAULT_FLEET_UPGRADE_POLICY: FleetUpgradePolicy = 'auto'

export function isFleetUpgradePolicy(value: unknown): value is FleetUpgradePolicy {
    return typeof value === 'string' && (FLEET_UPGRADE_POLICIES as readonly string[]).includes(value)
}

export type RunnerSelfUpgradeRequest = {
    offer: HubUpgradeOffer
}

export type RunnerSelfUpgradeResponse = {
    status: 'started' | 'already-current' | 'unsupported' | 'failed'
    message: string
    channel?: UpgradeChannel
}
