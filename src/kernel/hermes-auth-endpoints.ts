// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` hermes_cli/auth_constants.py (shared
// OAuth constants), hermes_cli/auth_device_flow.py (Nous device code +
// token paths on the portal base), hermes_cli/auth_codex.py (Codex
// device-auth usercode path) + auth_codex_browser.py (browser
// authorize URL), hermes_cli/auth_minimax.py (user-code + token paths),
// hermes_cli/auth_openrouter.py (PKCE authorize + keys exchange),
// hermes_cli/anon_auth.py (anonymous guest mint + token exchange),
// agent/anthropic_credentials.py (Hermes-owned Anthropic PKCE client
// and token URLs), hermes_cli/auth_xai.py (OIDC discovery).
// Every URL/client id below is the upstream default Hermes ships;
// env-overridable bases in Hermes (portal URL, xAI discovery) keep the
// shipped default here. No secret material appears in this table.

import type { HermesEndpointConfig } from "../cli/hermes-auth-transport.ts"

export type { HermesEndpointConfig }

// Nous Portal defaults (auth_constants.py:56-62): portal base +
// public client id. Device-code/token paths are appended to the
// portal base in auth_device_flow.py (_request_device_code line 312,
// _poll_for_token line 463).
const NOUS_PORTAL = "https://portal.nousresearch.com" // auth_constants.py:56
const NOUS_CLIENT_ID = "hermes-cli" // auth_constants.py:62

/** Nous Portal base (auth_constants.py:56); handy for managed-gateway derivation. */
export const HERMES_NOUS_PORTAL_BASE_URL = NOUS_PORTAL

/**
 * Managed vendor gateway origin for a Nous-hosted passthrough vendor,
 * mirroring hermes-agent tools/managed_tool_gateway.py:
 * build_vendor_gateway_url returns `https://{vendor}-gateway.{domain}`
 * with the default domain nousresearch.com. The domain derives from
 * the Nous portal entry above (portal.<domain>) so the two never drift.
 */
export function hermesNousManagedGatewayBaseUrl(vendor: string): string {
  const host = new URL(NOUS_PORTAL).hostname
  const domain = host.startsWith("portal.") ? host.slice("portal.".length) : host
  return `https://${vendor}-gateway.${domain}`
}
const nousDevice: HermesEndpointConfig = {
  // auth_device_flow.py:312 f"{portal_base_url}/api/oauth/device/code"
  deviceCodeUrl: `${NOUS_PORTAL}/api/oauth/device/code`,
  userCodeUrl: `${NOUS_PORTAL}/api/oauth/device/code`,
  // auth_device_flow.py:463 f"{portal_base_url}/api/oauth/token"
  tokenUrl: `${NOUS_PORTAL}/api/oauth/token`,
  clientId: NOUS_CLIENT_ID,
}

const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann" // auth_constants.py:99
const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token" // auth_constants.py:100
const codexDevice: HermesEndpointConfig = {
  // auth_codex.py:1391 f"{issuer}/api/accounts/deviceauth/usercode",
  // issuer "https://auth.openai.com" at auth_codex.py:1492.
  deviceCodeUrl: "https://auth.openai.com/api/accounts/deviceauth/usercode",
  userCodeUrl: "https://auth.openai.com/api/accounts/deviceauth/usercode",
  tokenUrl: CODEX_TOKEN_URL,
  clientId: CODEX_CLIENT_ID,
}

const anthropicPkce: HermesEndpointConfig = {
  // No device/user code: browser redirect flow. Authorize URL is
  // https://claude.ai/oauth/authorize (anthropic_credentials.py:967);
  // HermesFetchTransport exchanges at tokenUrl only.
  tokenUrl: "https://platform.claude.com/v1/oauth/token", // anthropic_credentials.py:37-38 (first of _OAUTH_TOKEN_URLS)
  clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", // anthropic_credentials.py:35 _OAUTH_CLIENT_ID
}

/**
 * Endpoint table keyed by BOTH flowId and profileId aliases, matching
 * HermesFetchTransport endpointFor(flowId, profileId) lookup order
 * (flowId first, then profileId). Flows Hermes documents as
 * config-only have a present-but-empty/partial entry and refuse by
 * name at the transport instead of inventing an endpoint.
 */
export const HERMES_AUTH_ENDPOINTS: Readonly<Record<string, HermesEndpointConfig>> = {
  // --- Nous device login (profile "nous") ---
  "nous-device": nousDevice,
  nous: nousDevice,
  // nous-upgrade reuses the plain device-code sign-in
  // (hermes-auth-flows.ts nous-upgrade steps; guest handoff claim is
  // POST {portal}/api/anonymous/claim, guest_handoff.py:228).
  "nous-upgrade": nousDevice,
  // --- Nous anonymous guest mint (anon_auth.py) ---
  "nous-anon-mint": {
    // Mint endpoint used by the mintAnon transport op:
    // POST {portal}/api/anonymous/create (anon_auth.py:385).
    deviceCodeUrl: `${NOUS_PORTAL}/api/anonymous/create`,
    // POST {portal}/api/anonymous/token (anon_auth.py:447).
    tokenUrl: `${NOUS_PORTAL}/api/anonymous/token`,
    clientId: NOUS_CLIENT_ID,
  },
  // --- OpenRouter loopback PKCE ---
  // Authorize: https://openrouter.ai/auth?callback_url=...&code_challenge=...
  // (auth_constants.py:116 OPENROUTER_AUTH_URL; auth_openrouter.py contract).
  // Exchange: POST https://openrouter.ai/api/v1/auth/keys with
  // {code, code_verifier, code_challenge_method} (auth_openrouter.py:29-31;
  // auth_constants.py:117 OPENROUTER_AUTH_KEYS_URL). No client_id exists in
  // this flow: the callback URL carries the CSRF nonce in its path.
  "openrouter-pkce": { tokenUrl: "https://openrouter.ai/api/v1/auth/keys" },
  openrouter: { tokenUrl: "https://openrouter.ai/api/v1/auth/keys" },
  // --- Codex device login (profile "openai-codex") ---
  "codex-device": codexDevice,
  // --- Codex browser PKCE: authorize at
  // https://auth.openai.com/oauth/authorize (auth_codex_browser.py:33),
  // loopback callback on port 1455 (auth_codex_browser.py:5,37),
  // exchange at CODEX_OAUTH_TOKEN_URL; falls back to codex-device.
  "codex-browser-pkce": codexDevice,
  "openai-codex": codexDevice,
  // --- xAI device login (profile "xai-oauth") ---
  // Device code: https://auth.x.ai/oauth2/device/code
  // (auth_constants.py:106 XAI_OAUTH_DEVICE_CODE_URL, issuer at :102).
  // Token endpoint is DISCOVERED at runtime from
  // https://auth.x.ai/.well-known/openid-configuration
  // (auth_constants.py:103; auth_xai.py _xai_oauth_discovery) and Hermes
  // ships no current static default (the retired
  // https://auth.x.ai/oauth/token is refused + re-discovered,
  // auth_xai.py:382-404). tokenUrl is therefore intentionally absent:
  // the transport refuses by name until discovery wiring supplies it.
  "xai-device": {
    deviceCodeUrl: "https://auth.x.ai/oauth2/device/code",
    userCodeUrl: "https://auth.x.ai/oauth2/device/code",
    clientId: "b1a00492-073a-47ea-816f-4c329264a828", // auth_constants.py:104 XAI_OAUTH_CLIENT_ID
  },
  "xai-oauth": {
    deviceCodeUrl: "https://auth.x.ai/oauth2/device/code",
    userCodeUrl: "https://auth.x.ai/oauth2/device/code",
    clientId: "b1a00492-073a-47ea-816f-4c329264a828",
  },
  // --- MiniMax user-code login (profile "minimax-oauth") ---
  // Global base https://api.minimax.io (auth_constants.py:88); CN base
  // https://api.minimaxi.com (:89) is stored region state in Hermes, the
  // global default ships here. User code: POST {base}/oauth/code
  // (auth_minimax.py _minimax_request_user_code); token:
  // POST {base}/oauth/token with grant_type user_code
  // (auth_minimax.py _minimax_poll_token; MINIMAX_OAUTH_GRANT_TYPE
  // auth_constants.py:87).
  "minimax-usercode": {
    userCodeUrl: "https://api.minimax.io/oauth/code",
    deviceCodeUrl: "https://api.minimax.io/oauth/code",
    tokenUrl: "https://api.minimax.io/oauth/token",
    clientId: "78257093-7e40-4613-99e0-527b14b39113", // auth_constants.py:85 MINIMAX_OAUTH_CLIENT_ID
  },
  "minimax-oauth": {
    userCodeUrl: "https://api.minimax.io/oauth/code",
    deviceCodeUrl: "https://api.minimax.io/oauth/code",
    tokenUrl: "https://api.minimax.io/oauth/token",
    clientId: "78257093-7e40-4613-99e0-527b14b39113",
  },
  // --- Anthropic Hermes-owned PKCE (profile "anthropic") ---
  "anthropic-hermes-pkce": anthropicPkce,
  anthropic: anthropicPkce,
  // --- Qwen (profile "qwen-oauth"): flow unsupported/discontinued in
  // hermes-auth-flows.ts; endpoints recorded for completeness only.
  // Token: https://chat.qwen.ai/api/v1/oauth2/token
  // (auth_constants.py:112 QWEN_OAUTH_TOKEN_URL); client id :111.
  qwen: {
    tokenUrl: "https://chat.qwen.ai/api/v1/oauth2/token",
    clientId: "f0304373b74a44d2b584a3fb70ca9e56",
  },
  "qwen-oauth": {
    tokenUrl: "https://chat.qwen.ai/api/v1/oauth2/token",
    clientId: "f0304373b74a44d2b584a3fb70ca9e56",
  },
  // --- Generic plugin PKCE (profile "plugin"): GENUINELY CONFIG-ONLY.
  // Hermes ships no default endpoints: a plugin declares
  // OAuthPKCEConfig{client_id, authorize_url, token_url}
  // (auth_oauth_pkce_plugin.py:58-60) and Hermes validates HTTPS-only
  // endpoints + host allowlist before any request. The empty entry
  // makes HermesFetchTransport refuse by flow/profile name
  // (missing_endpoint) until the lead wires plugin config in.
  "generic-plugin-pkce": {},
  plugin: {},
}
