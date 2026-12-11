import { AppError, validateEndpoint } from "./security.js";

const PROTOCOL_VERSION = "2025-11-25";
const MAX_RESPONSE_BYTES = 1_000_000;

export class RemoteMcpToolError extends Error {
  constructor(result) {
    super("The remote MCP tool returned an error.");
    this.remoteResult = result;
  }
}

export class RemoteMcpRpcError extends Error {
  constructor(error) {
    super(typeof error?.message === "string" ? error.message : "The remote MCP server returned a JSON-RPC error.");
    this.remoteError = error;
  }
}

function isPrivateAddress(address) {
  if (address.includes(":")) {
    const value = address.toLowerCase();
    return value === "::1" || value === "::" || value.startsWith("fc") || value.startsWith("fd") || /^fe[89ab]/.test(value);
  }
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 0 || b === 168)) || (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0 && octets[2] === 113)
    || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

async function dnsAnswers(host, type, fetcher, depth = 0, seen = new Set()) {
  if (depth > 5 || seen.has(host)) throw new AppError(400, "UNSAFE_ENDPOINT", "The endpoint hostname has an invalid DNS chain.");
  seen.add(host);
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`;
  const response = await fetcher(url, { headers: { accept: "application/dns-json" }, redirect: "manual", signal: AbortSignal.timeout(5000) });
  if (!response.ok || response.status >= 300) throw new AppError(400, "UNSAFE_ENDPOINT", "The endpoint hostname could not be validated.");
  const data = await response.json();
  if (data.Status !== 0) return [];
  const addresses = [];
  for (const answer of data.Answer ?? []) {
    if (answer.type === 1 || answer.type === 28) {
      if (isPrivateAddress(answer.data)) throw new AppError(400, "UNSAFE_ENDPOINT", "The endpoint must resolve only to public IP addresses.");
      addresses.push(answer.data);
    } else if (answer.type === 5) {
      const target = answer.data.replace(/\.$/, "").toLowerCase();
      addresses.push(...await dnsAnswers(target, type, fetcher, depth + 1, seen));
    }
  }
  return addresses;
}

export async function assertPublicEndpoint(endpoint, fetcher = fetch) {
  const url = new URL(validateEndpoint(endpoint));
  const [a, aaaa] = await Promise.all([
    dnsAnswers(url.hostname, "A", fetcher),
    dnsAnswers(url.hostname, "AAAA", fetcher),
  ]);
  if (!a.length && !aaaa.length) throw new AppError(400, "UNSAFE_ENDPOINT", "The endpoint hostname has no public DNS address.");
}

async function responseJson(response) {
  if (response.status >= 300 && response.status < 400) throw new AppError(400, "REMOTE_REDIRECT_BLOCKED", "The remote endpoint redirected the request; redirects are blocked for security.");
  if (!response.ok) throw new AppError(502, "REMOTE_UNAVAILABLE", `The remote endpoint returned HTTP ${response.status}.`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_RESPONSE_BYTES) throw new AppError(502, "REMOTE_RESPONSE_TOO_LARGE", "The remote response exceeded the size limit.");
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) throw new AppError(502, "REMOTE_RESPONSE_TOO_LARGE", "The remote response exceeded the size limit.");
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream")) {
    const eventData = text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
    try { return JSON.parse(eventData); } catch { throw new AppError(502, "REMOTE_INVALID_RESPONSE", "The remote MCP response was not valid JSON."); }
  }
  try { return JSON.parse(text); } catch { throw new AppError(502, "REMOTE_INVALID_RESPONSE", "The remote MCP response was not valid JSON."); }
}

async function postJson(endpoint, headers, body, fetcher) {
  const url = validateEndpoint(endpoint);
  const response = await fetcher(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL_VERSION, ...headers },
    body: JSON.stringify(body),
  });
  return responseJson(response);
}

async function postNotification(endpoint, headers, body, fetcher) {
  const response = await fetcher(validateEndpoint(endpoint), {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL_VERSION, ...headers },
    body: JSON.stringify(body),
  });
  if (response.status >= 300 && response.status < 400) throw new AppError(400, "REMOTE_REDIRECT_BLOCKED", "The remote endpoint redirected the request; redirects are blocked for security.");
  if (!response.ok) throw new AppError(502, "REMOTE_UNAVAILABLE", `The remote endpoint returned HTTP ${response.status}.`);
}

export async function authHeaders(authType, credentials, fetcher) {
  if (authType === "none") return {};
  if (authType === "bearer") return { authorization: `Bearer ${credentials.token}` };
  if (authType === "api_key") return { [credentials.header_name]: credentials.key };
  if (authType === "basic") {
    const bytes = new TextEncoder().encode(credentials.username + ":" + credentials.password);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { authorization: "Basic " + btoa(binary) };
  }
  if (authType === "oauth2_client_credentials") {
    await assertPublicEndpoint(credentials.token_url, fetcher);
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: credentials.client_id, client_secret: credentials.client_secret });
    if (credentials.scope) form.set("scope", credentials.scope);
    const response = await fetcher(validateEndpoint(credentials.token_url), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form,
    });
    const tokenBody = await responseJson(response);
    if (typeof tokenBody.access_token !== "string" || !tokenBody.access_token) throw new AppError(502, "OAUTH_TOKEN_FAILED", "The OAuth provider did not return an access token.");
    const tokenType = typeof tokenBody.token_type === "string" && /^[A-Za-z][A-Za-z0-9._~-]{0,31}$/.test(tokenBody.token_type) ? tokenBody.token_type : "Bearer";
    return { authorization: tokenType + " " + tokenBody.access_token };
  }
  throw new AppError(400, "INVALID_AUTH_TYPE", "The destination uses an unsupported authentication type.");
}

async function rpc(endpoint, headers, method, params, fetcher) {
  const id = crypto.randomUUID();
  const response = await postJson(endpoint, headers, { jsonrpc: "2.0", id, method, params }, fetcher);
  if (response.id !== id || response.jsonrpc !== "2.0") throw new AppError(502, "REMOTE_INVALID_RESPONSE", "The remote MCP response did not match the request.");
  if (response.error) throw new RemoteMcpRpcError(response.error);
  return response.result;
}

export async function discoverRemoteTools(destination, credentials, fetcher = fetch) {
  await assertPublicEndpoint(destination.endpoint, fetcher);
  const headers = await authHeaders(destination.auth_type, credentials, fetcher);
  const initialized = await rpc(destination.endpoint, headers, "initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "destination-manager", version: "0.2.0" },
  }, fetcher);
  if (!initialized?.protocolVersion) throw new AppError(502, "REMOTE_INVALID_RESPONSE", "The remote MCP server did not complete initialization.");
  await postNotification(destination.endpoint, headers, { jsonrpc: "2.0", method: "notifications/initialized" }, fetcher);
  const result = await rpc(destination.endpoint, headers, "tools/list", {}, fetcher);
  if (!Array.isArray(result?.tools)) throw new AppError(502, "REMOTE_INVALID_RESPONSE", "The remote MCP server returned an invalid tool list.");
  if (result.tools.length > 200) throw new AppError(502, "REMOTE_TOOL_LIMIT", "The remote MCP server returned too many tools.");
  const tools = result.tools.filter((tool) => tool && typeof tool.name === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(tool.name))
    .map((tool) => {
      const readOnly = tool.annotations?.readOnlyHint === true;
      return {
      name: tool.name.slice(0, 128),
      description: typeof tool.description === "string" ? tool.description.slice(0, 1000) : "",
      inputSchema: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object", properties: {} },
      risk: readOnly ? "read" : "write",
      requires_confirmation: !readOnly,
      annotations: {
        readOnlyHint: readOnly,
        destructiveHint: !readOnly,
        ...(tool.annotations.idempotentHint === undefined ? {} : { idempotentHint: tool.annotations.idempotentHint === true }),
        ...(tool.annotations.openWorldHint === undefined ? {} : { openWorldHint: tool.annotations.openWorldHint === true }),
      },
    };
    });
  const bytes = new TextEncoder().encode(JSON.stringify(tools)).byteLength;
  if (bytes > 64_000) throw new AppError(502, "REMOTE_TOOL_LIMIT", "The discovered MCP tool schemas exceed the storage limit.");
  return tools;
}

export function validateValue(value, schema, path = "arguments") {
  if (!schema || typeof schema !== "object") throw new AppError(400, "UNSUPPORTED_TOOL_SCHEMA", "This operation has an unsupported input schema.");
  if (schema.enum && !schema.enum.some((item) => item === value)) throw new AppError(400, "INVALID_ARGUMENTS", `${path} is not an allowed value.`);
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (schema.anyOf || schema.oneOf) {
    const options = schema.anyOf ?? schema.oneOf;
    const valid = options.some((option) => { try { validateValue(value, option, path); return true; } catch { return false; } });
    if (!valid) throw new AppError(400, "INVALID_ARGUMENTS", `${path} does not match the input schema.`);
    return;
  }
  const type = types.find((candidate) => candidate !== "null" || value === null);
  if (type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError(400, "INVALID_ARGUMENTS", `${path} must be an object.`);
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) throw new AppError(400, "INVALID_ARGUMENTS", `${path}.${key} is required.`);
    for (const [key, child] of Object.entries(value)) {
      if (!schema.properties?.[key]) {
        if (schema.additionalProperties === false) throw new AppError(400, "INVALID_ARGUMENTS", `${path}.${key} is not allowed.`);
        if (schema.additionalProperties && typeof schema.additionalProperties === "object") validateValue(child, schema.additionalProperties, `${path}.${key}`);
      } else validateValue(child, schema.properties[key], `${path}.${key}`);
    }
    return;
  }
  if (type === "array") {
    if (!Array.isArray(value)) throw new AppError(400, "INVALID_ARGUMENTS", `${path} must be an array.`);
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) throw new AppError(400, "INVALID_ARGUMENTS", `${path} has too many items.`);
    if (schema.items) value.forEach((item, index) => validateValue(item, schema.items, `${path}[${index}]`));
    return;
  }
  if (type === "string" && typeof value === "string") {
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) throw new AppError(400, "INVALID_ARGUMENTS", `${path} is too long.`);
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) throw new AppError(400, "INVALID_ARGUMENTS", `${path} is too short.`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) throw new AppError(400, "INVALID_ARGUMENTS", `${path} has an invalid format.`);
    return;
  }
  if ((type === "integer" && Number.isInteger(value)) || (type === "number" && typeof value === "number" && Number.isFinite(value))
      || (type === "boolean" && typeof value === "boolean") || (type === "null" && value === null)) {
    if (typeof value === "number" && ((Number.isFinite(schema.minimum) && value < schema.minimum) || (Number.isFinite(schema.maximum) && value > schema.maximum))) {
      throw new AppError(400, "INVALID_ARGUMENTS", `${path} is outside the allowed range.`);
    }
    return;
  }
  throw new AppError(400, "INVALID_ARGUMENTS", `${path} has the wrong type.`);
}

export async function executeRemoteTool(destination, credentials, tool, args, fetcher = fetch) {
  if (tool.annotations?.readOnlyHint !== true) throw new AppError(403, "OPERATION_NOT_ALLOWED", "Only operations marked read-only may be executed.");
  validateValue(args, tool.inputSchema, "arguments");
  await assertPublicEndpoint(destination.endpoint, fetcher);
  const headers = await authHeaders(destination.auth_type, credentials, fetcher);
  return rpc(destination.endpoint, headers, "tools/call", { name: tool.name, arguments: args }, fetcher);
}

export async function executeRemoteWriteTool(destination, credentials, tool, args, endpoint, fetcher = fetch) {
  if (tool.annotations?.readOnlyHint !== false || tool.annotations?.destructiveHint !== true) {
    throw new AppError(403, "OPERATION_NOT_ALLOWED", "The MCP operation is not an approved write operation.");
  }
  validateValue(args, tool.inputSchema, "arguments");
  await assertPublicEndpoint(endpoint, fetcher);
  const headers = await authHeaders(destination.auth_type, credentials, fetcher);
  return rpc(endpoint, headers, "tools/call", { name: tool.name, arguments: args }, fetcher);
}
