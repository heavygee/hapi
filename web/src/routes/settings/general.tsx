import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import {
    CREATABLE_AGENT_FLAVORS,
    getPermissionModeOptionsForFlavor,
    getLaunchablePermissionModesForFlavor,
    getPermissionModeLabel,
    type AgentFlavor,
    type PermissionMode
} from '@hapi/protocol'
import type { UpdateHubSettingsRequest } from '@hapi/protocol/apiTypes'
import type { PeerSpawnDefaults } from '@hapi/protocol/peerSpawnDefaults'
import { useTranslation, type Locale } from '@/lib/use-translation'
import { localeOptions } from '@/lib/locale-options'
import { useAppContext } from '@/lib/app-context'
import { isDefaultNamespaceToken } from '@/lib/tokenNamespace'
import { useFeatures, usePatchFeatures } from '@/hooks/queries/useFeatures'
import { CompanionPairing } from '@/components/settings/CompanionPairing'
import { PasskeySettings } from '@/components/settings/PasskeySettings'
import { PeerDefaultModels } from '@/components/settings/PeerDefaultModels'
import { PushNotificationsControl } from '@/components/settings/PushNotificationsControl'
import { SettingsChoiceGroup, SettingsLinkRow, SettingsPageContent, SettingsRow, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { disableAllFue, enableAllFue, isFueDisabledGlobally } from '@/lib/use-fue'
import { isOwnerNamespace } from '@/lib/namespace'
import { queryKeys } from '@/lib/query-keys'
import { useOperatorDock } from '@/hooks/useOperatorDock'

const locales: ReadonlyArray<{ value: Locale; label: string }> = [
    { value: 'en', label: 'English' },
    { value: 'zh-CN', label: '简体中文' },
    { value: 'ru', label: 'Русский' },
    { value: 'ja', label: '日本語' },
]

function getNamespace(token: string | null): string | null {
    if (!token) return null
    try {
        const payload = token.split('.')[1]
        if (!payload) return null
        const base64 = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=')
        const decoded = JSON.parse(atob(base64)) as { ns?: unknown }
        return typeof decoded.ns === 'string' ? decoded.ns : null
    } catch {
        return null
    }
}

export default function SettingsGeneralPage() {
    const { t, locale, setLocale } = useTranslation()
    const { api, baseUrl, token } = useAppContext()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const isOwner = isOwnerNamespace(token)
    const showRunnerManagement = isDefaultNamespaceToken(token)
    const { features, isLoading: featuresLoading } = useFeatures(api)
    const { setGithubPrAwareness, isPending } = usePatchFeatures(api)
    const awareness = features?.githubPrAwareness
    const envPinned = awareness?.source === 'env'
    const [featureError, setFeatureError] = useState<string | null>(null)
    const [onboardingTipsEnabled, setOnboardingTipsEnabled] = useState(() => !isFueDisabledGlobally())

    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getHubSettings()
        },
        enabled: Boolean(api) && isOwner,
        staleTime: 30_000,
        retry: false,
    })

    const hubSettingsMutation = useMutation({
        // Each response is a full snapshot, so PUTs run one at a time in edit order.
        scope: { id: 'hub-settings' },
        mutationFn: async (patch: UpdateHubSettingsRequest) => {
            if (!api) throw new Error('API unavailable')
            return await api.updateHubSettings(patch)
        },
        onSuccess: (data) => {
            queryClient.setQueryData(queryKeys.hubSettings, data)
        },
    })

    const {
        operatorDockEnabled,
        awaitingGateSecret,
        gateDraft,
        gateError,
        gateBusy,
        setGateDraft,
        setOperatorDockEnabled,
        submitGateSecret,
        cancelGateSecret
    } = useOperatorDock()
    const inlineConfigQuery = useQuery({
        queryKey: ['hapi-inline-config'],
        queryFn: async () => {
            const res = await fetch('/hapi/config', {
                headers: { Accept: 'application/json' },
                cache: 'no-store'
            })
            if (!res.ok) return { enabled: false }
            const body = await res.json() as { hapiInline?: { enabled?: unknown }, operatorMic?: { enabled?: unknown } }
            const inline = body.hapiInline ?? body.operatorMic
            return { enabled: inline?.enabled === true }
        },
        enabled: isOwner,
        staleTime: 30_000,
        retry: false
    })
    const showOperatorDockSwitch = isOwner && inlineConfigQuery.data?.enabled === true

    const peerDefaults = hubSettingsQuery.data?.peerSpawnDefaults
    // Lost in the upstream absorb: the peer-spawn model picker below reads this,
    // and main has no equivalent (0 references), so nothing re-supplied it.
    const currentModel = peerDefaults?.models[peerDefaults.agent] ?? ''
    const agentOptions = CREATABLE_AGENT_FLAVORS.map((value) => ({ value, label: value }))
    // A saved default is a launch default: offer the launch catalog only, so
    // session-only modes (agy auto) are not selectable here.
    const permissionOptions = getLaunchablePermissionModesForFlavor(peerDefaults?.agent).map((mode) => ({
        value: mode,
        label: getPermissionModeLabel(mode)
    }))

    function updatePeerSpawnDefaults(patch: PeerSpawnDefaults) {
        if (hubSettingsMutation.isPending) return
        hubSettingsMutation.mutate({ peerSpawnDefaults: patch })
    }

    return (
        <SettingsPageContent description={t('settings.general.description')}>
            <SettingsSection title={t('settings.language.label')}>
                <SettingsChoiceGroup hideLabel label={t('settings.language.label')} value={locale} options={localeOptions} onChange={setLocale} />
            </SettingsSection>
            <SettingsSection title={t('settings.notifications.title')}>
                <PushNotificationsControl />
            </SettingsSection>
            {isOwner ? (
                <SettingsSection title={t('settings.general.githubPrAwareness')}>
                    <SettingsSwitch
                        label={t('settings.general.githubPrAwareness')}
                        description={featureError
                            ?? (envPinned
                                ? t('settings.general.githubPrAwareness.envPinned')
                                : t('settings.general.githubPrAwareness.desc'))}
                        checked={Boolean(awareness?.enabled)}
                        disabled={featuresLoading || !awareness || envPinned || isPending}
                        onChange={(checked) => {
                            void setGithubPrAwareness(checked)
                                .then(() => setFeatureError(null))
                                .catch((error) => {
                                    setFeatureError(error instanceof Error ? error.message : t('dialog.error.default'))
                                })
                        }}
                    />
                </SettingsSection>
            ) : null}
            {isOwner && features?.inputTranslation?.available ? (
                <SettingsSection title={t('settings.general.inputTranslation.title')}>
                    <SettingsSwitch
                        label={t('settings.general.inputTranslation.default')}
                        description={hubSettingsMutation.error instanceof Error && hubSettingsMutation.variables?.translateInputByDefault !== undefined
                            ? hubSettingsMutation.error.message
                            : t('settings.general.inputTranslation.default.desc')}
                        checked={hubSettingsQuery.data?.translateInputByDefault === true}
                        disabled={!hubSettingsQuery.data || hubSettingsMutation.isPending}
                        onChange={(checked) => {
                            if (hubSettingsMutation.isPending) return
                            hubSettingsMutation.mutate({ translateInputByDefault: checked })
                        }}
                    />
                </SettingsSection>
            ) : null}
            {isOwner ? (
                <SettingsSection
                    title={t('settings.general.sessionSummary.title')}
                    description={t('settings.general.sessionSummary.description')}
                >
                    {hubSettingsQuery.data ? (
                        <>
                            <SettingsSwitch
                                label={t('settings.general.sessionSummaryContract')}
                                description={t('settings.general.sessionSummaryContract.desc')}
                                checked={hubSettingsQuery.data.sessionSummaryContract}
                                onChange={(checked) => {
                                    if (hubSettingsMutation.isPending) return
                                    hubSettingsMutation.mutate({ sessionSummaryContract: checked })
                                }}
                            />
                            <SettingsSwitch
                                label={t('settings.general.sessionSummaryInChat')}
                                description={t('settings.general.sessionSummaryInChat.desc')}
                                checked={hubSettingsQuery.data.sessionSummaryInChat}
                                onChange={(checked) => {
                                    if (hubSettingsMutation.isPending) return
                                    hubSettingsMutation.mutate({ sessionSummaryInChat: checked })
                                }}
                            />
                            <SettingsChoiceGroup
                                hideLabel
                                label={t('settings.general.agentTitlePolicy.title')}
                                description={t('settings.general.agentTitlePolicy.desc')}
                                value={hubSettingsQuery.data.agentTitlePolicy}
                                options={[
                                    {
                                        value: 'allow_rename',
                                        label: t('settings.general.agentTitlePolicy.allow_rename')
                                    },
                                    {
                                        value: 'name_once',
                                        label: t('settings.general.agentTitlePolicy.name_once')
                                    }
                                ]}
                                onChange={(policy) => {
                                    if (hubSettingsMutation.isPending) return
                                    hubSettingsMutation.mutate({
                                        agentTitlePolicy: policy as 'allow_rename' | 'name_once'
                                    })
                                }}
                            />
                            {peerDefaults ? (
                                <>
                                    <SettingsChoiceGroup
                                        hideLabel
                                        label={t('settings.general.peerSpawn.agent')}
                                        description={t('settings.general.peerSpawn.agent.desc')}
                                        value={peerDefaults.agent}
                                        options={agentOptions}
                                        columns={5}
                                        onChange={(agent) => {
                                            updatePeerSpawnDefaults({
                                                ...peerDefaults,
                                                agent: agent as AgentFlavor
                                            })
                                        }}
                                    />
                                    <SettingsChoiceGroup
                                        hideLabel
                                        label={t('settings.general.peerSpawn.permissionMode')}
                                        description={t('settings.general.peerSpawn.permissionMode.desc')}
                                        value={peerDefaults.permissionMode}
                                        options={permissionOptions}
                                        columns={4}
                                        onChange={(permissionMode) => {
                                            updatePeerSpawnDefaults({
                                                ...peerDefaults,
                                                permissionMode: permissionMode as PermissionMode
                                            })
                                        }}
                                    />
                                    <SettingsRow label={t('settings.general.peerSpawn.model')} description={t('settings.general.peerSpawn.model.desc')}>
                                        <input
                                            key={`${peerDefaults.agent}:${currentModel}`}
                                            type="text"
                                            defaultValue={currentModel}
                                            onBlur={(event) => {
                                                const model = event.target.value.trim()
                                                if (model === currentModel) return
                                                // Empty string is the clear sentinel for this flavor override.
                                                updatePeerSpawnDefaults({
                                                    ...peerDefaults,
                                                    models: {
                                                        ...peerDefaults.models,
                                                        [peerDefaults.agent]: model
                                                    }
                                                })
                                            }}
                                            className="w-full max-w-xs rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-fg)]"
                                        />
                                    </SettingsRow>
                            <SettingsChoiceGroup
                                hideLabel
                                label={t('settings.general.peerSpawn.agent')}
                                description={t('settings.general.peerSpawn.agent.desc')}
                                value={peerDefaults.agent}
                                options={agentOptions}
                                columns={5}
                                onChange={(agent) => {
                                    updatePeerSpawnDefaults({ agent: agent as AgentFlavor })
                                }}
                            />
                            <SettingsChoiceGroup
                                hideLabel
                                label={t('settings.general.peerSpawn.permissionMode')}
                                description={t('settings.general.peerSpawn.permissionMode.desc')}
                                value={peerDefaults.permissionMode}
                                options={permissionOptions}
                                columns={4}
                                onChange={(permissionMode) => {
                                    updatePeerSpawnDefaults({ permissionMode: permissionMode as PermissionMode })
                                }}
                            />
                                </>
                            ) : null}
                        </>
                    ) : null}
                    {showOperatorDockSwitch ? (
                        <>
                            <SettingsSwitch
                                label={t('settings.general.operatorDock')}
                                description={t('settings.general.operatorDock.desc')}
                                checked={operatorDockEnabled}
                                onChange={setOperatorDockEnabled}
                            />
                            {awaitingGateSecret ? (
                                <div className="space-y-2 border-t border-[var(--app-border)] px-3 py-3">
                                    <label className="block text-sm text-[var(--app-fg)]" htmlFor="operator-dock-gate-secret">
                                        {t('settings.general.operatorDock.gateLabel')}
                                    </label>
                                    <p className="text-xs text-[var(--app-muted)]">
                                        {t('settings.general.operatorDock.gateHint')}
                                    </p>
                                    <input
                                        id="operator-dock-gate-secret"
                                        type="password"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={gateDraft}
                                        disabled={gateBusy}
                                        onChange={(event) => setGateDraft(event.target.value)}
                                        onKeyDown={(event) => {
                                            if (event.key === 'Enter') {
                                                event.preventDefault()
                                                void submitGateSecret()
                                            }
                                        }}
                                        className="w-full rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 font-mono text-sm text-[var(--app-fg)]"
                                        aria-invalid={Boolean(gateError)}
                                    />
                                    {gateError ? (
                                        <p className="text-sm text-red-500" role="alert">{gateError}</p>
                                    ) : null}
                                    <div className="flex flex-wrap gap-2">
                                        <button
                                            type="button"
                                            disabled={gateBusy || !gateDraft.trim()}
                                            onClick={() => void submitGateSecret()}
                                            className="rounded-md bg-[var(--app-link)] px-3 py-1.5 text-sm text-white disabled:opacity-50"
                                        >
                                            {t('settings.general.operatorDock.gateSubmit')}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={gateBusy}
                                            onClick={cancelGateSecret}
                                            className="rounded-md border border-[var(--app-border)] px-3 py-1.5 text-sm text-[var(--app-fg)]"
                                        >
                                            {t('settings.general.operatorDock.gateCancel')}
                                        </button>
                                    </div>
                                </div>
                            ) : null}
                        </>
                    ) : null}
                </SettingsSection>
            ) : null}
            {isOwner && peerDefaults ? (
                <SettingsSection
                    title={t('settings.general.peerSpawn.model')}
                >
                    <PeerDefaultModels
                        api={api}
                        models={peerDefaults.models}
                        // Not gated on isPending: each patch merges one flavor, and a
                        // blur dropped mid-save would silently lose that row's edit.
                        onChange={(flavor, model) => {
                            hubSettingsMutation.mutate({ peerSpawnDefaults: { models: { [flavor]: model } } })
                        }}
                    />
                </SettingsSection>
            ) : null}
            <SettingsSection title={t('settings.passkeys.title')}>
                <div className="px-3 py-3">
                    <PasskeySettings />
                </div>
            </SettingsSection>

            <SettingsSection title={t('settings.onboarding.title')}>
                <SettingsSwitch
                    label={t('settings.onboarding.toggle.label')}
                    description={t('settings.onboarding.toggle.description')}
                    checked={onboardingTipsEnabled}
                    onChange={(checked) => {
                        setOnboardingTipsEnabled(checked)
                        if (checked) {
                            enableAllFue()
                        } else {
                            disableAllFue()
                        }
                    }}
                />
            </SettingsSection>
            <SettingsSection title={t('settings.companion.title')}>
                <div className="px-3 py-3">
                    <CompanionPairing baseUrl={baseUrl} />
                </div>
            </SettingsSection>
            {showRunnerManagement ? (
                <SettingsSection>
                    <SettingsLinkRow
                        label={t('settings.runnerMgmt.title')}
                        description={t('settings.runnerMgmt.linkHint')}
                        onClick={() => navigate({ to: '/settings/general/runners' })}
                    />
                </SettingsSection>
            ) : null}
        </SettingsPageContent>
    )
}
