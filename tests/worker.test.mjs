import assert from "node:assert/strict";
import { handleRequest } from "../worker/index.js";
import { decryptCredentials, encryptCredentials, validateAuth, validateEndpoint } from "../worker/security.js";
import { discoverRemoteTools } from "../worker/mcp-client.js";
import { operationRiskClass, page } from "../worker/ui.js";
import { RELEASE_VERSION } from "../worker/version.js";

const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const userId = "test-user-1";
const endpoint = "https://screen-manager.example.com/devel/mcp";

class FakeD1 {
  constructor() { this.rows = new Map(); }
  prepare(sql) {
    const query = sql.replace(/\s+/g, " ").trim();
    const thisDb = this;
    return {
      values: [],
      bind(...values) { this.values = values; return this; },
      async all() {
        if (query.startsWith("SELECT") && query.includes("FROM destinations WHERE user_id = ? ORDER BY")) {
          return { results: [...thisDb.rows.values()].filter((row) => row.user_id === this.values[0]).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map((row) => ({ ...row })) };
        }
        throw new Error("Unexpected D1 all query: " + query);
      },
      async first(column) {
        if (query.includes("COUNT(*)")) return [...thisDb.rows.values()].filter((row) => row.user_id === this.values[0]).length;
        if (query.startsWith("SELECT * FROM destinations")) return thisDb.rows.get(this.values[0] + ":" + this.values[1]) ?? null;
        throw new Error("Unexpected D1 first query: " + query + " " + column);
      },
      async run() {
        if (query.startsWith("INSERT INTO destinations")) {
          const [tenant, id, name, url, openapiUrl, mcpEndpoint, authType, encrypted, encryptedMcp, enabled, tools, discoveredAt, created, updated] = this.values;
          thisDb.rows.set(tenant + ":" + id, { user_id: tenant, id, name, endpoint: url, openapi_url: openapiUrl, mcp_endpoint: mcpEndpoint, auth_type: authType, encrypted_credentials: encrypted, encrypted_mcp_credentials: encryptedMcp, enabled, tools_json: tools, last_discovery_at: discoveredAt, created_at: created, updated_at: updated });
          return { success: true };
        }
        if (query.startsWith("UPDATE destinations SET tools_json")) {
          const [tools, discoveredAt, updated, tenant, id] = this.values;
          const old = thisDb.rows.get(tenant + ":" + id);
          if (old) thisDb.rows.set(tenant + ":" + id, { ...old, tools_json: tools, last_discovery_at: discoveredAt, updated_at: updated });
          return { success: true };
        }
        if (query.startsWith("UPDATE destinations SET")) {
          const [name, url, openapiUrl, mcpEndpoint, authType, encrypted, encryptedMcp, enabled, tools, discoveredAt, updated, tenant, id] = this.values;
          const old = thisDb.rows.get(tenant + ":" + id);
          if (old) thisDb.rows.set(tenant + ":" + id, { ...old, name, endpoint: url, openapi_url: openapiUrl, mcp_endpoint: mcpEndpoint, auth_type: authType, encrypted_credentials: encrypted, encrypted_mcp_credentials: encryptedMcp, enabled, tools_json: tools, last_discovery_at: discoveredAt, updated_at: updated });
          return { success: true };
        }
        if (query.startsWith("DELETE FROM destinations")) {
          thisDb.rows.delete(this.values[0] + ":" + this.values[1]);
          return { success: true };
        }
        throw new Error("Unexpected D1 run query: " + query);
      },
    };
  }
}

function identityHeaders(user = userId) {
  return { "content-type": "application/json", "oai-authenticated-user-id": user };
}

function mockRemote({ privateDns = false } = {}) {
  const calls = [];
  const fetcher = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type");
      const answer = type === "A" && !privateDns ? [{ type: 1, data: "93.184.216.34" }]
        : type === "A" && privateDns ? [{ type: 1, data: "192.0.2.1" }]
          : [];
      return Response.json({ Status: answer.length ? 0 : 3, Answer: answer }, { headers: { "content-type": "application/dns-json" } });
    }
    calls.push({ url: url.href, init });
    if (url.pathname === "/openapi.json") return Response.json({ openapi: "3.0.3", info: { title: "Sample API", version: "1" }, servers: [{ url: "/v1" }], paths: {
      "/api/sessions": { post: { operationId: "createSession", summary: "Create a screen", requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { name: { type: ["string", "null"], maxLength: 64 }, command: { type: ["string", "null"], maxLength: 4096 }, cwd: { type: ["string", "null"], maxLength: 2048 }, keep_open: { type: "boolean" } }, additionalProperties: false } } } }, responses: { "201": { description: "Created" } } } },
      "/items/{item_id}": { get: { operationId: "getItem", summary: "Get an item", description: "Returns one item by ID.", parameters: [ { name: "item_id", in: "path", required: true, schema: { type: "string", minLength: 1 } }, { name: "verbose", in: "query", schema: { type: "boolean" } } ], responses: { "200": { description: "Item" } } }, post: { operationId: "updateItem", responses: { "200": { description: "Updated" } } } },
    } });
    if (url.hostname === "api.example.com" && url.pathname === "/v1/api/sessions" && init.method === "POST") return Response.json({ id: "screen-1", command: JSON.parse(init.body).command }, { status: 201 });
    if (url.hostname === "api.example.com" && !url.pathname.endsWith("/mcp")) return Response.json({ id: url.pathname.split("/").at(-1), verbose: url.searchParams.get("verbose") });
    if (url.pathname === "/oauth/token") return Response.json({ access_token: "test", token_type: "Bearer", expires_in: 3600 });
    const body = JSON.parse(init.body);
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } });
    if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "list_sessions", description: "Lists sessions", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
      { name: "read_terminal_output", inputSchema: { type: "object", properties: { session_id: { type: "string", minLength: 1 }, lines: { type: "integer", minimum: 1, maximum: 10 } }, required: ["session_id"], additionalProperties: false }, annotations: { readOnlyHint: true } },
      { name: "send_input", inputSchema: { type: "object", properties: { session_id: { type: "string" }, text: { type: "string" }, keys: { type: "array", items: { type: "string" } }, enter: { type: "boolean" } }, required: ["session_id", "enter"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true } },
      { name: "submit_prompt", description: "Submit an agent prompt", inputSchema: { type: "object", properties: { session_id: { type: "string", minLength: 1 }, prompt: { type: "string", minLength: 1 }, revision: { type: "string", pattern: "^[a-f0-9]{64}$" } }, required: ["session_id", "prompt", "revision"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true } },
      { name: "write_project_file", inputSchema: { type: "object", properties: { session_id: { type: "string" }, path: { type: "string" }, content: { type: "string" } }, required: ["session_id", "path", "content"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true } },
    ] } });
    if (body.method === "tools/call" && body.params.arguments.session_id === "remote-error") return Response.json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "Terminal output has changed or this snapshot was already used. Read it again" }] } });
    if (body.method === "tools/call" && body.params.arguments.session_id === "rpc-error") return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32100, message: "Remote session is busy", data: { retry_after: 5 } } });
    if (body.method === "tools/call") return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ session_id: body.params.arguments.session_id, output: "sample output" }) }] } });
    throw new Error("Unexpected MCP method: " + body.method);
  };
  return { fetcher, calls };
}

async function request(env, path, method = "GET", body, user = userId, fetcher = fetch) {
  const headers = identityHeaders(user);
  return handleRequest(new Request("https://site.test" + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, fetcher);
}

const checks = [];
function check(name, run) { checks.push([name, run]); }

check("operation cards show read and write risk consistently for OpenAPI and MCP", async () => {
  for (const source of ["openapi", "mcp"]) {
    assert.equal(operationRiskClass("read"), "read", `${source} read operation`);
    assert.equal(operationRiskClass("write"), "write", `${source} write operation`);
  }
  assert.equal(operationRiskClass("unknown"), "");
  assert.match(page, /\.operation\.write \{ border-left: 3px solid #ff9a90; padding-left: 10px; \}/);
  assert.match(page, /\.operation\.read \{ border-left: 3px solid #72c7ff; padding-left: 10px; \}/);
  assert.match(page, /operationRiskClass\(tool\.risk\)/);
  assert.match(page, /const operationRiskClass = function operationRiskClass\(risk\)/);
});

check("endpoint and auth validation rejects insecure or malformed settings", async () => {
  assert.equal(validateEndpoint(endpoint), endpoint);
  for (const bad of ["http://example.com/mcp", "https://192.0.2.1/mcp", "https://invalid.example/mcp", "https://example.com/mcp?token=x"]) {
    assert.throws(() => validateEndpoint(bad));
  }
  assert.throws(() => validateAuth("api_key", { header_name: "Authorization", key: "secret" }));
  assert.throws(() => validateAuth("basic", { username: "bad:name", password: "secret" }));
  assert.deepEqual(validateAuth("none", {}), {});
});

check("credential encryption round-trips without storing plaintext", async () => {
  const credentials = { token: "apitest" };
  const sealed = await encryptCredentials(credentials, encryptionKey);
  assert.ok(!sealed.includes(credentials.token));
  assert.deepEqual(await decryptCredentials(sealed, encryptionKey), credentials);
});

check("admin destination setup stores encrypted credentials and isolates users", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const response = await request(env, "/api/destinations", "POST", {
    name: "Example destination",
    endpoint,
    auth_type: "bearer",
    credentials: { token: "apitest" },
  });
  assert.equal(response.status, 201);
  const saved = await response.json();
  const destinationId = saved.destination.id;
  const row = env.DB.rows.get(userId + ":" + destinationId);
  assert.ok(row.encrypted_credentials.includes("ciphertext"));
  assert.ok(!row.encrypted_credentials.includes("apitest"));

  const getResponse = await request(env, "/api/destinations");
  const listed = await getResponse.json();
  const serialized = JSON.stringify(listed);
  assert.equal(listed.destinations.length, 1);
  assert.ok(listed.destinations[0].has_credentials);
  assert.ok(!serialized.includes("apitest"));
  assert.ok(!serialized.includes("password"));

  const otherUser = await (await request(env, "/api/destinations", "GET", undefined, "test-user-2")).json();
  assert.deepEqual(otherUser.destinations, []);
});

check("discovery stores all MCP tools and read execution forwards calls with Bearer auth", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const created = await request(env, "/api/destinations", "POST", {
    name: "Example destination",
    endpoint,
    auth_type: "bearer",
    credentials: { token: "apitest" },
  });
  const { destination } = await created.json();
  const remote = mockRemote();
  const discoverResponse = await request(env, "/api/destinations/" + destination.id + "/discover", "POST", {}, userId, remote.fetcher);
  assert.equal(discoverResponse.status, 200);
  assert.deepEqual((await discoverResponse.json()).tool_names, ["list_sessions", "read_terminal_output", "send_input", "submit_prompt", "write_project_file"]);
  assert.ok(remote.calls.some((call) => call.init.headers.authorization === "Bearer apitest"));

  const mcpCall = await request(env, "/mcp", "POST", {
    jsonrpc: "2.0", id: "call-1", method: "tools/call", params: { name: "execute", arguments: {
      destination_id: destination.id,
      tool_name: "read_terminal_output",
      arguments: { session_id: "abc", lines: 2 },
    } },
  }, userId, remote.fetcher);
  const rpc = await mcpCall.json();
  assert.equal(rpc.result.isError, false);
  const result = JSON.parse(rpc.result.content[0].text);
  assert.equal(result.status, "ok");
  assert.equal(result.data.content[0].text, JSON.stringify({ session_id: "abc", output: "sample output" }));

  const remoteError = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "remote-error", method: "tools/call", params: { name: "execute", arguments: { destination_id: destination.id, tool_name: "read_terminal_output", arguments: { session_id: "remote-error", lines: 2 } } } }, userId, remote.fetcher);
  assert.deepEqual((await remoteError.json()).result, { isError: true, content: [{ type: "text", text: "Terminal output has changed or this snapshot was already used. Read it again" }] });

  const rpcError = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "rpc-error", method: "tools/call", params: { name: "execute", arguments: { destination_id: destination.id, tool_name: "read_terminal_output", arguments: { session_id: "rpc-error", lines: 2 } } } }, userId, remote.fetcher);
  assert.deepEqual((await rpcError.json()).error, { code: -32100, message: "Remote session is busy", data: { retry_after: 5 } });
});

check("API key, Basic and OAuth 2.0 credentials are applied server-side", async () => {
  const scenarios = [
    { type: "api_key", credentials: { header_name: "X-API-Key", key: "keytest" }, expected: (headers) => headers["X-API-Key"] === "keytest" },
    { type: "basic", credentials: { username: "utilizador", password: "pw" }, expected: (headers) => headers.authorization === "Basic " + btoa(Array.from(new TextEncoder().encode("utilizador:pw"), (byte) => String.fromCharCode(byte)).join("")) },
    { type: "oauth2_client_credentials", credentials: { token_url: "https://identity.example.com/oauth/token", client_id: "client-id", client_secret: "clitest", scope: "mcp:read" }, expected: (headers) => headers.authorization === "Bearer test" },
  ];
  for (const scenario of scenarios) {
    const remote = mockRemote();
    const credentials = validateAuth(scenario.type, scenario.credentials);
    await discoverRemoteTools({ endpoint, auth_type: scenario.type }, credentials, remote.fetcher);
    const destinationCall = remote.calls.find((call) => call.url === endpoint && JSON.parse(call.init.body).method === "initialize");
    assert.ok(destinationCall);
    assert.ok(scenario.expected(destinationCall.init.headers), scenario.type + " auth header not applied");
  }
});

check("executor rejects write operations, invalid arguments and private DNS", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const created = await request(env, "/api/destinations", "POST", { name: "Demo", endpoint, auth_type: "none", credentials: {} });
  const { destination } = await created.json();
  const remote = mockRemote();
  await request(env, "/api/destinations/" + destination.id + "/discover", "POST", {}, userId, remote.fetcher);

  const call = (toolName, args) => request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "x", method: "tools/call", params: { name: "execute", arguments: { destination_id: destination.id, tool_name: toolName, arguments: args } } });
  const denied = await (await call("submit_prompt", { prompt: "run" })).json();
  assert.equal(denied.result.isError, true);
  assert.equal(JSON.parse(denied.result.content[0].text).error.code, "OPERATION_NOT_ALLOWED");
  const invalid = await (await call("read_terminal_output", { session_id: "abc", lines: 11 })).json();
  assert.equal(JSON.parse(invalid.result.content[0].text).error.code, "INVALID_ARGUMENTS");

  const privateRemote = mockRemote({ privateDns: true });
  await assert.rejects(() => discoverRemoteTools({ endpoint, auth_type: "none" }, {}, privateRemote.fetcher), /public IP/);
  assert.equal(privateRemote.calls.length, 0);
});

check("OpenAPI registration stores and lists read operations with format and description", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const remote = mockRemote();
  const response = await request(env, "/api/destinations", "POST", {
    name: "Sample API", openapi_url: "https://api.example.com/openapi.json", auth_type: "bearer", credentials: { token: "apitest" },
  }, userId, remote.fetcher);
  assert.equal(response.status, 201);
  const { destination } = await response.json();
  assert.equal(destination.operation_count, 1);
  const mcpResponse = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "list", method: "tools/call", params: { name: "list_destinations", arguments: { query: "getitem", include_schemas: true } } });
  const listed = JSON.parse((await mcpResponse.json()).result.content[0].text);
  assert.equal(listed.destinations.length, 1);
  assert.equal(listed.destinations[0].tools[0].call_format, "GET /items/{item_id}?verbose={query.verbose}");
  assert.equal(listed.destinations[0].tools[0].description, "Returns one item by ID.");
  assert.equal(listed.destinations[0].tools[0].input_schema.properties["path.item_id"].type, "string");
  assert.deepEqual(listed.destinations[0].tools.map((tool) => tool.name), ["getItem"]);

  const call = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "call", method: "tools/call", params: { name: "execute", arguments: { destination_id: destination.id, tool_name: "getItem", arguments: { "path.item_id": "42", "query.verbose": true } } } }, userId, remote.fetcher);
  const result = JSON.parse((await call.json()).result.content[0].text);
  assert.equal(result.status, "ok");
  assert.ok(remote.calls.some((item) => item.url === "https://api.example.com/v1/items/42?verbose=true" && item.init.headers.authorization === "Bearer apitest"));

  const removed = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "remove", method: "tools/call", params: { name: "remove_destination", arguments: { destination_id: destination.id } } });
  assert.equal(JSON.parse((await removed.json()).result.content[0].text).status, "ok");
  const noDestinations = JSON.parse((await (await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "list2", method: "tools/call", params: { name: "list_destinations", arguments: {} } })).json()).result.content[0].text);
  assert.equal(noDestinations.destinations.length, 0);
});

check("Destination exposes guarded create-screen and prompt writes", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const remote = mockRemote();
  const response = await request(env, "/api/destinations", "POST", {
    name: "Example destination", openapi_url: "https://api.example.com/openapi.json", mcp_endpoint: "https://api.example.com/v1/mcp",
    auth_type: "bearer", credentials: { token: "apitest" }, mcp_token: "mcptest",
  }, userId, remote.fetcher);
  assert.equal(response.status, 201);
  const { destination } = await response.json();
  const tools = env.DB.rows.get(userId + ":" + destination.id).tools_json;
  assert.deepEqual(JSON.parse(tools).map((tool) => tool.name), ["createSession", "getItem", "list_sessions", "read_terminal_output", "send_input", "submit_prompt", "write_project_file"]);
  assert.equal(JSON.parse(tools)[0].annotations.destructiveHint, true);
  const operationsResponse = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "ops", method: "tools/call", params: { name: "list_destinations", arguments: { destination_id: destination.id } } });
  const operations = JSON.parse((await operationsResponse.json()).result.content[0].text).destinations[0].tools;
  assert.deepEqual(operations.map((tool) => tool.name), ["createSession", "getItem", "list_sessions", "read_terminal_output", "send_input", "submit_prompt", "write_project_file"]);
  assert.equal(operations.find((tool) => tool.name === "write_project_file").execution_supported, false);

  const create = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "create", method: "tools/call", params: { name: "create_screen", arguments: { destination_id: destination.id, name: "test-screen", command: "printf hello" } } }, userId, remote.fetcher);
  const createResult = JSON.parse((await create.json()).result.content[0].text);
  assert.equal(createResult.status, "ok");
  const post = remote.calls.find((call) => call.url === "https://api.example.com/v1/api/sessions");
  assert.equal(post.init.method, "POST");
  assert.deepEqual(JSON.parse(post.init.body), { name: "test-screen", command: "printf hello" });
  assert.equal(post.init.headers.authorization, "Bearer apitest");

  const prompt = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "prompt", method: "tools/call", params: { name: "submit_prompt", arguments: { destination_id: destination.id, session_id: "screen-1", prompt: "continue", revision: "a".repeat(64) } } }, userId, remote.fetcher);
  const promptResult = JSON.parse((await prompt.json()).result.content[0].text);
  assert.equal(promptResult.status, "ok");
  const promptCall = remote.calls.filter((call) => call.url === "https://api.example.com/v1/mcp" && JSON.parse(call.init.body).method === "tools/call").at(-1);
  assert.equal(promptCall.init.headers.authorization, "Bearer mcptest");
  assert.equal(JSON.parse(promptCall.init.body).params.arguments.revision, "a".repeat(64));

  const input = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "input", method: "tools/call", params: { name: "send_input", arguments: { destination_id: destination.id, session_id: "screen-1", text: "echo hello", enter: true } } }, userId, remote.fetcher);
  assert.equal(JSON.parse((await input.json()).result.content[0].text).status, "ok");
  const inputCall = remote.calls.filter((call) => call.url === "https://api.example.com/v1/mcp" && JSON.parse(call.init.body).method === "tools/call").at(-1);
  assert.equal(JSON.parse(inputCall.init.body).params.name, "send_input");
  assert.equal(JSON.parse(inputCall.init.body).params.arguments.enter, true);

  const unsupportedWrite = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "write", method: "tools/call", params: { name: "execute", arguments: { destination_id: destination.id, tool_name: "write_project_file", arguments: { session_id: "screen-1", path: "artifact.txt", content: "sample" } } } }, userId, remote.fetcher);
  assert.equal(JSON.parse((await unsupportedWrite.json()).result.content[0].text).error.code, "OPERATION_NOT_ALLOWED");
});

check("MCP connection is user-authenticated and registration tools are distinct", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const unauthenticated = await handleRequest(new Request("https://site.test/mcp", { method: "POST", body: "{}" }), env);
  assert.equal(unauthenticated.status, 401);
  const discovery = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "version", method: "server/discover" });
  assert.equal((await discovery.json()).result._meta["io.modelcontextprotocol/serverInfo"].version, RELEASE_VERSION);
  const response = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "tools", method: "tools/list", params: {} });
  assert.deepEqual((await response.json()).result.tools.map((tool) => tool.name), ["add_destination", "create_screen", "send_input", "submit_prompt", "remove_destination", "list_destinations", "execute"]);
});

for (const [name, run] of checks) {
  await run();
  console.log("ok - " + name);
}
console.log("Passed " + checks.length + " checks.");
