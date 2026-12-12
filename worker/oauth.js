import { auth } from "@modelcontextprotocol/client";
import { assertPublicEndpoint } from "./mcp-client.js";
import { AppError } from "./security.js";

const CLIENT_METADATA = {
  application_type: "web",
  client_name: "Destination Manager",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

function randomState() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function oauthFetch(fetcher, input, init = {}) {
  const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
  let url;
  try { url = new URL(rawUrl); } catch { throw new AppError(400, "OAUTH_INVALID_ENDPOINT", "OAuth metadata contains an invalid URL."); }
  if (url.protocol !== "https:" || url.username || url.password) throw new AppError(400, "OAUTH_INSECURE_ENDPOINT", "OAuth endpoints must use public HTTPS URLs.");
  await assertPublicEndpoint(url.origin + url.pathname, fetcher);
  const response = await fetcher(input, { ...init, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(10_000) });
  if (response.status >= 300 && response.status < 400) throw new AppError(502, "OAUTH_REDIRECT_BLOCKED", "Redirects from OAuth metadata and token endpoints are blocked.");
  return response;
}

function providerState({ redirectUrl, clientMetadataUrl, state, saved = {} }) {
  const data = { ...saved };
  let authorizationUrl;
  const provider = {
    redirectUrl,
    clientMetadataUrl,
    clientMetadata: { ...CLIENT_METADATA, redirect_uris: [String(redirectUrl)] },
    state: () => state,
    clientInformation: () => data.clientInformation,
    saveClientInformation: (value) => { data.clientInformation = value; },
    tokens: () => data.tokens,
    saveTokens: (value, context) => { data.tokens = {
      ...value,
      ...(Number.isFinite(value.expires_in) ? { expires_at: Math.floor(Date.now() / 1000) + value.expires_in } : {}),
      ...(context?.issuer ? { issuer: context.issuer } : {}),
    }; },
    redirectToAuthorization: (value) => { authorizationUrl = String(value); },
    saveCodeVerifier: (value) => { data.codeVerifier = value; },
    codeVerifier: () => data.codeVerifier,
    saveDiscoveryState: (value) => { data.discoveryState = value; },
    discoveryState: () => data.discoveryState,
  };
  return { provider, data, get authorizationUrl() { return authorizationUrl; } };
}

export async function beginOAuth({ serverUrl, redirectUrl, clientMetadataUrl, fetcher = fetch }) {
  const state = randomState();
  const flow = providerState({ redirectUrl, clientMetadataUrl, state });
  const result = await auth(flow.provider, { serverUrl, fetchFn: (input, init) => oauthFetch(fetcher, input, init) });
  if (result !== "REDIRECT" || !flow.authorizationUrl || !flow.data.codeVerifier) {
    throw new AppError(502, "OAUTH_AUTHORIZATION_UNAVAILABLE", "The OAuth server did not start an authorization-code flow.");
  }
  const authorizationUrl = new URL(flow.authorizationUrl);
  if (authorizationUrl.protocol !== "https:" || authorizationUrl.username || authorizationUrl.password) {
    throw new AppError(502, "OAUTH_INSECURE_ENDPOINT", "The OAuth authorization endpoint must use HTTPS.");
  }
  await assertPublicEndpoint(authorizationUrl.origin + authorizationUrl.pathname, fetcher);
  return { state, authorization_url: flow.authorizationUrl, credentials: flow.data };
}

export async function completeOAuth({ serverUrl, redirectUrl, clientMetadataUrl, state, code, issuer, credentials, fetcher = fetch }) {
  const flow = providerState({ redirectUrl, clientMetadataUrl, state, saved: credentials });
  const result = await auth(flow.provider, {
    serverUrl,
    authorizationCode: code,
    ...(issuer ? { iss: issuer } : {}),
    fetchFn: (input, init) => oauthFetch(fetcher, input, init),
  });
  if (result !== "AUTHORIZED" || !flow.data.tokens?.access_token) {
    throw new AppError(502, "OAUTH_TOKEN_EXCHANGE_FAILED", "The OAuth server did not return an access token.");
  }
  return flow.data;
}

export async function refreshOAuth({ serverUrl, redirectUrl, clientMetadataUrl, credentials, fetcher = fetch }) {
  const expiresAt = Number(credentials?.tokens?.expires_at ?? credentials?.expires_at ?? 0);
  if (credentials?.access_token && expiresAt > Math.floor(Date.now() / 1000) + 60) return credentials;
  if (!credentials?.tokens?.refresh_token && !credentials?.refresh_token) {
    throw new AppError(401, "OAUTH_REAUTH_REQUIRED", "The OAuth access token expired and the provider supplied no refresh token. Authorize this destination again in the browser.");
  }
  const flow = providerState({ redirectUrl, clientMetadataUrl, state: randomState(), saved: credentials });
  const result = await auth(flow.provider, { serverUrl, fetchFn: (input, init) => oauthFetch(fetcher, input, init) });
  if (result === "REDIRECT") throw new AppError(401, "OAUTH_REAUTH_REQUIRED", "The OAuth authorization expired. Authorize this destination again in the browser.");
  return flow.data;
}

