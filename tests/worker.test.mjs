import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { handleRequest } from "../worker/index.js";
import { decryptCredentials, encryptCredentials, validateAuth, validateEndpoint } from "../worker/security.js";
import { discoverRemoteCatalog, discoverRemoteTools, MCP_CATALOG_LIMITS } from "../worker/mcp-client.js";

const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const userId = "test-user-1";
const endpoint = "https://mcp.example.org/mcp";

class FakeD1 {
  constructor() {
    this.rows = new Map();
    this.schemaColumns = new Set(["user_id", "id", "name", "endpoint", "auth_type", "encrypted_credentials", "enabled", "tools_json", "last_discovery_at", "created_at", "updated_at", "openapi_url", "mcp_endpoint", "encrypted_mcp_credentials"]);
    this.oauthTransactions = new Map();
    this.catalogRevisions = new Map();
    this.catalogTools = [];
  }
  async batch(statements) {
    const snapshot = {
      rows: structuredClone(this.rows), revisions: structuredClone(this.catalogRevisions),
      tools: structuredClone(this.catalogTools), oauth: structuredClone(this.oauthTransactions),
    };
    try { return await Promise.all(statements.map((statement) => statement.query.startsWith("SELECT") ? statement.all() : statement.run())); }
    catch (error) {
      this.rows = snapshot.rows; this.catalogRevisions = snapshot.revisions;
      this.catalogTools = snapshot.tools; this.oauthTransactions = snapshot.oauth;
      throw error;
    }
  }
  prepare(sql) {
    const query = sql.replace(/\s+/g, " ").trim();
    const thisDb = this;
    return {
      query,
      values: [],
      bind(...values) { this.values = values; return this; },
      async all() {
        if (query === "PRAGMA table_info(destinations)") return { results: [...thisDb.schemaColumns].map((name) => ({ name })) };
        if (query.startsWith("SELECT operation_id FROM destination_catalog_tools")) {
          const [tenant, id, revision] = this.values;
          return { results: thisDb.catalogTools.filter((row) => row.user_id === tenant && row.destination_id === id && row.revision === revision && row.read_only === 1).map((row) => ({ operation_id: row.operation_id })) };
        }
        if (query.includes("FROM destination_catalog_tools c JOIN destinations d")) {
          const [tenant, search, ...tail] = this.values;
          const destinationId = query.includes("c.destination_id = ?") ? tail.shift() : undefined;
          const limit = tail[0]; const offset = tail[1];
          const matches = thisDb.catalogTools.filter((tool) => {
            const destination = thisDb.rows.get(tool.user_id + ":" + tool.destination_id);
            return tool.user_id === tenant && tool.source === "mcp" && destination?.mcp_catalog_revision === tool.revision
              && tool.search_text.includes(search) && (!destinationId || tool.destination_id === destinationId);
          }).sort((a, b) => {
            const aName = thisDb.rows.get(a.user_id + ":" + a.destination_id)?.name ?? "";
            const bName = thisDb.rows.get(b.user_id + ":" + b.destination_id)?.name ?? "";
            return aName.localeCompare(bName) || a.ordinal - b.ordinal;
          }).slice(offset, offset + limit);
          const results = matches.map((tool) => {
            const destination = thisDb.rows.get(tool.user_id + ":" + tool.destination_id);
            const row = { destination_id: tool.destination_id, destination_name: destination.name, operation_id: tool.operation_id, name: tool.name, description: tool.description, annotations_json: tool.annotations_json, read_only: tool.read_only, catalog_sources_json: destination.catalog_sources_json };
            if (query.includes(", c.tool_json")) row.tool_json = tool.tool_json;
            return row;
          });
          return { results };
        }
        if (query.startsWith("SELECT operation_id, name, tool_hash, read_only FROM destination_catalog_tools")) {
          const [tenant, id, revision] = this.values;
          return { results: thisDb.catalogTools.filter((row) => row.user_id === tenant && row.destination_id === id && row.revision === revision).sort((a, b) => a.ordinal - b.ordinal).map(({ operation_id, name, tool_hash, read_only }) => ({ operation_id, name, tool_hash, read_only })) };
        }
        if (query.includes("FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ?")) {
          const [tenant, id, revision, ...rest] = this.values;
          const hasSearch = query.includes("instr(search_text, ?) > 0");
          const search = hasSearch ? rest.shift() : null;
          const limit = rest.shift(); const offset = rest.shift() ?? 0;
          const matches = thisDb.catalogTools.filter((row) => row.user_id === tenant && row.destination_id === id && row.revision === revision && (!search || row.search_text.includes(search))).sort((a, b) => a.ordinal - b.ordinal).slice(offset, offset + limit);
          return { results: matches.map((row) => query.includes(", tool_json") ? ({ operation_id: row.operation_id, name: row.name, description: row.description, search_text: row.search_text, annotations_json: row.annotations_json, read_only: row.read_only, ordinal: row.ordinal, tool_json: row.tool_json }) : ({ operation_id: row.operation_id, name: row.name, description: row.description, search_text: row.search_text, annotations_json: row.annotations_json, read_only: row.read_only, ordinal: row.ordinal })) };
        }
        if (query.startsWith("SELECT") && query.includes("FROM destinations WHERE user_id = ? ORDER BY")) {
          return { results: [...thisDb.rows.values()].filter((row) => row.user_id === this.values[0]).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map((row) => ({ ...row })) };
        }
        throw new Error("Unexpected D1 all query: " + query);
      },
      async first(column) {
        if (query.startsWith("SELECT COUNT(*) AS count FROM destinations")) return [...thisDb.rows.values()].filter((row) => row.user_id === this.values[0]).length;
        if (query.startsWith("SELECT COUNT(*) AS count FROM destination_catalog_tools c JOIN destinations d")) {
          const [tenant, search, destinationId] = this.values;
          return thisDb.catalogTools.filter((tool) => tool.user_id === tenant && tool.search_text.includes(search)
            && (!destinationId || tool.destination_id === destinationId)
            && thisDb.rows.get(tool.user_id + ":" + tool.destination_id)?.mcp_catalog_revision === tool.revision).length;
        }
        if (query.startsWith("SELECT COUNT(*) AS count FROM destination_catalog_tools")) {
          const [tenant, id, revision, search] = this.values;
          const readOnlyOnly = query.includes("AND read_only = 1");
          return thisDb.catalogTools.filter((row) => row.user_id === tenant && row.destination_id === id && row.revision === revision && (!search || row.search_text.includes(search)) && (!readOnlyOnly || row.read_only === 1)).length;
        }
        if (query.startsWith("SELECT revision FROM destination_catalog_revisions")) {
          const [tenant, id, revision] = this.values;
          return thisDb.catalogRevisions.get(tenant + ":" + id + ":" + revision)?.state === "staging" ? { revision } : null;
        }
        if (query.startsWith("SELECT tool_json FROM destination_catalog_tools")) {
          const [tenant, id, revision, operationId] = this.values;
          return thisDb.catalogTools.find((row) => row.user_id === tenant && row.destination_id === id && row.revision === revision && row.operation_id === operationId) ?? null;
        }
        if (query.startsWith("UPDATE destinations SET mcp_catalog_revision") && query.includes("RETURNING id")) {
          const [mcpRevision, tools, sources, revision, version, status, allowlist, discovered, updated, tenant, id, expectedRevision] = this.values;
          const key = tenant + ":" + id;
          const old = thisDb.rows.get(key);
          if (!old || old.mcp_catalog_revision !== expectedRevision) return null;
          thisDb.rows.set(key, { ...old, mcp_catalog_revision: mcpRevision, tools_json: tools, catalog_sources_json: sources, catalog_revision: revision, protocol_version: version, discovery_status: status, read_allowlist_json: allowlist, last_discovery_at: discovered, updated_at: updated });
          return { id };
        }
        if (query.startsWith("SELECT * FROM oauth_transactions")) return thisDb.oauthTransactions?.get(this.values[0]) ?? null;
        if (query.startsWith("SELECT * FROM destinations")) return thisDb.rows.get(this.values[0] + ":" + this.values[1]) ?? null;
        throw new Error("Unexpected D1 first query: " + query + " " + column);
      },
      async run() {
        if (query.startsWith("ALTER TABLE destinations ADD COLUMN ")) {
          const name = query.slice("ALTER TABLE destinations ADD COLUMN ".length).split(" ")[0];
          thisDb.schemaColumns.add(name);
          return { success: true };
        }
        if (query.startsWith("UPDATE destinations SET protocol = CASE")) return { success: true };
        if (query.startsWith("CREATE TABLE IF NOT EXISTS destination_catalog_revisions") || query.startsWith("CREATE TABLE IF NOT EXISTS destination_catalog_tools") || query.startsWith("CREATE INDEX IF NOT EXISTS destination_catalog_tools_")) return { success: true };
        if (query.startsWith("CREATE TABLE IF NOT EXISTS oauth_transactions") || query.startsWith("CREATE INDEX IF NOT EXISTS oauth_transactions_expiry")) return { success: true };
        if (query.startsWith("INSERT INTO destination_catalog_revisions")) {
          const [tenant, id, revision, created] = this.values;
          thisDb.catalogRevisions.set(tenant + ":" + id + ":" + revision, { user_id: tenant, destination_id: id, source: "mcp", revision, state: "staging", created_at: created, tool_count: 0, catalog_bytes: 0 });
          return { success: true };
        }
        if (query.startsWith("INSERT INTO destination_catalog_tools")) {
          const [tenant, id, revision, operation_id, name, description, search_text, annotations_json, tool_hash, read_only, ordinal, tool_json] = this.values;
          if (thisDb.catalogTools.some((row) => row.user_id === tenant && row.destination_id === id && row.revision === revision && row.operation_id === operation_id)) throw new Error("duplicate catalog tool");
          thisDb.catalogTools.push({ user_id: tenant, destination_id: id, source: "mcp", revision, operation_id, name, description, search_text, annotations_json, tool_hash, read_only, ordinal, tool_json });
          return { success: true };
        }
        if (query.startsWith("UPDATE destination_catalog_revisions SET state = 'retired'")) {
          const [tenant, id] = this.values;
          for (const [key, row] of thisDb.catalogRevisions) if (row.user_id === tenant && row.destination_id === id && row.state === "active") thisDb.catalogRevisions.set(key, { ...row, state: "retired" });
          return { success: true };
        }
        if (query.startsWith("UPDATE destination_catalog_revisions SET state = 'active'")) {
          const [tool_count, catalog_bytes, tenant, id, revision] = this.values;
          const key = tenant + ":" + id + ":" + revision; const row = thisDb.catalogRevisions.get(key);
          if (row?.state === "staging") thisDb.catalogRevisions.set(key, { ...row, state: "active", tool_count, catalog_bytes });
          return { success: true };
        }
        if (query.startsWith("DELETE FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ?")) {
          const [tenant, id, revision] = this.values;
          thisDb.catalogTools = thisDb.catalogTools.filter((row) => !(row.user_id === tenant && row.destination_id === id && row.revision === revision));
          return { success: true };
        }
        if (query.startsWith("DELETE FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ?")) {
          const [tenant, id, revision] = this.values; const key = tenant + ":" + id + ":" + revision;
          if (thisDb.catalogRevisions.get(key)?.state === "staging") thisDb.catalogRevisions.delete(key);
          return { success: true };
        }
        if (query.startsWith("DELETE FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ? AND revision IN")) {
          const [tenant, id] = this.values;
          const retired = new Set([...thisDb.catalogRevisions.values()].filter((row) => row.user_id === tenant && row.destination_id === id && row.state === "retired").map((row) => row.revision));
          thisDb.catalogTools = thisDb.catalogTools.filter((row) => !(row.user_id === tenant && row.destination_id === id && retired.has(row.revision)));
          return { success: true };
        }
        if (query.startsWith("DELETE FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND state = 'retired'")) {
          const [tenant, id] = this.values;
          for (const [key, row] of thisDb.catalogRevisions) if (row.user_id === tenant && row.destination_id === id && row.state === "retired") thisDb.catalogRevisions.delete(key);
          return { success: true };
        }
        if (query === "DELETE FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ?") {
          const [tenant, id] = this.values;
          thisDb.catalogTools = thisDb.catalogTools.filter((row) => !(row.user_id === tenant && row.destination_id === id));
          return { success: true };
        }
        if (query === "DELETE FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ?") {
          const [tenant, id] = this.values;
          for (const [key, row] of thisDb.catalogRevisions) if (row.user_id === tenant && row.destination_id === id) thisDb.catalogRevisions.delete(key);
          return { success: true };
        }
        if (query.startsWith("DELETE FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ? AND revision IN")) {
          const [tenant, id] = this.values;
          const stale = new Set([...thisDb.catalogRevisions.values()].filter((row) => row.user_id === tenant && row.destination_id === id && row.state === "staging" && row.created_at < this.values[4]).map((row) => row.revision));
          thisDb.catalogTools = thisDb.catalogTools.filter((row) => !(row.user_id === tenant && row.destination_id === id && stale.has(row.revision)));
          return { success: true };
        }
        if (query.startsWith("DELETE FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ? AND state = 'staging'")) return { success: true };
        if (query.startsWith("INSERT INTO oauth_transactions")) {
          const [state, tenant, destinationId, callback, metadata, origin, encrypted, expires] = this.values;
          thisDb.oauthTransactions ??= new Map();
          thisDb.oauthTransactions.set(state, { state, user_id: tenant, destination_id: destinationId, callback_url: callback, metadata_url: metadata, origin, encrypted_data: encrypted, expires_at: expires });
          return { success: true };
        }
        if (query.startsWith("DELETE FROM oauth_transactions")) {
          thisDb.oauthTransactions?.delete(this.values[0]);
          return { success: true };
        }
        if (query.startsWith("UPDATE destinations SET mcp_auth_type")) {
          const [authType, encrypted, updated, tenant, id] = this.values;
          const old = thisDb.rows.get(tenant + ":" + id);
          if (old) thisDb.rows.set(tenant + ":" + id, { ...old, mcp_auth_type: authType, encrypted_mcp_credentials: encrypted, updated_at: updated });
          return { success: true };
        }
        if (query.startsWith("UPDATE destinations SET mcp_catalog_revision")) {
          const [mcpRevision, tools, sources, revision, version, status, allowlist, discovered, updated, tenant, id, tenantCheck, idCheck, revisionCheck] = this.values;
          const key = tenant + ":" + id;
          const active = thisDb.catalogRevisions.get(tenantCheck + ":" + idCheck + ":" + revisionCheck)?.state === "active";
          const old = thisDb.rows.get(key);
          if (old && active) thisDb.rows.set(key, { ...old, mcp_catalog_revision: mcpRevision, tools_json: tools, catalog_sources_json: sources, catalog_revision: revision, protocol_version: version, discovery_status: status, read_allowlist_json: allowlist, last_discovery_at: discovered, updated_at: updated });
          return { success: true };
        }
        if (query.startsWith("INSERT INTO destinations")) {
          const [tenant, id, name, url, openapiUrl, mcpEndpoint, authType, mcpAuthType, encrypted, encryptedMcp, protocol, enabled, tools, sources, revision, version, status, allowlist, discoveredAt, created, updated] = this.values;
          thisDb.rows.set(tenant + ":" + id, { user_id: tenant, id, name, endpoint: url, openapi_url: openapiUrl, mcp_endpoint: mcpEndpoint, auth_type: authType, mcp_auth_type: mcpAuthType, encrypted_credentials: encrypted, encrypted_mcp_credentials: encryptedMcp, protocol, enabled, tools_json: tools, catalog_sources_json: sources, catalog_revision: revision, mcp_catalog_revision: null, protocol_version: version, discovery_status: status, read_allowlist_json: allowlist, last_discovery_at: discoveredAt, created_at: created, updated_at: updated });
          return { success: true };
        }
        if (query.startsWith("UPDATE destinations SET endpoint = ?")) {
          const [endpoint, protocol, tools, sources, revision, version, status, allowlist, discoveredAt, updated, tenant, id] = this.values;
          const old = thisDb.rows.get(tenant + ":" + id);
          if (old) thisDb.rows.set(tenant + ":" + id, { ...old, endpoint, protocol: protocol ?? old.protocol, tools_json: tools, catalog_sources_json: sources, catalog_revision: revision, protocol_version: version, discovery_status: status, read_allowlist_json: allowlist, last_discovery_at: discoveredAt, updated_at: updated });
          return { success: true };
        }
        if (query.startsWith("UPDATE destinations SET read_allowlist_json")) {
          const [allowlist, updated, tenant, id] = this.values;
          const old = thisDb.rows.get(tenant + ":" + id);
          if (old) thisDb.rows.set(tenant + ":" + id, { ...old, read_allowlist_json: allowlist, updated_at: updated });
          return { success: true };
        }
        if (query.startsWith("UPDATE destinations SET tools_json")) {
          const [tools, discoveredAt, updated, tenant, id] = this.values;
          const old = thisDb.rows.get(tenant + ":" + id);
          if (old) thisDb.rows.set(tenant + ":" + id, { ...old, tools_json: tools, last_discovery_at: discoveredAt, updated_at: updated });
          return { success: true };
        }
        if (query.startsWith("UPDATE destinations SET")) {
          const [name, url, openapiUrl, mcpEndpoint, authType, mcpAuthType, encrypted, encryptedMcp, protocol, enabled, tools, sources, revision, mcpCatalogRevision, version, status, allowlist, discoveredAt, updated, tenant, id] = this.values;
          const old = thisDb.rows.get(tenant + ":" + id);
          if (old) thisDb.rows.set(tenant + ":" + id, { ...old, name, endpoint: url, openapi_url: openapiUrl, mcp_endpoint: mcpEndpoint, auth_type: authType, mcp_auth_type: mcpAuthType, encrypted_credentials: encrypted, encrypted_mcp_credentials: encryptedMcp, protocol, enabled, tools_json: tools, catalog_sources_json: sources, catalog_revision: revision, mcp_catalog_revision: mcpCatalogRevision, protocol_version: version, discovery_status: status, read_allowlist_json: allowlist, last_discovery_at: discoveredAt, updated_at: updated });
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

function mockRemote({ privateDns = false, batchInput = false, toolPages = null, pageErrorAt = null, repeatCursor = false } = {}) {
  const calls = [];
  const files = new Map();
  const fetcher = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const requestHeaders = init.headers ?? input.headers ?? {};
    const requestInit = { ...init, method: init.method ?? input.method, headers: Object.fromEntries(new Headers(requestHeaders).entries()), body: init.body ?? (input instanceof Request ? await input.clone().text() : undefined) };
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type");
      const answer = type === "A" && !privateDns ? [{ type: 1, data: "93.184.216.34" }]
        : type === "A" && privateDns ? [{ type: 1, data: "10.20.30.40" }]
          : [];
      return Response.json({ Status: answer.length ? 0 : 3, Answer: answer }, { headers: { "content-type": "application/dns-json" } });
    }
    calls.push({ url: url.href, init: requestInit });
    if (url.pathname === "/openapi.json") return Response.json({ openapi: "3.0.3", info: { title: "Sample API", version: "1" }, servers: [{ url: "/v1" }], paths: {
      "/api/sessions": { post: { operationId: "createSession", summary: "Create a screen", requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { name: { type: ["string", "null"], maxLength: 64 }, command: { type: ["string", "null"], maxLength: 4096 }, cwd: { type: ["string", "null"], maxLength: 2048 }, keep_open: { type: "boolean" } }, additionalProperties: false } } } }, responses: { "201": { description: "Created" } } } },
      "/items/{item_id}": { get: { operationId: "getItem", summary: "Get an item", description: "Returns one item by ID.", parameters: [ { name: "item_id", in: "path", required: true, schema: { type: "string", minLength: 1 } }, { name: "verbose", in: "query", schema: { type: "boolean" } } ], responses: { "200": { description: "Item" } } }, post: { operationId: "updateItem", responses: { "200": { description: "Updated" } } } },
    } });
    if (url.hostname === "api.example.com" && url.pathname === "/v1/api/sessions" && requestInit.method === "POST") return Response.json({ id: "screen-1", command: JSON.parse(requestInit.body).command }, { status: 201 });
    if (url.hostname === "api.example.com" && !url.pathname.endsWith("/mcp")) return Response.json({ id: url.pathname.split("/").at(-1), verbose: url.searchParams.get("verbose") });
    if (url.pathname === "/oauth/token") return Response.json({ access_token: "oauth-access-token", token_type: "Bearer", expires_in: 3600 });
    const body = JSON.parse(requestInit.body);
    if (body.method === "server/discover") return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "Fixture MCP", version: "1.0" } } });
    if (body.method === "tools/list" && toolPages) {
      const requestedCursor = body.params?.cursor;
      const pageIndex = requestedCursor === undefined ? 0 : Number(String(requestedCursor).replace("cursor-", ""));
      if (pageErrorAt === pageIndex) return new Response("interrupted", { status: 503 });
      const result = { tools: toolPages[pageIndex] ?? [] };
      if (pageIndex + 1 < toolPages.length) result.nextCursor = repeatCursor && pageIndex > 0 ? requestedCursor : `cursor-${pageIndex + 1}`;
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    }
    if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "list_sessions", description: "Lists sessions", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
      { name: "read_terminal_output", inputSchema: { type: "object", properties: { session_id: { type: "string", minLength: 1 }, lines: { type: "integer", minimum: 1, maximum: 10 } }, required: ["session_id"], additionalProperties: false }, annotations: { readOnlyHint: true } },
      { name: "send_input", inputSchema: batchInput
        ? { type: "object", properties: { session_id: { type: "string" }, inputs: { type: "array", items: { type: "string" } }, delay_ms: { type: "integer", default: 200 }, enter: { type: "boolean" } }, required: ["session_id", "inputs", "delay_ms"], additionalProperties: false }
        : { type: "object", properties: { session_id: { type: "string" }, text: { type: "string" }, keys: { type: "array", items: { type: "string" } }, enter: { type: "boolean" }, enter_key: { type: "string" } }, required: ["session_id", "enter"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true } },
      { name: "submit_prompt", description: "Submit an agent prompt", inputSchema: { type: "object", properties: { session_id: { type: "string", minLength: 1 }, prompt: { type: "string", minLength: 1 }, revision: { type: "string", pattern: "^[a-f0-9]{64}$" } }, required: ["session_id", "prompt", "revision"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true } },
      { name: "write_project_file", inputSchema: { type: "object", properties: { session_id: { type: "string" }, path: { type: "string" }, content: { type: "string" }, encoding: { type: "string", enum: ["utf-8", "base64"] }, expected_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, create_dirs: { type: "boolean" } }, required: ["session_id", "path", "content"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true } },
      { name: "read_project_file", inputSchema: { type: "object", properties: { session_id: { type: "string" }, path: { type: "string" }, encoding: { type: "string", enum: ["utf-8", "base64"] } }, required: ["session_id", "path"], additionalProperties: false }, annotations: { readOnlyHint: true } },
    ] } });
    if (body.method === "tools/call" && body.params.arguments.session_id === "remote-error") return Response.json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "Terminal output has changed or this snapshot was already used. Read it again" }] } });
    if (body.method === "tools/call" && body.params.arguments.session_id === "rpc-error") return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32100, message: "Remote session is busy", data: { retry_after: 5 } } });
    if (body.method === "tools/call" && body.params.name === "write_project_file") {
      const args = body.params.arguments;
      const fileKey = args.session_id + ":" + args.path;
      const current = files.get(fileKey);
      if (current && !args.expected_sha256) return Response.json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "File already exists. Read it and provide its SHA-256 to replace it" }] } });
      if (current && createHash("sha256").update(current).digest("hex") !== args.expected_sha256) return Response.json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "File changed. Read it again before replacing it" }] } });
      const data = args.encoding === "base64" ? Buffer.from(args.content, "base64") : Buffer.from(args.content, "utf8");
      files.set(fileKey, data);
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ path: args.path, size: data.length, sha256: createHash("sha256").update(data).digest("hex") }) }] } });
    }
    if (body.method === "tools/call" && body.params.name === "read_project_file") {
      const args = body.params.arguments;
      const data = files.get(args.session_id + ":" + args.path);
      if (!data) return Response.json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "File not found" }] } });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ path: args.path, encoding: "utf-8", content: data.toString("utf8"), sha256: createHash("sha256").update(data).digest("hex") }) }] } });
    }
    if (body.method === "tools/call") return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ session_id: body.params.arguments.session_id, output: "sample output" }) }] } });
    throw new Error("Unexpected MCP method: " + body.method);
  };
  return { fetcher, calls, files };
}

function catalogTool(index, description = `Synthetic operation ${index}`) {
  return { name: `tool_${index}`, description, inputSchema: { type: "object", properties: { value: { type: "string", description: `Value for ${index}` } }, required: ["value"], additionalProperties: false }, annotations: { readOnlyHint: true } };
}

async function request(env, path, method = "GET", body, user = userId, fetcher = fetch) {
  const headers = identityHeaders(user);
  return handleRequest(new Request("https://site.test" + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, fetcher);
}

const checks = [];
function check(name, run) { checks.push([name, run]); }

check("endpoint and auth validation rejects insecure or malformed settings", async () => {
  assert.equal(validateEndpoint(endpoint), endpoint);
  assert.equal(validateEndpoint("https://ha.example.org/api/mcp"), "https://ha.example.org/api/mcp");
  assert.equal(validateEndpoint("https://ha.example.org:8123/api/mcp"), "https://ha.example.org:8123/api/mcp");
  assert.equal(validateEndpoint("https://api.example.org:9443/mcp"), "https://api.example.org:9443/mcp");
  for (const bad of ["http://example.com/mcp", "https://127.0.0.1/mcp", "https://localhost/mcp", "https://example.com/mcp?token=secret"]) {
    assert.throws(() => validateEndpoint(bad));
  }
  assert.throws(() => validateAuth("api_key", { header_name: "Authorization", key: "secret" }));
  assert.throws(() => validateAuth("basic", { username: "bad:name", password: "secret" }));
  assert.deepEqual(validateAuth("none", {}), {});
});

check("credential encryption round-trips without storing plaintext", async () => {
  const credentials = { token: "very-secret-token" };
  const sealed = await encryptCredentials(credentials, encryptionKey);
  assert.ok(!sealed.includes(credentials.token));
  assert.deepEqual(await decryptCredentials(sealed, encryptionKey), credentials);
});

check("admin destination setup stores encrypted credentials and isolates users", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const response = await request(env, "/api/destinations", "POST", {
    name: "Screen Manager",
    endpoint,
    auth_type: "bearer",
    credentials: { token: "very-secret-token" },
  });
  assert.equal(response.status, 201);
  const saved = await response.json();
  const destinationId = saved.destination.id;
  const row = env.DB.rows.get(userId + ":" + destinationId);
  assert.ok(row.encrypted_credentials.includes("ciphertext"));
  assert.ok(!row.encrypted_credentials.includes("very-secret-token"));

  const getResponse = await request(env, "/api/destinations");
  const listed = await getResponse.json();
  const serialized = JSON.stringify(listed);
  assert.ok(Array.isArray(listed.destinations), JSON.stringify(listed));
  assert.equal(listed.destinations.length, 1);
  assert.ok(listed.destinations[0].has_credentials);
  assert.ok(!serialized.includes("very-secret-token"));
  assert.ok(!serialized.includes("password"));

  const otherUser = await (await request(env, "/api/destinations", "GET", undefined, "test-user-2")).json();
  assert.deepEqual(otherUser.destinations, []);
});

check("destination registration requires at least one URL and allows the hybrid pair", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const missing = await request(env, "/api/destinations", "POST", { name: "Missing URL", auth_type: "none", credentials: {} });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, "ENDPOINT_REQUIRED");
  const remote = mockRemote();
  const hybrid = await request(env, "/api/destinations", "POST", {
    name: "Hybrid", mcp_endpoint: endpoint, openapi_url: "https://api.example.com/openapi.json",
    auth_type: "none", credentials: {}, mcp_auth_type: "none", mcp_credentials: {},
  }, userId, remote.fetcher);
  assert.equal(hybrid.status, 201);
  const registered = (await hybrid.json()).destination;
  assert.equal(registered.protocol, "hybrid");
  assert.equal(registered.openapi_url, "https://api.example.com/openapi.json");
  assert.equal(registered.mcp_endpoint, endpoint);
});

check("OAuth uses a browser authorization code callback and stores tokens encrypted", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const mcpUrl = "https://mcp.example.org/mcp";
  const authOrigin = "https://identity.example.org";
  const tokenGrants = [];
  const fetcher = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const requestInit = { ...init, body: init.body ?? (input instanceof Request ? await input.clone().text() : undefined) };
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type");
      const answer = type === "A" ? [{ type: 1, data: "93.184.216.34" }] : [];
      return Response.json({ Status: answer.length ? 0 : 3, Answer: answer });
    }
    if (url.pathname.includes("oauth-protected-resource")) return Response.json({ resource: "https://mcp.example.org", authorization_servers: [authOrigin] });
    if (url.hostname === "identity.example.org" && url.pathname.endsWith("/.well-known/oauth-authorization-server")) return Response.json({
      issuer: authOrigin, authorization_endpoint: authOrigin + "/authorize", token_endpoint: authOrigin + "/token",
      code_challenge_methods_supported: ["S256"], grant_types_supported: ["authorization_code", "refresh_token"],
      response_types_supported: ["code"], client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    if (url.hostname === "identity.example.org" && url.pathname === "/token") {
      const grant = new URLSearchParams(requestInit.body).get("grant_type");
      tokenGrants.push(grant);
      return Response.json({ access_token: grant === "refresh_token" ? "oauth-access-refreshed" : "oauth-access", refresh_token: "oauth-refresh", token_type: "Bearer", expires_in: 3600 });
    }
    if (url.hostname === "mcp.example.org") return Response.json({ jsonrpc: "2.0", id: "probe", error: { code: -32601, message: "Method not found" } });
    return Response.json({ error: "not found" }, { status: 404 });
  };
  const created = await request(env, "/api/destinations", "POST", { name: "OAuth target", mcp_endpoint: mcpUrl, auth_type: "oauth", credentials: {} }, userId, fetcher);
  assert.equal(created.status, 201);
  const destination = (await created.json()).destination;
  const started = await request(env, `/api/destinations/${destination.id}/oauth/start`, "POST", {}, userId, fetcher);
  assert.equal(started.status, 200);
  const authorizationUrl = new URL((await started.json()).authorization_url);
  const state = authorizationUrl.searchParams.get("state");
  assert.ok(state);
  assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
  const callback = await handleRequest(new Request(`https://site.test/api/oauth/callback?state=${encodeURIComponent(state)}&code=sample-code&iss=${encodeURIComponent(authOrigin)}`), env, fetcher);
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /Autorização concluída/);
  const row = env.DB.rows.get(userId + ":" + destination.id);
  assert.ok(row.encrypted_mcp_credentials.includes("ciphertext"));
  assert.ok(!row.encrypted_mcp_credentials.includes("oauth-access"));
  const credentials = await decryptCredentials(row.encrypted_mcp_credentials, encryptionKey);
  assert.equal(credentials.access_token, "oauth-access");
  assert.equal(credentials.refresh_token, "oauth-refresh");
  assert.equal(env.DB.oauthTransactions.size, 0);
  credentials.tokens.expires_at = Math.floor(Date.now() / 1000) - 1;
  credentials.expires_at = credentials.tokens.expires_at;
  row.encrypted_mcp_credentials = await encryptCredentials(credentials, encryptionKey);
  await request(env, `/api/destinations/${destination.id}/discover`, "POST", {}, userId, fetcher);
  assert.ok(tokenGrants.includes("refresh_token"));
  const refreshedCredentials = await decryptCredentials(env.DB.rows.get(userId + ":" + destination.id).encrypted_mcp_credentials, encryptionKey);
  assert.equal(refreshedCredentials.access_token, "oauth-access-refreshed");
});

check("discovery stores all MCP tools and read execution forwards calls with Bearer auth", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const created = await request(env, "/api/destinations", "POST", {
    name: "Screen Manager",
    endpoint,
    auth_type: "bearer",
    credentials: { token: "very-secret-token" },
  });
  const { destination } = await created.json();
  const remote = mockRemote();
  const discoverResponse = await request(env, "/api/destinations/" + destination.id + "/discover", "POST", {}, userId, remote.fetcher);
  assert.equal(discoverResponse.status, 200);
  const listedTools = await (await request(env, "/api/destinations")).json();
  assert.deepEqual(listedTools.destinations[0].tools.map((tool) => tool.name), ["list_sessions", "read_terminal_output", "send_input", "submit_prompt", "write_project_file", "read_project_file"], JSON.stringify({ discovery: await discoverResponse.json(), destination: listedTools.destinations[0], calls: remote.calls.map((call) => ({ url: call.url, method: JSON.parse(call.init.body || "{}")?.method })) }));
  const allowed = await request(env, "/api/destinations/" + destination.id + "/allowlist", "PUT", { operation_ids: ["mcp:list_sessions", "mcp:read_terminal_output"] });
  assert.equal(allowed.status, 200);
  assert.ok(remote.calls.some((call) => call.init.headers.authorization === "Bearer very-secret-token"));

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

check("Home Assistant MCP discovery preserves explicit HTTPS port 8123, lowercase /api/mcp and Bearer auth", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const remote = mockRemote();
  const response = await request(env, "/api/destinations", "POST", {
    name: "Home Assistant", mcp_endpoint: "https://ha.example.org:8123/api/mcp",
    auth_type: "bearer", credentials: { token: "test-ha-token" },
  }, userId, remote.fetcher);
  assert.equal(response.status, 201);
  const { destination } = await response.json();
  assert.equal(destination.discovery_status, "fresh");
  const savedRow = [...env.DB.rows.values()][0];
  assert.equal(destination.operation_count, 6, JSON.stringify({ response: destination, pointer: savedRow.mcp_catalog_revision, mcp: JSON.parse(savedRow.catalog_sources_json).mcp, staged: env.DB.catalogTools.length }));
  const initialize = remote.calls.find((call) => call.url === "https://ha.example.org:8123/api/mcp" && JSON.parse(call.init.body ?? "{}").method === "initialize");
  assert.ok(initialize);
  assert.equal(initialize.init.headers.authorization, "Bearer test-ha-token");
});

check("large MCP catalogs paginate, store complete schemas and support selective retrieval", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const tools = Array.from({ length: 300 }, (_, index) => catalogTool(index, `Synthetic operation ${index} ${"description ".repeat(35)}`));
  const pages = Array.from({ length: 3 }, (_, page) => tools.slice(page * 100, page * 100 + 100));
  const remote = mockRemote({ toolPages: pages });
  const response = await request(env, "/api/destinations", "POST", { name: "Large MCP", mcp_endpoint: "https://api.example.com/v1/mcp", auth_type: "none", credentials: {} }, userId, remote.fetcher);
  assert.equal(response.status, 201);
  const { destination } = await response.json();
  assert.equal(destination.operation_count, 300);
  const row = env.DB.rows.get(userId + ":" + destination.id);
  assert.equal(env.DB.catalogTools.filter((tool) => tool.revision === row.mcp_catalog_revision).length, 300);
  assert.ok(Buffer.byteLength(row.tools_json) < 64_000);
  assert.equal(remote.calls.filter((call) => JSON.parse(call.init.body ?? "{}").method === "tools/list").length, 3);
  const page = await (await request(env, `/api/destinations/${destination.id}/operations?limit=20`)).json();
  assert.equal(page.operations.length, 20);
  assert.equal(page.total, 300);
  const search = await (await request(env, `/mcp`, "POST", { jsonrpc: "2.0", id: "search", method: "tools/call", params: { name: "search_operations", arguments: { query: "tool_299", include_schemas: true } } })).json();
  const found = JSON.parse(search.result.content[0].text);
  assert.equal(found.operations?.[0]?.operation_id, "mcp:tool_299", JSON.stringify(found));
  assert.equal(found.operations[0].input_schema.properties.value.description, "Value for 299");
});

check("MCP discovery rejects oversized individual schemas and repeated pagination cursors explicitly", async () => {
  const oversized = mockRemote({ toolPages: [[catalogTool(1, "x".repeat(950_000))]] });
  await assert.rejects(() => discoverRemoteCatalog({ endpoint, auth_type: "none" }, {}, null, oversized.fetcher), (error) => error.code === "REMOTE_TOOL_SCHEMA_TOO_LARGE");
  const repeated = mockRemote({ toolPages: [[catalogTool(1)], [catalogTool(2)], [catalogTool(3)]], repeatCursor: true });
  await assert.rejects(() => discoverRemoteCatalog({ endpoint, auth_type: "none" }, {}, null, repeated.fetcher), (error) => error.code === "REMOTE_REPEATED_CURSOR");
  const largeCatalog = mockRemote({ toolPages: Array.from({ length: 37 }, (_, index) => [catalogTool(index, "x".repeat(880_000))]) });
  await assert.rejects(() => discoverRemoteCatalog({ endpoint, auth_type: "none" }, {}, null, largeCatalog.fetcher), (error) => error.code === "REMOTE_CATALOG_TOO_LARGE");
});

check("interrupted MCP refresh keeps the last valid catalog, credentials and read authorizations", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const initialRemote = mockRemote({ toolPages: [[catalogTool(1)]] });
  const created = await request(env, "/api/destinations", "POST", { name: "Refresh fixture", mcp_endpoint: "https://api.example.com/v1/mcp", auth_type: "bearer", credentials: { token: "unchanged-secret" } }, userId, initialRemote.fetcher);
  const destination = (await created.json()).destination;
  const grant = await request(env, `/api/destinations/${destination.id}/allowlist`, "PUT", { operation_ids: ["mcp:tool_1"] });
  assert.equal(grant.status, 200);
  const previous = env.DB.rows.get(userId + ":" + destination.id);
  const priorRevision = previous.mcp_catalog_revision;
  const encryptedCredentials = previous.encrypted_credentials;
  const failedRemote = mockRemote({ toolPages: [[catalogTool(2)], [catalogTool(3)]], pageErrorAt: 1 });
  const refreshed = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "refresh", method: "tools/call", params: { name: "refresh_destination", arguments: { destination_id: destination.id } } }, userId, failedRemote.fetcher);
  const refreshResult = JSON.parse((await refreshed.json()).result.content[0].text);
  assert.equal(refreshResult.status, "partial");
  assert.equal(typeof refreshResult.source_errors.mcp.code, "string");
  assert.ok(refreshResult.source_errors.mcp.code.length > 0);
  const current = env.DB.rows.get(userId + ":" + destination.id);
  assert.equal(current.mcp_catalog_revision, priorRevision);
  assert.equal(current.encrypted_credentials, encryptedCredentials);
  assert.deepEqual(JSON.parse(current.read_allowlist_json), ["mcp:tool_1"]);
  assert.equal(env.DB.catalogTools.filter((tool) => tool.revision === priorRevision).length, 1);
  assert.ok(!env.DB.catalogTools.some((tool) => tool.name === "tool_2" || tool.name === "tool_3"));
  assert.equal(JSON.parse(current.catalog_sources_json).mcp.status, "stale");
});

check("API key, Basic and OAuth 2.0 credentials are applied server-side", async () => {
  const scenarios = [
    { type: "api_key", credentials: { header_name: "X-API-Key", key: "api-key-secret" }, expected: (headers) => headers["x-api-key"] === "api-key-secret" },
    { type: "basic", credentials: { username: "utilizador", password: "pássword" }, expected: (headers) => headers.authorization === "Basic " + btoa(Array.from(new TextEncoder().encode("utilizador:pássword"), (byte) => String.fromCharCode(byte)).join("")) },
    { type: "oauth2_client_credentials", credentials: { token_url: "https://identity.example.com/oauth/token", client_id: "client-id", client_secret: "client-secret", scope: "mcp:read" }, expected: (headers) => headers.authorization === "Bearer oauth-access-token" },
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
    name: "Sample API", openapi_url: "https://api.example.com/openapi.json", auth_type: "bearer", credentials: { token: "very-secret-token" },
  }, userId, remote.fetcher);
  assert.equal(response.status, 201);
  const { destination } = await response.json();
  assert.equal(destination.operation_count, 1);
  const mcpResponse = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "list", method: "tools/call", params: { name: "list_destinations", arguments: { query: "getitem", include_schemas: true } } });
  const listed = JSON.parse((await mcpResponse.json()).result.content[0].text);
  assert.ok(Array.isArray(listed.destinations), JSON.stringify(listed));
  assert.equal(listed.destinations.length, 1);
  assert.equal(listed.destinations[0].tools[0].call_format, "GET /items/{item_id}?verbose={query.verbose}");
  assert.equal(listed.destinations[0].tools[0].description, "Returns one item by ID.");
  assert.equal(listed.destinations[0].tools[0].input_schema.properties["path.item_id"].type, "string");
  assert.deepEqual(listed.destinations[0].tools.map((tool) => tool.name), ["getItem"]);

  const call = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "call", method: "tools/call", params: { name: "execute", arguments: { destination_id: destination.id, tool_name: "getItem", arguments: { "path.item_id": "42", "query.verbose": true } } } }, userId, remote.fetcher);
  const result = JSON.parse((await call.json()).result.content[0].text);
  assert.equal(result.status, "ok");
  assert.ok(remote.calls.some((item) => item.url === "https://api.example.com/v1/items/42?verbose=true" && item.init.headers.authorization === "Bearer very-secret-token"));

  const removed = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "remove", method: "tools/call", params: { name: "remove_destination", arguments: { destination_id: destination.id } } });
  assert.equal(JSON.parse((await removed.json()).result.content[0].text).status, "ok");
  const noDestinations = JSON.parse((await (await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "list2", method: "tools/call", params: { name: "list_destinations", arguments: {} } })).json()).result.content[0].text);
  assert.equal(noDestinations.destinations.length, 0);
});

check("Screen Manager exposes guarded create-screen and prompt writes", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const remote = mockRemote();
  const response = await request(env, "/api/destinations", "POST", {
    name: "Screen Manager", openapi_url: "https://api.example.com/openapi.json", mcp_endpoint: "https://api.example.com/v1/mcp",
    auth_type: "bearer", credentials: { token: "screen-api-token" }, mcp_token: "screen-agent-write-token",
  }, userId, remote.fetcher);
  assert.equal(response.status, 201);
  const { destination } = await response.json();
  const toolPage = await request(env, "/api/destinations/" + destination.id + "/operations?limit=20");
  const tools = (await toolPage.json()).operations;
  assert.deepEqual(tools.map((tool) => tool.name), ["createSession", "getItem", "list_sessions", "read_terminal_output", "send_input", "submit_prompt", "write_project_file", "read_project_file"]);
  assert.equal(tools[0].requires_confirmation, true);
  const operationsResponse = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "ops", method: "tools/call", params: { name: "list_destinations", arguments: { destination_id: destination.id } } });
  const operations = JSON.parse((await operationsResponse.json()).result.content[0].text).destinations[0].tools;
  assert.deepEqual(operations.map((tool) => tool.name), ["createSession", "getItem", "list_sessions", "read_terminal_output", "send_input", "submit_prompt", "write_project_file", "read_project_file"]);
  assert.equal(operations.find((tool) => tool.name === "write_project_file").execution_supported, true);
  assert.equal(operations.find((tool) => tool.name === "write_project_file").requires_confirmation, true);

  const create = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "create", method: "tools/call", params: { name: "create_screen", arguments: { destination_id: destination.id, name: "test-screen", command: "printf hello" } } }, userId, remote.fetcher);
  const createResult = JSON.parse((await create.json()).result.content[0].text);
  assert.equal(createResult.status, "ok");
  const post = remote.calls.find((call) => call.url === "https://api.example.com/v1/api/sessions");
  assert.equal(post.init.method, "POST");
  assert.deepEqual(JSON.parse(post.init.body), { name: "test-screen", command: "printf hello" });
  assert.equal(post.init.headers.authorization, "Bearer screen-api-token");

  const prompt = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "prompt", method: "tools/call", params: { name: "submit_prompt", arguments: { destination_id: destination.id, session_id: "screen-1", prompt: "continue", revision: "a".repeat(64) } } }, userId, remote.fetcher);
  const promptResult = JSON.parse((await prompt.json()).result.content[0].text);
  assert.equal(promptResult.status, "ok");
  const promptCall = remote.calls.filter((call) => call.url === "https://api.example.com/v1/mcp" && call.init.body && JSON.parse(call.init.body).method === "tools/call").at(-1);
  assert.equal(promptCall.init.headers.authorization, "Bearer screen-agent-write-token");
  assert.equal(JSON.parse(promptCall.init.body).params.arguments.revision, "a".repeat(64));

  const input = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "input", method: "tools/call", params: { name: "send_input", arguments: { destination_id: destination.id, session_id: "screen-1", inputs: ["echo ", "hello"], enter: true } } }, userId, remote.fetcher);
  assert.equal(JSON.parse((await input.json()).result.content[0].text).status, "ok");
  const inputCalls = remote.calls.filter((call) => call.url === "https://api.example.com/v1/mcp" && call.init.body && JSON.parse(call.init.body).method === "tools/call" && JSON.parse(call.init.body).params.name === "send_input");
  assert.equal(inputCalls.at(-2).init.headers.authorization, "Bearer screen-agent-write-token");
  assert.equal(JSON.parse(inputCalls.at(-2).init.body).params.arguments.text, "echo ");
  assert.equal(JSON.parse(inputCalls.at(-2).init.body).params.arguments.enter, false);
  assert.equal(JSON.parse(inputCalls.at(-1).init.body).params.name, "send_input");
  assert.equal(JSON.parse(inputCalls.at(-1).init.body).params.arguments.text, "hello");
  assert.equal(JSON.parse(inputCalls.at(-1).init.body).params.arguments.enter, true);

  const markdown = "# Destination Manager test\n\nConteúdo UTF-8: ação verificada.\n";
  const write = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "write-file", method: "tools/call", params: { name: "write_project_file", arguments: { destination_id: destination.id, session_id: "screen-1", path: "destination-manager-check.md", content: markdown } } }, userId, remote.fetcher);
  const writeEnvelope = await write.json();
  assert.equal(writeEnvelope.result.isError, false);
  const written = JSON.parse(writeEnvelope.result.content[0].text);
  assert.equal(written.status, "ok");
  const fileResult = JSON.parse(written.data.content[0].text);
  assert.equal(fileResult.path, "destination-manager-check.md");
  assert.equal(fileResult.sha256, createHash("sha256").update(markdown).digest("hex"));

  const traversal = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "traversal", method: "tools/call", params: { name: "write_project_file", arguments: { destination_id: destination.id, session_id: "screen-1", path: "../outside.md", content: markdown } } }, userId, remote.fetcher);
  assert.equal(JSON.parse((await traversal.json()).result.content[0].text).error.code, "INVALID_ARGUMENTS");

  const overwriteWithoutHash = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "overwrite-no-hash", method: "tools/call", params: { name: "write_project_file", arguments: { destination_id: destination.id, session_id: "screen-1", path: "destination-manager-check.md", content: "# Overwrite" } } }, userId, remote.fetcher);
  assert.equal((await overwriteWithoutHash.json()).result.isError, true);

  const allowlist = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "allowlist-read", method: "tools/call", params: { name: "set_read_allowlist", arguments: { destination_id: destination.id, operation_ids: ["mcp:read_project_file"] } } });
  assert.equal(JSON.parse((await allowlist.json()).result.content[0].text).status, "ok");
  const read = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "read-file", method: "tools/call", params: { name: "execute", arguments: { destination_id: destination.id, tool_name: "mcp:read_project_file", arguments: { session_id: "screen-1", path: "destination-manager-check.md" } } } }, userId, remote.fetcher);
  const readResult = JSON.parse((await read.json()).result.content[0].text);
  assert.equal(JSON.parse(readResult.data.content[0].text).content, markdown);
  assert.equal(JSON.parse(readResult.data.content[0].text).sha256, fileResult.sha256);

  const replaced = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "overwrite-hash", method: "tools/call", params: { name: "write_project_file", arguments: { destination_id: destination.id, session_id: "screen-1", path: "destination-manager-check.md", content: "# Replaced\n", expected_sha256: fileResult.sha256 } } }, userId, remote.fetcher);
  assert.equal(JSON.parse((await replaced.json()).result.content[0].text).status, "ok");

  const unsupportedWrite = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "write", method: "tools/call", params: { name: "execute", arguments: { destination_id: destination.id, tool_name: "write_project_file", arguments: { session_id: "screen-1", path: "artifact.txt", content: "sample" } } } }, userId, remote.fetcher);
  assert.equal(JSON.parse((await unsupportedWrite.json()).result.content[0].text).error.code, "OPERATION_NOT_ALLOWED");
});

check("send_input forwards Screen Manager batch schema with a 200 ms default", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const remote = mockRemote({ batchInput: true });
  const response = await request(env, "/api/destinations", "POST", {
    name: "Screen Manager batch", mcp_endpoint: "https://api.example.com/v1/mcp",
    auth_type: "bearer", credentials: { token: "screen-agent-write-token" },
  }, userId, remote.fetcher);
  assert.equal(response.status, 201);
  const destination = (await response.json()).destination;
  const call = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "batch", method: "tools/call", params: { name: "send_input", arguments: { destination_id: destination.id, session_id: "screen-1", inputs: ["alpha", "beta"] } } }, userId, remote.fetcher);
  assert.equal(JSON.parse((await call.json()).result.content[0].text).status, "ok");
  const batchCall = remote.calls.filter((item) => item.url === "https://api.example.com/v1/mcp" && item.init.body && JSON.parse(item.init.body).method === "tools/call" && JSON.parse(item.init.body).params.name === "send_input").at(-1);
  assert.deepEqual(JSON.parse(batchCall.init.body).params.arguments, { session_id: "screen-1", inputs: ["alpha", "beta"], delay_ms: 200, enter: false });
});

check("MCP connection is user-authenticated and registration tools are distinct", async () => {
  const env = { DB: new FakeD1(), DESTINATION_ENCRYPTION_KEY: encryptionKey };
  const unauthenticated = await handleRequest(new Request("https://site.test/mcp", { method: "POST", body: "{}" }), env);
  assert.equal(unauthenticated.status, 401);
  const discovery = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "version", method: "server/discover" });
  assert.equal((await discovery.json()).result._meta["io.modelcontextprotocol/serverInfo"].version, "2026.12.12.10.16");
  const response = await request(env, "/mcp", "POST", { jsonrpc: "2.0", id: "tools", method: "tools/list", params: {} });
  assert.deepEqual((await response.json()).result.tools.map((tool) => tool.name), ["add_destination", "create_screen", "send_input", "write_project_file", "submit_prompt", "remove_destination", "list_destinations", "search_operations", "get_operation_schema", "refresh_destination", "set_read_allowlist", "refreshb", "execute"]);
});

for (const [name, run] of checks) {
  await run();
  console.log("ok - " + name);
}
console.log("Passed " + checks.length + " checks.");
