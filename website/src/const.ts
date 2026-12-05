export const COOKIE_NAME = "app_session_id";
export const ONE_YEAR_MS = 1000 * 60 * 60 * 24 * 365;

// Generate login URL at runtime so redirect URI reflects the current origin.
export const getLoginUrl = () => {
  const oauthPortalUrl = import.meta.env.VITE_OAUTH_PORTAL_URL;
  const appId = import.meta.env.VITE_APP_ID;
  const redirectUri = `${window.location.origin}/api/oauth/callback`;
  const state = btoa(redirectUri);

  const url = new URL(`${oauthPortalUrl}/app-auth`);
  url.searchParams.set("appId", appId);
  url.searchParams.set("redirectUri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("type", "signIn");

  return url.toString();
};
export const SITE_URL = "https://hapi.run";
export const GITHUB_URL = "https://github.com/tiann/hapi";
export const RELEASES_URL = `${GITHUB_URL}/releases`;
export const ISSUES_URL = `${GITHUB_URL}/issues`;
export const NPM_URL = "https://www.npmjs.com/package/@twsxtd/hapi";
export const APP_STORE_URL = "https://apps.apple.com/app/id6805699104";
export const GOOGLE_PLAY_URL = "https://play.google.com/store/apps/details?id=run.hapi.companion";

export const DOCS = {
    home: "/docs/",
    quickStart: "/docs/guide/quick-start",
    agents: "/docs/guide/agents",
    howItWorks: "/docs/guide/how-it-works",
    nativeApps: "/docs/guide/native-apps",
    whyHapi: "/docs/guide/why-hapi",
    faq: "/docs/guide/faq",
    privacy: "/docs/privacy",
};

export type AgentFlavor = "claude" | "codex" | "cursor" | "grok" | "opencode" | "kimi" | "copilot" | "agy" | "pi" | "dsh";

// Display names and flavor ids (shared/src/modes.ts) of the agents HAPI supports.
export const AGENTS: { name: string; flavor: AgentFlavor }[] = [
    { name: "Claude Code", flavor: "claude" },
    { name: "Codex", flavor: "codex" },
    { name: "Cursor Agent", flavor: "cursor" },
    { name: "Grok Build", flavor: "grok" },
    { name: "OpenCode", flavor: "opencode" },
    { name: "Kimi", flavor: "kimi" },
    { name: "GitHub Copilot", flavor: "copilot" },
    { name: "Antigravity", flavor: "agy" },
    { name: "Pi", flavor: "pi" },
    { name: "DeepSeek Harness", flavor: "dsh" },
];

export const SUPPORTED_AGENTS = AGENTS.map((agent) => agent.name);
