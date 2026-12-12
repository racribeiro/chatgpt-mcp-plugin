const AUTH_TYPES = new Set(["none", "bearer", "api_key", "basic", "oauth2_client_credentials", "oauth"]);
const BLOCKED_HEADERS = new Set([
  "authorization", "connection", "content-length", "cookie", "host", "origin",
  "proxy-authorization", "transfer-encoding", "upgrade",
]);

export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function getUserId(request) {
  const userId = request.headers.get("oai-authenticated-user-id")?.trim();
  if (!userId) throw new AppError(401, "AUTH_REQUIRED", "Sign in to manage MCP destinations.");
  return userId;
}

export function validateEndpoint(value) {
  if (typeof value !== "string" || value.length > 2048) {
    throw new AppError(400, "INVALID_ENDPOINT", "Enter the full endpoint URL, for example https://ha.example.net/api/mcp.");
  }
  let url;
  try { url = new URL(value); } catch { throw new AppError(400, "INVALID_ENDPOINT", "Enter the full endpoint URL, for example https://ha.example.net/api/mcp."); }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const ipLiteral = host.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
  const privateName = host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
    || host.endsWith(".internal") || host.endsWith(".test") || host.endsWith(".invalid")
    || host.endsWith(".example") || host === "metadata.google.internal";
  if (url.protocol !== "https:") throw new AppError(400, "UNSAFE_ENDPOINT", "Use a URL that starts with https://. HTTP endpoints are blocked.");
  if (url.username || url.password) throw new AppError(400, "UNSAFE_ENDPOINT", "Remove the username or password from the URL. Configure authentication separately in the destination settings.");
  if (url.search || url.hash) throw new AppError(400, "UNSAFE_ENDPOINT", "Remove the query string and fragment from the URL. Configure credentials separately in the destination settings.");
  if (ipLiteral || privateName) throw new AppError(400, "UNSAFE_ENDPOINT", "Use a public DNS hostname. IP addresses and local hostnames are blocked; the hostname must resolve only to public IP addresses.");
  return url.href.replace(/\/$/, "");
}

function requiredText(value, label, max = 4096) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new AppError(400, "INVALID_CREDENTIALS", `Enter ${label}.`);
  }
  return value;
}

function validateHeaderName(value) {
  const name = requiredText(value, "an API key header name", 128).trim();
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || BLOCKED_HEADERS.has(name.toLowerCase())) {
    throw new AppError(400, "INVALID_CREDENTIALS", "The API key header name is not allowed.");
  }
  return name;
}

export function validateAuth(authType, credentials) {
  if (!AUTH_TYPES.has(authType)) throw new AppError(400, "INVALID_AUTH_TYPE", "Choose a supported authentication type.");
  if (!credentials || typeof credentials !== "object" || Array.isArray(credentials)) {
    throw new AppError(400, "INVALID_CREDENTIALS", "Credentials must be an object.");
  }
  if (authType === "none") return {};
  if (authType === "bearer") return { token: requiredText(credentials.token, "a bearer token") };
  if (authType === "api_key") return {
    header_name: validateHeaderName(credentials.header_name),
    key: requiredText(credentials.key, "an API key"),
  };
  if (authType === "basic") return {
    username: (() => {
      const username = requiredText(credentials.username, "a username", 512);
      if (username.includes(":")) throw new AppError(400, "INVALID_CREDENTIALS", "A Basic username cannot contain a colon.");
      return username;
    })(),
    password: requiredText(credentials.password, "a password"),
  };

  if (authType === "oauth") return {};

  const tokenUrl = validateEndpoint(credentials.token_url);
  return {
    token_url: tokenUrl,
    client_id: requiredText(credentials.client_id, "an OAuth client ID", 512),
    client_secret: requiredText(credentials.client_secret, "an OAuth client secret"),
    ...(typeof credentials.scope === "string" && credentials.scope.trim() ? { scope: credentials.scope.trim().slice(0, 1024) } : {}),
  };
}

function fromBase64(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function getCipherKey(secret, usage) {
  if (typeof secret !== "string" || !secret) throw new AppError(503, "SECRET_STORE_UNAVAILABLE", "Credential encryption is not configured for this Site.");
  let raw;
  try { raw = fromBase64(secret); } catch { throw new AppError(503, "SECRET_STORE_UNAVAILABLE", "Credential encryption is not configured for this Site."); }
  if (raw.byteLength !== 32) throw new AppError(503, "SECRET_STORE_UNAVAILABLE", "Credential encryption is not configured for this Site.");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [usage]);
}

export async function encryptCredentials(credentials, secret) {
  const key = await getCipherKey(secret, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(credentials));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return JSON.stringify({ iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) });
}

export async function decryptCredentials(serialized, secret) {
  const key = await getCipherKey(secret, "decrypt");
  try {
    const sealed = JSON.parse(serialized);
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(sealed.iv) }, key, fromBase64(sealed.ciphertext));
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new AppError(503, "SECRET_STORE_UNAVAILABLE", "Stored credentials could not be decrypted.");
  }
}

export function authTypeLabel(authType) {
  return ({ none: "None", bearer: "Bearer token", api_key: "API key", basic: "Basic", oauth2_client_credentials: "OAuth 2.0 client credentials", oauth: "OAuth 2.1 (browser)" })[authType] ?? "Unknown";
}
