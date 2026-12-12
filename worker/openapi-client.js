import { AppError, validateEndpoint } from "./security.js";
import { assertPublicEndpoint, authHeaders, validateValue } from "./mcp-client.js";

const MAX_SPEC_BYTES = 1_000_000;
const READ_METHODS = new Set(["get"]);

function resolveRef(document, value, depth = 0) {
  if (!value || typeof value !== "object" || !value.$ref) return value;
  if (depth > 8 || typeof value.$ref !== "string" || !value.$ref.startsWith("#/")) throw new AppError(400, "OPENAPI_UNSUPPORTED", "Only local OpenAPI references are supported.");
  const resolved = value.$ref.slice(2).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~")).reduce((node, key) => node?.[key], document);
  if (!resolved) throw new AppError(400, "OPENAPI_INVALID", "The OpenAPI document contains an unresolved reference.");
  return resolveRef(document, resolved, depth + 1);
}

function expandRefs(document, value, depth = 0) {
  if (!value || typeof value !== "object") return value;
  if (depth > 12) throw new AppError(400, "OPENAPI_INVALID", "The OpenAPI document contains deeply nested schemas.");
  if (Array.isArray(value)) return value.map((child) => expandRefs(document, child, depth + 1));
  const resolved = value.$ref ? resolveRef(document, value, depth) : value;
  const output = {};
  for (const [key, child] of Object.entries(resolved)) output[key] = expandRefs(document, child, depth + 1);
  return output;
}

function schemaFor(parameter) {
  if (parameter.schema && typeof parameter.schema === "object") return parameter.schema;
  const schema = {};
  for (const key of ["type", "format", "enum", "items", "minimum", "maximum", "minLength", "maxLength", "pattern"]) {
    if (parameter[key] !== undefined) schema[key] = parameter[key];
  }
  return Object.keys(schema).length ? schema : { type: "string" };
}

function apiServer(document, specUrl) {
  let base;
  if (Array.isArray(document.servers) && document.servers[0]?.url) {
    const server = document.servers[0];
    base = server.url;
    if (base.includes("{") || base.includes("}")) {
      for (const [name, variable] of Object.entries(server.variables ?? {})) {
        if (typeof variable?.default !== "string") throw new AppError(400, "OPENAPI_INVALID", `The OpenAPI server variable ${name} needs a default value.`);
        base = base.replaceAll(`{${name}}`, variable.default);
      }
    }
  } else if (document.swagger === "2.0" && document.host) {
    const scheme = Array.isArray(document.schemes) && document.schemes.length ? document.schemes.find((item) => item === "https") ?? document.schemes[0] : "https";
    base = `${scheme}://${document.host}${document.basePath ?? ""}`;
  } else if (document.swagger === "2.0" && document.basePath) {
    base = new URL(document.basePath, specUrl).href;
  } else {
    // OpenAPI 3 defaults to a relative server URL of `/` when `servers` is omitted.
    base = new URL("/", specUrl).href;
  }
  if (typeof base !== "string" || /[{}]/.test(base)) throw new AppError(400, "OPENAPI_INVALID", "The OpenAPI document must define a server URL with resolvable variables.");
  try { return validateEndpoint(new URL(base, specUrl).href); } catch { throw new AppError(400, "OPENAPI_INVALID", "The OpenAPI server URL must resolve to a public HTTPS URL without query or fragment."); }
}

export async function discoverOpenApi(specUrl, authType, credentials, fetcher = fetch, { includeWrites = false } = {}) {
  const spec = validateEndpoint(specUrl);
  await assertPublicEndpoint(spec, fetcher);
  const headers = await authHeaders(authType, credentials, fetcher);
  const response = await fetcher(spec, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json", ...headers } });
  if (response.status >= 300 && response.status < 400) throw new AppError(400, "REMOTE_REDIRECT_BLOCKED", "The OpenAPI URL redirected; redirects are blocked for security.");
  if (!response.ok) throw new AppError(502, "OPENAPI_UNAVAILABLE", `The OpenAPI document returned HTTP ${response.status}.`);
  if (Number(response.headers.get("content-length") ?? 0) > MAX_SPEC_BYTES) throw new AppError(502, "OPENAPI_TOO_LARGE", "The OpenAPI document exceeded the size limit.");
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > MAX_SPEC_BYTES) throw new AppError(502, "OPENAPI_TOO_LARGE", "The OpenAPI document exceeded the size limit.");
  let document;
  try { document = JSON.parse(text); } catch { throw new AppError(400, "OPENAPI_INVALID", "The OpenAPI document must be JSON (OpenAPI or Swagger format)."); }
  if (!(typeof document.openapi === "string" && document.openapi.startsWith("3.")) && document.swagger !== "2.0") throw new AppError(400, "OPENAPI_INVALID", "The URL did not return an OpenAPI 3.x or Swagger 2.0 JSON document.");
  const serverUrl = apiServer(document, spec);
  await assertPublicEndpoint(serverUrl, fetcher);
  if (!document.paths || typeof document.paths !== "object" || Array.isArray(document.paths)) throw new AppError(400, "OPENAPI_INVALID", "The OpenAPI document has no paths map.");
  const operations = [];
  const usedNames = new Set();
  for (const [path, pathItemValue] of Object.entries(document.paths).slice(0, 1000)) {
    if (!path.startsWith("/") || path.length > 1024 || /[?#\\]/.test(path) || path.split("/").some((part) => part === "." || part === "..")) continue;
    const pathItem = resolveRef(document, pathItemValue);
    for (const [method, rawOperation] of Object.entries(pathItem ?? {})) {
      const methodName = method.toLowerCase();
      const isRead = READ_METHODS.has(methodName);
      const isCreateScreen = includeWrites && methodName === "post" && path === "/api/sessions";
      if ((!isRead && !isCreateScreen) || !rawOperation || typeof rawOperation !== "object") continue;
      const operation = resolveRef(document, rawOperation);
      const parameters = [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])].map((p) => expandRefs(document, p));
      const props = {};
      const required = [];
      const accepted = [];
      for (const parameter of parameters) {
        if (parameter?.in === "body" && isCreateScreen) {
          props.body = expandRefs(document, parameter.schema ?? { type: "object" });
          if (parameter.required) required.push("body");
          continue;
        }
        if (!parameter || !["path", "query"].includes(parameter.in) || typeof parameter.name !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(parameter.name)) continue;
        const key = `${parameter.in}.${parameter.name}`;
        props[key] = schemaFor(parameter);
        if (parameter.required || parameter.in === "path") required.push(key);
        accepted.push({ name: parameter.name, in: parameter.in, required: Boolean(parameter.required || parameter.in === "path") });
      }
      if (isCreateScreen && operation.requestBody) {
        const requestBody = expandRefs(document, operation.requestBody);
        const bodySchema = requestBody.content?.["application/json"]?.schema ?? requestBody.content?.["application/*+json"]?.schema;
        if (!bodySchema || typeof bodySchema !== "object") throw new AppError(400, "OPENAPI_UNSUPPORTED", "The create-screen operation needs a JSON request body schema.");
        props.body = expandRefs(document, bodySchema);
        if (requestBody.required) required.push("body");
      }
      const rawName = typeof operation.operationId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(operation.operationId)
        ? operation.operationId : `${method.toUpperCase()}_${path.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "")}`;
      if (usedNames.has(rawName)) throw new AppError(400, "OPENAPI_INVALID", "The OpenAPI document contains duplicate operation IDs.");
      usedNames.add(rawName);
      operations.push({
        name: rawName,
        source: "openapi",
        operation_id: `openapi:${rawName}`,
        remote_name: rawName,
        description: String(operation.description || operation.summary || "").slice(0, 1000),
        method: method.toUpperCase(),
        path,
        parameters: accepted,
        inputSchema: { type: "object", properties: props, required, additionalProperties: false },
        annotations: isRead
          ? { readOnlyHint: true, destructiveHint: false }
          : { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      });
      if (operations.length > 200) throw new AppError(400, "OPENAPI_OPERATION_LIMIT", "The OpenAPI document contains too many GET operations.");
    }
  }
  if (!operations.length) throw new AppError(400, "OPENAPI_NO_READ_OPERATIONS", "No GET operations were found in the OpenAPI document.");
  if (new TextEncoder().encode(JSON.stringify(operations)).byteLength > 64_000) throw new AppError(400, "OPENAPI_TOO_LARGE", "The discovered operation metadata exceeds the storage limit.");
  return { serverUrl, operations };
}

export async function executeOpenApiOperation(destination, credentials, operation, args, fetcher = fetch, { allowCreateScreen = false } = {}) {
  const isRead = operation.method === "GET";
  const isCreateScreen = allowCreateScreen && operation.method === "POST" && operation.path === "/api/sessions";
  if (!isRead && !isCreateScreen) throw new AppError(403, "OPERATION_NOT_ALLOWED", "This OpenAPI operation is not enabled for execution.");
  validateValue(args, operation.inputSchema, "arguments");
  await assertPublicEndpoint(destination.endpoint, fetcher);
  const headers = await authHeaders(destination.auth_type, credentials, fetcher);
  let path = operation.path;
  const query = new URLSearchParams();
  for (const parameter of operation.parameters) {
    const key = `${parameter.in}.${parameter.name}`;
    if (!Object.hasOwn(args, key)) continue;
    const value = args[key];
    if (parameter.in === "path") {
      const stringValue = String(value);
      if (stringValue === "." || stringValue === ".." || /[\\/]/.test(stringValue)) throw new AppError(400, "INVALID_ARGUMENTS", `arguments.${key} is not a valid path segment.`);
      path = path.replace(`{${parameter.name}}`, encodeURIComponent(stringValue));
    }
    else if (Array.isArray(value)) for (const item of value) query.append(parameter.name, String(item));
    else query.set(parameter.name, String(value));
  }
  if (/[{}]/.test(path)) throw new AppError(400, "INVALID_ARGUMENTS", "All path parameters must be supplied.");
  const target = validateEndpoint(new URL(path.replace(/^\//, ""), destination.endpoint.replace(/\/+$/, "") + "/").href);
  if (query.size) {
    const url = new URL(target);
    url.search = query.toString();
    const response = await fetcher(url.href, { method: operation.method, redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json", ...(isCreateScreen ? { "content-type": "application/json" } : {}), ...headers }, ...(isCreateScreen ? { body: JSON.stringify(args.body) } : {}) });
    return readApiResponse(response);
  }
  const response = await fetcher(target, { method: operation.method, redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json", ...(isCreateScreen ? { "content-type": "application/json" } : {}), ...headers }, ...(isCreateScreen ? { body: JSON.stringify(args.body) } : {}) });
  return readApiResponse(response);
}

async function readApiResponse(response) {
  if (response.status >= 300 && response.status < 400) throw new AppError(400, "REMOTE_REDIRECT_BLOCKED", "The API endpoint redirected; redirects are blocked for security.");
  if (!response.ok) throw new AppError(502, "REMOTE_UNAVAILABLE", `The API endpoint returned HTTP ${response.status}.`);
  if (Number(response.headers.get("content-length") ?? 0) > MAX_SPEC_BYTES) throw new AppError(502, "REMOTE_RESPONSE_TOO_LARGE", "The API response exceeded the size limit.");
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > MAX_SPEC_BYTES) throw new AppError(502, "REMOTE_RESPONSE_TOO_LARGE", "The API response exceeded the size limit.");
  try { return JSON.parse(text); } catch { return { text: text.slice(0, 100_000) }; }
}
