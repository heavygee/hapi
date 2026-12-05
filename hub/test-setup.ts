/**
 * Hermetic env for the hub suite.
 *
 * The hub resolves its title / translation providers from `process.env` at
 * service construction (`createTitleSuggestionService` → `readTitleProviderConfig`),
 * so a developer or operator who exports a REAL provider config into their
 * shell changes what the suite exercises. That is not hypothetical: on the
 * machine running this fork the operator exports live
 * `HAPI_TITLE_PROVIDER_{BASE_URL,API_KEY,MODEL}` values, which made the title
 * service configured inside tests. `onTurnStarted` then fired,
 * `updateAutomaticTitleTurn` called `refreshSession`, and refreshSession
 * REPLACES the cached Session object — so a test holding a reference to the
 * session it created was silently comparing against a stale copy, and two
 * `steerDeliveryLifecycle` cases failed on a ~6ms expiry margin while a third
 * in `aliveEvents` failed on the thinking flag.
 *
 * Those failures look like real regressions and cost real time to chase. They
 * also block the soup remat, whose own verify step runs the suite with the
 * operator's environment inherited.
 *
 * So the suite starts from a known-empty provider config. The three files that
 * legitimately exercise provider behaviour
 * (titleSuggestion, automaticTitleSuggestion.integration, inputTranslation)
 * set these keys themselves in `beforeEach` and restore them after, which runs
 * long after this preload.
 */
const AMBIENT_PROVIDER_KEYS = [
    'HAPI_TITLE_PROVIDER_BASE_URL',
    'HAPI_TITLE_PROVIDER_API_KEY',
    'HAPI_TITLE_PROVIDER_MODEL',
    'HAPI_TITLE_PROVIDER_MAX_TOKENS',
    'HAPI_TITLE_PROVIDER_TIMEOUT_MS',
    'HAPI_TRANSLATION_PROVIDER_BASE_URL',
    'HAPI_TRANSLATION_PROVIDER_API_KEY',
    'HAPI_TRANSLATION_PROVIDER_MODEL'
] as const

for (const key of AMBIENT_PROVIDER_KEYS) {
    delete process.env[key]
}
