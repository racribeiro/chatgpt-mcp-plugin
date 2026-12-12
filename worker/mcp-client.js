import { AppError, validateEndpoint } from "./security.js";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export const MCP_CATALOG_LIMITS = Object.freeze({
  maxPages: 128,
  maxTools: 4096,
  maxToolBytes: 900_000,
  maxCatalogBytes: 32_000_000,
  maxCursorBytes: 4096,
});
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
  if (authType === "oauth") {
    if (typeof credentials.access_token !== "string" || !credentials.access_token) throw new AppError(401, "OAUTH_AUTH_REQUIRED", "Authorize this MCP destination in the browser first.");
    const tokenType = typeof credentials.token_type === "string" && /^[A-Za-z][A-Za-z0-9._~-]{0,31}$/.test(credentials.token_type) ? credentials.token_type : "Bearer";
    return { authorization: `${tokenType} ${credentials.access_token}` };
  }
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

async function boundedFetch(fetcher, input, init = {}) {
  const response = await fetcher(input, { ...init, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(10_000) });
  if (response.status >= 300 && response.status < 400) throw new AppError(400, "REMOTE_REDIRECT_BLOCKED", "The remote endpoint redirected the request; redirects are blocked for security.");
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_RESPONSE_BYTES) throw new AppError(502, "REMOTE_RESPONSE_TOO_LARGE", "The remote response exceeded the size limit.");
  if (response.body) {
    const body = await response.clone().arrayBuffer();
    if (body.byteLength > MAX_RESPONSE_BYTES) throw new AppError(502, "REMOTE_RESPONSE_TOO_LARGE", "The remote response exceeded the size limit.");
  }
  return response;
}

function mcpError(error) {
  if (error instanceof RemoteMcpRpcError || error instanceof RemoteMcpToolError) return error;
  if (typeof error?.code === "number" && typeof error?.message === "string") {
    return new RemoteMcpRpcError({ code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) });
  }
  return error;
}

async function withMcpClient(endpoint, authType, credentials, fetcher, run) {
  await assertPublicEndpoint(endpoint, fetcher);
  const headers = await authHeaders(authType, credentials, fetcher);
  const client = new Client({ name: "destination-manager", version: "0.3.0" }, {
    versionNegotiation: { mode: "auto", probe: { timeoutMs: 5_000, maxRetries: 0 } },
    defaultCacheTtlMs: 0,
    cachePartition: crypto.randomUUID(),
  });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers, redirect: "manual" },
    fetch: (input, init) => boundedFetch(fetcher, input, init),
    redirectPolicy: "same-origin",
    onInsufficientScope: "throw",
  });
  try {
    await client.connect(transport, { timeout: 10_000 });
    return await run(client);
  } catch (error) {
    throw mcpError(error);
  } finally {
    try { await transport.terminateSession(); } catch { /* best-effort close for legacy servers */ }
    try { await client.close(); } catch { /* preserve the original request error */ }
  }
}

export async function discoverRemoteCatalog(destination, credentials, onPage, fetcher = fetch) {
  return withMcpClient(destination.endpoint, destination.auth_type, credentials, fetcher, async (client) => {
    const seen = new Set();
    const cursors = new Set();
    let cursor;
    let pages = 0;
    let toolCount = 0;
    let catalogBytes = 0;
    do {
      pages += 1;
      if (pages > MCP_CATALOG_LIMITS.maxPages) {
        throw new AppError(502, "REMOTE_TOOL_PAGE_LIMIT", `MCP discovery exceeded ${MCP_CATALOG_LIMITS.maxPages} pages.`);
      }
      if (cursor !== undefined) {
        if (typeof cursor !== "string" || !cursor || new TextEncoder().encode(cursor).byteLength > MCP_CATALOG_LIMITS.maxCursorBytes) {
          throw new AppError(502, "REMOTE_INVALID_CURSOR", "The remote MCP server returned an invalid pagination cursor.");
        }
        if (cursors.has(cursor)) throw new AppError(502, "REMOTE_REPEATED_CURSOR", "The remote MCP server repeated a pagination cursor.");
        cursors.add(cursor);
      }
      // Supplying cursor explicitly makes the SDK return one raw page instead of
      // aggregating every page in memory. An omitted cursor requests page one.
      const request = { method: "tools/list", params: cursor === undefined ? {} : { cursor } };
      const page = await client.request(request, { cacheMode: "bypass", timeoutMs: 10_000 });
      if (!page || !Array.isArray(page.tools)) throw new AppError(502, "REMOTE_INVALID_RESPONSE", "The remote MCP server returned an invalid tool-list page.");
      const tools = [];
      for (const tool of page.tools) {
        if (!tool || typeof tool.name !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(tool.name) || seen.has(tool.name)) {
          throw new AppError(502, "REMOTE_INVALID_RESPONSE", "The remote MCP server returned an invalid or duplicate tool name.");
        }
        seen.add(tool.name);
        const bytes = new TextEncoder().encode(JSON.stringify(tool)).byteLength;
        if (bytes > MCP_CATALOG_LIMITS.maxToolBytes) {
          throw new AppError(502, "REMOTE_TOOL_SCHEMA_TOO_LARGE", `MCP tool ${tool.name} exceeds the ${MCP_CATALOG_LIMITS.maxToolBytes}-byte per-tool limit.`);
        }
        toolCount += 1;
        catalogBytes += bytes;
        if (toolCount > MCP_CATALOG_LIMITS.maxTools) {
          throw new AppError(502, "REMOTE_TOOL_LIMIT", `MCP discovery exceeded ${MCP_CATALOG_LIMITS.maxTools} tools.`);
        }
        if (catalogBytes > MCP_CATALOG_LIMITS.maxCatalogBytes) {
          throw new AppError(502, "REMOTE_CATALOG_TOO_LARGE", `MCP discovery exceeded the ${MCP_CATALOG_LIMITS.maxCatalogBytes}-byte catalog limit.`);
        }
        tools.push({
          ...tool,
          name: tool.name,
          description: typeof tool.description === "string" ? tool.description : "",
          inputSchema: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object", properties: {} },
          source: "mcp",
          remote_name: tool.name,
          operation_id: `mcp:${tool.name}`,
        });
      }
      if (onPage) await onPage(tools, { page: pages, toolCount, catalogBytes });
      if (page.nextCursor !== undefined && (typeof page.nextCursor !== "string" || !page.nextCursor
          || new TextEncoder().encode(page.nextCursor).byteLength > MCP_CATALOG_LIMITS.maxCursorBytes)) {
        throw new AppError(502, "REMOTE_INVALID_CURSOR", "The remote MCP server returned an invalid pagination cursor.");
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return {
      tool_count: toolCount,
      catalog_bytes: catalogBytes,
      pages,
      protocol_version: client.getNegotiatedProtocolVersion() ?? null,
      server_info: client.getServerVersion() ?? null,
      capabilities: client.getServerCapabilities() ?? {},
    };
  });
}

export async function discoverRemote(destination, credentials, fetcher = fetch) {
  const tools = [];
  const metadata = await discoverRemoteCatalog(destination, credentials, (page) => tools.push(...page), fetcher);
  return { ...metadata, tools };
}

export async function discoverRemoteTools(destination, credentials, fetcher = fetch) {
  return (await discoverRemote(destination, credentials, fetcher)).tools;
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
  return withMcpClient(destination.endpoint, destination.auth_type, credentials, fetcher, async (client) => {
    const result = await client.callTool({ name: tool.remote_name ?? tool.name, arguments: args }, { timeout: 10_000 });
    if (result?.isError) throw new RemoteMcpToolError(result);
    return result;
  });
}

export async function executeRemoteWriteTool(destination, credentials, tool, args, endpoint, fetcher = fetch) {
  if (tool.annotations?.readOnlyHint !== false || tool.annotations?.destructiveHint !== true) {
    throw new AppError(403, "OPERATION_NOT_ALLOWED", "The MCP operation is not an approved write operation.");
  }
  validateValue(args, tool.inputSchema, "arguments");
  return withMcpClient(endpoint, destination.auth_type, credentials, fetcher, async (client) => {
    const result = await client.callTool({ name: tool.remote_name ?? tool.name, arguments: args }, { timeout: 10_000 });
    if (result?.isError) throw new RemoteMcpToolError(result);
    return result;
  });
}
