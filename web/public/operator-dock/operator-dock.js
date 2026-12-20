/*
 * Operator Dock — reusable "magic microphone" affordance for operator-only UI debugging.
 *
 * NOT app-specific. Drop this + operator-dock.css + vendor/html2canvas.min.js into any tool's
 * static root and call HapiInline.init({...}) (legacy alias: OperatorDock). Primary flow:
 *   Idle hub glyph is H (all pointers). Click toggles the tool fan; click again closes.
 *   Selecting a tool (settings / markup / sessions / mic) also closes the fan.
 *   Mic is a fan tool only — not the idle hub. Long-press remains a hidden markup shortcut.
 * After sending, a read-back panel polls the session and shows the agent's replies IN-APP.
 *
 * Ships NO secrets; talks only to the app's own same-origin /hapi proxy.
 * See docs/adr/0001-operator-mic-debug-affordance.md (§13 proxy) + ADR 0002.
 *
 * UX:
 *   cluster mic (no markup) -> red pulse + live text -> tap again -> send screenshot + transcript.
 *   markup tool (or hidden long-press) -> draw on frozen shot; mic sends, H cancels (#271; no foot).
 *   tap mic WHILE markup open -> keep drawings visible + STT; tap again -> annotated shot + transcript.
 *   #115: overlay is transparent; hub+fan sit above it. Secret recovery is an in-dock sheet (Quest prompt fails).
 * STT chain: native/browser first; if empty, MediaRecorder → config.hapiInline.sttUrl.
 * Native WebView host (AndroidOperator): skips ?opmic / /opmic visibility knock; auth/secret unchanged.
 * Path knock: /opmic (aliases /mic, /unlock) — same as ?opmic=1. Never /hapi (proxy collision).
 *
 * HapiInline.init({
 *   appId, configUrl='/api/config',   // config.hapiInline (or legacy config.operatorMic)
 *   navProvider: () => ({...}),        // returns the nav context object (see ADR §4)
 *   captureRoot: document.documentElement, // default; override if needed (body max-width → white margins)
 *   sessionName: 'My app router',          // optional operator-facing pin label when hub name missing
 * });
 */
(function () {
  'use strict';

  // Hub-scoped credential storage (#228). Legacy globals migrate on read.
  // Keep in sync with lib/operator-credential-store.ts.
  var ACCESS_TOKEN_PREFIX = 'hapiInlineAccessToken::';
  var SECRET_KEY = 'hapiInlineSecret';
  var LEGACY_SECRET_KEY = 'operatorMicSecret';
  var PENDING_CREDENTIAL_SCOPE = '__pending__';
  var JWT_REFRESH_THROTTLE_MS = 15000;
  var JWT_PROACTIVE_REFRESH_BEFORE_MS = 60000;
  var SECRET_HEADER = 'X-Hapi-Inline-Secret';
  var LEGACY_SECRET_HEADER = 'X-Operator-Mic-Secret';
  var MODE_PROXY = 'proxy';
  var MODE_BROWSER_HUB = 'browser-hub';
  var SENSITIVE_KEY_RE = /(token|secret|auth|jwt|key|pass|password|opmic|credential|bearer)/i;
  var COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#ffffff'];
  var cfg = null, dock = null, ready = false;
  var recognition = null, recognizing = false, recording = false;
  var overlay = null, drawCanvas = null, drawCtx = null;
  var strokes = [], curStroke = null, penColor = COLORS[0], penWidth = 4;
  var shotImg = null; // Image of the frozen screenshot
  var replies = null, replyPoll = null;
  /** #466: lightweight STT into replies compose (not primary mic / send). */
  var repliesDict = null;
  var pendingShot = null, liveTranscript = '', liveInterim = '', recordLabel = null;
  // #569: mic asked AndroidOperator.requestMarkupCapture; next beginMarkup(dataUrl) → pendingShot.
  var nativeMicShotPending = false;
  // #343: true only after setTranscript/appendTranscript (speech). Host listening
  // hints must use setRecordStatus — otherwise finishRecording can Send the hint
  // when onCaptureDone() returns empty (Meta SR often delivers zero partials).
  var liveFromSpeech = false;
  // #241: keep last outbound after routing miss so picker can complete without re-speaking.
  var pendingOutbound = null;
  var longPressTimer = null, longPressFired = false;
  var mediaRecorder = null, mediaStream = null, mediaChunks = [], mediaMime = '', mediaStopWait = null;
  var toolSheet = null;
  var toolSheetStage = '';
  var bundledChangelogPromise = null;
  // #154 / #209 / #212: keep draw clear of Cancel/Send only — not the FAB pad.
  // #271: markup has no Cancel/Send foot — draw uses the full viewport.
  var markupOpening = false;
  /** Saved host scroll while markup/capture locks the page (#437). */
  var hostScrollLock = null;
  // #161/#286/#287/#396 — mirrors lib/dock-privilege.ts + lib/dock-visibility.ts. Keep in sync.
  var LEGACY_EXECUTE_UNTIL = '2026-09-30';
  var legacySunsetWarned = false;
  var REPORT_REVEALED_KEY = 'hapiInlineReportRevealed';
  var USER_HIDDEN_KEY = 'hapiInlineDockHidden';
  var REPORT_KNOCK_PARAM = 'feedback';
  var REPORT_KNOCK_PATHS = ['/feedback', '/report'];
  var CSRF_HEADER = 'X-Dock-Report-Csrf';
  /** Resolved once per boot by init(); everything else reads it. */
  var surface = null;
  // #293: a transcription attempt that actually failed. Capability checks are a
  // prediction; this is evidence, and it outranks them for the rest of the session.
  var voiceProvenFailed = false;
  var voiceNoticeShown = false;
  // #228: in-flight JWT mint keyed by credential (do not hand B A's JWT).
  var _jwtRefreshInFlight = null; // { cred: string, promise: Promise }
  var _jwtLastRefreshAttemptMs = 0;
  var _jwtProactiveTimer = null;

  function utcDateOnly() {
    return new Date().toISOString().slice(0, 10);
  }

  /** #396 — once per boot when legacy enabled→execute fails closed after the sunset. */
  function warnLegacyExecuteSunsetOnce() {
    if (legacySunsetWarned) return;
    legacySunsetWarned = true;
    try {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn(
          '[hapi-inline] privilege resolved to "off" after LEGACY_EXECUTE_UNTIL ('
            + LEGACY_EXECUTE_UNTIL
            + '): publish durable privilege (not HAPI_INLINE_PRIVILEGE) or reportUrl.'
        );
      }
    } catch (e) {}
  }

  /**
   * Capability from the host. `privilege` is authoritative; the fallbacks exist only so a
   * pre-#161 host config does not silently go dark before the legacy sunset.
   */
  function resolveDockPrivilege(om) {
    var p = om && typeof om.privilege === 'string' ? om.privilege.trim() : '';
    if (p === 'off' || p === 'report' || p === 'execute') return p;
    var reportUrl = om && typeof om.reportUrl === 'string' ? om.reportUrl.trim() : '';
    if (reportUrl) return 'report';
    if (om && om.enabled === true) {
      if (utcDateOnly() <= LEGACY_EXECUTE_UNTIL) return 'execute';
      warnLegacyExecuteSunsetOnce();
      return 'off';
    }
    return 'off';
  }

  function normalizeVisibility(raw) {
    var v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (v === 'public' || v === 'on' || v === 'all') return 'public';
    if (v === 'knock' || v === 'feedback') return 'knock';
    return 'hidden';
  }

  function isReportKnockPath(pathname) {
    var norm = String(pathname || '/').trim() || '/';
    if (norm !== '/') norm = norm.replace(/\/+$/, '') || '/';
    return REPORT_KNOCK_PATHS.indexOf(norm.toLowerCase()) >= 0;
  }

  /** `/feedback` (or `?feedback`) — reveal only. There is never a credential in this URL. */
  function parseReportKnock(search, pathname) {
    var raw = String(search || '').replace(/^\?/, '');
    var params = new URLSearchParams(raw);
    var pathKnock = isReportKnockPath(pathname || '/');
    var cleanedPathname = pathKnock ? '/' : (String(pathname || '/').trim() || '/');
    if (!pathKnock && cleanedPathname !== '/') cleanedPathname = cleanedPathname.replace(/\/+$/, '') || '/';
    var hasParam = params.has(REPORT_KNOCK_PARAM);
    if (hasParam) params.delete(REPORT_KNOCK_PARAM);
    return {
      consumed: pathKnock || hasParam,
      cleanedSearch: params.toString(),
      cleanedPathname: cleanedPathname,
      pathKnock: pathKnock,
    };
  }

  function readLocalFlag(key) {
    try { return (localStorage.getItem(key) || '').trim() === '1'; } catch (e) { return false; }
  }
  function writeLocalFlag(key, on) {
    try { if (on) localStorage.setItem(key, '1'); else localStorage.removeItem(key); } catch (e) {}
  }
  function isReportRevealed() { return readLocalFlag(REPORT_REVEALED_KEY); }
  function setReportRevealed(on) { writeLocalFlag(REPORT_REVEALED_KEY, on); }
  function isUserHidden() { return readLocalFlag(USER_HIDDEN_KEY); }
  function setUserHidden(on) { writeLocalFlag(USER_HIDDEN_KEY, on); }

  /**
   * Site visibility × privilege × this device. Mirrors resolveDockSurface in lib/dock-visibility.ts.
   * Discoverability only — the host still enforces both pipes server-side.
   */
  function resolveDockSurface(input) {
    function off(reason) { return { surface: 'off', show: false, setup: false, revealReport: false, reason: reason }; }
    if (input.privilege === 'off') return off('privilege-off');
    var knocked = input.executeKnock || input.reportKnock;
    if (input.userHidden && !knocked) return off('user-hidden');
    if (input.privilege === 'execute') {
      if (input.hasExecuteCreds) return { surface: 'execute', show: true, setup: false, revealReport: false, reason: 'execute' };
      if (input.executeKnock) return { surface: 'execute', show: true, setup: false, revealReport: false, reason: 'execute-knock' };
      // Entitled but not unlocked — fall through so an operator can still file an issue (#161 Q4).
    }
    if (!input.reportConfigured) return off('report-not-configured');
    if (input.visibility === 'public') return { surface: 'report', show: true, setup: false, revealReport: false, reason: 'report-public' };
    if (input.reportRevealed) return { surface: 'report', show: true, setup: false, revealReport: false, reason: 'report-revealed' };
    if (input.reportKnock) {
      if (input.visibility === 'knock') return { surface: 'report', show: true, setup: false, revealReport: true, reason: 'report-knock' };
      return { surface: 'report', show: false, setup: true, revealReport: false, reason: 'report-setup' };
    }
    return { surface: 'report', show: false, setup: false, revealReport: false, reason: 'report-not-revealed' };
  }

  function dockSurface() { return (surface && surface.surface) || 'off'; }
  function isReportSurface() { return dockSurface() === 'report'; }
  function isExecuteSurface() { return dockSurface() === 'execute'; }

  function $(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  /** Strip Quest/clipboard footguns before ByteString checks (#206). */
  function normalizeGateSecret(raw) {
    var s = String(raw == null ? '' : raw)
      .replace(/^\uFEFF/, '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .trim();
    if (
      (s.charAt(0) === '\u201C' && s.charAt(s.length - 1) === '\u201D') ||
      (s.charAt(0) === '\u2018' && s.charAt(s.length - 1) === '\u2019') ||
      (s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') ||
      (s.charAt(0) === "'" && s.charAt(s.length - 1) === "'")
    ) {
      s = s.slice(1, -1).trim();
    }
    return s;
  }
  function firstNonByteStringCodePoint(value) {
    var s = String(value == null ? '' : value);
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c > 255) return c;
    }
    return -1;
  }
  function gateSecretByteStringError(raw) {
    var s = normalizeGateSecret(raw);
    if (!s) return null;
    var cp = firstNonByteStringCodePoint(s);
    if (cp < 0) return null;
    var hex = cp.toString(16).toUpperCase();
    while (hex.length < 4) hex = '0' + hex;
    return 'Gate secret has invalid characters (U+' + hex + ') — re-paste as plain ASCII';
  }
  function accessTokenStorageKey(hubOrigin) {
    return ACCESS_TOKEN_PREFIX + String(hubOrigin || '').trim().replace(/\/+$/, '');
  }
  function credentialScope() {
    if (cfg && cfg.mode === MODE_BROWSER_HUB) {
      var hub = syncEffectiveHubOrigin();
      return hub || PENDING_CREDENTIAL_SCOPE;
    }
    try {
      if (typeof location !== 'undefined' && location.origin) return location.origin;
    } catch (e) {}
    return 'proxy:same-origin';
  }
  function clearLegacyCredentialGlobals() {
    try {
      localStorage.removeItem(SECRET_KEY);
      localStorage.removeItem(LEGACY_SECRET_KEY);
    } catch (e) {}
  }
  function getSecret() {
    try {
      var scope = credentialScope();
      var scoped = normalizeGateSecret(localStorage.getItem(accessTokenStorageKey(scope)) || '');
      if (scoped) {
        if (gateSecretByteStringError(scoped)) {
          setSecret('');
          return '';
        }
        // #228 pass 2: clear leftovers on every scoped hit (no cross-hub migrate later).
        clearLegacyCredentialGlobals();
        return scoped;
      }
      if (hasOtherScopedCredential(scope)) {
        clearLegacyCredentialGlobals();
        return '';
      }
      var next = normalizeGateSecret(localStorage.getItem(SECRET_KEY) || '');
      if (next) {
        if (gateSecretByteStringError(next)) {
          setSecret('');
          return '';
        }
        localStorage.setItem(accessTokenStorageKey(scope), next);
        clearLegacyCredentialGlobals();
        return next;
      }
      var legacy = normalizeGateSecret(localStorage.getItem(LEGACY_SECRET_KEY) || '');
      if (legacy) {
        if (gateSecretByteStringError(legacy)) {
          setSecret('');
          return '';
        }
        localStorage.setItem(accessTokenStorageKey(scope), legacy);
        clearLegacyCredentialGlobals();
        return legacy;
      }
      return '';
    } catch (e) { return ''; }
  }
  function hasOtherScopedCredential(scope) {
    try {
      var current = String(scope || '').trim().replace(/\/+$/, '');
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(ACCESS_TOKEN_PREFIX) !== 0) continue;
        var other = k.slice(ACCESS_TOKEN_PREFIX.length);
        if (other === current) continue;
        if (normalizeGateSecret(localStorage.getItem(k) || '')) return true;
      }
    } catch (e) {}
    return false;
  }
  function setSecret(v) {
    try {
      var scope = credentialScope();
      var n = normalizeGateSecret(v == null ? '' : v);
      var key = accessTokenStorageKey(scope);
      if (n && !gateSecretByteStringError(n)) localStorage.setItem(key, n);
      else localStorage.removeItem(key);
      clearLegacyCredentialGlobals();
    } catch (e) {}
  }
  function migratePendingCredentialToHub(hub) {
    var scope = String(hub || '').trim().replace(/\/+$/, '');
    if (!scope) return;
    try {
      var pendingKey = accessTokenStorageKey(PENDING_CREDENTIAL_SCOPE);
      var pending = normalizeGateSecret(localStorage.getItem(pendingKey) || '');
      if (!pending) return;
      var dest = accessTokenStorageKey(scope);
      if (!normalizeGateSecret(localStorage.getItem(dest) || '')) {
        localStorage.setItem(dest, pending);
      }
      localStorage.removeItem(pendingKey);
      clearLegacyCredentialGlobals();
    } catch (e) {}
  }

  function lastSeenVersionKey() {
    return 'hapiInline.lastSeenVersion.' + ((cfg && cfg.appId) || 'unknown-app');
  }
  function currentDockVersion() {
    // Served version is the canonical _version surface.
    try { return String((window.HapiInline && window.HapiInline._version) || '').trim(); } catch (e) { return ''; }
  }
  function getLastSeenVersion() {
    try { return String(localStorage.getItem(lastSeenVersionKey()) || '').trim(); } catch (e) { return ''; }
  }
  function setLastSeenVersion(version) {
    try {
      var v = String(version || '').trim();
      if (v) localStorage.setItem(lastSeenVersionKey(), v);
      else localStorage.removeItem(lastSeenVersionKey());
    } catch (e) {}
  }
  function compareSemver(a, b) {
    function parts(v) {
      return String(v || '')
        .split(/[^0-9]+/)
        .filter(Boolean)
        .map(function (n) { return parseInt(n, 10) || 0; });
    }
    var A = parts(a);
    var B = parts(b);
    var len = Math.max(A.length, B.length, 3);
    for (var i = 0; i < len; i++) {
      var ai = i < A.length ? A[i] : 0;
      var bi = i < B.length ? B[i] : 0;
      if (ai === bi) continue;
      return ai > bi ? 1 : -1;
    }
    return 0;
  }
  function isVersionUnseen() {
    var current = currentDockVersion(); // reads window.HapiInline._version
    if (!current) return false;
    var seen = getLastSeenVersion();
    if (!seen) return true; // first visit on this browser
    return compareSemver(current, seen) > 0;
  }
  function refreshVersionTrailUi() {
    if (!dock) return;
    var btn = dock.querySelector('.opdock-btn');
    var settingsSat = dock.querySelector('.opdock-sat[data-tool="settings"]');
    var unseen = isVersionUnseen();
    var hasSheet = !!toolSheet;
    var clusterOpen = dock.classList.contains('opdock--cluster-open');
    var showHub = unseen && !hasSheet && !clusterOpen;
    var showSettingsSat = unseen && !hasSheet && clusterOpen;

    dock.classList.toggle('opdock--version-unseen-hub', showHub);
    dock.classList.toggle('opdock--version-unseen-settings', showSettingsSat);
    if (btn) btn.classList.toggle('opdock-btn--version-unseen', showHub);
    if (settingsSat) settingsSat.classList.toggle('opdock-sat--version-unseen', showSettingsSat);
  }
  function markCurrentVersionSeen() {
    var version = currentDockVersion(); // from HapiInline._version
    if (!version) return;
    setLastSeenVersion(version);
    refreshVersionTrailUi();
  }

  function routingModeKey() {
    return 'hapiInline.routingMode.' + ((cfg && cfg.appId) || 'unknown-app');
  }
  function pinnedSessionKey() {
    return 'hapiInline.pinnedSession.' + ((cfg && cfg.appId) || 'unknown-app');
  }
  function pinnedSessionLabelKey() {
    return 'hapiInline.pinnedSessionLabel.' + ((cfg && cfg.appId) || 'unknown-app');
  }
  // #557: sentinel so clearPinnedSession can suppress host cfg.session tombstones.
  var PIN_CLEARED = '__cleared__';
  var pinSuppressed = false;
  var storageDeniedWarned = false;
  function noteStorageDenied() {
    if (storageDeniedWarned) return;
    storageDeniedWarned = true;
    // Sticky: routing prefs / pin clear cannot persist; host tombstone may be forced.
    showBlockingError(
      'Browser storage is blocked — routing prefs will not stick and the host pin may be forced. '
      + 'Allow site storage, or pick/spawn each time.',
    );
  }
  // #249: operator-supplied spawn targets (host config still wins when set).
  function spawnMachineKey() {
    return 'hapiInline.spawnMachineId.' + ((cfg && cfg.appId) || 'unknown-app');
  }
  function spawnDirectoryKey() {
    return 'hapiInline.spawnDirectory.' + ((cfg && cfg.appId) || 'unknown-app');
  }
  function getOperatorMachineId() {
    try { return (localStorage.getItem(spawnMachineKey()) || '').trim(); } catch (e) { return ''; }
  }
  function setOperatorMachineId(id) {
    try {
      var v = id != null ? String(id).trim() : '';
      if (v) localStorage.setItem(spawnMachineKey(), v);
      else localStorage.removeItem(spawnMachineKey());
    } catch (e) {}
  }
  function getOperatorSpawnDirectory() {
    try { return (localStorage.getItem(spawnDirectoryKey()) || '').trim(); } catch (e) { return ''; }
  }
  function setOperatorSpawnDirectory(dir) {
    try {
      var v = dir != null ? String(dir).trim() : '';
      if (v) localStorage.setItem(spawnDirectoryKey(), v);
      else localStorage.removeItem(spawnDirectoryKey());
    } catch (e) {}
  }
  // #260: operator-chosen spawn agent / yolo (browser-hub). Empty = defer to host then hub.
  var SPAWN_AGENT_CHOICES = ['claude', 'codex', 'cursor', 'gemini', 'kimi', 'opencode', 'pi'];
  function spawnAgentKey() {
    return 'hapiInline.spawnAgent.' + ((cfg && cfg.appId) || 'unknown-app');
  }
  function spawnYoloKey() {
    return 'hapiInline.spawnYolo.' + ((cfg && cfg.appId) || 'unknown-app');
  }
  function getOperatorSpawnAgent() {
    try { return (localStorage.getItem(spawnAgentKey()) || '').trim(); } catch (e) { return ''; }
  }
  function setOperatorSpawnAgent(agent) {
    try {
      var v = agent != null ? String(agent).trim() : '';
      if (v) localStorage.setItem(spawnAgentKey(), v);
      else localStorage.removeItem(spawnAgentKey());
    } catch (e) {}
  }
  /** '' | '1' | '0' | '__hub__' — empty defers to host; __hub__ forces omit. */
  function getOperatorSpawnYolo() {
    try { return (localStorage.getItem(spawnYoloKey()) || '').trim(); } catch (e) { return ''; }
  }
  function setOperatorSpawnYolo(flag) {
    try {
      var v = flag != null ? String(flag).trim() : '';
      if (v === '1' || v === '0' || v === '__hub__') localStorage.setItem(spawnYoloKey(), v);
      else localStorage.removeItem(spawnYoloKey());
    } catch (e) {}
  }
  function hostSpawnAgent() {
    return cfg && cfg.spawnAgent != null ? String(cfg.spawnAgent).trim() : '';
  }
  function hostSpawnModel() {
    return cfg && cfg.spawnModel != null ? String(cfg.spawnModel).trim() : '';
  }
  function resolveEffectiveSpawnAgent() {
    var op = getOperatorSpawnAgent();
    if (op === '__hub__') return '';
    if (op) return op;
    return hostSpawnAgent();
  }
  function resolveEffectiveSpawnModel() {
    // Operator does not override model yet (#260 focuses agent/yolo); host only, else omit.
    return hostSpawnModel();
  }
  /**
   * #260: true → send yolo:true; false/null → omit (hub default / off).
   * Operator LS beats host; empty operator defers to host; unset host omits.
   */
  function resolveEffectiveSpawnYolo() {
    var op = getOperatorSpawnYolo();
    if (op === '__hub__') return null;
    if (op === '1') return true;
    if (op === '0') return false;
    if (cfg && cfg._hostSpawnYoloSet) return cfg.spawnYolo !== false;
    return null;
  }
  function spawnAgentProvenance() {
    var op = getOperatorSpawnAgent();
    if (op === '__hub__') return 'your hub default';
    if (op) return 'saved on this device';
    if (hostSpawnAgent()) return 'set by this deployment';
    return 'your hub default';
  }
  function spawnYoloProvenance() {
    var op = getOperatorSpawnYolo();
    if (op === '__hub__') return 'your hub default';
    if (op === '1' || op === '0') return 'saved on this device';
    if (cfg && cfg._hostSpawnYoloSet) return 'set by this deployment';
    return 'your hub default';
  }
  function hostMachineId() {
    return cfg && cfg.machineId != null ? String(cfg.machineId).trim() : '';
  }
  function hostSpawnDirectory() {
    if (!cfg) return '';
    var dedicated = cfg.spawnDirectory != null ? String(cfg.spawnDirectory).trim() : '';
    if (dedicated) return dedicated;
    return cfg.projectPath != null ? String(cfg.projectPath).trim() : '';
  }
  function resolveEffectiveMachineId() {
    var host = hostMachineId();
    if (host) return host;
    return getOperatorMachineId();
  }
  function getRoutingMode() {
    try {
      var raw = localStorage.getItem(routingModeKey());
      if (raw === 'spawn-per-send') {
        // #246: sticky spawn with missing host config must not stay selected.
        if (!canSpawnPerSend()) return 'pin';
        return 'spawn-per-send';
      }
      // #342: legacy sticky "pick" collapses to pin (pick is a tool under Pin).
      if (raw === 'pin' || raw === 'pick') return 'pin';
    } catch (e) {
      noteStorageDenied();
    }
    // #241/#342: default pin; session picker recovers when nothing is pinned yet.
    return 'pin';
  }
  function setRoutingMode(mode) {
    var next = mode === 'spawn-per-send' ? 'spawn-per-send' : 'pin';
    if (next === 'spawn-per-send' && !canSpawnPerSend()) {
      toast(spawnUnavailableReason() || 'Spawn per send needs a machine and working directory', 'err');
      next = 'pin';
    }
    try { localStorage.setItem(routingModeKey(), next); } catch (e) { noteStorageDenied(); }
    return next;
  }
  function getPinnedSession() {
    if (pinSuppressed) return null;
    try {
      var raw = localStorage.getItem(pinnedSessionKey());
      if (raw === PIN_CLEARED) return null;
      var override = (raw || '').trim();
      if (override) return override;
    } catch (e) {
      noteStorageDenied();
    }
    return (cfg && cfg.session) || null;
  }
  function getPinnedSessionLabel() {
    try {
      var label = (localStorage.getItem(pinnedSessionLabelKey()) || '').trim();
      if (label) return label;
    } catch (e) {
      noteStorageDenied();
    }
    return null;
  }
  function setPinnedSession(id, label) {
    pinSuppressed = false;
    try {
      if (id) {
        localStorage.setItem(pinnedSessionKey(), String(id));
        if (label) localStorage.setItem(pinnedSessionLabelKey(), String(label));
        else localStorage.removeItem(pinnedSessionLabelKey());
      } else {
        localStorage.removeItem(pinnedSessionKey());
        localStorage.removeItem(pinnedSessionLabelKey());
      }
    } catch (e) {
      noteStorageDenied();
    }
  }
  /** #557: clear pin including host cfg.session fallback (tombstone suppression). */
  function clearPinnedSession() {
    pinSuppressed = true;
    try {
      localStorage.setItem(pinnedSessionKey(), PIN_CLEARED);
      localStorage.removeItem(pinnedSessionLabelKey());
    } catch (e) {
      noteStorageDenied();
    }
  }
  /** Operator-facing labels never use session ids / UUID prefixes (#201). */
  /**
   * #201 / #575: full UUID, exact session id, or matching 8-char hub id prefix
   * are not operator-visible titles. Keep in sync with lib/operator-mic.ts.
   */
  function isSessionIdStyleLabel(label, sessionId) {
    var n = label != null ? String(label).trim() : '';
    if (!n) return false;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(n)) return true;
    var sid = sessionId != null ? String(sessionId).trim() : '';
    if (sid && n.toLowerCase() === sid.toLowerCase()) return true;
    if (!/^[0-9a-f]{8}$/i.test(n)) return false;
    if (!sid) return true;
    return sid.toLowerCase().indexOf(n.toLowerCase()) === 0;
  }
  function hostSessionName() {
    var n = cfg && cfg.sessionName != null ? String(cfg.sessionName).trim() : '';
    return n || '';
  }
  function operatorSessionLabel(name, kind) {
    var n = name != null ? String(name).trim() : '';
    // #201/#575: never paint UUID / bare 8-hex id stubs as the operator label.
    if (n && !isSessionIdStyleLabel(n)) return n;
    var host = hostSessionName();
    if (host && !isSessionIdStyleLabel(host)) return host;
    return kind === 'picker' ? 'Unknown session' : 'Pinned session';
  }
  function resolvePinnedLabel(secret) {
    var id = getPinnedSession();
    if (!id) return Promise.resolve(null);
    var cached = getPinnedSessionLabel();
    if (cached && isSessionIdStyleLabel(cached, id)) cached = null;
    if (!secret) return Promise.resolve(cached || operatorSessionLabel(null, 'pinned'));
    return listProjectSessions(secret).then(function (sessions) {
      for (var i = 0; i < sessions.length; i++) {
        if (sessions[i].id === id) {
          var name = operatorSessionLabel(sessions[i].name, 'pinned');
          setPinnedSession(id, name);
          return name;
        }
      }
      return cached || operatorSessionLabel(null, 'pinned');
    }).catch(function () {
      return cached || operatorSessionLabel(null, 'pinned');
    });
  }
  // #259: last outbound target label for replies title / spawn toast (never a UUID).
  var lastOutboundSessionLabel = null;
  function repliesExpandedTitle(label) {
    var n = label != null ? String(label).trim() : '';
    return n ? ('🤖 ' + n) : '🤖 Agent replies';
  }
  // #498: hub web UI path — keep in sync with lib/hub-session-url.ts / HAPI buildSessionReferencePath.
  function hubSessionPath(sessionId) {
    var id = sessionId != null ? String(sessionId).trim() : '';
    if (!id) return '';
    return '/sessions/' + encodeURIComponent(id);
  }
  function hubSessionUrl(sessionId) {
    var path = hubSessionPath(sessionId);
    if (!path) return '';
    if (cfg && cfg.mode === MODE_BROWSER_HUB) {
      var origin = syncEffectiveHubOrigin();
      if (!origin || !isHttpsHubBase(origin)) return '';
      return joinUrl(origin, path);
    }
    // Proxy / same-origin (HAPI-web consumer): relative path for SPA navigation.
    return path;
  }
  /**
   * #503/#514: CodeQL js/xss-through-dom — parse + same-origin / hub allow-list.
   * Assign returns sessionSeg only; openSessionInHapi rebuilds with literal
   * '/sessions/' + encodeURIComponent (UriEncodingSanitizer). Do not pass
   * pathname+search+hash into location.assign (#508 left consumer alert #45).
   * Keep in sync with lib/hub-session-url.ts sanitizeOpenInHapiNavigateTarget.
   */
  function decodeOpenInHapiSessionSeg(sessionSeg) {
    var raw = sessionSeg != null ? String(sessionSeg).trim() : '';
    if (!raw || raw.indexOf('/') !== -1) return null;
    var decoded;
    try {
      decoded = decodeURIComponent(raw);
    } catch (e) {
      return null;
    }
    if (!decoded || decoded.indexOf('/') !== -1) return null;
    return decoded;
  }
  function sanitizeOpenInHapiNavigateTarget(url, pageOrigin, allowedHttpsOrigin) {
    var raw = url != null ? String(url).trim() : '';
    var base = pageOrigin != null ? String(pageOrigin).trim() : '';
    if (!raw || !base) return null;
    var parsed;
    try {
      parsed = new URL(raw, base);
    } catch (e) {
      return null;
    }
    var path = parsed.pathname || '';
    if (path.indexOf('/sessions/') !== 0) return null;
    var sessionSeg = decodeOpenInHapiSessionSeg(path.slice('/sessions/'.length));
    if (!sessionSeg) return null;
    if (parsed.origin === base) {
      return { action: 'assign', sessionSeg: sessionSeg };
    }
    var hubRaw = normalizeHubOrigin(allowedHttpsOrigin != null ? allowedHttpsOrigin : '');
    if (!hubRaw || !isHttpsHubBase(hubRaw)) return null;
    var hubOrigin;
    try {
      hubOrigin = new URL(hubRaw).origin;
    } catch (e2) {
      return null;
    }
    if (parsed.protocol !== 'https:' || parsed.origin !== hubOrigin) return null;
    return { action: 'open', target: hubOrigin + '/sessions/' + encodeURIComponent(sessionSeg) };
  }
  function openSessionInHapi(sessionId) {
    var url = hubSessionUrl(sessionId);
    if (!url) {
      toast(cfg && cfg.mode === MODE_BROWSER_HUB
        ? 'Hub origin required to open session in HAPI'
        : 'Session URL unavailable', 'err');
      return;
    }
    closeReplies();
    closeCluster();
    try {
      var pageOrigin = (typeof location !== 'undefined' && location.origin) ? location.origin : '';
      var allowedHub = (cfg && cfg.mode === MODE_BROWSER_HUB) ? syncEffectiveHubOrigin() : '';
      var safe = sanitizeOpenInHapiNavigateTarget(url, pageOrigin, allowedHub);
      if (!safe) {
        toast('Could not open HAPI session', 'err');
        return;
      }
      if (safe.action === 'open') {
        window.open(safe.target, '_blank', 'noopener,noreferrer');
      } else {
        // #514: literal prefix + encodeURIComponent — CodeQL-modeled URL XSS barrier.
        location.assign('/sessions/' + encodeURIComponent(safe.sessionSeg));
      }
    } catch (e) {
      toast('Could not open HAPI session', 'err');
    }
  }
  /** #497: keep in sync with lib/operator-mic.ts slugSessionNameFromUtterance. */
  function slugSessionNameFromUtterance(text, maxLen) {
    var cap = typeof maxLen === 'number' && maxLen > 0 ? maxLen : 80;
    var lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
    var raw = '';
    for (var i = 0; i < lines.length; i++) {
      var line = String(lines[i] || '').trim();
      if (line) { raw = line; break; }
    }
    if (!raw) return null;
    var collapsed = raw.replace(/\s+/g, ' ').trim();
    if (!collapsed) return null;
    if (collapsed.length <= cap) return collapsed;
    return collapsed.slice(0, cap).replace(/\s+$/, '');
  }
  /** #566: keep in sync with lib/operator-mic.ts provisionalSpawnSessionName. */
  function provisionalSpawnSessionName(text, opts) {
    opts = opts || {};
    var maxLen = typeof opts.maxLen === 'number' && opts.maxLen > 0 ? Math.floor(opts.maxLen) : 56;
    var slug = slugSessionNameFromUtterance(text, Math.max(maxLen * 4, 200));
    if (slug) {
      if (slug.length <= maxLen) return slug;
      var hard = slug.slice(0, maxLen);
      var minKeep = Math.min(40, maxLen);
      var lastSpace = hard.lastIndexOf(' ');
      if (lastSpace >= minKeep) return hard.slice(0, lastSpace).replace(/\s+$/, '');
      return hard.replace(/\s+$/, '');
    }
    var hint = String(opts.hint != null ? opts.hint : 'opmic').trim() || 'opmic';
    var appId = String(opts.appId != null ? opts.appId : '').trim();
    if (appId) {
      var labeled = appId + ' · ' + hint;
      return labeled.length <= Math.max(maxLen, hint.length)
        ? labeled
        : labeled.slice(0, Math.max(maxLen, hint.length));
    }
    return hint;
  }
  /** #497: keep in sync with lib/operator-mic.ts repliesSessionLabelFallback — never "New session". */
  /** #575 / #201: never paints sid.slice(0, 8) as chrome — use Agent replies. */
  function repliesSessionLabelFallback(opts) {
    opts = opts || {};
    var sid = opts.sessionId != null ? String(opts.sessionId).trim() : '';
    function usable(v) {
      var n = v != null ? String(v).trim() : '';
      if (!n || n === 'New session' || isSessionIdStyleLabel(n, sid || null)) return '';
      return n;
    }
    var last = usable(opts.lastOutbound);
    if (last) return last;
    var pinned = usable(opts.pinnedLabel);
    if (pinned) return pinned;
    var pathSeg = usable(opts.pathSegment);
    if (pathSeg) return pathSeg;
    var flavor = usable(opts.flavor);
    if (flavor) return flavor + ' session';
    return 'Agent replies';
  }
  function resolveSessionLabel(secret, sessionId) {
    var id = sessionId != null ? String(sessionId).trim() : '';
    if (!id) return Promise.resolve(operatorSessionLabel(null, 'pinned'));
    var cachedPinned = getPinnedSession() === id ? getPinnedSessionLabel() : null;
    // #575: do not sticky-cache an 8-char hub id as the replies title.
    if (cachedPinned && !isSessionIdStyleLabel(cachedPinned, id)) {
      return Promise.resolve(cachedPinned);
    }
    if (!secret) {
      return Promise.resolve(repliesSessionLabelFallback({
        lastOutbound: lastOutboundSessionLabel,
        pinnedLabel: operatorSessionLabel(null, 'pinned'),
        sessionId: id,
      }));
    }
    function labelFromRow(row) {
      if (!row) return '';
      var flavor = row.flavor ? String(row.flavor).trim() : '';
      var raw = row.name != null ? String(row.name).trim() : '';
      // #201/#259/#575: never surface UUID / matching 8-char hub id as the title.
      if (raw && !isSessionIdStyleLabel(raw, id)) return raw;
      if (flavor) return flavor + ' session';
      return '';
    }
    return listProjectSessions(secret).then(function (sessions) {
      for (var i = 0; i < sessions.length; i++) {
        if (sessions[i].id === id) {
          var named = labelFromRow(sessions[i]);
          if (named) return named;
          return repliesSessionLabelFallback({
            lastOutbound: lastOutboundSessionLabel,
            pinnedLabel: getPinnedSession() === id ? getPinnedSessionLabel() : null,
            flavor: sessions[i].flavor,
            sessionId: id,
          });
        }
      }
      return repliesSessionLabelFallback({
        lastOutbound: lastOutboundSessionLabel,
        pinnedLabel: getPinnedSession() === id ? getPinnedSessionLabel() : null,
        sessionId: id,
      });
    }).catch(function () {
      return repliesSessionLabelFallback({
        lastOutbound: lastOutboundSessionLabel,
        pinnedLabel: getPinnedSession() === id ? getPinnedSessionLabel() : null,
        sessionId: id,
      });
    });
  }

  function formatSendError(err, st) {
    var msg = err && err.message ? String(err.message) : String(err || '');
    var code = err && err.code ? String(err.code) : '';
    if (/ISO-8859-1|ByteString|code point/i.test(msg) || /invalid characters/i.test(msg)) {
      return 'Gate secret has invalid characters — re-paste as plain ASCII';
    }
    // #236: dormant pin — bare "upload 409" is not actionable.
    if (st === 409 || code === 'session_inactive' || /session_inactive|inactive/i.test(msg)) {
      return 'Session is asleep — pick an active one, or resume it in HAPI and retry';
    }
    if (st) return 'Send failed: upload ' + st;
    if (msg) return 'Send failed: ' + msg;
    return 'Send failed';
  }

  function toast(msg, kind) {
    var t = $('div', 'opdock-toast opdock-toast--' + (kind || 'info'), msg);
    document.body.appendChild(t);
    mountAsTopLayer(t);
    void t.offsetWidth; t.classList.add('opdock-toast--show');
    setTimeout(function () {
      t.classList.remove('opdock-toast--show');
      setTimeout(function () {
        forgetTopLayer(t);
        t.remove();
      }, 400);
    }, kind === 'err' ? 6000 : 3000);
  }

  // #534: VR / Quest — auto-dismiss toasts are missable. Sticky until operator dismisses.
  var blockingErrorEl = null;
  function dismissBlockingError() {
    if (!blockingErrorEl) return;
    forgetTopLayer(blockingErrorEl);
    blockingErrorEl.remove();
    blockingErrorEl = null;
  }
  function showBlockingError(msg) {
    dismissBlockingError();
    var text = String(msg || 'Something failed').trim() || 'Something failed';
    var card = $('div', 'opdock-blocking-error', '');
    card.setAttribute('role', 'alert');
    var body = $('div', 'opdock-blocking-error__body', text);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'opdock-blocking-error__dismiss';
    btn.textContent = 'Dismiss';
    btn.addEventListener('click', function () { dismissBlockingError(); });
    card.appendChild(body);
    card.appendChild(btn);
    document.body.appendChild(card);
    mountAsTopLayer(card);
    blockingErrorEl = card;
    // Still toast once so non-VR operators see the familiar flash.
    toast(text.length > 120 ? text.slice(0, 117) + '…' : text, 'err');
    return card;
  }

  // #557: deleted / missing pin — sticky parity with #534 stale machineId.
  var DEAD_PIN_COPY = 'Pinned session was deleted / missing — pick or spawn';
  function isSessionMissingError(err, st) {
    var status = st != null ? st : (err && err.status);
    if (Number(status) === 404) return true;
    var code = err && err.code != null ? String(err.code) : '';
    if (code === 'session_not_found') return true;
    var msg = err && err.message ? String(err.message) : (err && err.error ? String(err.error) : '');
    if (/session[_ ]?not[_ ]?found|session missing|deleted_sessions/i.test(msg)) return true;
    return false;
  }
  function failClosedDeadPin() {
    clearPinnedSession();
    openSessionPicker();
    showBlockingError(DEAD_PIN_COPY);
  }
  /**
   * #557: liveness for pin target.
   * browser-hub: GET /api/sessions/:id (404 = dead).
   * proxy: composed list (GET /api/sessions/:id not allow-listed) — missing row = dead.
   * Network / auth blips fail open so upload 404 still catches the tombstone.
   * Resolves: 'alive' | 'dead' | 'unknown'
   */
  function probePinnedSessionAlive(secret, sessionId) {
    var id = sessionId != null ? String(sessionId).trim() : '';
    if (!id) return Promise.resolve('dead');
    if (!secret) return Promise.resolve('unknown');
    if (!composedBaseReady()) return Promise.resolve('unknown');
    if (cfg && cfg.mode === MODE_BROWSER_HUB) {
      return hapiGet('/api/sessions/' + encodeURIComponent(id), secret).then(function (res) {
        if (res && res.status === 404) return 'dead';
        if (res && res.ok) return 'alive';
        return 'unknown';
      }).catch(function () { return 'unknown'; });
    }
    return listProjectSessions(secret).then(function (sessions) {
      for (var i = 0; i < sessions.length; i++) {
        if (sessions[i] && sessions[i].id === id) return 'alive';
      }
      return 'dead';
    }).catch(function () { return 'unknown'; });
  }

  // #254/#268: showModal() inerts the document outside the dialog — including top-layer
  // popovers that paint above it (Chrome/Firefox today). popover=manual still gets us into
  // the top layer; to stay *interactive* we adopt chrome into the open :modal dialog and
  // restore to body when it closes.
  var topLayerNodes = [];
  var hostModalObserver = null;
  var popoverUnavailableNoted = false;
  var topLayerBusy = false;
  var modalChromeSyncScheduled = false;
  var hostModalToggleBound = false;

  function supportsPopoverApi() {
    return typeof HTMLElement !== 'undefined'
      && HTMLElement.prototype
      && typeof HTMLElement.prototype.showPopover === 'function';
  }

  function notePopoverUnavailableOnce() {
    // #254 follow-up: Quest/old Chromium may lack Popover — silent no-op looked like "still broken".
    if (popoverUnavailableNoted) return;
    popoverUnavailableNoted = true;
    try {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn(
          'operator-dock: Popover API unavailable; dock will be inert under host modals '
          + '(needs Chromium 114+ / equivalent — check Quest Browser version)'
        );
      }
    } catch (e) {}
  }

  function bumpTopLayer(el) {
    if (!el || !supportsPopoverApi()) return;
    // When adopted under a :modal dialog, still showPopover: descendants escape inert,
    // and popover keeps viewport-fixed placement (plain fixed inside dialog is dialog-relative
    // in Chromium).
    topLayerBusy = true;
    try {
      if (typeof el.matches === 'function' && el.matches(':popover-open')) {
        el.hidePopover();
      }
      el.showPopover();
    } catch (e) {}
    topLayerBusy = false;
  }

  function mountAsTopLayer(el) {
    if (!el) return el;
    if (!supportsPopoverApi()) {
      notePopoverUnavailableOnce();
      return el;
    }
    try { el.setAttribute('popover', 'manual'); } catch (e) {}
    if (!el._opdockPopoverToggleBound) {
      el._opdockPopoverToggleBound = true;
      el.addEventListener('toggle', function (ev) {
        // manual should not light-dismiss; if something closes us, reopen while connected.
        // Skip only while bumping/adopting — hidePopover is intentional then.
        if (topLayerBusy) return;
        if (ev && ev.newState === 'closed' && el.isConnected) {
          try { el.showPopover(); } catch (e2) {}
        }
      });
    }
    if (topLayerNodes.indexOf(el) === -1) topLayerNodes.push(el);
    try { el.showPopover(); } catch (e3) {}
    // If a modal is already open at mount time, adopt immediately (#268).
    scheduleModalChromeSync();
    return el;
  }

  function forgetTopLayer(el) {
    var i = topLayerNodes.indexOf(el);
    if (i >= 0) topLayerNodes.splice(i, 1);
  }

  function reassertTopLayerChrome() {
    // Prefer dock above overlay (#115 / #276): full-bleed draw must not steal H/mic hits.
    // Top-layer paint order is last-showPopover wins — dock must bump after overlay.
    var order = ['opdock-blocking-error', 'opdock-toast', 'opdock-replies', 'opdock-overlay', 'opdock'];
    var ranked = topLayerNodes.filter(function (n) { return n && n.isConnected; });
    ranked.sort(function (a, b) {
      function rank(el) {
        for (var i = 0; i < order.length; i++) {
          if (el.classList && el.classList.contains(order[i])) return i;
        }
        return -1;
      }
      return rank(a) - rank(b);
    });
    for (var i = 0; i < ranked.length; i++) bumpTopLayer(ranked[i]);
  }

  function nodeLooksLikeHostModal(node) {
    if (!node || node.nodeType !== 1) return false;
    if ((node.tagName || '').toLowerCase() !== 'dialog') return false;
    if (!node.hasAttribute('open')) return false;
    // Our chrome is never a host modal.
    if (node.classList && (
      node.classList.contains('opdock')
      || node.classList.contains('opdock-toast')
      || node.classList.contains('opdock-blocking-error')
      || node.classList.contains('opdock-overlay')
      || node.classList.contains('opdock-replies')
    )) return false;
    return true;
  }

  /**
   * #254/#268: modal dialogs make the rest of the document inert — including top-layer
   * popovers that paint above them (Chrome/Firefox today; whatwg/html#10811). Descending
   * from the open dialog escapes inert. Adopt our chrome into the topmost :modal dialog;
   * restore to body when none remain.
   */
  function topmostOpenModalDialog() {
    var dialogs = document.querySelectorAll('dialog[open]');
    var top = null;
    for (var i = 0; i < dialogs.length; i++) {
      var d = dialogs[i];
      if (!nodeLooksLikeHostModal(d)) continue;
      try {
        if (typeof d.matches === 'function' && d.matches(':modal')) top = d;
        else if (d.open) top = d;
      } catch (e) {
        if (d.open) top = d;
      }
    }
    return top;
  }

  function rememberChromeHome(el) {
    if (!el || el._opdockHomeParent) return;
    el._opdockHomeParent = el.parentNode;
    el._opdockHomeNext = el.nextSibling;
  }

  function restoreChromeHome(el) {
    if (!el) return;
    var home = el._opdockHomeParent;
    var next = el._opdockHomeNext;
    el._opdockHomeParent = null;
    el._opdockHomeNext = null;
    el._opdockAdoptedDialog = null;
    try {
      if (home && home.isConnected) {
        if (next && next.parentNode === home) home.insertBefore(el, next);
        else home.appendChild(el);
      } else if (!el.isConnected || el.parentNode !== document.body) {
        document.body.appendChild(el);
      }
    } catch (e) {}
  }

  function adoptChromeIntoDialog(dialog) {
    if (!dialog) return;
    for (var i = 0; i < topLayerNodes.length; i++) {
      var el = topLayerNodes[i];
      // Do not require isConnected — React may detach our node on re-render; re-append.
      if (!el) continue;
      if (!dialog.contains(el)) {
        rememberChromeHome(el);
        topLayerBusy = true;
        try {
          // Ensure popover attr survives reparent (UA may hide on move).
          if (!el.hasAttribute('popover')) {
            try { el.setAttribute('popover', 'manual'); } catch (e0) {}
          }
          dialog.appendChild(el);
        } catch (e2) {
          topLayerBusy = false;
          continue;
        }
        topLayerBusy = false;
      }
      el._opdockAdoptedDialog = dialog;
      // Descendant of :modal → not inert; showPopover → viewport paint above dialog UI.
      bumpTopLayer(el);
    }
  }

  function restoreAllChromeFromDialogs() {
    for (var i = 0; i < topLayerNodes.length; i++) {
      var el = topLayerNodes[i];
      if (!el || !el._opdockAdoptedDialog) continue;
      restoreChromeHome(el);
      bumpTopLayer(el);
    }
  }

  function syncChromeWithHostModals() {
    var modal = topmostOpenModalDialog();
    if (modal) adoptChromeIntoDialog(modal);
    else restoreAllChromeFromDialogs();
    // #276: adopt bumps in topLayerNodes order (dock then overlay) — re-rank so dock wins.
    reassertTopLayerChrome();
  }

  function scheduleModalChromeSync() {
    if (modalChromeSyncScheduled) return;
    modalChromeSyncScheduled = true;
    var run = function () {
      modalChromeSyncScheduled = false;
      syncChromeWithHostModals();
    };
    // After the browser finishes promoting the dialog into the top layer.
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () { requestAnimationFrame(run); });
    } else {
      setTimeout(run, 0);
    }
  }

  function watchHostModals() {
    if (!hostModalObserver && typeof MutationObserver !== 'undefined') {
      hostModalObserver = new MutationObserver(function (mutations) {
        var need = false;
        for (var i = 0; i < mutations.length && !need; i++) {
          var m = mutations[i];
          if (m.type === 'attributes' && m.attributeName === 'open') {
            need = true;
          } else if (m.type === 'childList') {
            for (var j = 0; j < m.addedNodes.length; j++) {
              var n = m.addedNodes[j];
              if (n && n.nodeType === 1 && (n.tagName || '').toLowerCase() === 'dialog') {
                need = true; break;
              }
            }
            // React may re-render dialog children and drop our adopted nodes — re-sync.
            if (!need && m.target && (m.target.tagName || '').toLowerCase() === 'dialog') {
              need = true;
            }
          }
        }
        if (need) scheduleModalChromeSync();
      });
      try {
        hostModalObserver.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['open'],
        });
      } catch (e) {}
    }
    if (!hostModalToggleBound && typeof document.addEventListener === 'function') {
      hostModalToggleBound = true;
      // showModal() on an existing <dialog> fires toggle; attribute observer alone can race.
      document.addEventListener('toggle', function (ev) {
        var t = ev && ev.target;
        if (!t || (t.tagName || '').toLowerCase() !== 'dialog') return;
        scheduleModalChromeSync();
      }, true);
    }
    scheduleModalChromeSync();
  }

  function promptMessageForMode() {
    if (cfg && cfg.mode === MODE_BROWSER_HUB) {
      return 'HAPI inline is locked. Paste your HAPI CLI token or JWT (stored on this device only):';
    }
    return 'HAPI inline is locked. Paste the operator gate secret (stored on this device only):';
  }

  // Keep in sync with lib/operator-secret-recovery.ts (drop-in dock has no imports).
  function preferInDockSecretSheet() { return true; }
  function shouldClearStoredSecretOnStatus(_status) { return false; }
  function probeStatusMeansSecretRejected(status) { return status === 401 || status === 403; }
  function shouldWriteSecretAfterProbe(probe) {
    if (probe && probe.invalidSecret) return false;
    if (probeStatusMeansSecretRejected(probe && probe.status)) return false;
    return true;
  }
  function parseProxyRejectError(body) {
    if (!body || typeof body !== 'object') return '';
    return (typeof body.error === 'string' ? body.error : '').trim();
  }
  function classifyAuthReject(error, path) {
    var e = String(error || '').toLowerCase();
    var p = String(path || '').toLowerCase();
    if (
      e.indexOf('missing authorization') !== -1 ||
      e.indexOf('authorization token') !== -1 ||
      p.indexOf('/api/ott') !== -1
    ) return 'hubAuth';
    if (e.indexOf('operator secret required') !== -1 || e.indexOf('secret required') !== -1) return 'mismatch';
    if (e.indexOf('conflict') !== -1) return 'conflict';
    if (e.indexOf('forbidden') !== -1) return 'forbidden';
    return 'unknown';
  }
  function shouldFailClosedGate(kind) {
    return kind === 'mismatch' || kind === 'conflict';
  }
  function authRejectOperatorCopy(status, detail) {
    detail = detail || {};
    var error = (detail.error || '').trim();
    var path = (detail.path || '').trim();
    var kind = classifyAuthReject(error, path);
    var bits = ['HAPI rejected the inline credential (' + status + ')'];
    if (error) bits.push(error);
    if (path) bits.push(path);
    if (detail.sessionId) bits.push('session ' + detail.sessionId);
    if (kind === 'hubAuth') bits.push('Hub login/JWT required — sign in to HAPI (not the operator gate secret).');
    else if (kind === 'mismatch') bits.push('Stored gate secret does not match. Paste it in the dock sheet.');
    else if (kind === 'conflict') bits.push('Primary and legacy secret headers differ. Paste one secret in the dock sheet.');
    else if (kind === 'forbidden') bits.push('Proxy refused this path or session — not an unloaded hub secret.');
    else bits.push('Paste the gate secret in the dock sheet.');
    if (cfg && cfg.mode === MODE_BROWSER_HUB) bits.push('Hub called: ' + hubOriginDisplayLabel());
    return bits.join(' — ');
  }
  var gateLocked = false;
  function isGateLocked() { return !!gateLocked; }
  function setGateLocked(locked) {
    gateLocked = !!locked;
    if (!dock) return;
    if (gateLocked) {
      dock.classList.add('opdock--gate-locked');
      closeCluster();
      if (overlay) closeOverlay();
    } else {
      dock.classList.remove('opdock--gate-locked');
    }
    refreshVersionTrailUi();
  }
  function readRejectDetail(res, path, sessionId) {
    return res.json().catch(function () { return {}; }).then(function (body) {
      return {
        status: res.status,
        error: parseProxyRejectError(body),
        path: path || '',
        sessionId: sessionId || '',
      };
    });
  }
  function probeSecret(secret) {
    if (!secret) return Promise.resolve({ ok: false, status: 0, error: '', path: '' });
    var path = (cfg && cfg.mode === MODE_BROWSER_HUB) ? '/api/sessions' : '/operator/sessions';
    return hapiGet(path, secret).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        return { ok: !!res.ok, status: res.status, error: parseProxyRejectError(body), path: path };
      });
    }).catch(function (err) {
      var msg = err && err.message ? String(err.message) : String(err || '');
      if (/ISO-8859-1|ByteString|code point|invalid characters/i.test(msg)) {
        return { ok: false, status: 0, invalidSecret: true, error: msg, path: path };
      }
      return { ok: false, status: 0, error: '', path: path };
    });
  }
  function saveProbedSecret(value, inp, hubInp) {
    var v = normalizeGateSecret(value || '');
    if (!v) {
      toast(cfg && cfg.mode === MODE_BROWSER_HUB
        ? 'Paste your HAPI CLI token or JWT'
        : 'Paste the operator gate secret', 'err');
      return Promise.resolve(false);
    }
    if (cfg && cfg.mode === MODE_BROWSER_HUB) {
      if (hubInp) {
        var hub = normalizeHubOrigin(hubInp.value || '');
        if (!hub || !isHttpsHubBase(hub)) {
          toast('Enter a valid HTTPS hub origin (e.g. https://hapi.example.ts.net)', 'err');
          return Promise.resolve(false);
        }
        setHubOriginOverride(hub);
      }
      syncEffectiveHubOrigin();
      if (!hasValidHubOrigin()) {
        toast('Hub origin required — enter your hub URL above the token', 'err');
        return Promise.resolve(false);
      }
    } else {
      var bad = gateSecretByteStringError(v);
      if (bad) { toast(bad, 'err'); return Promise.resolve(false); }
    }
    if (inp) inp.disabled = true;
    return probeSecret(v).then(function (probe) {
      if (inp) inp.disabled = false;
      if (!shouldWriteSecretAfterProbe(probe)) {
        if (probe && probe.invalidSecret) {
          toast(probe.error || gateSecretByteStringError(v) || 'Gate secret has invalid characters — re-paste as plain ASCII', 'err');
          return false;
        }
        var rejectKind = classifyAuthReject(probe.error, probe.path);
        if (shouldFailClosedGate(rejectKind)) setGateLocked(true);
        toast(authRejectOperatorCopy(probe.status, probe), 'err');
        return false;
      }
      setSecret(v);
      setGateLocked(false);
      closeToolSheet();
      if (!probe.ok && probe.status >= 500) {
        toast('Host probe failed (' + probe.status + ') — secret stored. Retry send.', 'err');
      } else if (!probe.ok) {
        toast('Secret stored — retry send', 'err');
      } else {
        toast('Inline credential saved', 'ok');
      }
      return true;
    });
  }
  function onAuthRejected(status, detail) {
    // shouldClearStoredSecretOnStatus is always false (#115) — never wipe; open the sheet.
    if (shouldClearStoredSecretOnStatus(status)) return;
    detail = detail || {};
    var kind = classifyAuthReject(detail.error, detail.path);
    hideRecordLabel();
    if (shouldFailClosedGate(kind)) {
      setGateLocked(true);
      if (overlay) closeOverlay();
    }
    toast(authRejectOperatorCopy(status, detail), 'err');
    // Gate mismatch/conflict: recover via sheet. Hub JWT 401 is not a gate-secret paste.
    if (kind === 'hubAuth') return;
    openSecretSheet({ reason: 'rejected', detail: detail });
  }
  function openSecretSheet(opts) {
    opts = opts || {};
    if (!dock) return;
    closeToolSheet();
    var reason = opts.reason === 'rejected' ? 'rejected' : 'missing';
    var detail = opts.detail || {};
    toolSheet = $('div', 'opdock-sheet opdock-secret-sheet');
    toolSheetStage = 'secret';
    toolSheet.appendChild($('h3', null, reason === 'rejected' ? 'Credential rejected' : 'Unlock HAPI inline'));
    var meta = promptMessageForMode();
    if (detail.error || detail.path) meta = authRejectOperatorCopy(403, detail);
    toolSheet.appendChild($('div', 'opdock-session-meta', meta));
    var hubInp = null;
    if (cfg && cfg.mode === MODE_BROWSER_HUB) {
      toolSheet.appendChild($('h3', null, 'Hub'));
      toolSheet.appendChild($('div', 'opdock-session-meta', 'Destination: ' + hubOriginDisplayLabel()));
      hubInp = document.createElement('input');
      hubInp.type = 'url';
      hubInp.className = 'opdock-secret-input';
      hubInp.setAttribute('autocomplete', 'off');
      hubInp.setAttribute('autocapitalize', 'off');
      hubInp.placeholder = 'https://your-hub.tailnet.ts.net';
      hubInp.value = getHubOriginOverride() || normalizeHubOrigin(cfg._configHubOrigin) || '';
      toolSheet.appendChild(hubInp);
      toolSheet.appendChild($('div', 'opdock-session-meta',
        'Your hub must allow this site in CORS (browser calls your hub directly).'));
    }
    var inp = document.createElement('input');
    inp.type = 'password';
    inp.className = 'opdock-secret-input';
    inp.setAttribute('autocomplete', 'off');
    inp.setAttribute('autocapitalize', 'off');
    inp.placeholder = cfg && cfg.mode === MODE_BROWSER_HUB ? 'HAPI CLI token or JWT' : 'Gate secret';
    // #158: never prefill known-bad — Quest paste into dotted field often fails to replace.
    toolSheet.appendChild(inp);
    var actions = $('div', 'opdock-secret-actions');
    var save = $('button', 'opdock-btn2 opdock-send', 'Save');
    save.addEventListener('click', function () {
      saveProbedSecret(inp.value, save, hubInp).then(function (ok) {
        if (ok && typeof opts.onSaved === 'function') opts.onSaved(getSecret());
      });
    });
    actions.appendChild(save);
    toolSheet.appendChild(actions);
    dock.appendChild(toolSheet);
    refreshVersionTrailUi();
    try { (hubInp || inp).focus(); } catch (e) {}
  }
  function ensureSecret() {
    var s = getSecret();
    if (s) return s;
    if (preferInDockSecretSheet()) openSecretSheet({ reason: 'missing' });
    return '';
  }

  // Keep in sync with lib/operator-mic-unlock.ts (drop-in dock has no imports).
  // Prefer /opmic on Quest/phone. Never /hapi — proxy collision on many consumers.
  var UNLOCK_PATHS = { '/opmic': 1, '/mic': 1, '/unlock': 1 };

  function normalizeUnlockPathname(pathname) {
    var raw = String(pathname || '/').trim() || '/';
    if (raw === '/') return '/';
    return raw.replace(/\/+$/, '') || '/';
  }

  function isUnlockPath(pathname) {
    return !!UNLOCK_PATHS[normalizeUnlockPathname(pathname)];
  }

  function parseUnlockQuery(search, pathname) {
    var raw = (search || '').replace(/^\?/, '');
    var params = new URLSearchParams(raw);
    var pathKnock = isUnlockPath(pathname || '/');
    var cleanedPathname = pathKnock ? '/' : normalizeUnlockPathname(pathname || '/');
    if (!params.has('opmic')) {
      return {
        consumed: pathKnock,
        shouldPrompt: pathKnock,
        rejectedCredentialInQuery: false,
        cleanedSearch: raw,
        cleanedPathname: cleanedPathname,
        pathKnock: pathKnock,
      };
    }
    var value = String(params.get('opmic') || '').trim();
    params.delete('opmic');
    var cleanedSearch = params.toString();
    if (!value || value === '1') {
      return {
        consumed: true,
        shouldPrompt: true,
        rejectedCredentialInQuery: false,
        cleanedSearch: cleanedSearch,
        cleanedPathname: cleanedPathname,
        pathKnock: pathKnock,
      };
    }
    return {
      consumed: true,
      shouldPrompt: pathKnock,
      rejectedCredentialInQuery: true,
      cleanedSearch: cleanedSearch,
      cleanedPathname: cleanedPathname,
      pathKnock: pathKnock,
    };
  }

  function stripUnlockFromUrl(cleanedSearch, cleanedPathname) {
    var next = cleanedSearch ? ('?' + cleanedSearch) : '';
    var path = cleanedPathname || '/';
    var out = '' + path + next + (location.hash || '');
    try { history.replaceState(null, '', out); } catch (e) {}
  }

  function sanitizeQuery(rawQuery) {
    var clean = {};
    var src = rawQuery || {};
    for (var k in src) {
      if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
      clean[k] = SENSITIVE_KEY_RE.test(k) ? 'REDACTED' : src[k];
    }
    return clean;
  }

  function sanitizeHash(rawHash) {
    if (!rawHash) return null;
    if (SENSITIVE_KEY_RE.test(rawHash)) return '#REDACTED';
    return rawHash;
  }

  function sanitizeNavExtra(extra) {
    if (!extra || typeof extra !== 'object') return extra;
    try {
      var clone = JSON.parse(JSON.stringify(extra));
      if (clone.query && typeof clone.query === 'object') clone.query = sanitizeQuery(clone.query);
      if (typeof clone.hash === 'string') clone.hash = sanitizeHash(clone.hash);
      if (typeof clone.url === 'string' && /\?|#/.test(clone.url)) clone.url = clone.url.split(/[?#]/)[0];
      return clone;
    } catch (e) {
      return extra;
    }
  }

  // --- screenshot (html2canvas) -------------------------------------------------------------
  // Some WebViews (Quest / mobile) refuse cssRules on linked stylesheets, so html2canvas
  // keeps only inline <style> and drops external sheets → unstyled chrome and white dock
  // boxes. Fetch same-origin CSS and inject in onclone. Also omit .opdock chrome from the
  // shot, and hide closed <details> bodies (html2canvas paints them). Upstream: #149.
  function isOpdockChrome(el) {
    if (!el || !el.classList) return false;
    if (el.classList.contains('opdock') || el.classList.contains('opdock-btn') ||
        el.classList.contains('opdock-sat') || el.classList.contains('opdock-label') ||
        el.classList.contains('opdock-toast') || el.classList.contains('opdock-blocking-error')
        || el.classList.contains('opdock-overlay') ||
        el.classList.contains('opdock-fan-hit')) return true;
    try { return !!(el.closest && el.closest('.opdock')); } catch (e) { return false; }
  }

  function fetchSameOriginStylesheets() {
    var links = Array.prototype.slice.call(document.querySelectorAll('link[rel="stylesheet"]'));
    return Promise.all(links.map(function (link) {
      var href = link.href;
      if (!href) return Promise.resolve('');
      try {
        if (new URL(href, location.href).origin !== location.origin) return Promise.resolve('');
      } catch (e) {
        return Promise.resolve('');
      }
      return fetch(href, { credentials: 'same-origin', cache: 'force-cache' })
        .then(function (r) { return r.ok ? r.text() : ''; })
        .catch(function () { return ''; });
    }));
  }

  /** Avoid html2canvas default white fill when body is max-width centered (#200). */
  function captureBackgroundColor() {
    try {
      var htmlBg = getComputedStyle(document.documentElement).backgroundColor;
      var bodyBg = getComputedStyle(document.body).backgroundColor;
      function usable(c) {
        return c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)';
      }
      if (usable(htmlBg)) return htmlBg;
      if (usable(bodyBg)) return bodyBg;
    } catch (e) {}
    return null;
  }

  /**
   * html2canvas-pro options that crop to the on-screen viewport (#430).
   * Default capture of documentElement is full-document; overlay object-fit:cover
   * then center-crops that tall jpeg — Quest markup looks "shifted" vs what the
   * operator was looking at. Prefer visualViewport when present (Quest/mobile).
   */
  function html2canvasViewportOptions(win) {
    var vv = win && win.visualViewport;
    var sx = Math.round(
      (vv && typeof vv.pageLeft === 'number') ? vv.pageLeft : ((win && (win.scrollX || win.pageXOffset)) || 0)
    );
    var sy = Math.round(
      (vv && typeof vv.pageTop === 'number') ? vv.pageTop : ((win && (win.scrollY || win.pageYOffset)) || 0)
    );
    var w = Math.round(
      (vv && typeof vv.width === 'number' && vv.width > 0) ? vv.width : ((win && win.innerWidth) || 0)
    );
    var h = Math.round(
      (vv && typeof vv.height === 'number' && vv.height > 0) ? vv.height : ((win && win.innerHeight) || 0)
    );
    var docEl = win && win.document && win.document.documentElement;
    var docW = (docEl && docEl.scrollWidth) || 0;
    var docH = (docEl && docEl.scrollHeight) || 0;
    return {
      x: sx,
      y: sy,
      width: w,
      height: h,
      // Keep clone tall/wide enough that crop origin + viewport still paint (#1951 class).
      windowWidth: Math.max(docW, sx + w, w),
      windowHeight: Math.max(docH, sy + h, h),
      // html2canvas-pro scrolls the clone TO these offsets (Bounds.left/top).
      scrollX: sx,
      scrollY: sy,
    };
  }

  /**
   * Re-assert a locked window scroll position (#437).
   * Extracted for unit tests — freezeHostScroll installs this on scroll.
   */
  function reinstateHostScroll(win, locked) {
    if (!win || !locked) return;
    var cx = Math.round((typeof win.scrollX === 'number' ? win.scrollX : win.pageXOffset) || 0);
    var cy = Math.round((typeof win.scrollY === 'number' ? win.scrollY : win.pageYOffset) || 0);
    if (cx !== locked.x || cy !== locked.y) {
      win.scrollTo(locked.x, locked.y);
    }
  }

  /**
   * Pin host scroll before markup capture (#437).
   * html2canvas-pro clones into an iframe; Chrome can scroll the parent on
   * document.write. Overflow lock alone used to land only in openOverlay
   * AFTER capture — Quest/Wardrobe operators saw the page jump mid-shot.
   * Avoid position:fixed here: that would change layout under html2canvas.
   */
  function freezeHostScroll() {
    if (hostScrollLock) {
      reinstateHostScroll(window, hostScrollLock);
      return;
    }
    var x = Math.round(window.scrollX || window.pageXOffset || 0);
    var y = Math.round(window.scrollY || window.pageYOffset || 0);
    hostScrollLock = { x: x, y: y };
    function onScroll() {
      if (!hostScrollLock) return;
      reinstateHostScroll(window, hostScrollLock);
    }
    hostScrollLock.onScroll = onScroll;
    try { document.documentElement.classList.add('opdock-noscroll'); } catch (e) {}
    try { document.body.classList.add('opdock-noscroll'); } catch (e) {}
    // Some engines jump scroll when overflow:hidden lands — pin immediately.
    window.scrollTo(x, y);
    window.addEventListener('scroll', onScroll, true);
  }

  function unfreezeHostScroll() {
    var locked = hostScrollLock;
    hostScrollLock = null;
    if (locked && locked.onScroll) {
      try { window.removeEventListener('scroll', locked.onScroll, true); } catch (e) {}
    }
    try { document.documentElement.classList.remove('opdock-noscroll'); } catch (e) {}
    try { document.body.classList.remove('opdock-noscroll'); } catch (e) {}
    if (locked) window.scrollTo(locked.x, locked.y);
  }

  /**
   * #569 / QAR MarkupCaptureBitmap — packed ARGB ints (0xAARRGGBB).
   * Near-black = almost every sample max(R,G,B) <= maxChannel and mean luma <= maxMeanLuma.
   */
  function isNearBlackPixels(pixels, width, height, maxChannel, maxMeanLuma, sampleStride) {
    if (maxChannel == null) maxChannel = 12;
    if (maxMeanLuma == null) maxMeanLuma = 8;
    if (sampleStride == null) sampleStride = 16;
    if (width <= 0 || height <= 0 || !pixels || !pixels.length) return true;
    var samples = 0;
    var blackish = 0;
    var lumaSum = 0;
    var y = 0;
    while (y < height) {
      var x = 0;
      while (x < width) {
        var c = pixels[y * width + x] | 0;
        var r = (c >> 16) & 0xff;
        var g = (c >> 8) & 0xff;
        var b = c & 0xff;
        samples++;
        lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (r <= maxChannel && g <= maxChannel && b <= maxChannel) blackish++;
        x += sampleStride;
      }
      y += sampleStride;
    }
    if (samples === 0) return true;
    return (blackish / samples) >= 0.98 && (lumaSum / samples) <= maxMeanLuma;
  }

  /** #569: pure-black / unique_colors=1 JPEGs are capture failures — never attach. */
  function isNearBlackDataUrl(dataUrl) {
    return new Promise(function (resolve) {
      if (!dataUrl || typeof dataUrl !== 'string') { resolve(true); return; }
      var img = new Image();
      img.onload = function () {
        try {
          var w = img.naturalWidth | 0;
          var h = img.naturalHeight | 0;
          if (w <= 0 || h <= 0) { resolve(true); return; }
          var canvas = document.createElement('canvas');
          var maxDim = 64;
          var scale = Math.min(1, maxDim / Math.max(w, h));
          var cw = Math.max(1, Math.round(w * scale));
          var ch = Math.max(1, Math.round(h * scale));
          canvas.width = cw;
          canvas.height = ch;
          var ctx = canvas.getContext && canvas.getContext('2d');
          if (!ctx) { resolve(true); return; }
          ctx.drawImage(img, 0, 0, cw, ch);
          var data = ctx.getImageData(0, 0, cw, ch).data;
          var packed = new Array(cw * ch);
          for (var i = 0, p = 0; i < data.length; i += 4, p++) {
            packed[p] = (0xff << 24) | (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
          }
          resolve(isNearBlackPixels(packed, cw, ch));
        } catch (e) {
          resolve(true);
        }
      };
      img.onerror = function () { resolve(true); };
      try { img.src = dataUrl; } catch (e) { resolve(true); }
    });
  }

  function resolveUsableMicShot(shot) {
    if (!shot) return Promise.resolve(null);
    return isNearBlackDataUrl(shot).then(function (bad) {
      return bad ? null : shot;
    });
  }

  function captureScreenshot() {
    if (typeof html2canvas !== 'function') return Promise.resolve(null);
    // Prefer documentElement so html background fills viewport; body max-width leaves white (#200).
    var root = (cfg.captureRoot && cfg.captureRoot.nodeType) ? cfg.captureRoot : document.documentElement;
    var viewport = html2canvasViewportOptions(window);
    return fetchSameOriginStylesheets().then(function (cssTexts) {
      return html2canvas(root, {
        logging: false,
        useCORS: true,
        backgroundColor: captureBackgroundColor(),
        scale: Math.min(window.devicePixelRatio || 1, 2),
        x: viewport.x,
        y: viewport.y,
        width: viewport.width,
        height: viewport.height,
        windowWidth: viewport.windowWidth,
        windowHeight: viewport.windowHeight,
        scrollX: viewport.scrollX,
        scrollY: viewport.scrollY,
        ignoreElements: isOpdockChrome,
        onclone: function (doc) {
          try {
            cssTexts.forEach(function (css) {
              if (!css) return;
              var s = doc.createElement('style');
              s.setAttribute('data-opdock-capture-css', '1');
              s.textContent = css;
              (doc.head || doc.documentElement).appendChild(s);
            });
            // html2canvas paints closed <details> bodies → ghost-stacked Monitor lozenges
            doc.querySelectorAll('details:not([open])').forEach(function (d) {
              Array.prototype.forEach.call(d.children, function (c) {
                if (c.tagName !== 'SUMMARY') c.style.display = 'none';
              });
            });
          } catch (e) {}
        },
      });
    })
      .then(function (canvas) { return canvas.toDataURL('image/jpeg', 0.9); })
      .catch(function () { return null; });
  }

  // --- nav context --------------------------------------------------------------------------
  function collectNav() {
    var base = {
      appId: cfg.appId, build: cfg.build || null, url: location.origin + location.pathname, route: location.pathname,
      hash: sanitizeHash(location.hash || null),
      query: sanitizeQuery((function () { var q = {}; new URLSearchParams(location.search).forEach(function (v, k) { q[k] = v; }); return q; })()),
      scrollY: window.scrollY | 0, viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 },
    };
    var extra = {};
    try { extra = sanitizeNavExtra((typeof cfg.navProvider === 'function' && cfg.navProvider()) || {}); } catch (e) { extra = { navProviderError: String(e) }; }
    for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) base[k] = extra[k];
    return base;
  }

  function renderText(nav, transcript, annotated) {
    var bits = ['app=' + (nav.appId || cfg.appId), 'route=' + (nav.route || nav.url || '?')];
    if (nav.view) bits.push('view=' + nav.view);
    if (nav.scope) bits.push('scope=' + nav.scope);
    var lines = ['🎙️ Operator mic — ' + bits.join(' · ')];
    var meta = [];
    if (nav.build) meta.push('build ' + nav.build);
    if (nav.baseUrl) meta.push('base ' + nav.baseUrl);
    if (nav.selection && nav.selection.galleryPath) meta.push('selection ' + nav.selection.galleryPath);
    if (annotated) meta.push('screenshot has operator markup ✍️');
    if (meta.length) lines.push(meta.join(' · '));
    lines.push('');
    lines.push(transcript || '(no transcript — screenshot/context only)');
    lines.push('');
    lines.push('```json\n' + JSON.stringify(nav, null, 2) + '\n```');
    return lines.join('\n');
  }

  // --- STT ----------------------------------------------------------------------------------
  function hasNativeHost() {
    try { return !!(window.AndroidOperator && window.AndroidOperator.onCaptureDone); } catch (e) { return false; }
  }

  /** #364 — Quest Browser exposes Web Speech but never delivers results; hold the mic. */
  function isQuestBrowser() {
    try {
      return /OculusBrowser|Quest|Oculus/i.test(navigator.userAgent || '');
    } catch (e) {
      return false;
    }
  }

  /**
   * #364/#375 — Quest + sttUrl must keep MediaRecorder so whisper can run on Send.
   * Web Speech is still started afterwards, for the live label only, and dropped
   * if it kills the recorder tracks.
   */
  function preferWhisperCapture() {
    return !!(cfg && cfg.sttUrl) && isQuestBrowser();
  }

  /**
   * #597 — stable, documented STT state legend. Wording may be tightened; the
   * glyph-to-meaning mapping must stay stable across every host (web, Compose,
   * legacy WebView reference) — see docs/CONSUMER_CONTRACT.md "Native live STT
   * label contract" for the canonical copy of this table. Do not invent new
   * chrome language per host; reuse these strings (or setRecordStatus with them).
   *
   * Speech is two independent engines, not a single on/off switch:
   *   1. live recognizer — Web Speech (browser) or Android SpeechRecognizer
   *   2. whisper backup  — published sttUrl
   * `sttUrl: null` is whisper **hard-off only** — it does NOT mean the mic is
   * dead; the live recognizer may still work. Never claim "text after Send"
   * unless a whisper backup actually exists.
   *
   *   🎙️ live   — live recognizer is actually running: words may appear as you speak
   *   ⏺ batch   — no live recognizer, but a whisper backup exists: text appears after you tap Send
   *   🔇 none   — neither engine works right now: no transcription available, type instead
   *   🚫 denied — mic permission denied (separate hard fail from the above)
   */
  var STT_LABEL = {
    live: '🎙️ Listening — speak now, tap mic to send',
    batch: '⏺ Recording — text appears after you tap Send',
    none: '🔇 No transcription available — type instead',
    denied: '🚫 Microphone permission denied',
  };

  /**
   * #580 — pure chrome mode for transparent full-screen WebView hosts.
   * `full` = keep WebView interactive; `bubble` = collapsed replies only;
   * `idle` = no interactive dock chrome. Exported as HapiInline.chromeMode.
   */
  function chromeMode(root) {
    var doc = root || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.querySelector !== 'function') return 'idle';
    if (doc.querySelector('.opdock-overlay, .opdock-sheet, .opdock--cluster-open')) {
      return 'full';
    }
    var replies = doc.querySelector('.opdock-replies');
    if (!replies) return 'idle';
    if (replies.classList && replies.classList.contains('opdock-replies--min')) {
      return 'bubble';
    }
    return 'full';
  }

  /** Pure status for overlay/FAB — exported for unit tests as HapiInline._voiceStatus. */
  function voiceStatus(opts) {
    // Native Android SpeechRecognizer works on LAN HTTP; browser Web Speech / MediaRecorder need HTTPS.
    if (opts.hasNative) {
      return { mode: 'listen', text: '🎙️ Listening… tap mic again to send' };
    }
    // #302/#308: host-published STT (or MediaRecorder) on LAN HTTP — do not hard-block here.
    // Capture may still fail at getUserMedia; startRecording toasts the precise remedy.
    if (!opts.secure && !opts.hasStt && !opts.hasMedia) {
      return { mode: 'warn', text: '⚠️ Voice needs HTTPS (open via Tailscale URL)' };
    }
    if (opts.hasSR || opts.hasMedia || opts.hasStt) {
      return { mode: 'listen', text: '🎙️ Listening… tap mic again to send' };
    }
    return { mode: 'warn', text: '⚠️ Voice not supported in this browser' };
  }

  /**
   * Host STT URL (proxy / raw): omit/undefined → '/api/stt' (integrating app).
   * Explicit null/false/'' → disabled for proxy (#176 — never coalesce null → relative /api/stt
   * with gate-secret headers / HAPI JWT 401).
   * Browser-hub effective URL is syncEffectiveSttUrl (#232): blank/null derive {hub}/api/stt.
   */
  function resolveSttUrl(raw) {
    if (raw === undefined) return '/api/stt';
    if (raw === null || raw === false) return null;
    var s = String(raw).trim();
    if (!s) return null;
    return s;
  }

  /** STT auth: omit → proxy-secret (integrating app). Explicit hub-jwt → Bearer, never gate-secret-only (#176). */
  function resolveSttAuth(raw) {
    var s = String(raw || '').trim().toLowerCase();
    if (s === 'hub-jwt' || s === 'bearer' || s === 'jwt') return 'hub-jwt';
    return 'proxy-secret';
  }

  /** Host published a concrete sttUrl string (absolute or relative) — not blank/null/false. */
  function hostSttUrlIsExplicit(raw) {
    if (raw === undefined || raw === null || raw === false) return false;
    return !!String(raw).trim();
  }

  /**
   * Browser-hub (#232): when host leaves sttUrl blank/null, derive {effectiveHub}/api/stt
   * after hub origin is known (init default or operator hub URL). Explicit false = hard off.
   * Explicit host string wins (deployment bake). Proxy mode unchanged (#176).
   */
  function syncEffectiveSttUrl() {
    if (!cfg) return null;
    if (cfg.mode !== MODE_BROWSER_HUB) return cfg.sttUrl;
    var raw = cfg._configSttUrl;
    if (raw === false) {
      cfg.sttUrl = null;
      cfg._sttDerivedFromHub = false;
      return null;
    }
    if (hostSttUrlIsExplicit(raw)) {
      cfg.sttUrl = String(raw).trim();
      cfg._sttDerivedFromHub = false;
      return cfg.sttUrl;
    }
    var hub = resolveHubOrigin(cfg._configHubOrigin);
    if (hub && isHttpsHubBase(hub)) {
      cfg.sttUrl = joinUrl(hub, '/api/stt');
      cfg._sttDerivedFromHub = true;
      if (!cfg._configSttAuth) cfg.sttAuth = 'hub-jwt';
      return cfg.sttUrl;
    }
    cfg.sttUrl = null;
    cfg._sttDerivedFromHub = false;
    return null;
  }

  /** True when we should POST recorded audio to the LAN whisper proxy. */
  function needsWhisperFallback(transcript, hasAudio) {
    return !!(cfg && cfg.sttUrl) && !(transcript || '').trim() && !!hasAudio;
  }

  /**
   * Resolve getUserMedia — modern mediaDevices first, then legacy prefixed APIs (#308).
   * Returns null when nothing is callable (typical Chromium plain-HTTP case).
   */
  function getUserMediaFn() {
    try {
      if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
        return function (constraints) { return navigator.mediaDevices.getUserMedia(constraints); };
      }
    } catch (e) {}
    var legacy = null;
    try {
      legacy = navigator.getUserMedia || navigator.webkitGetUserMedia || navigator.mozGetUserMedia || null;
    } catch (e2) { legacy = null; }
    if (!legacy) return null;
    return function (constraints) {
      return new Promise(function (resolve, reject) {
        try { legacy.call(navigator, constraints, resolve, reject); }
        catch (e3) { reject(e3); }
      });
    };
  }

  /** MediaRecorder + getUserMedia present (no secure-context gate). */
  function hasMediaRecorderApis() {
    try {
      return !!(getUserMediaFn() && window.MediaRecorder);
    } catch (e) { return false; }
  }

  /**
   * True when we will attempt MediaRecorder capture.
   * Hosts that publish sttUrl (integrating app Quest LAN HTTP) must not hard-fail solely on
   * !isSecureContext — whisper can still POST audio (#302). Web-speech-only installs
   * keep the secure-context gate so we do not record into the void on plain HTTP.
   * Still requires capture APIs — missing mediaDevices is honest false (#308).
   */
  function canMediaRecorder() {
    if (!hasMediaRecorderApis()) return false;
    if (cfg && cfg.sttUrl) return true;
    try {
      return !!window.isSecureContext;
    } catch (e) { return false; }
  }

  function pickRecorderMime() {
    if (typeof MediaRecorder === 'undefined') return '';
    var cands = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    for (var i = 0; i < cands.length; i++) {
      try { if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(cands[i])) return cands[i]; } catch (e) {}
    }
    return '';
  }

  function blobToB64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onloadend = function () {
        var dataUrl = String(reader.result || '');
        var i = dataUrl.indexOf(',');
        resolve(i >= 0 ? dataUrl.slice(i + 1) : '');
      };
      reader.onerror = function () { reject(new Error('audio read failed')); };
      reader.readAsDataURL(blob);
    });
  }

  function startMediaCapture() {
    if (hasNativeHost()) return Promise.resolve(false); // native SpeechRecognizer owns the mic
    if (!canMediaRecorder()) return Promise.resolve(false);
    var gum = getUserMediaFn();
    if (!gum) return Promise.resolve(false);
    stopMediaCapture(true);
    mediaChunks = [];
    mediaMime = pickRecorderMime();
    return gum({ audio: true }).then(function (stream) {
      mediaStream = stream;
      try {
        mediaRecorder = mediaMime ? new MediaRecorder(stream, { mimeType: mediaMime }) : new MediaRecorder(stream);
      } catch (e) {
        mediaRecorder = new MediaRecorder(stream);
      }
      mediaMime = mediaRecorder.mimeType || mediaMime || 'audio/webm';
      mediaRecorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size > 0) mediaChunks.push(ev.data);
      };
      try { mediaRecorder.start(250); } catch (e2) { mediaRecorder.start(); }
      return true;
    }).catch(function () { return false; });
  }

  /** Stop capture. discard=true drops audio; otherwise resolves {b64,mime}|null. */
  function stopMediaCapture(discard) {
    return new Promise(function (resolve) {
      function releaseStream() {
        if (mediaStream) {
          try { mediaStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
        }
        mediaStream = null;
        mediaRecorder = null;
      }
      if (!mediaRecorder || mediaRecorder.state === 'inactive') {
        releaseStream();
        mediaChunks = [];
        resolve(null);
        return;
      }
      mediaRecorder.onstop = function () {
        var chunks = mediaChunks.slice();
        var mime = mediaMime || 'audio/webm';
        releaseStream();
        mediaChunks = [];
        if (discard || !chunks.length) { resolve(null); return; }
        var blob = new Blob(chunks, { type: mime });
        if (!blob.size) { resolve(null); return; }
        blobToB64(blob).then(function (b64) {
          resolve(b64 ? { b64: b64, mime: mime } : null);
        }).catch(function () { resolve(null); });
      };
      try { mediaRecorder.stop(); } catch (e) { releaseStream(); mediaChunks = []; resolve(null); }
    });
  }

  function isRelativeSameOriginPath(url) {
    return typeof url === 'string' && url.charAt(0) === '/' && url.slice(0, 2) !== '//';
  }

  function isHttpsHubBase(url) {
    try {
      var parsed = new URL(url);
      return parsed.protocol === 'https:';
    } catch (e) {
      return false;
    }
  }

  // Keep in sync with lib/operator-hub-origin.ts (#219).
  var HUB_ORIGIN_KEY = 'hapiInlineHubOrigin';
  function normalizeHubOrigin(raw) {
    return String(raw == null ? '' : raw).trim().replace(/\/+$/, '');
  }
  function getHubOriginOverride() {
    try { return normalizeHubOrigin(localStorage.getItem(HUB_ORIGIN_KEY) || ''); } catch (e) { return ''; }
  }
  function setHubOriginOverride(v) {
    try {
      var n = normalizeHubOrigin(v);
      if (n && isHttpsHubBase(n)) localStorage.setItem(HUB_ORIGIN_KEY, n);
      else localStorage.removeItem(HUB_ORIGIN_KEY);
    } catch (e) {}
  }
  function resolveHubOrigin(configDefault) {
    var override = getHubOriginOverride();
    if (override && isHttpsHubBase(override)) return override;
    var d = normalizeHubOrigin(configDefault != null ? configDefault : (cfg && cfg._configHubOrigin) || '');
    return d && isHttpsHubBase(d) ? d : '';
  }
  function syncEffectiveHubOrigin() {
    if (!cfg) return '';
    // #419: browser-hub only — resolveHubOrigin is HTTPS-only and would wipe relative
    // proxy mounts (e.g. /hapi → '') on every requestTarget call.
    if (cfg.mode === MODE_BROWSER_HUB) {
      cfg.hapiProxy = resolveHubOrigin(cfg._configHubOrigin);
    }
    syncEffectiveSttUrl();
    return cfg.hapiProxy || '';
  }
  /** #341/#419: composed operator fetches need a real base — never bare /operator/*. */
  function composedBaseReady() {
    if (!cfg) return false;
    if (cfg.mode === MODE_BROWSER_HUB) return !!(cfg.hapiProxy && isHttpsHubBase(cfg.hapiProxy));
    return isRelativeSameOriginPath(cfg.hapiProxy);
  }
  function composedBaseNotReadyMessage() {
    if (cfg && cfg.mode === MODE_BROWSER_HUB) return 'Hub origin not configured';
    return 'HAPI proxy path not configured';
  }
  function hasValidHubOrigin() {
    syncEffectiveHubOrigin();
    return !!(cfg && cfg.hapiProxy && isHttpsHubBase(cfg.hapiProxy));
  }
  function hubOriginDisplayLabel() {
    var h = syncEffectiveHubOrigin();
    return h || '(not set)';
  }
  function saveHubOrigin(value, btn, labelEl) {
    var hub = normalizeHubOrigin(value || '');
    if (!hub || !isHttpsHubBase(hub)) {
      toast('Enter a valid HTTPS hub origin (e.g. https://hapi.example.ts.net)', 'err');
      return false;
    }
    if (btn) btn.disabled = true;
    setHubOriginOverride(hub);
    migratePendingCredentialToHub(hub);
    syncEffectiveHubOrigin();
    if (btn) btn.disabled = false;
    if (labelEl) labelEl.textContent = 'Calling: ' + hubOriginDisplayLabel();
    if (getSecret()) setGateLocked(false);
    toast(cfg.sttUrl ? 'Hub destination saved (voice → hub STT)' : 'Hub destination saved', 'ok');
    return true;
  }

  function joinUrl(base, path) {
    var b = String(base || '').replace(/\/+$/, '');
    var p = String(path || '');
    return b + (p.charAt(0) === '/' ? p : '/' + p);
  }

  function b64urlToUtf8(seg) {
    try {
      var s = String(seg || '').replace(/-/g, '+').replace(/_/g, '/');
      while (s.length % 4) s += '=';
      return decodeURIComponent(escape(atob(s)));
    } catch (e) {
      return '';
    }
  }

  function looksLikeJwt(input) {
    if (!input) return false;
    var parts = String(input).trim().split('.');
    if (parts.length !== 3) return false;
    if (!parts[0] || !parts[1] || !parts[2]) return false;
    if (!/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^[A-Za-z0-9_-]+$/.test(parts[2])) return false;
    var payloadRaw = b64urlToUtf8(parts[1]);
    if (!payloadRaw) return false;
    try {
      var payload = JSON.parse(payloadRaw);
      if (!payload || typeof payload !== 'object') return false;
      if (typeof payload.exp !== 'number' || !isFinite(payload.exp)) return false;
      var nowSec = Math.floor(Date.now() / 1000);
      if (payload.exp < nowSec - 60) return false;
      if (payload.exp > nowSec + (60 * 60 * 24 * 365 * 10)) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function decodeJwtExpMs(token) {
    var parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    var payloadRaw = b64urlToUtf8(parts[1]);
    if (!payloadRaw) return null;
    try {
      var payload = JSON.parse(payloadRaw);
      if (!payload || typeof payload.exp !== 'number' || !isFinite(payload.exp)) return null;
      return payload.exp * 1000;
    } catch (e) {
      return null;
    }
  }

  function needsJwtRefresh(token, minTtlMs, force) {
    if (force) return true;
    var nowMs = Date.now();
    var expMs = token ? decodeJwtExpMs(token) : null;
    var ttlMs = expMs != null ? expMs - nowMs : null;
    if (ttlMs !== null && ttlMs > minTtlMs) return false;
    var needsRefreshForTtl = ttlMs !== null && ttlMs <= minTtlMs;
    if (!needsRefreshForTtl && nowMs - _jwtLastRefreshAttemptMs < JWT_REFRESH_THROTTLE_MS) return false;
    return true;
  }

  function scheduleProactiveJwtRefresh(credential) {
    if (_jwtProactiveTimer) {
      clearTimeout(_jwtProactiveTimer);
      _jwtProactiveTimer = null;
    }
    if (!cfg || cfg.mode !== MODE_BROWSER_HUB || !credential || looksLikeJwt(credential)) return;
    var expMs = cfg._jwt ? decodeJwtExpMs(cfg._jwt) : null;
    if (!expMs) return;
    var delay = Math.max(0, expMs - JWT_PROACTIVE_REFRESH_BEFORE_MS - Date.now());
    _jwtProactiveTimer = setTimeout(function () {
      _jwtProactiveTimer = null;
      getBrowserHubJwt(credential, true, JWT_PROACTIVE_REFRESH_BEFORE_MS).catch(function () {});
    }, delay);
  }

  function mintBrowserHubJwt(credential) {
    syncEffectiveHubOrigin();
    var accessToken = credential.indexOf(':') === -1 ? (credential + ':default') : credential;
    _jwtLastRefreshAttemptMs = Date.now();
    return fetch(joinUrl(cfg.hapiProxy, '/api/auth'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: accessToken }),
      cache: 'no-store',
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok || !body || !body.token) return Promise.reject(new Error('hub auth failed'));
        cfg._jwt = String(body.token);
        cfg._jwtFrom = credential;
        scheduleProactiveJwtRefresh(credential);
        return cfg._jwt;
      });
    });
  }

  function getBrowserHubJwt(credential, forceRefresh, minTtlMs) {
    if (!credential) return Promise.reject(new Error('credential required'));
    if (looksLikeJwt(credential)) {
      cfg._jwt = credential;
      cfg._jwtFrom = '__jwt__';
      return Promise.resolve(cfg._jwt);
    }
    var floor = typeof minTtlMs === 'number' ? minTtlMs : 0;
    var cached = (!forceRefresh && cfg._jwt && cfg._jwtFrom === credential) ? cfg._jwt : null;
    if (cached && !needsJwtRefresh(cached, floor, !!forceRefresh)) {
      return Promise.resolve(cached);
    }
    if (_jwtRefreshInFlight && _jwtRefreshInFlight.cred === credential) {
      return _jwtRefreshInFlight.promise;
    }
    var promise = mintBrowserHubJwt(credential).finally(function () {
      if (_jwtRefreshInFlight && _jwtRefreshInFlight.promise === promise) {
        _jwtRefreshInFlight = null;
      }
    });
    _jwtRefreshInFlight = { cred: credential, promise: promise };
    return promise;
  }

  function refreshBrowserHubJwtIfStale() {
    if (!cfg || cfg.mode !== MODE_BROWSER_HUB) return;
    var cred = getSecret();
    if (!cred || looksLikeJwt(cred)) return;
    getBrowserHubJwt(cred, false, JWT_PROACTIVE_REFRESH_BEFORE_MS).catch(function () {});
  }

  function getSttJwt() {
    if (cfg.hubJwt && looksLikeJwt(cfg.hubJwt)) return Promise.resolve(String(cfg.hubJwt));
    if (cfg._jwt && looksLikeJwt(cfg._jwt)) return Promise.resolve(String(cfg._jwt));
    if (typeof cfg.getHubJwt === 'function') {
      return Promise.resolve(cfg.getHubJwt()).then(function (tok) {
        var t = tok == null ? '' : String(tok).trim();
        return looksLikeJwt(t) ? t : null;
      });
    }
    var cred = getSecret();
    if (looksLikeJwt(cred)) return getBrowserHubJwt(cred, false);
    return Promise.resolve(null);
  }

  /** Fetch RequestInit headers must be ByteString (ISO-8859-1) (#202 / #206). */
  function isHeaderByteString(value) {
    return firstNonByteStringCodePoint(value) < 0;
  }

  /** Proxy auth: send both secret headers for one release train (#73). Same value only. */
  function proxySecretHeaders(secret) {
    var s = normalizeGateSecret(secret == null ? '' : secret);
    var bad = gateSecretByteStringError(s);
    if (bad) throw new Error(bad);
    var h = {};
    h[SECRET_HEADER] = s;
    h[LEGACY_SECRET_HEADER] = s;
    return h;
  }

  function authHeaders(credential, forceRefresh) {
    if (cfg.mode === MODE_BROWSER_HUB) {
      return getBrowserHubJwt(credential, !!forceRefresh).then(function (jwt) {
        return { Authorization: 'Bearer ' + jwt };
      });
    }
    try {
      return Promise.resolve(proxySecretHeaders(credential));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** True when an STT probe status means the route is missing (void mic). */
  function sttProbeMeansMissing(status) {
    return status === 404;
  }

  /**
   * #363: if host published a relative sttUrl but POST returns 404, fail closed —
   * toast + clear sttUrl so the mic does not look usable into a void.
   * 401/403/5xx leave sttUrl alone (route exists or transient). Network errors ignored.
   */
  function probeSttRouteOrDisable() {
    if (!cfg || !cfg.sttUrl) return Promise.resolve(false);
    if (cfg.mode === MODE_BROWSER_HUB && !isRelativeSameOriginPath(cfg.sttUrl)) {
      return Promise.resolve(false);
    }
    if (!isRelativeSameOriginPath(cfg.sttUrl)) return Promise.resolve(false);
    var url = cfg.sttUrl;
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: '{}',
      cache: 'no-store',
    }).then(function (res) {
      if (!sttProbeMeansMissing(res.status)) return false;
      cfg.sttUrl = null;
      toast('Speech route missing (404) — voice disabled until host fixes sttUrl', 'err');
      return true;
    }).catch(function () { return false; });
  }

  function requestTarget(path) {
    syncEffectiveHubOrigin();
    if (!composedBaseReady()) {
      throw new Error(composedBaseNotReadyMessage());
    }
    return joinUrl(cfg.hapiProxy, path);
  }

  function whisperTranscribe(b64, mime) {
    if (!cfg.sttUrl) return Promise.reject(new Error('no whisper fallback on this host'));
    var url = cfg.sttUrl;
    var payload = JSON.stringify({ audio_b64: b64, mime: mime || 'audio/webm' });
    function postStt(headers) {
      headers['Content-Type'] = 'application/json';
      return fetch(url, {
        method: 'POST',
        headers: headers,
        body: payload,
        cache: 'no-store',
      }).then(function (res) {
        if (res.status === 401 || res.status === 403) {
          return res.json().catch(function () { return {}; }).then(function (body) {
            if (cfg.sttAuth === 'hub-jwt') {
              return Promise.reject(new Error('hub login required for voice — text-only until signed in'));
            }
            onAuthRejected(res.status, { error: parseProxyRejectError(body) || ('stt ' + res.status), path: url });
            return Promise.reject(new Error('stt ' + res.status));
          });
        }
        return res.json().catch(function () { return {}; }).then(function (body) {
          if (!res.ok || !body || !body.ok) {
            var err = (body && body.error) || ('stt ' + res.status);
            return Promise.reject(new Error(err));
          }
          return String(body.text || '').trim();
        });
      });
    }
    if (cfg.sttAuth === 'hub-jwt') {
      return getSttJwt().then(function (jwt) {
        if (!jwt) return Promise.reject(new Error('hub login required for voice — text-only until signed in'));
        return postStt({ Authorization: 'Bearer ' + jwt });
      });
    }
    if (cfg.mode !== MODE_PROXY) return Promise.reject(new Error('no server STT on this host (browser-hub)'));
    var secret = ensureSecret();
    if (!secret) return Promise.reject(new Error('operator secret required'));
    return postStt(proxySecretHeaders(secret));
  }

  /** If transcript empty, stop MediaRecorder and fill via /api/stt. */
  function resolveTranscriptWithWhisper(transcript, onBadge) {
    var text = (transcript || '').trim();
    return stopMediaCapture(false).then(function (audio) {
      if (!cfg.sttUrl) {
        return Promise.reject(new Error('no whisper fallback on this host'));
      }
      if (!needsWhisperFallback(text, !!(audio && audio.b64))) return text;
      if (typeof onBadge === 'function') onBadge('⏳ Transcribing on server…');
      return whisperTranscribe(audio.b64, audio.mime).then(function (out) {
        return (out || '').trim();
      });
    });
  }

  function setListenBadge(mode, text) {
    if (!overlay || !overlay._badge) return;
    var b = overlay._badge;
    b.style.display = mode === 'hide' ? 'none' : 'inline-flex';
    if (mode === 'hide') { b.className = 'opdock-listening'; return; }
    b.className = 'opdock-listening' + (mode === 'warn' ? ' opdock-listening--warn' : '');
    if (text) b.textContent = text;
  }

  function makeRecognition(onFinal, onInterim) {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return null;
    var r = new SR(); r.continuous = true; r.interimResults = true; r.lang = navigator.language || 'en-US';
    r.onresult = function (ev) {
      var fin = '', interim = '';
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) fin += ev.results[i][0].transcript;
      }
      for (var j = 0; j < ev.results.length; j++) { if (!ev.results[j].isFinal) interim += ev.results[j][0].transcript; }
      if (fin) onFinal(fin.trim());
      onInterim(interim);
    };
    r.onerror = function (ev) {
      var code = (ev && ev.error) || '';
      if (code === 'aborted' || code === 'no-speech') return;
      var denied = code === 'not-allowed';
      var msg = '';
      if (denied) msg = STT_LABEL.denied;
      else if (code === 'audio-capture') msg = 'No microphone found';
      else if (code === 'network' || code === 'service-not-allowed') msg = 'Speech service unavailable';
      else if (code) msg = 'Speech error (' + code + ')';
      if (!msg) return;
      // #375: Quest speech recognition is a live label. An SR error must not
      // abort a recorder that whisper still needs.
      if (preferWhisperCapture() && recording) {
        yieldSpeechKeepRecorder();
        return;
      }
      toast(msg, 'err');
      if (overlay) setListenBadge('warn', (denied ? msg : '⚠️ ' + msg) + ' — type below, then Send');
      else if (recording) {
        recording = false;
        recognizing = false;
        setBtnState('idle');
        // #597: a toast alone is easy to miss — persist the reason into the
        // chip instead of silently hiding it (was hideRecordLabel()).
        showRecordLabel(msg, true);
      }
    };
    return r;
  }

  // --- HAPI transport via proxy or browser-hub -----------------------------------------------
  // #419 nice-to-have: last N composed ops for paste-along Settings debug.
  var DOCK_OP_LOG_MAX = 16;
  var dockOpLog = [];
  function recordDockOp(entry) {
    try {
      dockOpLog.push({
        t: Date.now(),
        mode: cfg && cfg.mode,
        hapiProxy: cfg && cfg.hapiProxy,
        method: entry && entry.method || '',
        url: entry && entry.url || '',
        status: entry && entry.status,
        contentType: entry && entry.contentType || '',
      });
      while (dockOpLog.length > DOCK_OP_LOG_MAX) dockOpLog.shift();
    } catch (e) {}
  }
  function formatDockOpLog() {
    if (!dockOpLog.length) return '(no composed ops yet)';
    return dockOpLog.map(function (op) {
      return [
        new Date(op.t).toISOString(),
        op.mode || '?',
        'proxy=' + (op.hapiProxy || '(empty)'),
        (op.method || '?') + ' ' + (op.url || ''),
        'status=' + (op.status != null ? op.status : '?'),
        'ct=' + (op.contentType || '(none)'),
      ].join(' | ');
    }).join('\n');
  }
  function noteComposedResponse(method, url, res) {
    recordDockOp({
      method: method,
      url: url,
      status: res && res.status,
      contentType: responseContentType(res),
    });
    return res;
  }
  function hapiPost(path, credential, body) {
    return authHeaders(credential, false).then(function (headers) {
      headers['Content-Type'] = 'application/json';
      var url = requestTarget(path);
      return fetch(url, { method: 'POST', headers: headers, body: JSON.stringify(body), cache: 'no-store' })
        .then(function (res) {
          noteComposedResponse('POST', url, res);
          if (cfg.mode !== MODE_BROWSER_HUB || res.status !== 401 || looksLikeJwt(credential)) return res;
          return authHeaders(credential, true).then(function (retryHeaders) {
            retryHeaders['Content-Type'] = 'application/json';
            var retryUrl = requestTarget(path);
            return fetch(retryUrl, { method: 'POST', headers: retryHeaders, body: JSON.stringify(body), cache: 'no-store' })
              .then(function (retryRes) { return noteComposedResponse('POST', retryUrl, retryRes); });
          });
        });
    });
  }
  function hapiGet(path, credential) {
    return authHeaders(credential, false).then(function (headers) {
      var url = requestTarget(path);
      return fetch(url, { headers: headers, cache: 'no-store' })
        .then(function (res) {
          noteComposedResponse('GET', url, res);
          if (cfg.mode !== MODE_BROWSER_HUB || res.status !== 401 || looksLikeJwt(credential)) return res;
          return authHeaders(credential, true).then(function (retryHeaders) {
            var retryUrl = requestTarget(path);
            return fetch(retryUrl, { headers: retryHeaders, cache: 'no-store' })
              .then(function (retryRes) { return noteComposedResponse('GET', retryUrl, retryRes); });
          });
        });
    });
  }
  function uploadAttachment(secret, session, name, b64, mime) {
    var path = '/api/sessions/' + encodeURIComponent(session) + '/upload';
    var body = { filename: name, content: b64, mimeType: mime };
    function rejectDetail(res) {
      return readRejectDetail(res, path, session).then(function (d) { return Promise.reject(d); });
    }
    function toAttachment(out) {
      if (!out || !out.path) return Promise.reject(new Error('upload rejected'));
      var size = 0;
      try { size = atob(b64).length; } catch (e) {}
      return { id: name, filename: name, mimeType: mime, size: size, path: out.path };
    }
    function postOnce() {
      return hapiPost(path, secret, body).then(function (res) {
        if (res.ok) return res.json().then(toAttachment);
        // #236: browser-hub has no proxy auto-resume — resume once then retry.
        if (cfg.mode === MODE_BROWSER_HUB && res.status === 409) {
          return res.json().catch(function () { return {}; }).then(function (payload) {
            var inactive = !!(payload && (
              payload.code === 'session_inactive' ||
              /inactive|asleep/i.test(String(payload.error || ''))
            ));
            if (!inactive) {
              return Promise.reject({
                status: 409,
                code: payload && payload.code,
                error: parseProxyRejectError(payload) || 'upload 409',
                path: path,
                sessionId: session,
              });
            }
            return hapiPost('/api/sessions/' + encodeURIComponent(session) + '/resume', secret, {})
              .then(function (resumeRes) {
                if (!resumeRes.ok) {
                  return Promise.reject({
                    status: 409,
                    code: 'session_inactive',
                    error: 'session asleep',
                    path: path,
                    sessionId: session,
                  });
                }
                return hapiPost(path, secret, body).then(function (retry) {
                  if (retry.ok) return retry.json().then(toAttachment);
                  return rejectDetail(retry);
                });
              });
          });
        }
        return rejectDetail(res);
      });
    }
    return postOnce();
  }

  // --- annotation overlay -------------------------------------------------------------------
  /** True when shotImg is decoded and has pixels (not a missing / still-loading capture). */
  function shotIsUsable(img) {
    return !!(img && img.complete && img.naturalWidth > 0);
  }

  /** #530: decode()/load must not hang Send busy forever (Quest WebView). */
  var SHOT_READY_TIMEOUT_MS = 8000;

  /** Resolve when shotImg is ready to drawImage, or false if missing/failed. Uses decode() when available. */
  function waitForShotReady(img) {
    if (!img) return Promise.resolve(false);
    if (shotIsUsable(img)) return Promise.resolve(true);
    if (!img.src) return Promise.resolve(false);
    var core;
    if (typeof img.decode === 'function') {
      core = img.decode().then(function () { return shotIsUsable(img); }).catch(function () { return false; });
    } else {
      core = new Promise(function (resolve) {
        function finish() {
          img.removeEventListener('load', finish);
          img.removeEventListener('error', finish);
          resolve(shotIsUsable(img));
        }
        img.addEventListener('load', finish);
        img.addEventListener('error', finish);
      });
    }
    return Promise.race([
      core,
      new Promise(function (resolve) {
        setTimeout(function () { resolve(shotIsUsable(img)); }, SHOT_READY_TIMEOUT_MS);
      }),
    ]);
  }

  /**
   * #530: dismiss-only native stop. Must NOT call onCaptureDone — hosts may block on
   * whisper/STT flush, which held Send busy until the latch timed out.
   */
  function notifyNativeCaptureDismiss() {
    try {
      if (window.AndroidOperator && typeof window.AndroidOperator.onCaptureDismiss === 'function') {
        window.AndroidOperator.onCaptureDismiss();
        return;
      }
      // Legacy hosts without dismiss: best-effort stop (may still block — prefer onCaptureDismiss).
      if (window.AndroidOperator && typeof window.AndroidOperator.onCaptureDone === 'function') {
        window.AndroidOperator.onCaptureDone();
      }
    } catch (e) {}
  }

  function openOverlay(shotDataUrl) {
    // #133: never open a draw-only black overlay when capture produced nothing.
    // #288/#293: text-first is the exception — the typed words are the payload and
    // the screenshot is a bonus, so a failed capture must not swallow the message.
    // Without this an operator with no voice AND no screenshot has no way in at all.
    if (!shotDataUrl && !isTextFirst()) {
      toast('Screenshot capture failed — nothing to annotate', 'err');
      // beginMarkup may have frozen before calling us — do not leave the host pinned.
      unfreezeHostScroll();
      return;
    }
    overlay = $('div', 'opdock-overlay');
    var stage = $('div', 'opdock-stage');
    // background screenshot
    shotImg = null;
    if (shotDataUrl) {
      shotImg = new Image();
      shotImg.src = shotDataUrl;
      shotImg.className = 'opdock-shot';
      stage.appendChild(shotImg);
    }
    // draw layer — pointless without a backdrop to annotate, so report-without-
    // a-shot gets the composer alone rather than a canvas over the live page.
    drawCanvas = null;
    if (shotDataUrl) {
      drawCanvas = $('canvas', 'opdock-draw');
      stage.appendChild(drawCanvas);
    }
    overlay.appendChild(stage);

    // toolbar
    var bar = $('div', 'opdock-toolbar');
    if (!drawCanvas) bar.style.display = 'none';
    COLORS.forEach(function (c) {
      var sw = $('button', 'opdock-swatch'); sw.style.background = c;
      if (c === penColor) sw.classList.add('opdock-swatch--on');
      sw.addEventListener('click', function () { penColor = c; bar.querySelectorAll('.opdock-swatch').forEach(function (n) { n.classList.remove('opdock-swatch--on'); }); sw.classList.add('opdock-swatch--on'); });
      bar.appendChild(sw);
    });
    // #373: no toolbar Undo / Clear / Send. Clear only wiped strokes and looked
    // like cancel, so operators never reached H. Voice-capable execute: mic
    // (while recording) is Send, H dismisses the overlay. Swatches stay.
    // Text-first finishes from the composer — that path has no mic-as-Send.
    overlay.appendChild(bar);

    // #288/#293: a typed composer whenever the mic is not a route to words —
    // always in report, and in execute when this browser/host cannot transcribe.
    // Voice-capable execute stays draw-only (#271): there the mic IS Send.
    overlay._reportTitle = null;
    overlay._reportNotes = null;
    if (isTextFirst()) overlay.appendChild(buildComposerFoot(overlay));

    // #271: Markup is DRAW-ONLY — no Cancel/Send foot (they ate drawable area + hid under
    // the transcript). Send = mic again while recording; Cancel = H (discard markup + audio).
    // No typed-note field (voice is the mic satellite). Chromium/Quest get live Web Speech
    // interim text; Firefox has no SpeechRecognition and only fills text after stop (hub whisper).
    document.body.appendChild(overlay);
    mountAsTopLayer(overlay);
    // #276: mountAsTopLayer(overlay) puts the canvas above the dock in the top layer —
    // full-bleed pointer-events:auto then traps H/mic. Re-assert dock last.
    reassertTopLayerChrome();
    // #437: freeze may already be held from beginMarkup (pre-capture); idempotent.
    freezeHostScroll();
    sizeCanvas();
    window.addEventListener('resize', sizeCanvas);
    attachDrawing();

    overlay._ta = null;
    overlay._interim = null;
    overlay._badge = null;

    waitForShotReady(shotImg).then(function (ready) {
      if (!overlay) return;
      if (!ready) toast('Screenshot failed to load', 'err');
    });

    // #115: markup must stay available while mic runs. Do not abort an active recording.
    if (recording) {
      setBtnState('recording');
    } else {
      stopWebRecognition();
      stopMediaCapture(true);
      recognizing = false;
      liveTranscript = '';
      liveInterim = '';
      hideRecordLabel();
      setBtnState('markup');
    }
    // Keep satellites open so mic/H stay reachable over the overlay (#271).
    openCluster();
    refreshChromeAffordances();
    // openCluster does not change top-layer order; keep dock above after affordance refresh.
    reassertTopLayerChrome();
  }

  // Live feedback that speech is being captured (driven by the web recognizer or a native host).
  function setListening(on) {
    if (on) setListenBadge('listen', '🎙️ Listening… type or talk, then tap Send');
    else setListenBadge('hide');
    if (!on && overlay && overlay._interim) overlay._interim.textContent = '';
  }
  function setInterim(text) {
    if (overlay && overlay._interim) overlay._interim.textContent = text || '';
  }

  function sizeCanvas() {
    if (!drawCanvas) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    // #271: execute markup is full viewport — no Cancel/Send foot to clear.
    // #288: report mode has a typed composer foot; keep the draw surface above it.
    var w = window.innerWidth, h = Math.max(0, window.innerHeight - reportFootClearPx());
    drawCanvas.style.width = w + 'px'; drawCanvas.style.height = h + 'px';
    drawCanvas.width = Math.round(w * dpr); drawCanvas.height = Math.round(h * dpr);
    drawCtx = drawCanvas.getContext('2d'); drawCtx.scale(dpr, dpr);
    redraw();
  }

  function redraw() {
    if (!drawCtx) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    drawCtx.clearRect(0, 0, drawCanvas.width / dpr, drawCanvas.height / dpr);
    drawCtx.lineJoin = drawCtx.lineCap = 'round';
    strokes.forEach(function (s) {
      drawCtx.strokeStyle = s.color; drawCtx.lineWidth = s.width;
      drawCtx.beginPath();
      s.pts.forEach(function (p, i) { i ? drawCtx.lineTo(p.x, p.y) : drawCtx.moveTo(p.x, p.y); });
      drawCtx.stroke();
    });
  }

  function attachDrawing() {
    if (!drawCanvas) return;
    function pt(e) { var r = drawCanvas.getBoundingClientRect(); var t = e.touches ? e.touches[0] : e; return { x: t.clientX - r.left, y: t.clientY - r.top }; }
    function down(e) { e.preventDefault(); curStroke = { color: penColor, width: penWidth, pts: [pt(e)] }; strokes.push(curStroke); }
    function move(e) { if (!curStroke) return; e.preventDefault(); curStroke.pts.push(pt(e)); redraw(); }
    function up() { curStroke = null; }
    drawCanvas.addEventListener('pointerdown', down);
    drawCanvas.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  function closeOverlay() {
    if (recognition) { try { recognition.stop(); } catch (e) {} }
    recognizing = false;
    recording = false;
    nativeMicShotPending = false;
    stopMediaCapture(true);
    liveTranscript = '';
    liveInterim = '';
    liveFromSpeech = false;
    hideRecordLabel();
    window.removeEventListener('resize', sizeCanvas);
    if (overlay) { forgetTopLayer(overlay); overlay.remove(); overlay = null; }
    unfreezeHostScroll();
    strokes = []; curStroke = null; shotImg = null; drawCanvas = null; drawCtx = null;
    // #530: clear busy BEFORE native dismiss — onCaptureDone used to block whisper here.
    setBtnState('idle');
    notifyNativeCaptureDismiss();
    refreshChromeAffordances();
  }

  /**
   * #271: H while recording/markup → cancel: stop audio without sending and discard markup.
   * Same outcome as the old Cancel foot button.
   */
  function cancelActiveCapture() {
    if (overlay) {
      closeOverlay();
      return;
    }
    if (!recording) return;
    recording = false;
    nativeMicShotPending = false;
    stopWebRecognition();
    stopMediaCapture(true);
    liveTranscript = '';
    liveInterim = '';
    liveFromSpeech = false;
    pendingShot = null;
    hideRecordLabel();
    setBtnState('idle');
    notifyNativeCaptureDismiss();
    refreshChromeAffordances();
  }

  // flatten screenshot + strokes -> JPEG base64 (null when no usable shot — #133 fail-closed)
  function flatten() {
    if (!shotIsUsable(shotImg)) return null;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = window.innerWidth, h = window.innerHeight;
    var out = document.createElement('canvas'); out.width = Math.round(w * dpr); out.height = Math.round(h * dpr);
    var ctx = out.getContext('2d');
    ctx.drawImage(shotImg, 0, 0, out.width, out.height);
    // #154: draw canvas is shorter than the viewport — paste 1:1 at top, do not stretch into foot.
    if (drawCanvas) ctx.drawImage(drawCanvas, 0, 0);
    return out.toDataURL('image/jpeg', 0.9).split(',')[1];
  }

  /** Height the typed composer steals from the draw surface (0 when there is none). */
  function reportFootClearPx() {
    if (!overlay || !isTextFirst()) return 0;
    var foot = overlay.querySelector('.opdock-report-foot');
    if (!foot) return 0;
    var h = foot.offsetHeight || 0;
    // Guard against a pre-layout 0 so the first sizeCanvas does not draw under the composer.
    return Math.min(Math.max(h, 180), Math.round(window.innerHeight * 0.6));
  }

  /**
   * Typed composer (#288 report, #293 execute-without-voice).
   *
   * Report files a GitHub issue; execute sends the typed text to the session
   * exactly as a transcript would. The title field is report-only — a HAPI
   * message has no title, and an unused box invites people to fill it in.
   */
  function buildComposerFoot(host) {
    var report = isReportSurface();
    var foot = $('div', 'opdock-foot opdock-report-foot');
    var titleInp = null;
    if (report) {
      titleInp = document.createElement('input');
      titleInp.type = 'text';
      titleInp.className = 'opdock-report-title';
      titleInp.maxLength = 120;
      titleInp.setAttribute('aria-label', 'Issue title');
      titleInp.placeholder = 'Title (optional)';
      foot.appendChild(titleInp);
    }
    var notesTa = document.createElement('textarea');
    notesTa.className = 'opdock-report-notes';
    notesTa.setAttribute('rows', '3');
    notesTa.setAttribute('aria-label', report ? 'What should change?' : 'What should the agent do?');
    notesTa.placeholder = report
      ? 'What should change? Draw on the screenshot, then type here.'
      : 'What should the agent do? Draw on the screenshot, then type here.';
    host._reportTitle = titleInp;
    host._reportNotes = notesTa;
    foot.appendChild(notesTa);
    var actions = $('div', 'opdock-actions');
    var cancel = $('button', 'opdock-btn2 opdock-cancel', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      closeOverlay();
    });
    var send = $('button', 'opdock-btn2 opdock-send', report ? 'File issue ▶' : 'Send ▶');
    send.type = 'button';
    send.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      submitOverlay();
    });
    actions.appendChild(cancel);
    actions.appendChild(send);
    foot.appendChild(actions);
    // Composer must not paint strokes when the operator taps into a field.
    foot.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    return foot;
  }

  /**
   * The one Send path for the markup overlay, whatever triggered it — toolbar
   * button, composer button, or the mic tapped a second time. Before #293 the
   * only affordance was the mic icon flipping to a paper plane, which Ian read
   * as "no way to finish" and abandoned.
   */
  function submitOverlay() {
    if (isReportSurface()) {
      doReportSend(
        overlay && overlay._reportTitle ? overlay._reportTitle.value : '',
        overlay && overlay._reportNotes ? overlay._reportNotes.value : ''
      );
      return;
    }
    // #166: a live recording must flush through STT before we send anything.
    if (recording) { finishRecording(); return; }
    var typed = overlay && overlay._reportNotes ? overlay._reportNotes.value : '';
    var spoken = (liveTranscript || '').trim();
    doSend([spoken, String(typed || '').trim()].filter(Boolean).join('\n\n'));
  }

  /** Flatten screenshot + strokes to a PNG Blob. PNG (not JPEG) is what GitHub attach takes. */
  function flattenReportPng() {
    if (!shotIsUsable(shotImg)) return Promise.resolve(null);
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var out = document.createElement('canvas');
    out.width = Math.round(window.innerWidth * dpr);
    out.height = Math.round(window.innerHeight * dpr);
    var ctx = out.getContext('2d');
    ctx.drawImage(shotImg, 0, 0, out.width, out.height);
    // Draw canvas is shorter than the viewport in report mode (composer foot) — paste 1:1.
    if (drawCanvas) ctx.drawImage(drawCanvas, 0, 0);
    return new Promise(function (resolve) {
      out.toBlob(function (blob) { resolve(blob || null); }, 'image/png');
    });
  }

  /**
   * Report send. Same-origin POST to the host's report route — never `/hapi/*`, never a gate
   * secret, never STT. The host holds the GitHub credential and does the issue create.
   */
  function doReportSend(title, notes) {
    if (!isReportSurface()) return;
    var url = cfg && cfg.reportUrl;
    if (!url || !isRelativeSameOriginPath(url)) {
      toast('Report URL missing or not same-origin', 'err');
      return;
    }
    var text = String(notes || '').trim();
    var heading = String(title || '').trim();
    if (!text && !heading) {
      toast('Add a title or a note before filing', 'err');
      return;
    }
    setBtnState('sending');
    (shotImg ? waitForShotReady(shotImg) : Promise.resolve(false)).then(function () {
      return flattenReportPng();
    }).then(function (blob) {
      var fd = new FormData();
      fd.append('title', heading || text.split('\n')[0].slice(0, 120));
      fd.append('notes', text);
      // #288: a text-only report is valid — the host accepts a missing screenshot.
      if (blob) fd.append('screenshot', blob, 'operator-screenshot.png');
      var headers = {};
      if (cfg.reportCsrf) headers[CSRF_HEADER] = cfg.reportCsrf;
      return fetch(url, {
        method: 'POST',
        body: fd,
        credentials: 'same-origin',
        headers: headers,
      });
    }).then(function (res) {
      if (!res) { setBtnState('overlay'); return; }
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (d) {
          toast('Report failed ' + res.status + (d && d.error ? ': ' + d.error : ''), 'err');
          setBtnState('overlay');
        });
      }
      return res.json().catch(function () { return {}; }).then(function (d) {
        toast((d && d.issueUrl) ? ('Filed ' + d.issueUrl) : 'Issue filed', 'ok');
        closeOverlay();
      });
    }).catch(function (e) {
      toast('Report failed: ' + ((e && e.message) || e), 'err');
      setBtnState('overlay');
    });
  }

  function doSend(transcript) {
    // Last line before the HAPI pipe. Report has its own destination (doReportSend).
    if (refuseNonExecute('doSend')) return;
    var secret = ensureSecret(); if (!secret) return;
    // #527: spin on Submit immediately — spawn/upload can take many seconds with no FAB chrome.
    setBtnState('sending');
    // #133: await decode/load; never upload a fake #111 + strokes JPEG.
    // #530: single chain + catch — throws / hung decode must not leave opdock--busy stuck.
    waitForShotReady(shotImg).then(function (ready) {
      if (!ready || !shotIsUsable(shotImg)) {
        toast('Screenshot not ready — capture failed or still loading. Try markup again.', 'err');
        return null;
      }
      var b64 = flatten();
      if (!b64) {
        toast('Screenshot not ready — capture failed or still loading. Try markup again.', 'err');
        return null;
      }
      return resolveTargetSession(secret, transcript).then(function (session) {
        if (!session) {
          stashPendingOutbound(transcript, null, true);
          toast('No target session — pick one to send what you just said', 'err');
          return null;
        }
        pendingOutbound = null;
        var annotated = strokes.length > 0;
        var nav = collectNav();
        var text = renderText(nav, (transcript || '').trim(), annotated);
        return uploadAttachment(secret, session, 'operator-screenshot.jpg', b64, 'image/jpeg')
          .then(function (att) {
            return hapiPost('/api/sessions/' + encodeURIComponent(session) + '/messages', secret, { text: text, attachments: [att] });
          })
          .then(function (res) {
            if (res.status === 401 || res.status === 403) {
              var msgPath = '/api/sessions/' + encodeURIComponent(session) + '/messages';
              return readRejectDetail(res, msgPath, session).then(function (d) {
                onAuthRejected(d.status, d);
                return null;
              });
            }
            // #557: missing session on messages — sticky, not toast-only.
            if (res.status === 404) { failClosedDeadPin(); return null; }
            if (!res.ok) { toast('HAPI error ' + res.status, 'err'); return null; }
            toast('Sent to agent 🎙️', 'ok');
            closeOverlay();
            openReplies(secret, session);
            return 'sent';
          });
      });
    }).catch(function (e) {
      var st = e && e.status;
      if (st === 401 || st === 403) onAuthRejected(st, e);
      else if (isSessionMissingError(e, st)) failClosedDeadPin();
      else toast(formatSendError(e, st), 'err');
      return null;
    }).then(function (outcome) {
      if (outcome === 'sent') return;
      if (dock && dock.classList.contains('opdock--busy')) {
        setBtnState(overlay ? 'overlay' : 'idle');
      }
    });
  }

  function shotToB64(dataUrl) {
    if (!dataUrl || typeof dataUrl !== 'string') return '';
    var i = dataUrl.indexOf(',');
    return i >= 0 ? dataUrl.slice(i + 1) : dataUrl;
  }

  function doSendFromShot(transcript, shotDataUrl) {
    if (refuseNonExecute('doSendFromShot')) return;
    var secret = ensureSecret(); if (!secret) { setBtnState('idle'); return; }
    // #527: busy from tap — not only after spawn/upload resolves.
    setBtnState('sending');
    // #530: outer catch — resolveTargetSession / flatten throws must clear busy.
    // #569: refuse near-black JPEGs at upload — never attach silent black operator-screenshot.jpg.
    resolveUsableMicShot(shotDataUrl).then(function (usableShot) {
      if (shotDataUrl && !usableShot) toast('Screenshot capture failed — blank shot omitted', 'err');
      return resolveTargetSession(secret, transcript).then(function (session) {
        if (!session) {
          stashPendingOutbound(transcript, usableShot, false);
          toast('No target session — pick one to send what you just said', 'err');
          return null;
        }
        pendingOutbound = null;
        var nav = collectNav();
        var text = renderText(nav, (transcript || '').trim(), false);
        var b64 = shotToB64(usableShot);
        var post = function (attachments) {
          return hapiPost('/api/sessions/' + encodeURIComponent(session) + '/messages', secret, { text: text, attachments: attachments || [] });
        };
        var chain = b64
          ? uploadAttachment(secret, session, 'operator-screenshot.jpg', b64, 'image/jpeg').then(function (att) { return post([att]); })
          : post([]);
        return chain.then(function (res) {
          if (res.status === 401 || res.status === 403) {
            var msgPath = '/api/sessions/' + encodeURIComponent(session) + '/messages';
            return readRejectDetail(res, msgPath, session).then(function (d) {
              onAuthRejected(d.status, d);
              return null;
            });
          }
          // #557: missing session on messages — sticky, not toast-only.
          if (res.status === 404) { failClosedDeadPin(); return null; }
          if (!res.ok) { toast('HAPI error ' + res.status, 'err'); return null; }
          toast('Sent to agent 🎙️', 'ok');
          setBtnState('idle');
          openReplies(secret, session);
          return 'sent';
        });
      });
    }).catch(function (e) {
      var st = e && e.status;
      if (st === 401 || st === 403) onAuthRejected(st, e);
      else if (isSessionMissingError(e, st)) failClosedDeadPin();
      else toast(formatSendError(e, st), 'err');
      return null;
    }).then(function (outcome) {
      if (outcome === 'sent') return;
      if (dock && dock.classList.contains('opdock--busy')) setBtnState('idle');
    });
  }

  // --- read-back panel (Phase 4) ------------------------------------------------------------
  // Match lib/strip-agent-notify-summary.ts — keep in sync (drop-in dock has no imports).
  function stripAgentNotifySummary(text) {
    if (text == null) return '';
    var raw = String(text);
    if (!raw.trim()) return '';
    var out = raw.replace(/(?:^|\n)\s*AGENT_NOTIFY_SUMM?ARY\s*(?:\r?\n\s*)?(\{[\s\S]*\})\s*$/i, '');
    if (out === raw) {
      out = raw.replace(/\s*AGENT_NOTIFY_SUMM?ARY\s+(\{[\s\S]*?\})\s*$/gi, '');
    }
    return out.replace(/\s+$/u, '').replace(/^\s+/u, '');
  }

  // --- replies display sanitize (#102) ---
  function summarizeContextJson(raw) {
    try {
      var o = JSON.parse(String(raw || '').trim());
      if (!o || typeof o !== 'object' || Array.isArray(o)) return '📍 page context';
      var bits = [];
      if (o.appId) bits.push(String(o.appId));
      if (o.view) bits.push(String(o.view));
      if (o.route) bits.push(String(o.route));
      if (o.chatId) bits.push('chat ' + String(o.chatId).slice(0, 8));
      return bits.length ? '📍 ' + bits.join(' · ') : '📍 page context';
    } catch (e) {
      return '📍 page context';
    }
  }

  function isOperatorNavJson(raw) {
    return /"appId"\s*:/.test(raw) && (/"viewport"\s*:/.test(raw) || /"route"\s*:/.test(raw));
  }

  function extractJsonObjectAt(s, start) {
    if (s.charAt(start) !== '{') return null;
    var depth = 0, inStr = false, esc = false;
    for (var j = start; j < s.length; j++) {
      var ch = s.charAt(j);
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return s.slice(start, j + 1);
      }
    }
    return null;
  }

  function stripRawJsonForDisplay(text) {
    var out = String(text || '');
    out = out.replace(/```json\s*([\s\S]*?)```/gi, function (_m, body) {
      return summarizeContextJson(body);
    });
    var rebuilt = '';
    var i = 0;
    while (i < out.length) {
      if (out.charAt(i) === '{') {
        var block = extractJsonObjectAt(out, i);
        if (block && isOperatorNavJson(block)) {
          rebuilt += summarizeContextJson(block);
          i += block.length;
          continue;
        }
      }
      rebuilt += out.charAt(i);
      i++;
    }
    return rebuilt.replace(/\n{3,}/g, '\n\n').replace(/\n{2,}📍/g, '\n📍').replace(/\s+$/u, '').replace(/^\s+/u, '');
  }
  // --- end replies display sanitize ---

  function extractMessage(m) {
    var c = m.content;
    if (typeof c === 'string') { try { c = JSON.parse(c); } catch (e) {} }
    if (!c || typeof c !== 'object') return null;
    var inner = c.content, text = '';
    if (inner && typeof inner === 'object') {
      if (inner.type === 'event') return null;
      if (typeof inner.text === 'string') text = inner.text;
      else if (inner.data && typeof inner.data === 'object') {
        if (inner.data.type === 'reasoning') return null;
        // #242: Claude flavour puts the Anthropic message object in data.message
        // (role/content[]/usage…), not a string. Cursor often has a string.
        var dm = inner.data.message;
        if (dm && typeof dm === 'object') {
          var body = dm.content;
          if (typeof body === 'string') text = body;
          else if (Array.isArray(body)) {
            text = body
              .filter(function (b) { return b && b.type === 'text' && typeof b.text === 'string'; })
              .map(function (b) { return b.text; })
              .join('\n');
          } else {
            text = '';
          }
        } else if (typeof dm === 'string') {
          text = dm;
        } else if (typeof inner.data.text === 'string') {
          text = inner.data.text;
        } else {
          text = '';
        }
      }
    } else if (typeof inner === 'string') text = inner;
    // Never paint String(object) → "[object Object]" (#242).
    if (typeof text !== 'string') return null;
    text = stripRawJsonForDisplay(stripAgentNotifySummary(text || ''));
    if (!text) return null;
    return { role: c.role || '?', text: text, seq: m.seq };
  }

  var REPLIES_COLLAPSE_KEY = 'hapiInlineRepliesCollapsed';
  function repliesWantCollapsed() {
    try { return sessionStorage.getItem(REPLIES_COLLAPSE_KEY) === '1'; } catch (e) { return false; }
  }
  function setRepliesWantCollapsed(on) {
    try { sessionStorage.setItem(REPLIES_COLLAPSE_KEY, on ? '1' : '0'); } catch (e) {}
  }

  function joinComposePrefix(base, spoken) {
    var b = String(base || '').trim();
    var s = String(spoken || '').trim();
    if (!s) return b;
    return b ? (b + ' ' + s) : s;
  }

  /** Same gate as fan mic (#293) — hide replies mic when speech-off. */
  function repliesComposeVoiceAllowed() {
    return isExecuteSurface() && voiceCapability().usable;
  }

  function repliesDictRefreshText(d) {
    if (!d || !d.ta) return;
    var spoken = joinComposePrefix(d.liveTranscript, d.liveInterim).trim();
    d.ta.value = joinComposePrefix(d.basePrefix, spoken);
  }

  function repliesDictUpdateUi(on) {
    if (!repliesDict || !repliesDict.micBtn) return;
    repliesDict.micBtn.classList.toggle('opdock-replies-mic--on', !!on);
    repliesDict.micBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    repliesDict.micBtn.setAttribute('title', on
      ? 'Stop dictation — review text, then Send'
      : 'Dictate into the box — tap again when done, then Send');
  }

  function stopRepliesDictRecognition(d) {
    if (!d || !d.recognition) return;
    try {
      d.recognizing = false;
      d.recognition.onresult = null;
      d.recognition.onerror = null;
      d.recognition.stop();
    } catch (e) {}
    d.recognition = null;
  }

  function abortRepliesDictation() {
    if (!repliesDict) return;
    var d = repliesDict;
    repliesDict = null;
    stopRepliesDictRecognition(d);
    if (d.ownsMedia) {
      d.ownsMedia = false;
      stopMediaCapture(true);
    }
    if (d.native) notifyNativeCaptureDismiss();
    if (d.micBtn) {
      d.micBtn.classList.remove('opdock-replies-mic--on');
      d.micBtn.setAttribute('aria-pressed', 'false');
      d.micBtn.disabled = false;
    }
  }

  /** Stop replies dictation and fill the textarea; does not Send (#466). */
  function finishRepliesDictation() {
    if (!repliesDict) return Promise.resolve();
    if (recording) {
      toast('Stop the main mic recording first', 'err');
      return Promise.resolve();
    }
    var d = repliesDict;
    repliesDict = null;
    stopRepliesDictRecognition(d);

    function applySpoken(spoken) {
      if (d.ta) d.ta.value = joinComposePrefix(d.basePrefix, spoken);
      if (d.micBtn) {
        d.micBtn.classList.remove('opdock-replies-mic--on');
        d.micBtn.setAttribute('aria-pressed', 'false');
        d.micBtn.disabled = false;
      }
    }

    if (d.native) {
      var nativeText = '';
      try {
        if (window.AndroidOperator && typeof window.AndroidOperator.onCaptureDone === 'function') {
          nativeText = String(window.AndroidOperator.onCaptureDone() || '');
        }
      } catch (e) {}
      applySpoken(nativeText.trim());
      return Promise.resolve();
    }

    var transcript = '';
    if (d.liveFromSpeech) transcript = (d.liveTranscript || '').trim();
    else transcript = (d.liveTranscript || '').trim();
    if (!transcript && d.liveFromSpeech && d.liveInterim) transcript = String(d.liveInterim).trim();

    if (transcript) {
      if (d.ownsMedia) {
        d.ownsMedia = false;
        stopMediaCapture(true);
      }
      applySpoken(transcript);
      return Promise.resolve();
    }
    if (!d.ownsMedia || !cfg || !cfg.sttUrl) {
      if (d.ownsMedia) {
        d.ownsMedia = false;
        stopMediaCapture(true);
      }
      applySpoken('');
      if (repliesComposeVoiceAllowed()) {
        toast('No speech captured — tap mic, talk, then tap mic again', 'err');
      }
      return Promise.resolve();
    }
    if (d.micBtn) d.micBtn.disabled = true;
    return stopMediaCapture(false).then(function (audio) {
      if (!needsWhisperFallback('', !!(audio && audio.b64))) {
        applySpoken('');
        toast('No speech captured — tap mic, talk, then tap mic again', 'err');
        return;
      }
      return whisperTranscribe(audio.b64, audio.mime).then(function (out) {
        applySpoken((out || '').trim());
        if (!(out || '').trim()) {
          toast('No speech captured — tap mic, talk, then tap mic again', 'err');
        }
      }).catch(function (e) {
        applySpoken('');
        toast('Transcription failed: ' + ((e && e.message) || e), 'err');
      });
    });
  }

  function startRepliesDictation(ta, micBtn) {
    if (recording) {
      toast('Stop the main mic recording first', 'err');
      return;
    }
    if (!repliesComposeVoiceAllowed()) return;
    if (repliesDict) {
      finishRepliesDictation();
      return;
    }
    var d = {
      ta: ta,
      micBtn: micBtn,
      basePrefix: String(ta.value || '').trim(),
      liveTranscript: '',
      liveInterim: '',
      liveFromSpeech: false,
      recognition: null,
      recognizing: false,
      ownsMedia: false,
      native: hasNativeHost(),
    };
    repliesDict = d;
    repliesDictUpdateUi(true);

    if (d.native) {
      try {
        if (window.AndroidOperator && typeof window.AndroidOperator.startNativeStt === 'function') {
          window.AndroidOperator.startNativeStt();
        }
      } catch (e) {}
      return;
    }

    d.recognition = makeRecognition(
      function (fin) {
        if (repliesDict !== d) return;
        if (fin) {
          d.liveFromSpeech = true;
          d.liveTranscript = (d.liveTranscript ? d.liveTranscript + ' ' : '') + fin;
          d.liveInterim = '';
        }
        repliesDictRefreshText(d);
      },
      function (txt) {
        if (repliesDict !== d) return;
        d.liveInterim = txt || '';
        if (d.liveInterim) d.liveFromSpeech = true;
        repliesDictRefreshText(d);
      }
    );
    if (d.recognition) {
      try {
        d.recognizing = true;
        d.recognition.start();
      } catch (e) {
        d.recognition = null;
        d.recognizing = false;
      }
    }

    startMediaCapture().then(function (ok) {
      if (repliesDict !== d) return;
      if (ok) d.ownsMedia = true;
      if (!d.recognition && !ok && !(cfg && cfg.sttUrl)) {
        toast('Mic unavailable here — type your follow-up instead', 'err');
        abortRepliesDictation();
      }
    });
  }

  function sendOperatorFollowUp(secret, session, raw) {
    var text = String(raw || '').trim();
    if (!secret || !session || !text) return Promise.resolve(false);
    var payload = '[Operator dock — interrupt and continue]\n\n' + text;
    var abortPath = '/api/sessions/' + encodeURIComponent(session) + '/abort';
    var msgPath = '/api/sessions/' + encodeURIComponent(session) + '/messages';
    return hapiPost(abortPath, secret, {})
      .then(function () {
        return hapiPost(msgPath, secret, { text: payload });
      })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) {
          return readRejectDetail(res, msgPath, session).then(function (d) {
            onAuthRejected(d.status, d);
            return false;
          });
        }
        if (!res.ok) {
          toast('Follow-up failed ' + res.status, 'err');
          return false;
        }
        return true;
      })
      .catch(function (e) {
        toast('Follow-up failed: ' + (e && e.message || e), 'err');
        return false;
      });
  }

  function openReplies(secret, session) {
    closeReplies();
    replies = $('div', 'opdock-replies');
    replies.setAttribute('data-testid', 'opdock-replies');
    var collapsed = repliesWantCollapsed();
    if (collapsed) replies.classList.add('opdock-replies--min');

    var head = $('div', 'opdock-replies-head');
    head.setAttribute('role', 'button');
    head.setAttribute('tabindex', '0');
    head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    head.title = 'Collapse or expand replies';
    var initialLabel = lastOutboundSessionLabel
      || (getPinnedSession() === session ? getPinnedSessionLabel() : null);
    if (initialLabel && isSessionIdStyleLabel(initialLabel, session)) initialLabel = null;
    var title = $('span', 'opdock-replies-title', collapsed ? '🤖' : repliesExpandedTitle(initialLabel));
    title._opdockSessionLabel = initialLabel || '';
    var unread = $('span', 'opdock-replies-unread');
    unread.hidden = true;
    unread.setAttribute('aria-label', 'Unread agent replies');
    var close = $('button', 'opdock-replies-close', '✕');
    close.setAttribute('aria-label', 'Close replies');
    close.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      closeReplies();
    });
    // #498: jump to full HAPI session (never label with raw UUID — #201).
    var openHapi = $('button', 'opdock-replies-open-hapi', '↗');
    openHapi.type = 'button';
    openHapi.setAttribute('aria-label', 'Open in HAPI');
    openHapi.setAttribute('title', 'Open in HAPI');
    openHapi.setAttribute('data-testid', 'opdock-replies-open-hapi');
    openHapi.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      openSessionInHapi(session);
    });
    // #353: life indicator while target session.thinking — not a CoT dump.
    var thinkingEl = $('span', 'opdock-replies-thinking');
    thinkingEl.setAttribute('data-testid', 'opdock-replies-thinking');
    thinkingEl.setAttribute('aria-label', 'Agent working');
    thinkingEl.setAttribute('aria-hidden', 'true');
    thinkingEl.hidden = true;
    head.appendChild(title);
    head.appendChild(openHapi);
    head.appendChild(thinkingEl);
    head.appendChild(unread);
    head.appendChild(close);

    var unreadCount = 0;
    function setRepliesThinking(on) {
      var show = !!on;
      thinkingEl.hidden = !show;
      thinkingEl.setAttribute('aria-hidden', show ? 'false' : 'true');
      if (replies) replies.classList.toggle('opdock-replies--thinking', show);
    }
    function setCollapsed(next) {
      collapsed = !!next;
      replies.classList.toggle('opdock-replies--min', collapsed);
      head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      title.textContent = collapsed ? '🤖' : repliesExpandedTitle(title._opdockSessionLabel);
      setRepliesWantCollapsed(collapsed);
      if (!collapsed) {
        unreadCount = 0;
        unread.hidden = true;
      }
    }
    head.addEventListener('click', function () { setCollapsed(!collapsed); });
    head.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        setCollapsed(!collapsed);
      }
    });
    function applyRepliesSessionLabel(label) {
      if (!replies || !title.isConnected) return;
      var next = label != null ? String(label).trim() : '';
      if (!next || next === 'New session' || isSessionIdStyleLabel(next, session)) return;
      if (title._opdockSessionLabel === next) return;
      title._opdockSessionLabel = next;
      lastOutboundSessionLabel = next;
      if (!collapsed) title.textContent = repliesExpandedTitle(next);
      head.title = 'Replies from ' + next + ' — click to collapse or expand';
    }
    function refreshRepliesSessionLabel() {
      return resolveSessionLabel(secret, session).then(function (label) {
        applyRepliesSessionLabel(label);
        return label;
      }).catch(function () { return null; });
    }
    var titleSuggestionRequested = false;
    function requestTitleSuggestion() {
      if (titleSuggestionRequested || !secret || !session) return;
      titleSuggestionRequested = true;
      hapiPost('/api/sessions/' + encodeURIComponent(session) + '/title-suggestion', secret, {})
        .then(function (res) {
          if (!res.ok) return null;
          return res.json().catch(function () { return null; });
        })
        .then(function (d) {
          var suggested = d && d.title != null ? String(d.title).trim() : '';
          if (suggested) applyRepliesSessionLabel(suggested);
          return refreshRepliesSessionLabel();
        })
        .catch(function () {
          return refreshRepliesSessionLabel();
        });
    }
    refreshRepliesSessionLabel();

    var body = $('div', 'opdock-replies-body', 'Waiting for the agent…');
    var compose = $('div', 'opdock-replies-compose');
    var ta = document.createElement('textarea');
    ta.setAttribute('rows', '2');
    ta.setAttribute('aria-label', 'Add guidance');
    ta.placeholder = 'Type to interrupt and continue…';
    var sendBtn = $('button', 'opdock-btn2 opdock-send', 'Send');
    sendBtn.type = 'button';
    function submitFollowUp() {
      if (sendBtn.disabled) return;
      sendBtn.disabled = true;
      finishRepliesDictation().then(function () {
        var text = (ta.value || '').trim();
        if (!text) {
          sendBtn.disabled = false;
          return;
        }
        setCollapsed(false);
        sendOperatorFollowUp(secret, session, text).then(function (ok) {
          sendBtn.disabled = false;
          if (ok) {
            ta.value = '';
            startReplyPolling();
            tick();
          }
        });
      });
    }
    sendBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      submitFollowUp();
    });
    ta.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        submitFollowUp();
      }
    });
    compose.appendChild(ta);
    if (repliesComposeVoiceAllowed()) {
      var micBtn = $('button', 'opdock-btn2 opdock-replies-mic');
      micBtn.type = 'button';
      micBtn.setAttribute('data-testid', 'opdock-replies-mic');
      micBtn.setAttribute('aria-label', 'Dictate follow-up');
      micBtn.setAttribute('aria-pressed', 'false');
      micBtn.innerHTML = micIconSvg();
      micBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        startRepliesDictation(ta, micBtn);
      });
      compose.appendChild(micBtn);
    }
    compose.appendChild(sendBtn);
    replies.appendChild(head);
    replies.appendChild(body);
    replies.appendChild(compose);
    document.body.appendChild(replies);
    mountAsTopLayer(replies);

    var seen = {};
    var primed = false;
    var pollErrorShown = false;
    function startReplyPolling() {
      if (replyPoll || !replies || !replies.isConnected) return;
      replyPoll = setInterval(tick, 4000);
    }
    function stopReplyPolling() {
      if (replyPoll) { clearInterval(replyPoll); replyPoll = null; }
    }
    function notifyPollError(msg) {
      if (pollErrorShown) return;
      pollErrorShown = true;
      toast(msg, 'err');
    }
    function tick() {
      var msgPath = '/api/sessions/' + encodeURIComponent(session) + '/messages?limit=25';
      var messagesP = hapiGet(msgPath, secret)
        .then(function (r) {
          if (r.status === 401 || r.status === 403) {
            stopReplyPolling();
            return readRejectDetail(r, msgPath, session).then(function (d) {
              onAuthRejected(d.status, d);
              return null;
            });
          }
          if (!r.ok) {
            notifyPollError('Replies refresh failed ' + r.status);
            return null;
          }
          return r.json().catch(function () { return null; });
        });
      // #353: reuse session list row thinking (hub SessionSummary) alongside messages.
      // #497: same list pass refreshes replies title after rename / summary / change_title.
      var sessionsP = listProjectSessions(secret)
        .then(function (sessions) {
          var thinking = false;
          var row = null;
          for (var i = 0; i < sessions.length; i++) {
            if (sessions[i].id === session) {
              row = sessions[i];
              thinking = !!sessions[i].thinking;
              break;
            }
          }
          if (row) {
            var named = row.name != null ? String(row.name).trim() : '';
            // #575: 8-char hub id from mapPickerSession is not a real name — keep polling.
            if (named && !isSessionIdStyleLabel(named, session)) {
              applyRepliesSessionLabel(named);
            } else if (row.flavor) {
              applyRepliesSessionLabel(String(row.flavor).trim() + ' session');
            }
          } else {
            refreshRepliesSessionLabel();
          }
          return thinking;
        })
        .catch(function () { return null; });
      Promise.all([messagesP, sessionsP])
        .then(function (pair) {
          var d = pair[0];
          var thinking = pair[1];
          var clearedByAgent = false;
          var sawUser = false;
          if (d && d.messages) {
            pollErrorShown = false;
            var items = d.messages.map(extractMessage).filter(Boolean);
            var fresh = items.filter(function (it) { return !seen[it.seq]; });
            if (fresh.length && body.textContent === 'Waiting for the agent…') body.textContent = '';
            fresh.forEach(function (it) {
              seen[it.seq] = 1;
              var row = $('div', 'opdock-msg opdock-msg--' + (it.role === 'agent' ? 'agent' : 'you'));
              row.appendChild($('div', 'opdock-msg-role', it.role === 'agent' ? 'agent' : 'you'));
              row.appendChild($('div', 'opdock-msg-text', it.text));
              body.appendChild(row);
              body.scrollTop = body.scrollHeight;
              if (primed && collapsed && it.role === 'agent') {
                unreadCount += 1;
                unread.hidden = false;
              }
              if (it.role === 'agent') {
                setRepliesThinking(false);
                clearedByAgent = true;
              } else {
                sawUser = true;
              }
            });
            primed = true;
            // #497: once transcript exists, ask hub for a title then re-poll the label.
            if (sawUser || items.length) requestTitleSuggestion();
          }
          if (!clearedByAgent && thinking !== null) setRepliesThinking(!!thinking);
        }).catch(function (e) {
          notifyPollError('Replies refresh failed: ' + (e && e.message || e || 'network error'));
        });
    }
    tick();
    startReplyPolling();
  }
  function closeReplies() {
    abortRepliesDictation();
    if (replyPoll) { clearInterval(replyPoll); replyPoll = null; }
    if (replies) { forgetTopLayer(replies); replies.remove(); replies = null; }
  }

  // --- mic button / toggle record -----------------------------------------------------------
  function notifyNativeMicUi(state, label) {
    try {
      if (window.AndroidOperator && typeof window.AndroidOperator.onMicUi === 'function') {
        window.AndroidOperator.onMicUi(String(state || 'idle'), label == null ? '' : String(label));
      }
    } catch (e) {}
  }

  /**
   * #527: visible busy on the control the operator just pressed (FAB mic-as-send,
   * fan Send satellite, composer Send). Cleared when setBtnState leaves 'sending'
   * — including after openReplies / error toasts.
   */
  function syncSubmitBusy(busy) {
    var on = !!busy;
    function mark(el) {
      if (!el) return;
      el.classList.toggle('opdock-send--busy', on);
      if (on) el.setAttribute('aria-busy', 'true');
      else el.removeAttribute('aria-busy');
    }
    if (dock) {
      mark(dock.querySelector('.opdock-btn'));
      var sats = dock.querySelectorAll('.opdock-sat--send');
      for (var i = 0; i < sats.length; i++) mark(sats[i]);
    }
    var sends = document.querySelectorAll('.opdock-send');
    for (var j = 0; j < sends.length; j++) mark(sends[j]);
    // #532: fan rebuild can drop --send while leaving opdock-send--busy → orphan spinner.
    if (!on) {
      var orphans = document.querySelectorAll('.opdock-send--busy');
      for (var k = 0; k < orphans.length; k++) mark(orphans[k]);
    }
  }

  function setBtnState(state) {
    if (!dock) return;
    var btn = dock.querySelector('.opdock-btn');
    // Only true voice-record pulses red. Markup stays calm purple (not a listening session).
    dock.classList.toggle('opdock--listening', state === 'recording');
    dock.classList.toggle('opdock--busy', state === 'sending');
    syncSubmitBusy(state === 'sending');
    if (btn) {
      btn.disabled = (state === 'sending');
      btn.setAttribute('aria-pressed', state === 'recording' ? 'true' : 'false');
      if (state === 'sending') btn.setAttribute('aria-busy', 'true');
      else btn.removeAttribute('aria-busy');
    }
    var label = '';
    if (state === 'recording' && recordLabel && recordLabel.style.display !== 'none') {
      label = recordLabel.textContent || '';
    } else if (state === 'markup') {
      label = ''; // no chip — FAB stays tappable; #271 send/cancel via mic / H
    }
    notifyNativeMicUi(state, label);
    refreshChromeAffordances();
  }

  /** #597: pass warn=true for a state the operator must not mistake for "it's working" (e.g. denied). */
  function showRecordLabel(text, warn) {
    if (!dock) return;
    if (!recordLabel) {
      recordLabel = $('div', 'opdock-label');
      dock.insertBefore(recordLabel, dock.firstChild);
    }
    var st = recording ? 'recording' : (overlay ? 'markup' : 'idle');
    if (dock.classList.contains('opdock--busy')) st = 'sending';
    // #271: mic again = send; H = cancel. Chromium shows live text; Firefox only after stop.
    var labelText = text || 'Listening… tap mic to send · H to cancel';
    // #334: always show the dock label. Native hosts that mirror into a chip still
    // get onMicUi; Quest APK has no visible FAB caption, so hiding the label (#104)
    // made hold-to-talk look dead even when STT was running.
    recordLabel.style.display = 'block';
    recordLabel.textContent = labelText;
    recordLabel.classList.toggle('opdock-label--warn', !!warn);
    notifyNativeMicUi(st, recording ? labelText : '');
  }
  function hideRecordLabel() {
    if (recordLabel) {
      recordLabel.style.display = 'none';
      recordLabel.classList.remove('opdock-label--warn');
    }
    var st = 'idle';
    if (dock) {
      if (dock.classList.contains('opdock--busy')) st = 'sending';
      else if (recording) st = 'recording';
      else if (overlay) st = 'markup';
    }
    notifyNativeMicUi(st, '');
  }
  /**
   * #597: no interim/final words yet — be honest about whether this capture can ever
   * show live words. `cfg.sttUrl` is the whisper *backup* only — its absence does not
   * mean speech is "off"; it means there is no backup if the live recognizer (checked
   * above via `recognizing`) is not running. Never say "text after Send" without one.
   */
  function refreshRecordLabel() {
    if (!recording) return;
    var bits = liveTranscript || '';
    if (liveInterim) bits = (bits ? bits + ' ' : '') + liveInterim;
    if (bits) { showRecordLabel('🎙️ ' + bits); return; }
    if (recognizing) { showRecordLabel(STT_LABEL.live); return; }
    var hasWhisperBackup = !!(cfg && cfg.sttUrl);
    showRecordLabel(hasWhisperBackup ? STT_LABEL.batch : STT_LABEL.none, !hasWhisperBackup);
  }

  function stopWebRecognition() {
    if (recognition) { try { recognition.stop(); } catch (e) {} recognition = null; }
    recognizing = false;
  }

  function mediaTracksLive() {
    if (!mediaStream || typeof mediaStream.getTracks !== 'function') return false;
    var tracks = mediaStream.getTracks();
    for (var i = 0; i < tracks.length; i++) {
      if (tracks[i] && tracks[i].readyState === 'live') return true;
    }
    return false;
  }

  var questSpeechYielded = false;

  /** #375: drop the live-label recognizer. Restart MediaRecorder only if it lost the mic. */
  function yieldSpeechKeepRecorder() {
    if (questSpeechYielded) return;
    questSpeechYielded = true;
    stopWebRecognition();
    if (!recording) return;
    if (mediaTracksLive()) {
      refreshRecordLabel();
      return;
    }
    startMediaCapture().then(function (ok) {
      if (!recording) return;
      if (ok) refreshRecordLabel();
    });
  }

  /**
   * #375: recorder is already running. Start Web Speech for the live label.
   * If that ends the tracks, stop speech recognition and keep MediaRecorder.
   */
  function attachQuestLiveLabel() {
    questSpeechYielded = false;
    if (!mediaStream || typeof mediaStream.getTracks !== 'function') return false;
    var tracks = mediaStream.getTracks();
    for (var i = 0; i < tracks.length; i++) {
      (function (track) {
        if (!track || track._opdockEndedWatch) return;
        track._opdockEndedWatch = true;
        track.addEventListener('ended', function () {
          if (!recording || !recognizing) return;
          yieldSpeechKeepRecorder();
        });
      })(tracks[i]);
    }
    var webOk = startWebStt();
    if (!webOk) return false;
    if (!mediaTracksLive()) {
      yieldSpeechKeepRecorder();
      return false;
    }
    return true;
  }

  function startWebStt() {
    recognition = makeRecognition(
      function (fin) {
        if (fin) liveFromSpeech = true;
        liveTranscript = (liveTranscript ? liveTranscript + ' ' : '') + fin;
        liveInterim = '';
        if (overlay && overlay._ta) overlay._ta.value = liveTranscript;
        refreshRecordLabel();
      },
      function (txt) {
        liveInterim = txt || '';
        if (liveInterim) liveFromSpeech = true;
        if (overlay && overlay._interim) overlay._interim.textContent = liveInterim;
        refreshRecordLabel();
      }
    );
    if (!recognition) return false;
    recognizing = true;
    try {
      recognition.onstart = function () { refreshRecordLabel(); };
      recognition.start();
      return true;
    } catch (e) {
      recognizing = false;
      recognition = null;
      return false;
    }
  }

  /**
   * #161 security: every route into the execute pipe funnels through these sinks.
   * Guarding only the UI entry points (`toggleMic`) left the exported host-bridge
   * APIs — `openWithShot`, `setListening`, `finishRecording` — able to record and
   * send from a report surface, which would reach `/hapi` with the gate secret.
   * Guard the sink so a future export cannot reopen the hole by omission.
   */
  function refuseNonExecute(what) {
    if (isExecuteSurface()) return false;
    try { console.warn('[hapi-inline] ' + what + ' refused: not an execute surface'); } catch (e) {}
    return true;
  }

  function startRecording(providedShot) {
    if (refuseNonExecute('startRecording')) return false;
    var gate = ensureRoutableBeforeRecord();
    // Nested arm keeps sliceFn(startRecording) covering mic/STT paths (#271/#308/#375).
    function arm() {
      var status = voiceStatus({
        hasSR: !!(window.SpeechRecognition || window.webkitSpeechRecognition),
        hasNative: hasNativeHost(),
        secure: !!window.isSecureContext,
        hasMedia: canMediaRecorder(),
        hasStt: !!(cfg && cfg.sttUrl),
      });
      if (status.mode === 'warn') {
        toast(status.text.replace(/^⚠️\s*/, ''), 'err');
        return false;
      }
      liveTranscript = '';
      liveInterim = '';
      liveFromSpeech = false;
      // Keep strokes when markup overlay is open — tap-to-talk must not erase drawings.
      if (!overlay) strokes = [];
      recording = true;
      setBtnState('recording');
      showRecordLabel(status.text);
      // #271: satellites stay open — mic becomes Send, H becomes Cancel.
      openCluster();
      refreshChromeAffordances();

      function armed(shot) {
        if (!recording) return;
        pendingShot = overlay ? null : (shot || null);
        if (hasNativeHost()) {
          refreshRecordLabel();
          try {
            if (window.AndroidOperator && typeof window.AndroidOperator.startNativeStt === 'function') {
              window.AndroidOperator.startNativeStt();
            }
          } catch (e) {}
          return;
        }
        // #375: Quest starts the recorder first, shows a listening label immediately,
        // then tries Web Speech for live words. If that kills the tracks, SR is dropped
        // and MediaRecorder is kept for whisper. Desktop stays startWebStt then recorder.
        if (preferWhisperCapture()) {
          refreshRecordLabel();
          startMediaCapture().then(function (mediaOk) {
            if (!recording) return;
            if (!mediaOk) {
              var questHint = (!window.isSecureContext && cfg && cfg.sttUrl)
                ? 'Mic capture needs HTTPS — open this page over its HTTPS (Tailscale) URL, or use the Quest APK.'
                : 'Mic failed to start';
              toast(questHint, 'err');
              recording = false;
              hideRecordLabel();
              setBtnState(overlay ? 'markup' : 'idle');
              return;
            }
            attachQuestLiveLabel();
            refreshRecordLabel();
          });
          return;
        }
        var webOk = startWebStt();
        startMediaCapture().then(function (mediaOk) {
          if (!recording) return;
          if (!webOk && !mediaOk) {
            // #308: Chromium HTTP often has no mediaDevices — name the real remedy, not "Mic failed".
            var captureHint = (!window.isSecureContext && cfg && cfg.sttUrl)
              ? 'Mic capture needs HTTPS — open this page over its HTTPS (Tailscale) URL, or use the Quest APK.'
              : 'Mic failed to start';
            toast(captureHint, 'err');
            recording = false;
            hideRecordLabel();
            setBtnState(overlay ? 'markup' : 'idle');
            return;
          }
          if (!webOk && mediaOk) {
            if (!cfg.sttUrl) {
              toast('Web Speech unavailable — this host has no whisper fallback. Talk will not transcribe.', 'err');
              showRecordLabel(STT_LABEL.none, true);
            } else {
              showRecordLabel(STT_LABEL.batch);
            }
          }
          else refreshRecordLabel();
        });
      }

      if (overlay) {
        armed(null);
        return true;
      }
      // #569: prefer host PixelCopy (requestMarkupCapture) over html2canvas of transparent WebView.
      if (providedShot) {
        resolveUsableMicShot(providedShot).then(function (usable) {
          if (!recording) return;
          if (providedShot && !usable) toast('Screenshot capture failed — blank shot omitted', 'err');
          armed(usable);
        });
      } else if (hasNativeMarkupCapture()) {
        nativeMicShotPending = true;
        armed(null);
        try {
          window.AndroidOperator.requestMarkupCapture();
        } catch (e) {
          nativeMicShotPending = false;
        }
      } else {
        captureScreenshot().then(function (shot) {
          if (!recording) return;
          resolveUsableMicShot(shot).then(function (usable) {
            if (!recording) return;
            if (shot && !usable) toast('Screenshot capture failed — blank shot omitted', 'err');
            armed(usable);
          });
        });
      }
      return true;
    }
    if (gate && typeof gate.then === 'function') {
      // #557: pin liveness is async — arm only after probe (or fail closed).
      gate.then(function (ok) {
        if (ok) arm();
      });
      return true;
    }
    if (!gate) return false;
    return arm();
  }

  function finishRecording() {
    if (refuseNonExecute('finishRecording')) { recording = false; nativeMicShotPending = false; return; }
    if (!recording) return;
    var fromMarkup = !!overlay;
    recording = false;
    nativeMicShotPending = false;
    stopWebRecognition();
    // #334: native host owns STT. onCaptureDone is synchronous and may return the
    // final text — do not discard it. liveTranscript is often still empty here
    // because host pushTranscript is posted to the WebView after the bridge returns;
    // MediaRecorder is also skipped when hasNativeHost().
    // #343: Meta OnDeviceRecognitionService may never call onPartialResults. Hosts
    // that pushed a listening hint via setTranscript used to Send that hint when
    // nativeText was empty — only trust liveTranscript when liveFromSpeech.
    var nativeText = '';
    try {
      if (window.AndroidOperator && typeof window.AndroidOperator.onCaptureDone === 'function') {
        nativeText = String(window.AndroidOperator.onCaptureDone() || '');
      }
    } catch (e) {}
    if (nativeText) {
      liveTranscript = nativeText;
      liveFromSpeech = true;
    }
    var transcript = '';
    if (nativeText) transcript = nativeText.trim();
    else if (liveFromSpeech) transcript = (liveTranscript || '').trim();
    else if (!hasNativeHost()) transcript = (liveTranscript || '').trim();
    // #375: interim words are real speech. Send them instead of waiting for whisper.
    if (!transcript && liveFromSpeech && liveInterim) transcript = String(liveInterim).trim();
    var shot = pendingShot;
    pendingShot = null;
    liveInterim = '';
    function done(text) {
      hideRecordLabel();
      liveFromSpeech = false;
      var trimmed = (text || '').trim();
      // #271: markup+mic send may have strokes with no speech (draw-only then tap mic twice).
      // Voice-only still requires speech.
      if (!trimmed && !fromMarkup) {
        // #293: name the actual cause. The old copy blamed the transport for every
        // empty result, which sent the first external user hunting a connectivity
        // problem he did not have — his browser simply has no speech recognition
        // and his hub has no transcription service. (The guard in
        // operator-dock-stturl.test.ts greps this whole function for that red
        // herring, so do not reintroduce the word here, comment or copy.)
        var cap = voiceCapability();
        if (!cap.usable) {
          voiceProvenFailed = true;
          toast(cap.text + ' Use markup and type instead.', 'err');
        } else {
          toast('No speech captured — tap mic, talk, then tap Send.', 'err');
        }
        setBtnState(fromMarkup ? 'markup' : 'idle');
        refreshChromeAffordances();
        return;
      }
      if (fromMarkup) doSend(trimmed);
      else doSendFromShot(trimmed, shot);
    }
    if (transcript) {
      stopMediaCapture(true);
      done(transcript);
      return;
    }
    // #334: native hosts skipped MediaRecorder — do not flash whisper / POST empty audio.
    if (hasNativeHost()) {
      stopMediaCapture(true);
      done('');
      return;
    }
    if (!cfg.sttUrl) {
      stopMediaCapture(true);
      hideRecordLabel();
      // #293: remember it. Every later markup opens with the typed composer
      // rather than making the operator rediscover this one recording at a time.
      voiceProvenFailed = true;
      toast('No speech recognition in this browser and no transcription on this host — use markup and type instead.', 'err');
      setBtnState(fromMarkup ? 'markup' : 'idle');
      refreshChromeAffordances();
      return;
    }
    showRecordLabel('⏳ Transcribing on server…');
    setBtnState('sending');
    resolveTranscriptWithWhisper('', function (msg) { showRecordLabel(msg); })
      .then(done)
      .catch(function (e) {
        hideRecordLabel();
        // #293: the host advertised transcription and it did not work. Treat that
        // as proof, not a blip — the next markup offers typing.
        voiceProvenFailed = true;
        toast('Transcription failed on this host (' + ((e && e.message) || e) + ') — use markup and type instead.', 'err');
        setBtnState(fromMarkup ? 'markup' : 'idle');
        refreshChromeAffordances();
      });
  }

  function toggleMic(providedShot) {
    // #288: STT is an execute privilege. Report never opens a mic (and hosts must 403 /api/stt).
    if (!isExecuteSurface()) { toast('Voice is for execute mode — report files a typed issue', 'err'); return 'blocked'; }
    // Tap = voice. If markup is open, keep drawings and record on top.
    if (isGateLocked()) { openSecretSheet({ reason: 'rejected' }); return 'blocked'; }
    // #293: refuse up front with the real reason rather than recording into the void.
    if (!recording) {
      var cap = voiceCapability();
      if (!cap.usable) {
        toast(cap.text + ' Use markup and type instead.', 'err');
        // #597: neither engine (live recognizer or whisper backup) works right now —
        // a toast alone is missable, so persist it into the chip too, same as denial.
        // This is NOT "speech off"; sttUrl:null only disables the whisper backup.
        showRecordLabel(STT_LABEL.none, true);
        if (!overlay) beginMarkup(providedShot || null);
        return 'blocked';
      }
    }
    if (recording) { finishRecording(); return 'stopped'; }
    return startRecording(providedShot || null) ? 'started' : 'blocked';
  }

  /** Android WebView hosts PixelCopy the activity; html2canvas of a transparent dock is black. */
  function hasNativeMarkupCapture() {
    try {
      return !!(window.AndroidOperator && typeof window.AndroidOperator.requestMarkupCapture === 'function');
    } catch (e) {
      return false;
    }
  }

  function beginMarkup(providedShot, opts) {
    if (dockSurface() === 'off') return;
    // Report must never open the execute secret sheet (#161 kill criterion).
    if (isExecuteSurface() && isGateLocked()) { openSecretSheet({ reason: 'rejected' }); return; }
    if (overlay) return;
    var forceDom = !!(opts && opts.forceDom);
    // Native failure fallback clears the in-flight guard so html2canvas can run.
    if (forceDom) markupOpening = false;
    strokes = [];
    // #437: lock host scroll BEFORE capture — html2canvas-pro can scroll the parent.
    freezeHostScroll();
    // #569: mic reused requestMarkupCapture — divert host JPEG into pendingShot, not overlay.
    if (nativeMicShotPending) {
      nativeMicShotPending = false;
      unfreezeHostScroll();
      resolveUsableMicShot(providedShot || null).then(function (usable) {
        if (!recording || overlay) return;
        if (providedShot && !usable) toast('Screenshot capture failed — blank shot omitted', 'err');
        pendingShot = usable;
      });
      return;
    }
    var shot = providedShot || (recording ? pendingShot : null);
    if (shot) {
      // Host JPEG may arrive while markupOpening is true (#51 / #473) — accept before guard.
      markupOpening = false;
      openOverlay(shot);
      return;
    }
    // #154: serialize capture — Quest triple-taps otherwise race and look "dead".
    if (markupOpening) {
      unfreezeHostScroll();
      return;
    }
    // AndroidOperator: ask the host to PixelCopy native UI (#394 / #473).
    if (!forceDom && hasNativeMarkupCapture()) {
      markupOpening = true;
      setBtnState('markup');
      try {
        window.AndroidOperator.requestMarkupCapture();
        return;
      } catch (e) {
        markupOpening = false;
      }
    }
    markupOpening = true;
    setBtnState('markup');
    captureScreenshot().then(function (next) {
      markupOpening = false;
      if (!next && !isTextFirst()) {
        unfreezeHostScroll();
        toast('Screenshot capture failed — nothing to annotate', 'err');
        setBtnState('idle');
        return;
      }
      if (!next) toast('No screenshot — you can still type below', 'info');
      openOverlay(next);
    }).catch(function () {
      markupOpening = false;
      if (isTextFirst()) {
        toast('No screenshot — you can still type below', 'info');
        openOverlay(null);
        return;
      }
      unfreezeHostScroll();
      setBtnState('idle');
      toast('Screenshot capture failed — nothing to annotate', 'err');
    });
  }

  function appendTranscript(text) {
    if (!text) return;
    var t = String(text).trim();
    if (!t) return;
    if (repliesDict) {
      repliesDict.liveFromSpeech = true;
      repliesDict.liveTranscript = (repliesDict.liveTranscript ? repliesDict.liveTranscript + ' ' : '') + t;
      repliesDictRefreshText(repliesDict);
      return;
    }
    liveFromSpeech = true;
    liveTranscript = (liveTranscript ? liveTranscript + ' ' : '') + t;
    if (overlay && overlay._ta) {
      overlay._ta.value = (overlay._ta.value ? overlay._ta.value + ' ' : '') + t;
    }
    refreshRecordLabel();
  }

  /** Replace the in-memory transcript (native SpeechRecognizer pushes full text each partial). */
  function setTranscript(text) {
    if (repliesDict) {
      repliesDict.liveFromSpeech = true;
      repliesDict.liveTranscript = text ? String(text) : '';
      repliesDict.liveInterim = '';
      repliesDictRefreshText(repliesDict);
      return;
    }
    liveFromSpeech = true;
    liveTranscript = text ? String(text) : '';
    liveInterim = '';
    if (overlay && overlay._ta) overlay._ta.value = liveTranscript;
    refreshRecordLabel();
  }

  /**
   * #343: label-only status while recording (listening hints, "no live words — text after Send").
   * Does not write liveTranscript — hosts must not use setTranscript for UX chrome.
   * #597: hosts should reuse the STT_LABEL wording above (live/batch/none/denied) rather than
   * inventing their own chrome; pass warn=true (e.g. for STT_LABEL.denied/none) so the chip
   * renders the "this is not working" look instead of the default in-progress one.
   */
  function setRecordStatus(text, warn) {
    if (!recording) return;
    showRecordLabel(text || 'Listening… tap mic to send · H to cancel', warn);
  }

  /**
   * #293 — can tap-record actually produce a transcript, and if not, WHY.
   *
   * The old `voiceIsUsable()` answered only "can we capture audio", so a browser
   * with MediaRecorder but no recognition and no whisper host reported `listen`,
   * let the operator talk into the void, and only admitted the truth after the
   * recording failed. Ian Stevenson (first external user) hit exactly that and
   * read the failure as a Tailscale problem.
   *
   * Capability is knowable at unlock. Surface it there.
   */
  function voiceCapability() {
    var hasSR = false;
    try {
      hasSR = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
    } catch (e) {}
    if (hasNativeHost()) return { usable: true, reason: 'native' };
    // Prefer web-speech on secure origins when available (unchanged from #293).
    if (window.isSecureContext && hasSR) return { usable: true, reason: 'web-speech' };
    // Host-published STT: keep the mic sat even when mediaDevices is undefined on
    // Chromium plain HTTP (#302/#308). Capture may still fail at press — startRecording
    // toasts HTTPS/Quest APK rather than text-first-stripping the affordance.
    if (cfg && cfg.sttUrl) return { usable: true, reason: 'whisper' };
    if (!window.isSecureContext) {
      return {
        usable: false,
        reason: 'insecure-context',
        // Web-speech-only path: HTTPS/Tailscale advice is actually the cause.
        text: 'Voice needs HTTPS — open this page over its HTTPS (Tailscale) URL.',
      };
    }
    if (canMediaRecorder()) {
      return {
        usable: false,
        reason: 'no-transcription',
        // Records fine; nothing anywhere can turn it into words.
        text: 'This browser has no speech recognition and this host has no transcription service, so voice cannot work here.',
      };
    }
    return {
      usable: false,
      reason: 'no-recognition',
      text: 'This browser cannot record or recognise speech, so voice is unavailable here.',
    };
  }

  /** Kept for the published test surface; prefer voiceCapability() for new code. */
  function voiceIsUsable() {
    return voiceCapability().usable;
  }

  /**
   * #293 — tell the operator ONCE, at unlock, that voice cannot work here and
   * what to do instead. The capability was always knowable at init; before this
   * the only way to learn it was to record something and have it fail.
   */
  function announceVoiceCapability() {
    if (voiceNoticeShown || !isExecuteSurface()) return;
    var cap = voiceCapability();
    if (cap.usable) return;
    voiceNoticeShown = true;
    toast(cap.text + ' Markup opens a text box instead.', 'info');
  }

  /**
   * #293 — when the mic is not a route to words, typing is. True for report
   * (which never has a mic) and for execute on a host/browser that cannot
   * transcribe, including after a whisper attempt has actually failed.
   */
  function isTextFirst() {
    if (isReportSurface()) return true;
    if (!isExecuteSurface()) return false;
    if (voiceProvenFailed) return true;
    return !voiceCapability().usable;
  }

  function micIconSvg() {
    return '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="currentColor" d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V22h2v-3.08A7 7 0 0 0 19 12h-2z"/></svg>';
  }
  function sendIconSvg() {
    // #271: mic satellite while recording → Send affordance.
    return '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>';
  }
  function hubIconSvg() {
    // Idle hub is the letter H for every pointer — mic lives only as a fan tool (#107).
    return '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><text x="12" y="17" text-anchor="middle" font-size="15" font-weight="700" fill="currentColor" font-family="ui-sans-serif,system-ui,sans-serif">H</text></svg>';
  }
  function satIcon(kind) {
    if (kind === 'mic') return '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V22h2v-3.08A7 7 0 0 0 19 12h-2z"/></svg>';
    if (kind === 'markup') return '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';
    if (kind === 'sessions') return '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M4 6h16v2H4V6zm0 5h16v2H4v-2zm0 5h10v2H4v-2z"/></svg>';
    if (kind === 'settings') return '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M19.14 12.94a7.43 7.43 0 0 0 .05-.94 7.43 7.43 0 0 0-.05-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.2 7.2 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 1h-3.8a.5.5 0 0 0-.49.42l-.36 2.54c-.58.23-1.12.54-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 7.48a.5.5 0 0 0 .12.64L4.86 9.7A7.43 7.43 0 0 0 4.81 10.64c0 .32.02.63.05.94L2.83 13.16a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .6.22l2.39-.96c.5.4 1.05.71 1.63.94l.36 2.54a.5.5 0 0 0 .49.42h3.8a.5.5 0 0 0 .49-.42l.36-2.54c.58-.23 1.12-.54 1.63-.94l2.39.96a.5.5 0 0 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7z"/></svg>';
    return '';
  }

  /**
   * #271: while recording/markup, mic satellite = Send and H = Cancel (visible titles/icons).
   * Idle H tooltip describes the fan only — recording copy is applied here.
   */
  function refreshChromeAffordances() {
    if (!dock) return;
    var btn = dock.querySelector('.opdock-btn');
    var micSat = dock.querySelector('.opdock-sat[data-tool="mic"]');
    var captureActive = !!(recording || overlay);
    if (micSat) {
      if (recording) {
        micSat.innerHTML = sendIconSvg();
        micSat.setAttribute('aria-label', 'Send recording');
        micSat.setAttribute('title', 'Send — stop recording and deliver');
        micSat.classList.add('opdock-sat--send');
      } else {
        micSat.innerHTML = satIcon('mic');
        micSat.setAttribute('aria-label', 'mic');
        micSat.setAttribute('title', 'Record — tap again to send');
        micSat.classList.remove('opdock-sat--send');
      }
    }
    if (btn && !btn.disabled) {
      if (captureActive) {
        btn.innerHTML = hubIconSvg();
        btn.setAttribute('aria-label', 'Cancel');
        btn.setAttribute('title', 'Cancel — stop recording and discard markup');
        btn.classList.add('opdock-btn--cancel');
      } else {
        applyIdleIcon(btn);
        btn.classList.remove('opdock-btn--cancel');
      }
    }
  }
  // Keep in sync with lib/operator-mic.ts canonicalizeCodingRoot / isPathUnderProject (#327).
  function canonicalizeCodingRoot(p) {
    return String(p || '').replace(/^\/home\/[^/]+\/coding(?=\/|$)/, '/work/coding');
  }
  function pathUnderProject(sessionPath, projectPath) {
    var session = canonicalizeCodingRoot(String(sessionPath || '').replace(/\\/g, '/').replace(/\/+$/, ''));
    var project = canonicalizeCodingRoot(String(projectPath || '').replace(/\\/g, '/').replace(/\/+$/, ''));
    // #233: empty projectPath is unfiltered (browser-hub public cattle); do not reject all.
    if (!project) return true;
    if (!session) return false;
    if (session === project || session.indexOf(project + '/') === 0) return true;
    // #497 / related #227: sibling `{checkout}-worktrees/<id>` layout.
    var wt = project + '-worktrees';
    return session === wt || session.indexOf(wt + '/') === 0;
  }
  function mapPickerSession(s) {
    var meta = s && s.metadata && typeof s.metadata === 'object' ? s.metadata : null;
    var id = s && s.id ? String(s.id) : '';
    if (!id) return null;
    // #497 / #591: parity with HAPI getSessionTitle / operatorSessionDisplayTitle —
    // name -> summary -> promptTitle -> path.
    var nameRaw = meta && typeof meta.name === 'string' ? meta.name.trim() : '';
    var summary = '';
    if (meta && meta.summary && typeof meta.summary === 'object' && typeof meta.summary.text === 'string') {
      summary = meta.summary.text.trim();
    }
    var promptTitle = meta && typeof meta.promptTitle === 'string' ? meta.promptTitle.trim() : '';
    var pathRaw = meta && typeof meta.path === 'string' ? meta.path.trim() : '';
    var pathSeg = '';
    if (pathRaw) {
      var parts = pathRaw.split('/').filter(Boolean);
      if (parts.length) pathSeg = parts[parts.length - 1];
    }
    var cascaded = nameRaw || summary || promptTitle || pathSeg;
    var rawName = cascaded || (s && s.name ? String(s.name).trim() : '') || id.slice(0, 8);
    return {
      id: id,
      name: rawName,
      active: !!(s && s.active),
      // #353: hub SessionSummary.thinking — life indicator in replies poll.
      thinking: !!(s && s.thinking),
      updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : 0,
      flavor: (meta && meta.flavor) || s.flavor || null,
      unread: !!(s && ((s.unread === true) || (typeof s.pendingRequestsCount === 'number' && s.pendingRequestsCount > 0))),
    };
  }
  /** #326: picker empty-project copy must never cover hub auth / upstream failures. */
  function sessionsLoadFailureCopy(status, error) {
    var st = typeof status === 'number' ? status : 0;
    var err = String(error || '').toLowerCase();
    if (/proxy path not configured|hub origin not configured|not configured/.test(err)) {
      return 'HAPI proxy path not configured — check host /api/config (hapiProxy).';
    }
    if (/non-json|bad-json|not json|text\/html|html/.test(err)) {
      return 'Could not load sessions — upstream returned HTML/non-JSON (check proxy mount /hapi).';
    }
    if (st === 401 || st === 403) return 'Hub auth failed — check hub token.';
    if (st === 502 || /upstream/.test(err)) return 'Hub upstream unavailable — check hub token.';
    if (st) return 'Could not load sessions (HTTP ' + st + ').';
    return 'Could not load sessions.';
  }
  function responseContentType(res) {
    try {
      return (res && res.headers && res.headers.get && res.headers.get('content-type')) || '';
    } catch (e) {
      return '';
    }
  }
  function responseLooksLikeJson(res) {
    return /application\/json/i.test(responseContentType(res));
  }
  /** #419: never parse SPA HTML shells as JSON (Unexpected token '<'). */
  function readJsonResponse(res) {
    if (!responseLooksLikeJson(res)) {
      var nonJson = new Error(sessionsLoadFailureCopy(res.status, 'non-json'));
      nonJson.status = res.status;
      nonJson.nonJson = true;
      nonJson.contentType = responseContentType(res);
      return Promise.reject(nonJson);
    }
    return res.json().catch(function () {
      var bad = new Error(sessionsLoadFailureCopy(res.status, 'bad-json'));
      bad.status = res.status;
      bad.nonJson = true;
      return Promise.reject(bad);
    });
  }
  function rejectSessionsListResponse(res) {
    if (!responseLooksLikeJson(res)) {
      var nonJsonErr = new Error(sessionsLoadFailureCopy(res.status, 'non-json'));
      nonJsonErr.status = res.status;
      nonJsonErr.nonJson = true;
      return Promise.reject(nonJsonErr);
    }
    return res.json().catch(function () { return {}; }).then(function (body) {
      var error = parseProxyRejectError(body);
      var err = new Error(sessionsLoadFailureCopy(res.status, error));
      err.status = res.status;
      err.error = error;
      return Promise.reject(err);
    });
  }
  function listProjectSessions(secret) {
    syncEffectiveHubOrigin();
    if (!composedBaseReady()) {
      return Promise.reject(new Error(composedBaseNotReadyMessage()));
    }
    if (cfg.mode === MODE_BROWSER_HUB) {
      return hapiGet('/api/sessions', secret).then(function (r) {
        if (!r.ok) return rejectSessionsListResponse(r);
        return readJsonResponse(r);
      }).then(function (d) {
        var raw = (d && Array.isArray(d.sessions)) ? d.sessions : (Array.isArray(d) ? d : []);
        var project = cfg.projectPath || '';
        // #233: null/empty projectPath → show all sessions the token can see.
        var filtered = !project
          ? raw
          : raw.filter(function (s) {
              var path = s && s.metadata && s.metadata.path;
              return pathUnderProject(path, project);
            });
        return filtered.map(mapPickerSession).filter(Boolean);
      });
    }
    return hapiGet('/operator/sessions', secret).then(function (r) {
      if (!r.ok) return rejectSessionsListResponse(r);
      return readJsonResponse(r);
    }).then(function (d) {
      return (d && Array.isArray(d.sessions)) ? d.sessions : [];
    });
  }
  function spawnHubBody() {
    var body = {
      // #246/#249: spawn directory may differ from session filter (#233 blank projectPath).
      directory: resolveSpawnDirectory(),
    };
    // #260: omit agent/model/yolo when unset so hub peerSpawnDefaults apply.
    var agent = resolveEffectiveSpawnAgent();
    if (agent) body.agent = agent;
    var model = resolveEffectiveSpawnModel();
    if (model) body.model = model;
    if (resolveEffectiveSpawnYolo() === true) body.yolo = true;
    return body;
  }
  /**
   * #246/#249: spawn cwd — host spawnDirectory/projectPath wins; else operator localStorage.
   * Blank projectPath stays unfiltered for the picker (#233).
   */
  function resolveSpawnDirectory() {
    var host = hostSpawnDirectory();
    if (host) return host;
    return getOperatorSpawnDirectory();
  }
  /** #246/#249: offer spawn when host or operator can satisfy machine + directory. */
  function canSpawnPerSend() {
    if (!cfg) return false;
    // Proxy: host /hapi owns machine + directory.
    if (cfg.mode !== MODE_BROWSER_HUB) return true;
    return !!(resolveEffectiveMachineId() && resolveSpawnDirectory());
  }
  function spawnUnavailableReason() {
    if (!cfg || cfg.mode !== MODE_BROWSER_HUB) return '';
    if (canSpawnPerSend()) return '';
    var missing = [];
    if (!resolveEffectiveMachineId()) missing.push('machine');
    if (!resolveSpawnDirectory()) missing.push('working directory');
    return 'Spawn needs a ' + missing.join(' and ') + ' — set them below (saved on this device)';
  }
  function machineLabel(m) {
    if (!m || typeof m !== 'object') return 'Machine';
    var meta = m.metadata && typeof m.metadata === 'object' ? m.metadata : {};
    var name = (meta.displayName || meta.host || meta.name || '').trim();
    if (name) return name;
    return 'Online machine';
  }
  function listHubMachines(secret) {
    if (!secret) return Promise.resolve([]);
    if (cfg.mode === MODE_BROWSER_HUB) {
      return hapiGet('/api/machines', secret).then(function (r) {
        return r.ok ? r.json() : null;
      }).then(function (d) {
        return (d && Array.isArray(d.machines)) ? d.machines : [];
      }).catch(function () { return []; });
    }
    return Promise.resolve([]);
  }
  /** #534: keep in sync with lib/machine-connectivity.ts */
  function formatSpawnFailMessage(status, rawMessage, configuredId) {
    var raw = String(rawMessage || '').trim();
    var short = configuredId ? String(configuredId).slice(0, 8) : '';
    var rpcMissing = /RPC handler not registered|rpc_target_missing|no handler registered|spawn-happy-session/i.test(raw);
    if (rpcMissing || status === 502) {
      return 'Spawn machine' + (short ? ' ' + short + '…' : '')
        + ' has no live runner (RPC target missing). '
        + 'Update HAPI_INLINE_MACHINE_ID / Settings → Spawn to an online machine.';
    }
    if (raw) return raw;
    if (status) return 'HTTP ' + status;
    return 'spawn failed';
  }
  function rejectSpawnHttp(res, configuredId) {
    return res.text().then(function (text) {
      var message = text;
      var code = '';
      try {
        var parsed = JSON.parse(text || '{}');
        if (parsed && typeof parsed === 'object') {
          message = String(parsed.error || parsed.message || text || '');
          code = parsed.code != null ? String(parsed.code) : '';
        }
      } catch (e) { /* keep text */ }
      var err = new Error(formatSpawnFailMessage(res.status, message, configuredId));
      err.status = res.status;
      err.code = code;
      err.machineOffline = code === 'machine_offline' || /offline or retired|RPC target missing/i.test(err.message);
      return Promise.reject(err);
    }).catch(function (e) {
      if (e && e.status != null) return Promise.reject(e);
      var fail = new Error(formatSpawnFailMessage(res.status, '', configuredId));
      fail.status = res.status;
      fail.machineOffline = true;
      return Promise.reject(fail);
    });
  }
  /**
   * #534: browser-hub preflight against GET /api/machines (online-only).
   * Auto-heal operator localStorage when exactly one runner is online.
   * Host-configured machineId is never silently remapped (wrong host paths).
   */
  function resolveSpawnMachineAgainstHub(secret, configuredId) {
    var wanted = String(configuredId || '').trim();
    if (!wanted) {
      return Promise.reject(new Error(spawnUnavailableReason() || 'spawn not configured'));
    }
    return listHubMachines(secret).then(function (machines) {
      if (!machines.length) {
        // Inventory empty/failed — still attempt spawn; error rewrite covers RPC-missing.
        return { machineId: wanted };
      }
      var hit = machines.some(function (m) { return String(m && m.id || '').trim() === wanted; });
      if (hit) return { machineId: wanted };
      var hostLocked = !!hostMachineId();
      if (!hostLocked && machines.length === 1) {
        var only = String(machines[0].id || '').trim();
        if (only) {
          setOperatorMachineId(only);
          return { machineId: only, healedFrom: wanted };
        }
      }
      var online = machines.map(function (m) {
        return machineLabel(m) + ' (' + String(m.id || '').slice(0, 8) + ')';
      }).join(', ');
      var msg = 'Spawn machine ' + wanted.slice(0, 8)
        + '… is offline or retired (not on hub /api/machines). Online now: '
        + online + '. Fix host HAPI_INLINE_MACHINE_ID or Settings → Spawn machine.';
      var err = new Error(msg);
      err.code = 'machine_offline';
      err.machineOffline = true;
      return Promise.reject(err);
    });
  }
  // #591: never PATCH / POST a durable `metadata.name` from a provisional spawn slug — that
  // stamps an intentional name that blocks hub `promptTitle` / automatic `titleSuggestion` /
  // `summary`. Leave spawn `name` unset; hub does its own first-paint stamping.
  function spawnProjectSession(secret) {
    syncEffectiveHubOrigin();
    if (!composedBaseReady()) {
      return Promise.reject(new Error(composedBaseNotReadyMessage()));
    }
    if (cfg.mode === MODE_BROWSER_HUB) {
      if (!canSpawnPerSend()) return Promise.reject(new Error(spawnUnavailableReason() || 'spawn not configured'));
      var configuredMid = resolveEffectiveMachineId();
      var hubBody = spawnHubBody();
      return resolveSpawnMachineAgainstHub(secret, configuredMid).then(function (resolved) {
        if (resolved.healedFrom) {
          toast(
            'Spawn machine remapped ' + String(resolved.healedFrom).slice(0, 8)
              + '… → ' + String(resolved.machineId).slice(0, 8) + '… (only online runner)',
            'info'
          );
        }
        return hapiPost('/api/machines/' + encodeURIComponent(resolved.machineId) + '/spawn', secret, hubBody)
          .then(function (res) {
            if (!res.ok) return rejectSpawnHttp(res, resolved.machineId);
            return readJsonResponse(res);
          });
      }).then(function (out) {
        var id = out && out.type === 'success' ? out.sessionId : (out && out.id);
        if (!id) return Promise.reject(new Error('spawn returned no session'));
        return id;
      });
    }
    return hapiPost('/operator/sessions', secret, {})
      .then(function (res) {
        if (!res.ok) return rejectSpawnHttp(res, hostMachineId() || '');
        return readJsonResponse(res);
      })
      .then(function (out) {
        if (!out || !out.id) return Promise.reject(new Error('spawn returned no session'));
        return out.id;
      });
  }
  function resolveTargetSession(secret, utterance) {
    var mode = getRoutingMode();
    if (mode === 'spawn-per-send') {
      if (!canSpawnPerSend()) {
        toast(spawnUnavailableReason() || 'Spawn per send needs a machine and working directory', 'err');
        setRoutingMode('pin');
        openSessionPicker();
        return Promise.resolve(null);
      }
      // #419: spinner while spawn POST runs — zero feedback was the dogfood failure mode.
      setBtnState('sending');
      // #591: local toast label only — never sent to the hub as a durable rename (#566 retired).
      var suggestedName = provisionalSpawnSessionName(utterance, { appId: cfg && cfg.appId });
      return spawnProjectSession(secret).then(function (id) {
        return resolveSessionLabel(secret, id).then(function (label) {
          var shown = repliesSessionLabelFallback({
            lastOutbound: label || suggestedName || lastOutboundSessionLabel,
            sessionId: id,
          });
          lastOutboundSessionLabel = shown;
          toast('Spawned: ' + shown, 'ok');
          return id;
        });
      }).catch(function (err) {
        var msg = '';
        if (err && err.message) msg = String(err.message);
        else if (err && err.status) msg = 'HTTP ' + err.status;
        else msg = String(err || 'spawn failed');
        if (/Unexpected token/i.test(msg)) {
          msg = sessionsLoadFailureCopy(err && err.status, 'non-json');
        }
        msg = formatSpawnFailMessage(err && err.status, msg, resolveEffectiveMachineId());
        // #534: machine offline / RPC-missing must be unmistakable in VR.
        if ((err && err.machineOffline) || /offline or retired|RPC target missing|machine_offline/i.test(msg)) {
          showBlockingError('Spawn failed: ' + msg);
        } else {
          toast('Spawn failed: ' + msg, 'err');
        }
        setBtnState(overlay ? 'overlay' : 'idle');
        return null;
      });
    }
    var pinned = getPinnedSession();
    // #241/#342: pin recovers via the picker when nothing is chosen (pick is under Pin).
    if (!pinned) {
      toast('Pin a project session first', 'err');
      openSessionPicker();
      return Promise.resolve(null);
    }
    // #557: do not upload to a deleted host/local pin — probe before send.
    return probePinnedSessionAlive(secret, pinned).then(function (state) {
      if (state === 'dead') {
        failClosedDeadPin();
        return null;
      }
      return pinned;
    });
  }
  /** #241/#246: block mic-press when routing cannot succeed (before the operator speaks). */
  /** #557: pin path may return a Promise (liveness probe). */
  function ensureRoutableBeforeRecord() {
    var mode = getRoutingMode();
    if (mode === 'spawn-per-send') {
      if (canSpawnPerSend()) return true;
      toast(spawnUnavailableReason() || 'Spawn per send needs a machine and working directory', 'err');
      setRoutingMode('pin');
      openSessionPicker();
      return false;
    }
    var pinned = getPinnedSession();
    if (!pinned) {
      toast('Pin a project session before recording', 'err');
      openSessionPicker();
      return false;
    }
    var secret = ensureSecret();
    if (!secret) return false;
    return probePinnedSessionAlive(secret, pinned).then(function (state) {
      if (state === 'dead') {
        failClosedDeadPin();
        return false;
      }
      return true;
    });
  }
  function stashPendingOutbound(transcript, shotDataUrl, fromMarkup) {
    pendingOutbound = {
      transcript: String(transcript || ''),
      shotDataUrl: shotDataUrl || null,
      fromMarkup: !!fromMarkup,
    };
  }
  function flushPendingOutbound(secret) {
    var pending = pendingOutbound;
    pendingOutbound = null;
    if (!pending || !(pending.transcript || '').trim()) return false;
    if (pending.fromMarkup) doSend(pending.transcript);
    else doSendFromShot(pending.transcript, pending.shotDataUrl);
    return true;
  }
  function closeToolSheet() {
    if (toolSheet) { toolSheet.remove(); toolSheet = null; }
    toolSheetStage = '';
    refreshVersionTrailUi();
  }
  // #112: even fan from (R, count, arc). Keep in sync with lib/fan-geometry.ts.
  var FAN_RADIUS_PX = 108;
  var FAN_PLATE_PX = 168;
  var FAN_ARC_START_DEG = 90;
  var FAN_ARC_END_DEG = 180;
  var FAN_TOOLS = ['sessions', 'markup', 'mic', 'settings'];
  function fanSatOffsets(radius, count, arcStartDeg, arcEndDeg, tools) {
    var out = [];
    if (count < 1) return out;
    for (var i = 0; i < count; i++) {
      var t = count === 1 ? 0 : i / (count - 1);
      var deg = arcStartDeg + t * (arcEndDeg - arcStartDeg);
      var rad = deg * Math.PI / 180;
      out.push({
        tool: tools[i],
        deg: deg,
        tx: Math.round(radius * Math.cos(rad)) || 0,
        ty: Math.round(-radius * Math.sin(rad)) || 0,
      });
    }
    return out;
  }
  function applyFanGeometry(cluster) {
    if (!cluster) return;
    cluster.style.width = FAN_PLATE_PX + 'px';
    cluster.style.height = FAN_PLATE_PX + 'px';
    var offsets = fanSatOffsets(
      FAN_RADIUS_PX, FAN_TOOLS.length, FAN_ARC_START_DEG, FAN_ARC_END_DEG, FAN_TOOLS
    );
    for (var i = 0; i < offsets.length; i++) {
      var p = offsets[i];
      var sat = cluster.querySelector('.opdock-sat[data-tool="' + p.tool + '"]');
      if (!sat) continue;
      sat.style.setProperty('--opdock-sat-tx', p.tx + 'px');
      sat.style.setProperty('--opdock-sat-ty', p.ty + 'px');
    }
  }
  function closeCluster() {
    if (!dock) return;
    dock.classList.remove('opdock--cluster-open');
    closeToolSheet();
    var btn = dock.querySelector('.opdock-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    refreshVersionTrailUi();
  }
  function openCluster() {
    if (!ready || !dock || isGateLocked()) return false;
    // #143: never fan tools behind an open sheet.
    closeToolSheet();
    var cluster = dock.querySelector('.opdock-cluster');
    applyFanGeometry(cluster);
    dock.classList.add('opdock--cluster-open');
    var btn = dock.querySelector('.opdock-btn');
    if (btn) btn.setAttribute('aria-expanded', 'true');
    refreshVersionTrailUi();
    return true;
  }
  function onHubClick() {
    if (longPressFired) { longPressFired = false; return; }
    // #143: open tool sheet → first H dismisses sheet only (no fan on that click).
    if (toolSheet) {
      closeToolSheet();
      if (dock.classList.contains('opdock--cluster-open')) closeCluster();
      return;
    }
    // #155: known-bad gate — re-open sheet; do not fan markup/mic.
    if (isGateLocked()) {
      openSecretSheet({ reason: 'rejected' });
      return;
    }
    // #271: while recording or markup open, H cancels (stop + discard) instead of toggling fan.
    if (recording || overlay) {
      cancelActiveCapture();
      return;
    }
    // #115: hub always toggles the fan (markup + mic). Mic satellite starts/stops record.
    // Click-toggle fan for all pointers — no hover-open / hover-close (#107).
    // #144: hub stays above fan hit plate (CSS z-index) so retract always works.
    if (dock.classList.contains('opdock--cluster-open')) closeCluster();
    else openCluster();
  }
  function onSatellite(tool) {
    // #271: mic/markup keep the fan open so Send (mic) and Cancel (H) stay reachable.
    if (tool === 'mic') { toggleMic(null); return; }
    if (tool === 'markup') { beginMarkup(null); return; }
    // Sheets still fold the fan — picker/settings recreate their own chrome.
    if (tool === 'settings') { closeCluster(); openSettingsSheet(); return; }
    if (tool === 'sessions') {
      // Report has no HAPI session at all.
      if (!isExecuteSurface()) { closeCluster(); return; }
      closeCluster(); openSessionPicker(); return;
    }
  }
  /**
   * #287 — "hide this for me" on every surface. Local preference, not a permission: it only
   * stops chrome rendering on this device. Re-entry is `/feedback` or `/opmic`, so nobody is
   * trapped by a tap they cannot undo.
   */
  function appendHideControl(sheet) {
    sheet.appendChild($('h3', null, 'This device'));
    var reentry = isReportSurface()
      ? ((cfg && cfg.reportKnockPath) || '/feedback')
      : '/opmic';
    sheet.appendChild($('div', 'opdock-session-meta',
      'Hiding affects this browser only. Bring it back with ' + reentry + '.'));
    var hideBtn = $('button', 'opdock-btn2 opdock-secondary', 'Hide on this device');
    hideBtn.type = 'button';
    hideBtn.addEventListener('click', function () {
      setUserHidden(true);
      closeToolSheet();
      hideDockChrome();
      toast('Hidden on this device — visit ' + reentry + ' to bring it back', 'ok');
    });
    sheet.appendChild(hideBtn);
  }

  /** Tear the dock out of the page for #287 without reloading the host app. */
  function hideDockChrome() {
    closeToolSheet();
    closeCluster();
    if (overlay) closeOverlay();
    if (dock) {
      forgetTopLayer(dock);
      dock.remove();
      dock = null;
    }
    ready = false;
  }

  function openReportSettingsSheet() {
    toolSheet = $('div', 'opdock-sheet');
    toolSheetStage = 'settings';
    toolSheet.appendChild($('h3', null, 'Feedback'));
    toolSheet.appendChild($('div', 'opdock-session-meta',
      'Draw on the page, type what should change, and it files a GitHub issue. '
      + 'No microphone, and nothing is sent to an agent.'));
    appendHideControl(toolSheet);
    toolSheet.appendChild($('h3', null, 'About'));
    var aboutRow = $('button', 'opdock-session-row');
    aboutRow.type = 'button';
    var aboutBody = $('div');
    aboutBody.appendChild($('div', 'opdock-row-title', 'About hapi-inline'));
    aboutBody.appendChild($('div', 'opdock-session-meta', 'Version ' + currentDockVersion()));
    aboutRow.appendChild(aboutBody);
    aboutRow.addEventListener('click', function () { openAboutSheet(); });
    toolSheet.appendChild(aboutRow);
    var actions = $('div', 'opdock-actions');
    var doneBtn = $('button', 'opdock-btn2 opdock-send', 'Done');
    doneBtn.type = 'button';
    doneBtn.addEventListener('click', function () { closeToolSheet(); });
    actions.appendChild(doneBtn);
    toolSheet.appendChild(actions);
    dock.appendChild(toolSheet);
  }

  function openSettingsSheet() {
    closeToolSheet();
    if (!dock) return;
    // Report settings must never render routing, spawn, hub, or the gate credential field.
    if (isReportSurface()) { openReportSettingsSheet(); return; }
    toolSheet = $('div', 'opdock-sheet');
    toolSheetStage = 'settings';
    // #249/#251: reopen once when operator prefs newly unlock spawn-per-send.
    var spawnReadyAtOpen = canSpawnPerSend();
    function refreshIfSpawnUnlocked() {
      if (!spawnReadyAtOpen && canSpawnPerSend()) openSettingsSheet();
    }
    function setQuietStatus(el, text) {
      if (el) el.textContent = text;
    }
    function makeSection(id) {
      var sec = $('section', 'opdock-settings-section');
      sec.setAttribute('data-settings-section', id);
      sec.setAttribute('data-settings-page', id);
      return sec;
    }
    // #349: multi-page Settings — chips switch one visible topic (not scroll-to-section).
    // Categories remain Routing / Credentials / Spawn / About (#342 B labels).
    var nav = $('nav', 'opdock-settings-nav');
    nav.setAttribute('role', 'tablist');
    var sectionHosts = {};
    var navChips = {};
    function showSettingsPage(id) {
      Object.keys(sectionHosts).forEach(function (key) {
        var sec = sectionHosts[key];
        var on = key === id;
        sec.hidden = !on;
        if (on) {
          sec.classList.remove('opdock-settings-section--hidden');
          sec.removeAttribute('aria-hidden');
        } else {
          sec.classList.add('opdock-settings-section--hidden');
          sec.setAttribute('aria-hidden', 'true');
        }
        var chip = navChips[key];
        if (!chip) return;
        if (on) {
          chip.classList.add('opdock-settings-nav-chip--active');
          chip.setAttribute('aria-selected', 'true');
        } else {
          chip.classList.remove('opdock-settings-nav-chip--active');
          chip.setAttribute('aria-selected', 'false');
        }
      });
    }
    ;['routing', 'credentials', 'spawn', 'about'].forEach(function (id) {
      var chip = $('button', 'opdock-settings-nav-chip', id.charAt(0).toUpperCase() + id.slice(1));
      chip.type = 'button';
      chip.setAttribute('data-settings-nav', id);
      chip.setAttribute('role', 'tab');
      chip.setAttribute('aria-selected', 'false');
      // #382: trail continues onto the About tab while Routing (or any other page) is showing.
      if (id === 'about' && isVersionUnseen()) {
        chip.appendChild($('span', 'opdock-version-dot opdock-version-dot--settings-nav opdock-version-dot--pulse'));
      }
      chip.addEventListener('click', function () { showSettingsPage(id); });
      navChips[id] = chip;
      nav.appendChild(chip);
    });
    toolSheet.appendChild(nav);

    var routingSec = makeSection('routing');
    sectionHosts.routing = routingSec;
    // #342 part A: Pin vs Spawn only — pick is a tool under Pin, not a third radio.
    // #416: Change pin is a text link beside Pin, not a fat button under the radios.
    var modes = ['pin'];
    if (canSpawnPerSend()) modes.push('spawn-per-send');
    modes.forEach(function (mode) {
      var lab = $('label');
      var inp = document.createElement('input');
      inp.type = 'radio';
      inp.name = 'opdock-routing';
      inp.value = mode;
      inp.checked = getRoutingMode() === mode;
      inp.addEventListener('change', function () {
        // Radios persist instantly (selected state is enough — #139).
        setRoutingMode(mode);
      });
      lab.appendChild(inp);
      lab.appendChild(document.createTextNode(mode === 'spawn-per-send' ? 'spawn per send' : mode));
      if (mode === 'pin') {
        var changePinLink = $('button', 'opdock-text-link', 'Change pin');
        changePinLink.type = 'button';
        changePinLink.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          openSessionPicker();
        });
        lab.appendChild(changePinLink);
      }
      routingSec.appendChild(lab);
    });
    routingSec.appendChild($('div', 'opdock-session-meta',
      'pin / spawn apply on send · Change pin opens the session list'));
    var pinnedId = getPinnedSession() || cfg.session || null;
    var pinnedLine = $('div', 'opdock-session-meta',
      'Pinned: ' + (getPinnedSessionLabel() || (pinnedId ? operatorSessionLabel(null, 'pinned') : '(none)')));
    routingSec.appendChild(pinnedLine);
    var secretForLabel = getSecret();
    if (secretForLabel && pinnedId) {
      resolvePinnedLabel(secretForLabel).then(function (label) {
        if (!toolSheet || !pinnedLine.isConnected) return;
        pinnedLine.textContent = 'Pinned: ' + (label || operatorSessionLabel(null, 'pinned'));
      });
    } else if (pinnedId && hostSessionName()) {
      pinnedLine.textContent = 'Pinned: ' + hostSessionName();
    }

    var hubInp = null;
    var hubMeta = null;
    var hubStatus = null;
    if (cfg.mode === MODE_BROWSER_HUB) {
      hubMeta = $('div', 'opdock-session-meta', 'Calling: ' + hubOriginDisplayLabel());
      routingSec.appendChild(hubMeta);
      hubInp = document.createElement('input');
      hubInp.type = 'url';
      hubInp.className = 'opdock-secret-input';
      hubInp.setAttribute('autocomplete', 'off');
      hubInp.placeholder = 'https://your-hub.tailnet.ts.net';
      hubInp.value = getHubOriginOverride() || normalizeHubOrigin(cfg._configHubOrigin) || '';
      routingSec.appendChild(hubInp);
      hubStatus = $('div', 'opdock-session-meta',
        'Saved on this device when you leave the field · site must be allowed in hub CORS');
      routingSec.appendChild(hubStatus);
      function persistHubQuiet() {
        var hub = normalizeHubOrigin(hubInp.value || '');
        if (!hub) {
          setQuietStatus(hubStatus, 'Enter your hub HTTPS origin');
          return;
        }
        if (!isHttpsHubBase(hub)) {
          setQuietStatus(hubStatus, 'Hub URL needs https://…');
          return;
        }
        var prev = syncEffectiveHubOrigin();
        if (hub === prev) {
          setQuietStatus(hubStatus, 'Calling: ' + hubOriginDisplayLabel());
          if (hubMeta) hubMeta.textContent = 'Calling: ' + hubOriginDisplayLabel();
          return;
        }
        // Quiet path — no toast (#251). Credential still probes the hub explicitly.
        setHubOriginOverride(hub);
        syncEffectiveHubOrigin();
        if (hubMeta) hubMeta.textContent = 'Calling: ' + hubOriginDisplayLabel();
        setQuietStatus(hubStatus, cfg.sttUrl
          ? 'Hub saved on this device (voice → hub STT)'
          : 'Hub saved on this device');
        if (getSecret()) setGateLocked(false);
      }
      hubInp.addEventListener('change', persistHubQuiet);
      hubInp.addEventListener('blur', persistHubQuiet);
    }
    toolSheet.appendChild(routingSec);

    var credSec = makeSection('credentials');
    sectionHosts.credentials = credSec;
    var secInp = document.createElement('input');
    secInp.type = 'password';
    secInp.className = 'opdock-secret-input';
    secInp.setAttribute('autocomplete', 'off');
    secInp.placeholder = cfg.mode === MODE_BROWSER_HUB
      ? (getSecret() ? 'Saved — paste to replace token/JWT' : 'Paste HAPI CLI token or JWT')
      : (getSecret() ? 'Saved — paste to replace' : 'Paste gate secret');
    credSec.appendChild(secInp);
    // #251: credential is the only prefs field that round-trips — action lives beside it.
    var hasSecret = !!getSecret();
    var secBtn = $('button', 'opdock-btn2 opdock-secondary', hasSecret ? 'Update secret' : 'Save secret');
    secBtn.addEventListener('click', function () { saveProbedSecret(secInp.value, secBtn, hubInp); });
    credSec.appendChild(secBtn);
    credSec.appendChild($('div', 'opdock-session-meta',
      'Probes your hub — keep an explicit save for this one'));
    toolSheet.appendChild(credSec);

    var spawnSec = makeSection('spawn');
    sectionHosts.spawn = spawnSec;
    spawnSec.appendChild($('div', 'opdock-session-meta',
      'Spawn per send starts a new HAPI session on every send. This tab is the machine and working directory those sessions land on.'));
    if (!canSpawnPerSend() && cfg.mode === MODE_BROWSER_HUB) {
      spawnSec.appendChild($('div', 'opdock-session-meta',
        spawnUnavailableReason() || 'Spawn per send needs a machine and working directory below'));
    } else if (!canSpawnPerSend()) {
      spawnSec.appendChild($('div', 'opdock-session-meta',
        spawnUnavailableReason() || 'Spawn per send unavailable on this host'));
    }
    var machineSelect = null;
    var dirInp = null;
    var spawnStatus = null;
    if (cfg.mode === MODE_BROWSER_HUB) {
      // #249/#251: operator picks machine + directory; persist on change/blur (no Save button).
      var hostMid = hostMachineId();
      var hostDir = hostSpawnDirectory();
      if (hostMid) {
        spawnSec.appendChild($('div', 'opdock-session-meta', 'Machine: host ' + hostMid.slice(0, 8) + '…'));
      } else {
        spawnSec.appendChild($('div', 'opdock-session-meta', 'Machine (from your hub)'));
        machineSelect = document.createElement('select');
        machineSelect.className = 'opdock-secret-input';
        machineSelect.appendChild(document.createElement('option')).textContent = 'Loading machines…';
        spawnSec.appendChild(machineSelect);
      }
      if (hostDir) {
        spawnSec.appendChild($('div', 'opdock-session-meta', 'Working directory: host-configured'));
      } else {
        spawnSec.appendChild($('div', 'opdock-session-meta', 'Working directory (on that machine)'));
        dirInp = document.createElement('input');
        dirInp.type = 'text';
        dirInp.className = 'opdock-secret-input';
        dirInp.setAttribute('autocomplete', 'off');
        dirInp.setAttribute('autocapitalize', 'off');
        dirInp.placeholder = '/home/you/coding/my-app';
        dirInp.value = getOperatorSpawnDirectory();
        spawnSec.appendChild(dirInp);
      }
      if (!hostMid || !hostDir) {
        spawnStatus = $('div', 'opdock-session-meta',
          'Saved on this device as you change them — same idea as your hub URL');
        spawnSec.appendChild(spawnStatus);
      }
      if (machineSelect) {
        machineSelect.addEventListener('change', function () {
          var mid = (machineSelect.value || '').trim();
          setOperatorMachineId(mid);
          setQuietStatus(spawnStatus, mid
            ? 'Machine saved on this device'
            : 'Pick a machine when the list is ready');
          refreshIfSpawnUnlocked();
        });
        var secretForMachines = getSecret();
        if (secretForMachines) {
          listHubMachines(secretForMachines).then(function (machines) {
            if (!toolSheet || !machineSelect.isConnected) return;
            machineSelect.textContent = '';
            if (!machines.length) {
              var empty = document.createElement('option');
              empty.value = '';
              empty.textContent = 'No online machines on this hub';
              machineSelect.appendChild(empty);
              return;
            }
            // Auto-select when exactly one (#249).
            var current = getOperatorMachineId();
            if (machines.length === 1 && !current) {
              setOperatorMachineId(machines[0].id);
              current = machines[0].id;
              setQuietStatus(spawnStatus, 'Machine saved on this device');
              refreshIfSpawnUnlocked();
            }
            if (machines.length > 1) {
              var placeholder = document.createElement('option');
              placeholder.value = '';
              placeholder.textContent = 'Select a machine…';
              if (!current) placeholder.selected = true;
              machineSelect.appendChild(placeholder);
            }
            machines.forEach(function (m) {
              var opt = document.createElement('option');
              opt.value = m.id;
              opt.textContent = machineLabel(m);
              if (m.id === current) opt.selected = true;
              machineSelect.appendChild(opt);
            });
          });
        } else {
          machineSelect.textContent = '';
          var needCred = document.createElement('option');
          needCred.value = '';
          needCred.textContent = 'Save credential in Credentials first to list machines';
          machineSelect.appendChild(needCred);
        }
      }
      if (dirInp) {
        function persistSpawnDirectory() {
          var dir = (dirInp.value || '').trim();
          setOperatorSpawnDirectory(dir);
          setQuietStatus(spawnStatus, dir
            ? 'Working directory saved on this device'
            : 'Enter a working directory on that machine');
          refreshIfSpawnUnlocked();
        }
        dirInp.addEventListener('change', persistSpawnDirectory);
        dirInp.addEventListener('blur', persistSpawnDirectory);
      }
      // #260: agent + yolo — visible, operator-overridable; hub-default can ignore deployment.
      var agentProv = $('div', 'opdock-session-meta', '');
      function refreshAgentProv() {
        var eff = resolveEffectiveSpawnAgent();
        agentProv.textContent = 'Agent: ' + (eff || '(hub default)') + ' — ' + spawnAgentProvenance();
      }
      spawnSec.appendChild($('div', 'opdock-session-meta', 'Agent (spawn flavor)'));
      var agentSelect = document.createElement('select');
      agentSelect.className = 'opdock-secret-input';
      var agentHubOpt = document.createElement('option');
      agentHubOpt.value = '__hub__';
      agentHubOpt.textContent = hostSpawnAgent()
        ? 'Use hub default (ignore deployment)'
        : 'Use hub default';
      agentSelect.appendChild(agentHubOpt);
      SPAWN_AGENT_CHOICES.forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a;
        opt.textContent = a;
        agentSelect.appendChild(opt);
      });
      var agentOp = getOperatorSpawnAgent();
      if (agentOp === '__hub__') agentSelect.value = '__hub__';
      else if (agentOp) agentSelect.value = agentOp;
      else if (hostSpawnAgent()) agentSelect.value = hostSpawnAgent();
      else agentSelect.value = '__hub__';
      agentSelect.addEventListener('change', function () {
        setOperatorSpawnAgent(agentSelect.value);
        refreshAgentProv();
      });
      spawnSec.appendChild(agentSelect);
      refreshAgentProv();
      spawnSec.appendChild(agentProv);

      var yoloProv = $('div', 'opdock-session-meta', '');
      function refreshYoloProv() {
        var eff = resolveEffectiveSpawnYolo();
        var shown = eff === true ? 'on' : (eff === false ? 'off' : '(hub default)');
        yoloProv.textContent = 'Yolo: ' + shown + ' — ' + spawnYoloProvenance();
      }
      spawnSec.appendChild($('div', 'opdock-session-meta', 'Yolo (unattended tools)'));
      var yoloSelect = document.createElement('select');
      yoloSelect.className = 'opdock-secret-input';
      ;[
        { v: '__hub__', t: (cfg && cfg._hostSpawnYoloSet) ? 'Use hub default (ignore deployment)' : 'Use hub default' },
        { v: '1', t: 'On' },
        { v: '0', t: 'Off' },
      ].forEach(function (row) {
        var opt = document.createElement('option');
        opt.value = row.v;
        opt.textContent = row.t;
        yoloSelect.appendChild(opt);
      });
      var yoloOp = getOperatorSpawnYolo();
      if (yoloOp === '__hub__' || yoloOp === '1' || yoloOp === '0') yoloSelect.value = yoloOp;
      else if (cfg && cfg._hostSpawnYoloSet) yoloSelect.value = cfg.spawnYolo !== false ? '1' : '0';
      else yoloSelect.value = '__hub__';
      yoloSelect.addEventListener('change', function () {
        setOperatorSpawnYolo(yoloSelect.value);
        refreshYoloProv();
      });
      spawnSec.appendChild(yoloSelect);
      refreshYoloProv();
      spawnSec.appendChild(yoloProv);
    } else {
      spawnSec.appendChild($('div', 'opdock-session-meta',
        'Spawn defaults are host-configured on this proxy deployment'));
    }
    toolSheet.appendChild(spawnSec);

    var aboutSec = makeSection('about');
    sectionHosts.about = aboutSec;
    appendAboutPageBody(aboutSec);
    appendHideControl(aboutSec);
    toolSheet.appendChild(aboutSec);
    showSettingsPage('routing');
    // #139/#251: Done alone in the footer (primary dismiss).
    var actions = $('div', 'opdock-actions');
    var doneBtn = $('button', 'opdock-btn2 opdock-send', 'Done');
    doneBtn.addEventListener('click', function () { closeToolSheet(); });
    actions.appendChild(doneBtn);
    toolSheet.appendChild(actions);
    dock.appendChild(toolSheet);
    refreshVersionTrailUi();
  }

  function stripMarkdownLinks(text) {
    return String(text || '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  }
  function parseBundledChangelog(markdown) {
    var lines = String(markdown || '').split(/\r?\n/);
    var entries = [];
    var entry = null;
    var section = '';
    function pushEntry() {
      if (!entry) return;
      if (entry.notes.length) entries.push(entry);
      entry = null;
      section = '';
    }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i] || '';
      var head = line.match(/^##\s+\[?v?(\d+\.\d+\.\d+[^\]\s]*)/i);
      if (head) {
        pushEntry();
        var dateM = line.match(/\((\d{4}-\d{2}-\d{2})\)\s*$/);
        entry = { version: head[1], notes: [], date: dateM ? dateM[1] : '' };
        continue;
      }
      if (!entry) continue;
      var sec = line.match(/^###\s+(.+?)\s*$/);
      if (sec) {
        section = stripMarkdownLinks(sec[1]).trim();
        continue;
      }
      var bullet = line.match(/^\s*[*-]\s+(.*\S)\s*$/);
      if (bullet) {
        var txt = stripMarkdownLinks(bullet[1]).replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        entry.notes.push(section ? (section + ': ' + txt) : txt);
      }
    }
    pushEntry();
    return entries.slice(0, 16);
  }
  /* BEGIN GENERATED bundled-changelog */
  var BUNDLED_CHANGELOG_FALLBACK = "## [0.26.0](https://github.com/heavygee/hapi-inline/compare/v0.25.0...v0.26.0) (2026-12-20)\n\n\n### Features\n\n* **consumer-verify:** check config build against --expect-tag ([#608](https://github.com/heavygee/hapi-inline/issues/608)) ([d0d1ccf](https://github.com/heavygee/hapi-inline/commit/d0d1ccf9d03e220efe64aaefa96e6648e69ded0d)), closes [#606](https://github.com/heavygee/hapi-inline/issues/606)\n\n\n### Bug Fixes\n\n* **dock:** Compose spawn-per-send stops stamping durable provisional name ([#610](https://github.com/heavygee/hapi-inline/issues/610)) ([b7acf48](https://github.com/heavygee/hapi-inline/commit/b7acf481c77926c9b9bfebaac926c0e1533ce8bd)), closes [#605](https://github.com/heavygee/hapi-inline/issues/605)\n\n## [0.25.0](https://github.com/heavygee/hapi-inline/compare/v0.24.0...v0.25.0) (2026-12-20)\n\n\n### Features\n\n* **dock:** unmistakable live-STT state affordance + RecognitionService queries ([#598](https://github.com/heavygee/hapi-inline/issues/598)) ([295f833](https://github.com/heavygee/hapi-inline/commit/295f8336e0ce2a8e29c90578b52446f321069683))\n\n\n### Bug Fixes\n\n* **dock:** stop durable provisional name from blocking hub title pipe ([#592](https://github.com/heavygee/hapi-inline/issues/592)) ([44c88dc](https://github.com/heavygee/hapi-inline/commit/44c88dc44bcc948f0607d2c50950ecb7aa1bb792)), closes [#591](https://github.com/heavygee/hapi-inline/issues/591)\n\n\n### Continuous Integration\n\n* **android:** Maven mirror and persistent Gradle cache ([#585](https://github.com/heavygee/hapi-inline/issues/585)) ([#587](https://github.com/heavygee/hapi-inline/issues/587)) ([782a640](https://github.com/heavygee/hapi-inline/commit/782a640ce4756f773d643b7bbedd1c334e10ef69))\n\n## [0.24.0](https://github.com/heavygee/hapi-inline/compare/v0.23.1...v0.24.0) (2026-11-28)\n\n\n### Features\n\n* **dock:** chromeMode for overlay replies--min hit routing ([#581](https://github.com/heavygee/hapi-inline/issues/581)) ([1d04919](https://github.com/heavygee/hapi-inline/commit/1d049195597b0601a956b0810152ae6caccb8e8f)), closes [#580](https://github.com/heavygee/hapi-inline/issues/580)\n\n## [0.23.1](https://github.com/heavygee/hapi-inline/compare/v0.23.0...v0.23.1) (2026-11-18)\n\n\n### Bug Fixes\n\n* **dock:** stop sticky 8-char hub id in replies chrome ([#576](https://github.com/heavygee/hapi-inline/issues/576)) ([dad1f3a](https://github.com/heavygee/hapi-inline/commit/dad1f3a279381e4951981f44cfc30de84cd6be13)), closes [#575](https://github.com/heavygee/hapi-inline/issues/575)\n\n## [0.23.0](https://github.com/heavygee/hapi-inline/compare/v0.22.4...v0.23.0) (2026-11-09)\n\n\n### Features\n\n* provisional short title on opmic spawn-per-send ([#567](https://github.com/heavygee/hapi-inline/issues/567)) ([6e041fe](https://github.com/heavygee/hapi-inline/commit/6e041fe2716862c994dc486d3bf370af04710d38)), closes [#566](https://github.com/heavygee/hapi-inline/issues/566)\n\n\n### Bug Fixes\n\n* **dock:** Android mic pendingShot uses PixelCopy, refuses near-black ([#570](https://github.com/heavygee/hapi-inline/issues/570)) ([900f994](https://github.com/heavygee/hapi-inline/commit/900f9944cc2f9acafeed4804ac073644703719ee)), closes [#569](https://github.com/heavygee/hapi-inline/issues/569)\n\n## [0.22.4](https://github.com/heavygee/hapi-inline/compare/v0.22.3...v0.22.4) (2026-10-27)\n\n\n### Bug Fixes\n\n* **dock:** fail closed on deleted pin session ([#558](https://github.com/heavygee/hapi-inline/issues/558)) ([e7abbf9](https://github.com/heavygee/hapi-inline/commit/e7abbf973abad004ac36335fb430f059ecae1990)), closes [#557](https://github.com/heavygee/hapi-inline/issues/557)\n\n\n### Documentation\n\n* remove mic-FAB exception; host shapes by technology ([#553](https://github.com/heavygee/hapi-inline/issues/553)) ([f913726](https://github.com/heavygee/hapi-inline/commit/f913726605bee5309416bb94e8bbdbba3ca761c2))\n\n## [0.22.3](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.22.2...v0.22.3) (2026-10-17)\n\n\n### Bug Fixes\n\n* **dock:** clear Send busy before native dismiss ([#531](https://github.com/Heavygee-Projects/hapi-inline/issues/531)) ([76999cb](https://github.com/Heavygee-Projects/hapi-inline/commit/76999cb92db99f67400eb06cff583a567c6f2def))\n* **dock:** fail closed on stale spawn machineId ([#535](https://github.com/Heavygee-Projects/hapi-inline/issues/535)) ([0f5a5cf](https://github.com/Heavygee-Projects/hapi-inline/commit/0f5a5cfcdd00fcb75114b8f3102b075bd28691ab))\n* **dock:** spinner on Send/mic until replies open ([#528](https://github.com/Heavygee-Projects/hapi-inline/issues/528)) ([985ee42](https://github.com/Heavygee-Projects/hapi-inline/commit/985ee429d1742cd408312fa2a401cdc9eca02ad6)), closes [#527](https://github.com/Heavygee-Projects/hapi-inline/issues/527)\n* **dock:** sweep orphan opdock-send--busy on clear ([#533](https://github.com/Heavygee-Projects/hapi-inline/issues/533)) ([886f453](https://github.com/Heavygee-Projects/hapi-inline/commit/886f45320084ffccd826a747fa56862a7968beb9))\n\n## [0.22.2](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.22.1...v0.22.2) (2026-10-14)\n\n\n### Bug Fixes\n\n* **dock:** clear CodeQL xss-through-dom on location.assign ([#514](https://github.com/Heavygee-Projects/hapi-inline/issues/514)) ([#516](https://github.com/Heavygee-Projects/hapi-inline/issues/516)) ([7eeae37](https://github.com/Heavygee-Projects/hapi-inline/commit/7eeae37c818f7a4d37c6e29ddbb2ed31e487d1c3))\n\n## [0.22.1](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.22.0...v0.22.1) (2026-10-14)\n\n\n### Bug Fixes\n\n* consumer-verify main guard through symlinks ([#507](https://github.com/Heavygee-Projects/hapi-inline/issues/507)) ([5ea33f7](https://github.com/Heavygee-Projects/hapi-inline/commit/5ea33f7c1a25fa350eb05a2385f8d7494c6dfce0)), closes [#506](https://github.com/Heavygee-Projects/hapi-inline/issues/506)\n* **dock:** harden Open in HAPI location.assign for CodeQL XSS ([#508](https://github.com/Heavygee-Projects/hapi-inline/issues/508)) ([1392e22](https://github.com/Heavygee-Projects/hapi-inline/commit/1392e223cc12ff249dee7bc7b025f4e0bce1f41f)), closes [#503](https://github.com/Heavygee-Projects/hapi-inline/issues/503)\n\n## [0.22.0](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.21.0...v0.22.0) (2026-10-14)\n\n\n### Features\n\n* **dock:** Open in HAPI control on replies header ([#499](https://github.com/Heavygee-Projects/hapi-inline/issues/499)) ([6ef8b10](https://github.com/Heavygee-Projects/hapi-inline/commit/6ef8b10e8738a0812cce865acc3832cdba1becdb))\n\n\n### Bug Fixes\n\n* **dock:** refresh replies title; never strand on New session ([#500](https://github.com/Heavygee-Projects/hapi-inline/issues/500)) ([6471f84](https://github.com/Heavygee-Projects/hapi-inline/commit/6471f84c33cf569c2eef0c13d68d8d68102f46e6))\n\n## [0.21.0](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.20.2...v0.21.0) (2026-10-13)\n\n\n### Features\n\n* **dock:** search filter on Project Sessions picker ([#493](https://github.com/Heavygee-Projects/hapi-inline/issues/493)) ([29c1654](https://github.com/Heavygee-Projects/hapi-inline/commit/29c1654d4139f5b25b53e8f25208a13197fcfb4f)), closes [#492](https://github.com/Heavygee-Projects/hapi-inline/issues/492)\n\n## [0.20.2](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.20.1...v0.20.2) (2026-10-12)\n\n\n### Bug Fixes\n\n* **android:** remint Compose hub JWT before exp and on STT 401 ([#489](https://github.com/Heavygee-Projects/hapi-inline/issues/489)) ([24741f0](https://github.com/Heavygee-Projects/hapi-inline/commit/24741f0985946b1e17bcae749b8764f9b75c6190)), closes [#488](https://github.com/Heavygee-Projects/hapi-inline/issues/488)\n\n\n### Documentation\n\n* remat tiers R/B/O and batch flush (--due) ([#485](https://github.com/Heavygee-Projects/hapi-inline/issues/485)) ([48669a4](https://github.com/Heavygee-Projects/hapi-inline/commit/48669a48f5c1ef894377e21316fd8af800722294))\n\n## [0.20.1](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.20.0...v0.20.1) (2026-10-12)\n\n\n### Bug Fixes\n\n* **dock:** route markup through AndroidOperator.requestMarkupCapture ([#474](https://github.com/Heavygee-Projects/hapi-inline/issues/474)) ([2c8e191](https://github.com/Heavygee-Projects/hapi-inline/commit/2c8e19172cf339fe317297cbd6830b1f447f6c60)), closes [#473](https://github.com/Heavygee-Projects/hapi-inline/issues/473)\n\n## [0.20.0](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.19.6...v0.20.0) (2026-10-12)\n\n\n### Features\n\n* **dock:** mic on replies interrupt composer ([#466](https://github.com/Heavygee-Projects/hapi-inline/issues/466)) ([#467](https://github.com/Heavygee-Projects/hapi-inline/issues/467)) ([5f42620](https://github.com/Heavygee-Projects/hapi-inline/commit/5f42620305d961d2787fb69eb267fa816c292ca3))\n\n## [0.19.6](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.19.5...v0.19.6) (2026-10-12)\n\n\n### Documentation\n\n* hubJwtProvider / getHubJwt must be hub JWT ([#460](https://github.com/Heavygee-Projects/hapi-inline/issues/460)) ([#461](https://github.com/Heavygee-Projects/hapi-inline/issues/461)) ([2e3d17c](https://github.com/Heavygee-Projects/hapi-inline/commit/2e3d17cfe4eabce680203c1ee096a3499f75ab08))\n\n## [0.19.5](https://github.com/Heavygee-Projects/hapi-inline/compare/v0.19.4...v0.19.5) (2026-10-12)\n\n\n### Bug Fixes\n\n* **compose:** derive browser-hub STT when sttUrl is null ([#453](https://github.com/Heavygee-Projects/hapi-inline/issues/453)) ([7d51a9c](https://github.com/Heavygee-Projects/hapi-inline/commit/7d51a9c2e6a18e180ce7dcbca7a0c4112973422a))\n\n\n### Documentation\n\n* dock-spawned sessions are workers, not nested routers ([#443](https://github.com/Heavygee-Projects/hapi-inline/issues/443)) ([6337c9e](https://github.com/Heavygee-Projects/hapi-inline/commit/6337c9e0a1d54ae67a3ea122b16b007bc5f677b5)), closes [#442](https://github.com/Heavygee-Projects/hapi-inline/issues/442)\n";
  /* END GENERATED bundled-changelog */
  function loadBundledChangelog() {
    if (bundledChangelogPromise) return bundledChangelogPromise;
    var url = (cfg && cfg.changelogUrl) ? String(cfg.changelogUrl) : '/CHANGELOG.md';
    bundledChangelogPromise = fetch(url, {
      headers: { 'Accept': 'text/markdown, text/plain, */*' },
      cache: 'no-store',
    }).then(function (res) {
      if (!res.ok) throw new Error('changelog ' + res.status);
      return res.text();
    }).then(function (raw) {
      var parsed = parseBundledChangelog(raw);
      if (parsed.length) return { entries: parsed, source: 'host' };
      return { entries: parseBundledChangelog(BUNDLED_CHANGELOG_FALLBACK), source: 'embedded' };
    }).catch(function () {
      return { entries: parseBundledChangelog(BUNDLED_CHANGELOG_FALLBACK), source: 'embedded' };
    });
    return bundledChangelogPromise;
  }
  function changelogDateFromText(text) {
    var m = String(text || '').match(/\((\d{4}-\d{2}-\d{2})\)/);
    return m ? m[1] : '';
  }
  function aboutLastUpdatedLine(date) {
    var ver = currentDockVersion() || '(unknown)';
    var shown = date || changelogDateFromText(BUNDLED_CHANGELOG_FALLBACK);
    return 'Last updated: v' + String(ver).replace(/^v/, '')
      + (shown ? ' · ' + shown : '')
      + ' (tag / _version / changelog date)';
  }
  function aboutModeLabel() {
    return cfg && cfg.mode === MODE_BROWSER_HUB ? 'browser-hub' : 'proxy';
  }
  function appendAboutPageBody(host) {
    host.appendChild($('div', 'opdock-session-meta',
      'The operator dock is the H hub on this page: markup, voice, and send into HAPI sessions.'));
    host.appendChild($('div', 'opdock-session-meta',
      'It ships as the hapi-inline package from HeavyGee Projects.'));
    host.appendChild($('div', 'opdock-session-meta', 'Version: ' + (currentDockVersion() || '(unknown)')));
    var updatedLine = $('div', 'opdock-session-meta', aboutLastUpdatedLine());
    host.appendChild(updatedLine);
    host.appendChild($('div', 'opdock-session-meta', 'Mode: ' + aboutModeLabel()));
    host.appendChild($('div', 'opdock-session-meta', 'Hub: ' + aboutHubSummary()));
    host.appendChild($('div', 'opdock-session-meta', 'STT: ' + aboutSttSummary()));
    host.appendChild($('div', 'opdock-session-meta', 'Routing: ' + getRoutingMode()));
    host.appendChild($('div', 'opdock-session-meta', 'Credits: hapi-inline by HeavyGee Projects'));
    // #419: paste-along recent composed ops (mode, hapiProxy, URL, status, content-type).
    host.appendChild($('div', 'opdock-row-title', 'Recent dock ops'));
    host.appendChild($('div', 'opdock-session-meta',
      'Last ' + DOCK_OP_LOG_MAX + ' composed fetches — copy for bug reports'));
    var opPre = document.createElement('pre');
    opPre.className = 'opdock-session-meta';
    opPre.style.cssText = 'white-space:pre-wrap;word-break:break-word;max-height:12em;overflow:auto;font-size:11px;';
    opPre.textContent = formatDockOpLog();
    host.appendChild(opPre);
    var copyOps = $('button', 'opdock-btn2 opdock-secondary', 'Copy ops');
    copyOps.type = 'button';
    copyOps.addEventListener('click', function () {
      var text = formatDockOpLog();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          toast('Copied dock ops', 'ok');
        }).catch(function () {
          toast('Copy failed — select the ops text manually', 'err');
        });
      } else {
        toast('Clipboard unavailable — select the ops text manually', 'err');
      }
    });
    host.appendChild(copyOps);
    var changelogTitle = $('div', 'opdock-row-title');
    changelogTitle.appendChild($('span', null, 'Release notes'));
    if (isVersionUnseen()) {
      changelogTitle.appendChild($('span',
        'opdock-version-dot opdock-version-dot--about opdock-version-dot--changelog opdock-version-dot--pulse'));
    }
    host.appendChild(changelogTitle);
    var sourceMeta = $('div', 'opdock-session-meta', 'Loading release notes…');
    host.appendChild(sourceMeta);
    var list = $('div', 'opdock-changelog');
    list.appendChild($('div', 'opdock-session-meta', 'Loading…'));
    host.appendChild(list);
    loadBundledChangelog().then(function (result) {
      if (!list.isConnected) return;
      var source = result && result.source;
      var entries = result && result.entries ? result.entries : [];
      sourceMeta.textContent = source === 'host'
        ? 'Release notes from host CHANGELOG.md'
        : 'Embedded notes from this dock tag (host CHANGELOG.md not served)';
      var date = (entries[0] && entries[0].date) || changelogDateFromText(BUNDLED_CHANGELOG_FALLBACK);
      updatedLine.textContent = aboutLastUpdatedLine(date);
      renderChangelogList(list, entries);
    }).catch(function () {
      if (!list.isConnected) return;
      sourceMeta.textContent = 'Could not load release notes.';
      list.textContent = '';
      list.appendChild($('div', 'opdock-session-meta', 'Could not load bundled release notes.'));
    });
    if (isVersionUnseen()) {
      var dismissBtn = $('button', 'opdock-btn2 opdock-secondary', 'Dismiss update');
      dismissBtn.type = 'button';
      dismissBtn.addEventListener('click', function () {
        markCurrentVersionSeen();
        refreshVersionTrailUi();
        dismissBtn.remove();
      });
      host.appendChild(dismissBtn);
    }
  }
  function aboutHubSummary() {
    if (cfg && cfg.mode === MODE_BROWSER_HUB) return hasValidHubOrigin() ? 'present' : 'not set';
    syncEffectiveHubOrigin();
    return (cfg && cfg.hapiProxy) ? ('same-origin ' + cfg.hapiProxy) : 'proxy path empty';
  }
  function aboutSttSummary() {
    syncEffectiveHubOrigin();
    return cfg && cfg.sttUrl ? 'enabled' : 'not configured';
  }
  function renderChangelogList(host, entries) {
    host.textContent = '';
    if (!entries.length) {
      host.appendChild($('div', 'opdock-session-meta', 'No bundled release notes were found.'));
      return;
    }
    entries.forEach(function (entry) {
      host.appendChild($('h3', null, 'v' + entry.version));
      var list = $('ul', 'opdock-changelog-list');
      entry.notes.slice(0, 8).forEach(function (note) {
        list.appendChild($('li', null, note));
      });
      host.appendChild(list);
    });
  }
  function openAboutSheet() {
    closeToolSheet();
    if (!dock) return;
    toolSheet = $('div', 'opdock-sheet');
    toolSheetStage = 'about';
    appendAboutPageBody(toolSheet);
    var actions = $('div', 'opdock-actions');
    var backBtn = $('button', 'opdock-btn2 opdock-secondary', 'Back');
    backBtn.addEventListener('click', function () { openSettingsSheet(); });
    actions.appendChild(backBtn);
    var doneBtn = $('button', 'opdock-btn2 opdock-send', 'Done');
    doneBtn.addEventListener('click', function () { closeToolSheet(); });
    actions.appendChild(doneBtn);
    toolSheet.appendChild(actions);
    dock.appendChild(toolSheet);
    refreshVersionTrailUi();
  }
  function openChangelogSheet() {
    closeToolSheet();
    if (!dock) return;
    toolSheet = $('div', 'opdock-sheet');
    toolSheetStage = 'changelog';
    // Opening changelog marks the current version as seen.
    markCurrentVersionSeen();
    toolSheet.appendChild($('h3', null, 'Changelog'));
    var sourceMeta = $('div', 'opdock-session-meta', 'Loading release notes…');
    toolSheet.appendChild(sourceMeta);
    var list = $('div', 'opdock-changelog');
    list.appendChild($('div', 'opdock-session-meta', 'Loading…'));
    toolSheet.appendChild(list);
    var actions = $('div', 'opdock-actions');
    var backBtn = $('button', 'opdock-btn2 opdock-secondary', 'Back');
    backBtn.addEventListener('click', function () { openAboutSheet(); });
    actions.appendChild(backBtn);
    var doneBtn = $('button', 'opdock-btn2 opdock-send', 'Done');
    doneBtn.addEventListener('click', function () {
      markCurrentVersionSeen();
      closeToolSheet();
    });
    actions.appendChild(doneBtn);
    toolSheet.appendChild(actions);
    dock.appendChild(toolSheet);
    refreshVersionTrailUi();
    loadBundledChangelog().then(function (result) {
      if (!toolSheet || !list.isConnected) return;
      var source = result && result.source;
      var entries = result && result.entries ? result.entries : [];
      sourceMeta.textContent = source === 'host'
        ? 'Release notes from host CHANGELOG.md'
        : 'Embedded notes from this dock tag (host CHANGELOG.md not served)';
      renderChangelogList(list, entries);
    }).catch(function () {
      if (!toolSheet || !list.isConnected) return;
      sourceMeta.textContent = 'Could not load release notes.';
      list.textContent = '';
      list.appendChild($('div', 'opdock-session-meta', 'Could not load bundled release notes.'));
    });
  }
  /** #492: client-side Project Sessions filter — name/flavor contains, id prefix. */
  function sessionPickerMatches(s, query) {
    var q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    if (!s) return false;
    var name = String(s.name || '').toLowerCase();
    var flavor = String(s.flavor || '').toLowerCase();
    var id = String(s.id || '').toLowerCase();
    if (name.indexOf(q) !== -1) return true;
    if (flavor && flavor.indexOf(q) !== -1) return true;
    if (id.indexOf(q) === 0) return true;
    return false;
  }
  function openSessionPicker() {
    closeToolSheet();
    if (!dock) return;
    var secret = ensureSecret();
    if (!secret) return;
    toolSheet = $('div', 'opdock-sheet');
    toolSheetStage = 'sessions';
    toolSheet.appendChild($('h3', null, 'Project sessions'));
    // #492: type-to-filter above the session rows (Quest / long hubs).
    var filterInp = document.createElement('input');
    filterInp.type = 'search';
    filterInp.className = 'opdock-session-filter';
    filterInp.placeholder = 'Filter sessions…';
    filterInp.setAttribute('aria-label', 'Filter sessions');
    filterInp.autocomplete = 'off';
    toolSheet.appendChild(filterInp);
    var list = $('div');
    list.appendChild($('div', 'opdock-session-meta', 'Loading…'));
    toolSheet.appendChild(list);
    var actions = $('div', 'opdock-actions');
    var doneBtn = $('button', 'opdock-btn2 opdock-send', 'Done');
    doneBtn.addEventListener('click', function () { closeToolSheet(); });
    actions.appendChild(doneBtn);
    toolSheet.appendChild(actions);
    dock.appendChild(toolSheet);
    refreshVersionTrailUi();
    try { filterInp.focus(); } catch (eFocus) {}
    var allSessions = null;
    function renderSessionRows(visible) {
      list.textContent = '';
      if (!visible.length) {
        // #326: empty-project copy only on successful zero sessions (not filter misses).
        var emptyCopy = (allSessions && allSessions.length)
          ? 'No matching sessions.'
          : (cfg.projectPath ? 'No sessions for this project.' : 'No sessions on this hub.');
        list.appendChild($('div', 'opdock-session-meta', emptyCopy));
        return;
      }
      var current = getPinnedSession();
      visible.forEach(function (s) {
        var row = $('button', 'opdock-session-row' + (s.id === current ? ' opdock-session-row--on' : ''));
        var unread = $('span', 'opdock-unread-dot');
        if (!s.unread) unread.hidden = true;
        row.appendChild(unread);
        var body = $('div');
        var title = operatorSessionLabel(s.name, 'picker');
        var titleEl = $('div', null, title);
        body.appendChild(titleEl);
        var meta = (s.active ? 'active' : 'idle') + (s.flavor ? ' · ' + s.flavor : '');
        if (s.updatedAt) meta += ' · ' + new Date(s.updatedAt).toLocaleString();
        body.appendChild($('div', 'opdock-session-meta', meta));
        row.appendChild(body);
        row.addEventListener('click', function () {
          setPinnedSession(s.id, operatorSessionLabel(s.name, 'picker'));
          cfg.session = s.id;
          closeToolSheet();
          closeCluster();
          // #241: complete a deferred send (transcript kept) instead of forcing a re-speak.
          if (flushPendingOutbound(secret)) return;
          openReplies(secret, s.id);
        });
        list.appendChild(row);
      });
    }
    function applySessionFilter() {
      if (!allSessions) return;
      var q = filterInp.value;
      renderSessionRows(allSessions.filter(function (s) {
        return sessionPickerMatches(s, q);
      }));
    }
    filterInp.addEventListener('input', applySessionFilter);
    listProjectSessions(secret).then(function (sessions) {
      allSessions = sessions;
      applySessionFilter();
    }).catch(function (err) {
      allSessions = null;
      list.textContent = '';
      var raw = (err && err.message) ? String(err.message) : '';
      var msg = /Unexpected token/i.test(raw)
        ? sessionsLoadFailureCopy(err && err.status, 'non-json')
        : (raw || 'Could not load sessions.');
      list.appendChild($('div', 'opdock-session-meta', msg));
      toast(msg, 'err');
    });
  }
  function applyIdleIcon(btn) {
    if (!btn) return;
    btn.innerHTML = hubIconSvg();
    var report = isReportSurface();
    btn.setAttribute('aria-label', report ? 'Feedback' : 'Operator tools');
    btn.setAttribute('title', report
      ? 'Send feedback: mark up this page and file a GitHub issue. Click to toggle. Settings can hide it on this device.'
      : 'Open operator tools (mic, markup, sessions, settings). Click to toggle. Long-press markup shortcut. While recording: H cancels, mic sends.');
    btn.setAttribute('aria-expanded', dock && dock.classList.contains('opdock--cluster-open') ? 'true' : 'false');
  }

  function render() {
    dock = $('div', 'opdock');
    var cluster = $('div', 'opdock-cluster');
    // The fan must not advertise what it cannot do. Report has no mic and no
    // session list. #293: execute on a browser/host that cannot transcribe has
    // no mic either — offering one is how the first external user spent his
    // session talking into something that was never going to answer.
    var tools = isReportSurface()
      ? ['settings', 'markup']
      : (isTextFirst() ? ['settings', 'markup', 'sessions'] : ['settings', 'markup', 'sessions', 'mic']);
    tools.forEach(function (tool) {
      var sat = $('button', 'opdock-sat');
      sat.setAttribute('data-tool', tool);
      sat.setAttribute('aria-label', tool);
      sat.innerHTML = satIcon(tool);
      sat.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        onSatellite(tool);
      });
      cluster.appendChild(sat);
    });
    applyFanGeometry(cluster);
    dock.appendChild(cluster);
    var btn = $('button', 'opdock-btn');
    applyIdleIcon(btn);
    btn.addEventListener('click', onHubClick);
    btn.addEventListener('pointerdown', function () {
      longPressFired = false;
      if (longPressTimer) clearTimeout(longPressTimer);
      longPressTimer = setTimeout(function () {
        longPressFired = true;
        beginMarkup(pendingShot);
      }, 650);
    });
    function clearLong() { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; } }
    btn.addEventListener('pointerup', clearLong);
    btn.addEventListener('pointerleave', clearLong);
    btn.addEventListener('pointercancel', clearLong);
    dock.appendChild(btn);
    document.body.appendChild(dock);
    mountAsTopLayer(dock);
    watchHostModals();
    // #276: Escape cancels markup/recording (was no-op when foot Cancel was removed).
    if (!document.documentElement._opdockEscapeBound) {
      document.documentElement._opdockEscapeBound = true;
      document.addEventListener('keydown', function (ev) {
        if (!ev || ev.key !== 'Escape') return;
        if (!recording && !overlay) return;
        ev.preventDefault();
        cancelActiveCapture();
      }, true);
    }
    ready = true;
    refreshVersionTrailUi();
    announceVoiceCapability();
    // #228: HAPI useAuth parity — refresh JWT when the tab becomes active.
    if (cfg.mode === MODE_BROWSER_HUB && !document.documentElement._opdockJwtFocusBound) {
      document.documentElement._opdockJwtFocusBound = true;
      window.addEventListener('focus', refreshBrowserHubJwtIfStale);
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') refreshBrowserHubJwtIfStale();
      });
    }
    // #124: native host ≠ hide mic sat. AndroidOperator is a bridge (STT / PixelCopy),
    // not chrome ownership. Native FAB may be hub (integrating app openCluster) or mic (integrating app).
    // Hosts that own mic chrome call hideButton() (or CSS-hide the sat).
  }

  /**
   * #286 `hidden` + `/feedback`: an off-by-default site asks before turning anything on, so a
   * shared link cannot silently flip chrome on for whoever clicks it.
   */
  function openReportSetupPanel() {
    var card = $('div', 'opdock-setup');
    card.appendChild($('h3', null, 'Feedback'));
    card.appendChild($('div', 'opdock-session-meta',
      'This site keeps the feedback button off by default. Turn it on for this browser? '
      + 'It lets you mark up the page and file a GitHub issue. It never talks to an agent.'));
    var actions = $('div', 'opdock-actions');
    var no = $('button', 'opdock-btn2 opdock-secondary', 'Not now');
    no.type = 'button';
    no.addEventListener('click', function () {
      forgetTopLayer(card);
      card.remove();
    });
    var yes = $('button', 'opdock-btn2 opdock-send', 'Turn on');
    yes.type = 'button';
    yes.addEventListener('click', function () {
      setReportRevealed(true);
      forgetTopLayer(card);
      card.remove();
      surface = { surface: 'report', show: true, setup: false, revealReport: false, reason: 'report-revealed' };
      if (!ready) render();
      toast('Feedback on for this browser — Settings can hide it again', 'ok');
    });
    actions.appendChild(no);
    actions.appendChild(yes);
    card.appendChild(actions);
    document.body.appendChild(card);
    mountAsTopLayer(card);
  }

  function init(options) {
    cfg = options || {};
    cfg.configUrl = cfg.configUrl || '/api/config';
    cfg.appId = cfg.appId || 'unknown-app';
    fetch(cfg.configUrl, { headers: { 'Accept': 'application/json' }, cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .catch(function () { return {}; })
      .then(function (config) {
        var om = (config && (config.hapiInline || config.operatorMic)) || {};
        cfg._config = om;
        if (om.enabled !== true) return;
        cfg.mode = om.mode === MODE_BROWSER_HUB ? MODE_BROWSER_HUB : MODE_PROXY;
        cfg.authMode = om.authMode || (cfg.mode === MODE_BROWSER_HUB ? 'bearer' : 'proxy-secret');
        cfg._configHubOrigin = String(om.hapiProxy || '').trim();
        cfg.hapiProxy = cfg.mode === MODE_BROWSER_HUB ? resolveHubOrigin(cfg._configHubOrigin) : (om.hapiProxy || '/hapi');
        cfg.session = om.session || null;
        cfg.projectPath = om.projectPath || null;
        cfg.spawnDirectory = om.spawnDirectory || null;
        cfg.machineId = om.machineId || null;
        // #260: browser-hub — empty means omit from spawn body (hub defaults). Proxy keeps package defaults for composed spawn docs.
        if (cfg.mode === MODE_BROWSER_HUB) {
          cfg.spawnAgent = om.spawnAgent != null ? String(om.spawnAgent).trim() : '';
          cfg.spawnModel = om.spawnModel != null ? String(om.spawnModel).trim() : '';
          cfg._hostSpawnYoloSet = Object.prototype.hasOwnProperty.call(om, 'spawnYolo');
          cfg.spawnYolo = om.spawnYolo !== false;
        } else {
          cfg.spawnAgent = om.spawnAgent || 'cursor';
          cfg.spawnModel = om.spawnModel || 'auto';
          cfg._hostSpawnYoloSet = true;
          cfg.spawnYolo = om.spawnYolo !== false;
        }
        cfg._configSttUrl = om.sttUrl;
        cfg._configSttAuth = (om.sttAuth != null && String(om.sttAuth).trim()) ? String(om.sttAuth).trim() : '';
        cfg.sttAuth = resolveSttAuth(om.sttAuth);
        if (cfg.mode === MODE_BROWSER_HUB) {
          // #232: blank/null derive after hub sync; do not freeze resolveSttUrl(null) at boot.
          cfg.sttUrl = null;
          syncEffectiveHubOrigin();
        } else {
          cfg.sttUrl = resolveSttUrl(om.sttUrl);
        }
        if (!cfg.build) cfg.build = om.build || null;
        if (om.appId && cfg.appId === 'unknown-app') cfg.appId = om.appId;
        if (typeof om.changelogUrl === 'string' && isRelativeSameOriginPath(om.changelogUrl)) {
          cfg.changelogUrl = om.changelogUrl;
        } else if (cfg.changelogUrl && !isRelativeSameOriginPath(cfg.changelogUrl)) {
          cfg.changelogUrl = null;
        }

        // #161/#286: capability from the host, discoverability from ini + this device.
        cfg.privilege = resolveDockPrivilege(om);
        cfg.visibility = normalizeVisibility(om.visibility);
        cfg.reportKnockPath = (typeof om.reportKnockPath === 'string' && om.reportKnockPath.trim())
          ? om.reportKnockPath.trim()
          : '/feedback';
        cfg.reportUrl = (typeof om.reportUrl === 'string' && isRelativeSameOriginPath(om.reportUrl))
          ? om.reportUrl
          : null;
        if (om.reportUrl && !cfg.reportUrl) {
          toast('HAPI inline report disabled: reportUrl must be same-origin relative', 'err');
        }
        cfg.reportCsrf = (typeof om.reportCsrf === 'string' && om.reportCsrf.trim()) ? om.reportCsrf.trim() : '';

        var unlock = parseUnlockQuery(location.search, location.pathname);
        var knock = parseReportKnock(
          unlock.consumed ? ('?' + unlock.cleanedSearch) : location.search,
          unlock.consumed ? unlock.cleanedPathname : location.pathname
        );
        if (unlock.consumed || knock.consumed) {
          stripUnlockFromUrl(
            knock.consumed ? knock.cleanedSearch : unlock.cleanedSearch,
            knock.consumed ? knock.cleanedPathname : unlock.cleanedPathname
          );
        }
        if (unlock.rejectedCredentialInQuery) {
          toast('Ignored insecure ?opmic credential in URL. Use /opmic or ?opmic=1 and paste in the dock sheet.', 'err');
        }
        // Visibility vs auth: installed native host IS the visibility knock (?opmic / /opmic optional).
        // Auth: in-dock sheet (Quest prompt fails). Never soft-lock by returning before render.
        var nativePresent = hasNativeHost();
        var needsBrowserHubSetup = cfg.mode === MODE_BROWSER_HUB && !hasValidHubOrigin();
        var userHidden = isUserHidden();
        surface = resolveDockSurface({
          visibility: cfg.visibility,
          privilege: cfg.privilege,
          reportConfigured: !!cfg.reportUrl,
          // The native host bridge IS the visibility knock (#124). `needsBrowserHubSetup`
          // is deliberately NOT here: #291 closed exactly that hole — an unconfigured
          // hub is a host problem, not a reason to show a public visitor the dock.
          hasExecuteCreds: !!getSecret() || nativePresent,
          executeKnock: !!unlock.shouldPrompt,
          reportKnock: !!knock.consumed,
          reportRevealed: isReportRevealed(),
          userHidden: userHidden,
        });
        // A knock this load clears a stale hide so #287 cannot trap anyone.
        if (userHidden && (unlock.shouldPrompt || knock.consumed)) setUserHidden(false);
        if (surface.revealReport) setReportRevealed(true);
        if (surface.setup) { openReportSetupPanel(); return; }
        if (!surface.show) return;

        if (isReportSurface()) {
          // Report never touches /hapi or STT — do not validate or keep either.
          cfg.sttUrl = null;
          cfg.session = null;
          render();
          return;
        }

        if (cfg.mode === MODE_BROWSER_HUB) {
          // hub + stt already synced above
        } else {
          if (!isRelativeSameOriginPath(cfg.hapiProxy)) {
            toast('HAPI inline disabled: proxy target must be same-origin relative', 'err');
            return;
          }
          if (cfg.sttUrl && !isRelativeSameOriginPath(cfg.sttUrl)) {
            toast('HAPI inline disabled: sttUrl must be same-origin relative', 'err');
            return;
          }
        }

        render();
        probeSttRouteOrDisable();
        if (!getSecret() || needsBrowserHubSetup) {
          // #155 / #219: unlock without credential or hub — hide H / block tools until probe-OK save.
          setGateLocked(true);
          openSecretSheet({ reason: needsBrowserHubSetup && getSecret() ? 'rejected' : 'missing' });
          return;
        }
        // Existing stored secret: probe once so a known-bad gate fails closed before markup.
        probeSecret(getSecret()).then(function (probe) {
          if (!probe.ok && probeStatusMeansSecretRejected(probe.status)) {
            var kind = classifyAuthReject(probe.error, probe.path);
            if (shouldFailClosedGate(kind) || kind === 'unknown') {
              setGateLocked(true);
              openSecretSheet({ reason: 'rejected', detail: probe });
              toast(authRejectOperatorCopy(probe.status, probe), 'err');
            } else if (kind === 'hubAuth') {
              toast(authRejectOperatorCopy(probe.status, probe), 'err');
            }
          }
        });
      });
  }

  window.HapiInline = {
    init: init,
    _version: '0.26.0', // x-release-please-version
    openCluster: function () { return openCluster(); },
    /** #580 — overlay WebView hosts: `full` | `bubble` | `idle` for touch routing. */
    chromeMode: chromeMode,
    /** #287 — host Settings can offer the same hide/show the dock sheet does. */
    hideForThisUser: function () { setUserHidden(true); hideDockChrome(); },
    showForThisUser: function () {
      setUserHidden(false);
      if (ready) return;
      // Re-run the boot decision: when the hide was applied at load, `surface` is already `off`.
      init({ appId: cfg && cfg.appId, configUrl: cfg && cfg.configUrl, navProvider: cfg && cfg.navProvider });
    },
    isHiddenForThisUser: function () { return isUserHidden(); },
    surface: function () { return dockSurface(); },
    _resolveDockPrivilege: resolveDockPrivilege,
    _resolveDockSurface: resolveDockSurface,
    _parseReportKnock: parseReportKnock,
    _normalizeVisibility: normalizeVisibility,
    _stripRawJsonForDisplay: stripRawJsonForDisplay,
    _summarizeContextJson: summarizeContextJson,
    _voiceStatus: voiceStatus,
    _needsWhisperFallback: needsWhisperFallback,
    _resolveSttUrl: resolveSttUrl,
    _resolveSttAuth: resolveSttAuth,
    _sttProbeMeansMissing: sttProbeMeansMissing,
    _probeSttRouteOrDisable: probeSttRouteOrDisable,
    _voiceIsUsable: voiceIsUsable,
    _voiceCapability: voiceCapability,
    _repliesComposeVoiceAllowed: repliesComposeVoiceAllowed,
    _isTextFirst: isTextFirst,
    _extractMessage: extractMessage,
    isReady: function () { return ready; },
    isRecording: function () { return !!recording; },
    toggleMic: function (dataUrl) { return toggleMic(dataUrl || null); },
    // #161 security: the native-host bridge (AndroidOperator) drives these. Every
    // one of them is an execute entry point, so every one checks the surface —
    // the sinks check again, because a host calling in is not a trusted caller.
    finishRecording: function () {
      if (!isExecuteSurface()) return;
      finishRecording();
    },
    beginMarkup: function (dataUrl, opts) { beginMarkup(dataUrl || null, opts); },
    openWithShot: function (dataUrl) {
      if (!ready || !isExecuteSurface()) return false;
      // Tap = voice. Markup stays open if present (annotated send on stop).
      if (recording) { finishRecording(); return true; }
      return !!startRecording(dataUrl || null);
    },
    appendTranscript: function (text) {
      if (!isExecuteSurface()) return;
      appendTranscript(text);
    },
    setTranscript: function (text) {
      if (!isExecuteSurface()) return;
      setTranscript(text);
    },
    // #343: listening / platform-limitation chrome — not speech.
    // #597: warn=true paints the "this is not working" chip (denied/off), not the default chip.
    setRecordStatus: function (text, warn) {
      if (!isExecuteSurface()) return;
      setRecordStatus(text, warn);
    },
    setInterim: function (text) {
      if (!isExecuteSurface()) return;
      liveInterim = text || '';
      setInterim(text);
      refreshRecordLabel();
    },
    setListening: function (on) {
      // Flipping `recording` from outside is how a report surface reached doSend:
      // set listening, feed a transcript, finish. Not any more.
      if (!isExecuteSurface()) return;
      if (on) {
        recording = true;
        setBtnState('recording');
        refreshRecordLabel();
      } else {
        setListening(false);
      }
    },
    hideButton: function () {
      // #124: opt-in for hosts that own mic chrome (integrating app). Hub stays.
      if (dock) {
        var micSat = dock.querySelector('.opdock-sat[data-tool="mic"]');
        if (micSat) micSat.style.display = 'none';
      }
    },
  };
  // TODO(2027-02-01): remove legacy global alias.
  window.OperatorDock = window.HapiInline;
})();
