import { AppError, decryptCredentials, encryptCredentials } from "./security.js";

const schemaReady = new WeakMap();
const NATIVE_COLUMNS = {
  protocol: "TEXT NOT NULL DEFAULT 'mcp' CHECK (protocol IN ('openapi', 'mcp', 'hybrid'))",
  mcp_auth_type: "TEXT",
  catalog_sources_json: "TEXT NOT NULL DEFAULT '{}'",
  catalog_revision: "TEXT",
  mcp_catalog_revision: "TEXT",
  protocol_version: "TEXT",
  discovery_status: "TEXT NOT NULL DEFAULT 'unknown'",
  read_allowlist_json: "TEXT NOT NULL DEFAULT '[]'",
};

export async function ensureNativeSchema(db) {
  if (!db || typeof db !== "object") throw new AppError(503, "DATABASE_UNAVAILABLE", "Destination storage is not configured for this Site.");
  if (!schemaReady.has(db)) {
    const pending = (async () => {
      let { results = [] } = await db.prepare("PRAGMA table_info(destinations)").all();
      const columns = new Set(results.map((column) => column.name));
      for (const [name, definition] of Object.entries(NATIVE_COLUMNS)) {
        if (columns.has(name)) continue;
        try {
          await db.prepare(`ALTER TABLE destinations ADD COLUMN ${name} ${definition}`).run();
          columns.add(name);
        } catch (error) {
          // Concurrent first requests may both observe a missing column.
          ({ results = [] } = await db.prepare("PRAGMA table_info(destinations)").all());
          if (!results.some((column) => column.name === name)) throw error;
          columns.add(name);
        }
      }
      await db.prepare(`UPDATE destinations SET
        protocol = CASE WHEN openapi_url IS NOT NULL AND mcp_endpoint IS NOT NULL THEN 'hybrid'
                        WHEN openapi_url IS NOT NULL THEN 'openapi' ELSE 'mcp' END,
        mcp_auth_type = COALESCE(mcp_auth_type, CASE WHEN encrypted_mcp_credentials IS NOT NULL THEN 'bearer' ELSE NULL END),
        discovery_status = CASE WHEN discovery_status = 'unknown' AND last_discovery_at IS NOT NULL THEN 'fresh' ELSE discovery_status END`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS oauth_transactions (
        state TEXT PRIMARY KEY, user_id TEXT NOT NULL, destination_id TEXT NOT NULL,
        callback_url TEXT NOT NULL, metadata_url TEXT NOT NULL, origin TEXT NOT NULL,
        encrypted_data TEXT NOT NULL, expires_at TEXT NOT NULL
      )`).run();
      await db.prepare("CREATE INDEX IF NOT EXISTS oauth_transactions_expiry ON oauth_transactions (expires_at)").run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS destination_catalog_revisions (
        user_id TEXT NOT NULL, destination_id TEXT NOT NULL, source TEXT NOT NULL CHECK (source = 'mcp'),
        revision TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('staging', 'active', 'retired')),
        tool_count INTEGER NOT NULL DEFAULT 0, catalog_bytes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, destination_id, source, revision)
      )`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS destination_catalog_tools (
        user_id TEXT NOT NULL, destination_id TEXT NOT NULL, source TEXT NOT NULL CHECK (source = 'mcp'),
        revision TEXT NOT NULL, operation_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, search_text TEXT NOT NULL,
        annotations_json TEXT NOT NULL DEFAULT '{}', tool_hash TEXT NOT NULL, read_only INTEGER NOT NULL CHECK (read_only IN (0, 1)), ordinal INTEGER NOT NULL,
        tool_json TEXT NOT NULL,
        PRIMARY KEY (user_id, destination_id, source, revision, operation_id),
        UNIQUE (user_id, destination_id, source, revision, ordinal)
      )`).run();
      await db.prepare("CREATE INDEX IF NOT EXISTS destination_catalog_tools_search ON destination_catalog_tools (user_id, destination_id, source, revision, name)").run();
      await db.prepare("CREATE INDEX IF NOT EXISTS destination_catalog_tools_revision ON destination_catalog_tools (user_id, destination_id, source, revision, ordinal)").run();
    })();
    schemaReady.set(db, pending);
  }
  try { await schemaReady.get(db); }
  catch (error) { schemaReady.delete(db); throw error; }
}

const PUBLIC_COLUMNS = "id, name, endpoint, openapi_url, mcp_endpoint, auth_type, mcp_auth_type, protocol, enabled, tools_json, catalog_sources_json, catalog_revision, mcp_catalog_revision, protocol_version, discovery_status, read_allowlist_json, last_discovery_at, created_at, updated_at, encrypted_credentials, encrypted_mcp_credentials";

function parseJson(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function inferProtocol(row) {
  if (row.protocol) return row.protocol;
  if (row.openapi_url && row.mcp_endpoint) return "hybrid";
  return row.openapi_url ? "openapi" : "mcp";
}

function sourceOf(tool) {
  return tool.source ?? (tool.method ? "openapi" : "mcp");
}

function bootstrapSources(row, tools) {
  const sources = parseJson(row.catalog_sources_json, {});
  if (Object.keys(sources).length) return sources;
  for (const source of ["openapi", "mcp"]) {
    const sourceTools = tools.filter((tool) => sourceOf(tool) === source);
    if (sourceTools.length) sources[source] = {
      status: row.last_discovery_at ? "fresh" : "unknown",
      updated_at: row.last_discovery_at ?? null,
      tools: sourceTools,
    };
  }
  return sources;
}

function aggregateTools(sources) {
  return ["openapi", "mcp"].flatMap((source) => {
    const entry = sources[source];
    return (entry?.tools ?? []).map((tool) => ({
      ...tool,
      source,
      operation_id: tool.operation_id ?? `${source}:${tool.name}`,
      remote_name: tool.remote_name ?? tool.name,
      catalog_stale: entry?.status === "stale",
    }));
  });
}

function destinationFromRow(row) {
  const tools = parseJson(row.tools_json, []);
  const sources = bootstrapSources(row, tools);
  return {
    id: row.id,
    name: row.name,
    endpoint: row.endpoint,
    openapi_url: row.openapi_url ?? null,
    mcp_endpoint: row.mcp_endpoint ?? null,
    auth_type: row.auth_type,
    mcp_auth_type: row.mcp_auth_type ?? null,
    protocol: inferProtocol(row),
    enabled: Boolean(row.enabled),
    tools: aggregateTools(sources),
    catalog_sources: sources,
    catalog_revision: row.catalog_revision ?? null,
    mcp_catalog_revision: row.mcp_catalog_revision ?? null,
    protocol_version: row.protocol_version ?? null,
    discovery_status: row.discovery_status ?? (row.last_discovery_at ? "fresh" : "unknown"),
    read_allowlist: parseJson(row.read_allowlist_json, []),
    last_discovery_at: row.last_discovery_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    has_credentials: row.auth_type !== "none",
    has_mcp_credentials: Boolean(row.encrypted_mcp_credentials),
  };
}

export async function listDestinations(db, userId, encryptionKey) {
  const { results = [] } = await db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM destinations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50`).bind(userId).all();
  return Promise.all(results.map(async (row) => {
    const destination = destinationFromRow(row);
    const credentials = await decryptCredentials(row.encrypted_credentials, encryptionKey);
    if (row.auth_type === "api_key") destination.header_name = credentials.header_name;
    if (row.auth_type === "basic") destination.username = credentials.username;
    if (row.auth_type === "oauth2_client_credentials") {
      destination.token_url = credentials.token_url;
      destination.client_id = credentials.client_id;
      destination.scope = credentials.scope ?? "";
    }
    return destination;
  }));
}

export async function getDestination(db, userId, id) {
  const row = await db.prepare("SELECT * FROM destinations WHERE user_id = ? AND id = ?").bind(userId, id).first();
  return row ? {
    ...destinationFromRow(row),
    encrypted_credentials: row.encrypted_credentials,
    encrypted_mcp_credentials: row.encrypted_mcp_credentials ?? null,
  } : null;
}

export async function beginMcpCatalogRevision(db, userId, id, revision = crypto.randomUUID()) {
  await db.prepare(`DELETE FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ? AND revision IN
    (SELECT revision FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ? AND state = 'staging' AND created_at < ?
      AND revision <> COALESCE((SELECT mcp_catalog_revision FROM destinations WHERE user_id = ? AND id = ?), '')))`)
    .bind(userId, id, userId, id, new Date(Date.now() - 60 * 60_000).toISOString(), userId, id).run();
  await db.prepare(`DELETE FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ? AND state = 'staging' AND created_at < ?
    AND revision <> COALESCE((SELECT mcp_catalog_revision FROM destinations WHERE user_id = ? AND id = ?), '')`)
    .bind(userId, id, new Date(Date.now() - 60 * 60_000).toISOString(), userId, id).run();
  await db.prepare("INSERT INTO destination_catalog_revisions (user_id, destination_id, source, revision, state, created_at) VALUES (?, ?, 'mcp', ?, 'staging', ?)")
    .bind(userId, id, revision, new Date().toISOString()).run();
  return revision;
}

function searchProjection(tool) {
  return [tool.name, tool.operation_id, tool.description, tool.title, tool.method, tool.path]
    .filter((value) => typeof value === "string").join(" ").slice(0, 8192).toLowerCase();
}

async function hashTool(tool) {
  const bytes = new TextEncoder().encode(JSON.stringify(tool));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export async function stageMcpCatalogTools(db, userId, id, revision, tools, ordinalStart = 0) {
  if (!Array.isArray(tools) || tools.length > 100) throw new AppError(400, "INVALID_CATALOG_PAGE", "A catalog staging page can contain at most 100 tools.");
  let statements = [];
  let batchBytes = 0;
  const flush = async () => {
    if (statements.length) await db.batch(statements);
    statements = [];
    batchBytes = 0;
  };
  for (let index = 0; index < tools.length; index += 1) {
    const tool = tools[index];
    const operationId = tool.operation_id ?? `mcp:${tool.name}`;
    const readOnly = tool.annotations?.readOnlyHint === true;
    const toolJson = JSON.stringify(tool);
    const statementBytes = new TextEncoder().encode(toolJson).byteLength * 2 + new TextEncoder().encode(String(tool.description ?? "") + searchProjection(tool) + JSON.stringify(tool.annotations ?? {})).byteLength;
    if (statements.length && (statements.length >= 20 || batchBytes + statementBytes > 1_800_000)) await flush();
    statements.push(db.prepare(`INSERT INTO destination_catalog_tools
      (user_id, destination_id, source, revision, operation_id, name, description, search_text, annotations_json, tool_hash, read_only, ordinal, tool_json)
      VALUES (?, ?, 'mcp', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(userId, id, revision, operationId, tool.name, String(tool.description ?? ""), searchProjection(tool), JSON.stringify(tool.annotations ?? {}), await hashTool(tool), readOnly ? 1 : 0,
        ordinalStart + index, toolJson));
    batchBytes += statementBytes;
  }
  await flush();
}

export async function abortMcpCatalogRevision(db, userId, id, revision) {
  await db.prepare("DELETE FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ?")
    .bind(userId, id, revision).run();
  await db.prepare("DELETE FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ? AND state = 'staging'")
    .bind(userId, id, revision).run();
}

export async function getMcpCatalogToolPage(db, userId, id, { query = "", offset = 0, limit = 100, includeSchemas = false } = {}) {
  const destination = await getDestination(db, userId, id);
  if (!destination) throw new AppError(404, "DESTINATION_NOT_FOUND", "Destination not found.");
  const normalizedQuery = String(query).trim().toLowerCase();
  const legacy = destination.mcp_catalog_revision ? [] : (destination.tools ?? []).filter((tool) => (tool.source ?? (tool.method ? "openapi" : "mcp")) === "mcp");
  const matchingLegacy = legacy.filter((tool) => !normalizedQuery || searchProjection(tool).includes(normalizedQuery));
  const legacyPage = matchingLegacy.slice(offset, offset + limit).map((tool) => ({ ...tool }));
  const remaining = Math.max(0, limit - legacyPage.length);
  const normalizedOffset = Math.max(0, offset - matchingLegacy.length);
  let rows = [];
  let normalizedCount = 0;
  if (destination.mcp_catalog_revision) {
    const filterSql = normalizedQuery ? " AND instr(search_text, ?) > 0" : "";
    const countArgs = [userId, id, destination.mcp_catalog_revision, ...(normalizedQuery ? [normalizedQuery] : [])];
    normalizedCount = Number(await db.prepare(`SELECT COUNT(*) AS count FROM destination_catalog_tools
      WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ?${filterSql}`).bind(...countArgs).first("count") ?? 0);
    if (remaining > 0) {
      const sql = `SELECT operation_id, name, description, search_text, annotations_json, read_only, ordinal${includeSchemas ? ", tool_json" : ""}
        FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ?${filterSql}
        ORDER BY ordinal LIMIT ? OFFSET ?`;
      const queryArgs = [...countArgs, remaining, normalizedOffset];
      const { results = [] } = await db.prepare(sql).bind(...queryArgs).all();
      rows = results.map((row) => includeSchemas ? { ...JSON.parse(row.tool_json), catalog_stale: destination.catalog_sources?.mcp?.status === "stale" } : {
        name: row.name, description: row.description, operation_id: row.operation_id, source: "mcp",
        annotations: parseJson(row.annotations_json, { readOnlyHint: Boolean(row.read_only) }),
        catalog_stale: destination.catalog_sources?.mcp?.status === "stale",
      });
    }
  }
  const tools = [...legacyPage, ...rows];
  const total = matchingLegacy.length + (destination.mcp_catalog_revision ? normalizedCount : 0);
  const hasMore = offset + tools.length < total;
  return { tools, next_offset: hasMore ? offset + tools.length : null, total };
}

export async function getMcpCatalogToolPages(db, userId, destinations, { query = "", limit = 20 } = {}) {
  const normalizedQuery = String(query).trim().toLowerCase();
  const eligible = destinations.filter((destination) => destination.mcp_catalog_revision);
  const statements = eligible.map((destination) => db.prepare(`SELECT operation_id, name, description, annotations_json, read_only, ordinal FROM destination_catalog_tools
    WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ?${normalizedQuery ? " AND instr(search_text, ?) > 0" : ""}
    ORDER BY ordinal LIMIT ?`).bind(userId, destination.id, destination.mcp_catalog_revision, ...(normalizedQuery ? [normalizedQuery] : []), limit + 1));
  if (!statements.length) return new Map();
  const results = await db.batch(statements);
  return new Map(eligible.map((destination, index) => {
    const rows = results[index]?.results ?? [];
    const hasMore = rows.length > limit;
    const tools = rows.slice(0, limit).map((row) => ({
      name: row.name, description: row.description, operation_id: row.operation_id, source: "mcp",
      annotations: parseJson(row.annotations_json, { readOnlyHint: Boolean(row.read_only) }),
      catalog_stale: destination.catalog_sources?.mcp?.status === "stale",
    }));
    return [destination.id, { tools, has_more: hasMore }];
  }));
}

export async function searchMcpCatalogTools(db, userId, { destinationId, query, offset = 0, limit = 100, includeSchemas = false }) {
  const normalizedQuery = String(query ?? "").trim().toLowerCase();
  if (!normalizedQuery) throw new AppError(400, "INVALID_ARGUMENTS", "A non-empty query is required to search MCP operations.");
  const destinationFilter = destinationId ? " AND c.destination_id = ?" : "";
  const schemaColumn = includeSchemas ? ", c.tool_json" : "";
  const count = Number(await db.prepare(`SELECT COUNT(*) AS count FROM destination_catalog_tools c
    JOIN destinations d ON d.user_id = c.user_id AND d.id = c.destination_id
    WHERE c.user_id = ? AND c.source = 'mcp' AND c.revision = d.mcp_catalog_revision AND instr(c.search_text, ?) > 0${destinationFilter}`)
    .bind(userId, normalizedQuery, ...(destinationId ? [destinationId] : [])).first("count") ?? 0);
  const { results = [] } = await db.prepare(`SELECT c.destination_id, d.name AS destination_name, c.operation_id, c.name, c.description, c.annotations_json, c.read_only${schemaColumn}, d.catalog_sources_json
    FROM destination_catalog_tools c JOIN destinations d ON d.user_id = c.user_id AND d.id = c.destination_id
    WHERE c.user_id = ? AND c.source = 'mcp' AND c.revision = d.mcp_catalog_revision AND instr(c.search_text, ?) > 0${destinationFilter}
    ORDER BY d.name, c.ordinal LIMIT ? OFFSET ?`)
    .bind(userId, normalizedQuery, ...(destinationId ? [destinationId] : []), limit, offset).all();
  return {
    total: count,
    next_offset: offset + results.length < count ? offset + results.length : null,
    operations: results.map((row) => ({
      destination_id: row.destination_id, destination_name: row.destination_name,
      operation_id: row.operation_id, name: row.name, description: row.description, source: "mcp",
      stale: parseJson(row.catalog_sources_json, {}).mcp?.status === "stale",
      annotations: parseJson(row.annotations_json, { readOnlyHint: Boolean(row.read_only) }),
      ...(includeSchemas ? { tool: JSON.parse(row.tool_json) } : {}),
    })),
  };
}

export async function getMcpCatalogTool(db, userId, id, operationId) {
  const destination = await getDestination(db, userId, id);
  if (!destination) return { destination: null, tool: null };
  if (destination.mcp_catalog_revision) {
    const row = await db.prepare(`SELECT tool_json FROM destination_catalog_tools
      WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ? AND operation_id = ?`)
      .bind(userId, id, destination.mcp_catalog_revision, operationId).first();
    if (row) return { destination, tool: { ...JSON.parse(row.tool_json), catalog_stale: destination.catalog_sources?.mcp?.status === "stale" } };
  }
  const candidates = destination.tools.filter((tool) => (tool.operation_id ?? `mcp:${tool.name}`) === operationId
    && (tool.source ?? (tool.method ? "openapi" : "mcp")) === "mcp");
  return { destination, tool: candidates[0] ?? null };
}

export async function hasMcpWriteTools(db, userId, id) {
  const destination = await getDestination(db, userId, id);
  if (!destination) return false;
  if (destination.mcp_catalog_revision && destination.catalog_sources?.mcp?.status === "fresh") {
    const count = await db.prepare(`SELECT COUNT(*) AS count FROM destination_catalog_tools
      WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ? AND read_only = 0`)
      .bind(userId, id, destination.mcp_catalog_revision).first("count");
    if (Number(count ?? 0) > 0) return true;
  }
  return destination.tools.some((tool) => !tool.method && !tool.catalog_stale && tool.annotations?.readOnlyHint === false);
}

export async function commitMcpCatalogRevision(db, userId, id, revision, { tool_count, catalog_bytes, protocol_version, discovery_status = "fresh" }) {
  const destination = await getDestination(db, userId, id);
  if (!destination) throw new AppError(404, "DESTINATION_NOT_FOUND", "Destination not found.");
  const staged = await db.prepare(`SELECT revision FROM destination_catalog_revisions
    WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ? AND state = 'staging'`).bind(userId, id, revision).first();
  if (!staged) throw new AppError(409, "CATALOG_STAGE_MISSING", "The staged MCP catalog revision is no longer available.");
  const oldRevision = destination.mcp_catalog_revision;
  const oldRows = oldRevision
    ? (await db.prepare(`SELECT operation_id, name, tool_hash, read_only FROM destination_catalog_tools
        WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ? ORDER BY ordinal`)
      .bind(userId, id, oldRevision).all()).results ?? []
    : await Promise.all((destination.catalog_sources?.mcp?.tools ?? destination.tools.filter((tool) => (tool.source ?? (tool.method ? "openapi" : "mcp")) === "mcp"))
      .map(async (tool) => ({ operation_id: tool.operation_id ?? `mcp:${tool.name}`, name: tool.name, tool_hash: await hashTool(tool), read_only: tool.annotations?.readOnlyHint === true ? 1 : 0 })));
  const newRows = (await db.prepare(`SELECT operation_id, name, tool_hash, read_only FROM destination_catalog_tools
      WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ? ORDER BY ordinal`)
    .bind(userId, id, revision).all()).results ?? [];
  const oldMap = new Map(oldRows.map((row) => [row.operation_id, row]));
  const newMap = new Map(newRows.map((row) => [row.operation_id, row]));
  const invalidated = new Set();
  let addedCount = 0; let changedCount = 0; let removedCount = 0;
  const added = []; const changed = []; const removed = [];
  for (const row of newRows) {
    const previous = oldMap.get(row.operation_id);
    if (!previous) { addedCount += 1; if (added.length < 100) added.push(row.name); }
    else if (previous.tool_hash !== row.tool_hash || Boolean(previous.read_only) !== Boolean(row.read_only)) {
      changedCount += 1; if (changed.length < 100) changed.push(row.name); invalidated.add(row.operation_id);
    }
  }
  for (const row of oldRows) if (!newMap.has(row.operation_id)) {
    removedCount += 1; if (removed.length < 100) removed.push(row.name); invalidated.add(row.operation_id);
  }
  const sources = structuredClone(destination.catalog_sources ?? {});
  sources.mcp = { status: "fresh", updated_at: new Date().toISOString(), tool_count, revision, tools: [] };
  const openApiTools = (sources.openapi?.tools ?? destination.tools.filter((tool) => (tool.source ?? (tool.method ? "openapi" : "mcp")) === "openapi"))
    .map((tool) => ({ ...tool, source: "openapi", operation_id: tool.operation_id ?? `openapi:${tool.name}` }));
  sources.openapi = sources.openapi ? { ...sources.openapi, tools: openApiTools } : undefined;
  if (!sources.openapi) delete sources.openapi;
  const activeTools = openApiTools;
  const readAllowlist = destination.read_allowlist.filter((operationId) => !invalidated.has(operationId));
  const now = new Date().toISOString();
  const nextCatalogRevision = crypto.randomUUID();
    const swapped = await db.prepare(`UPDATE destinations SET mcp_catalog_revision = ?, tools_json = ?, catalog_sources_json = ?, catalog_revision = ?, protocol_version = ?, discovery_status = ?, read_allowlist_json = ?, last_discovery_at = ?, updated_at = ?
    WHERE user_id = ? AND id = ? AND mcp_catalog_revision IS ? RETURNING id`)
    .bind(revision, JSON.stringify(activeTools), JSON.stringify(sources), nextCatalogRevision, protocol_version ?? destination.protocol_version,
      discovery_status, JSON.stringify(readAllowlist), now, now, userId, id, oldRevision ?? null).first();
  if (!swapped) throw new AppError(409, "CATALOG_REVISION_CONFLICT", "Another catalog refresh changed the active revision; retry discovery.");
  try {
    await db.batch([
      db.prepare(`UPDATE destination_catalog_revisions SET state = 'retired' WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND state = 'active'`).bind(userId, id),
      db.prepare(`UPDATE destination_catalog_revisions SET state = 'active', tool_count = ?, catalog_bytes = ? WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ? AND state = 'staging'`).bind(tool_count, catalog_bytes, userId, id, revision),
    ]);
  } catch { /* the destination pointer is authoritative; a later refresh repairs revision bookkeeping */ }
  try {
    await db.prepare(`DELETE FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ? AND source = 'mcp'
      AND revision IN (SELECT revision FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND state = 'retired')`)
      .bind(userId, id, userId, id).run();
    await db.prepare("DELETE FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND state = 'retired'")
      .bind(userId, id).run();
  } catch { /* a retired revision is harmless; a later refresh can remove it */ }
  return { destination: await getDestination(db, userId, id), changes: {
    added, changed, removed, added_count: addedCount, changed_count: changedCount, removed_count: removedCount,
    truncated: addedCount > added.length || changedCount > changed.length || removedCount > removed.length,
  }, authorization_invalidated: [...invalidated] };
}

export async function saveDestination(db, userId, input, encryptionKey, id = crypto.randomUUID()) {
  const existing = id ? await getDestination(db, userId, id) : null;
  const authType = input.auth_type;
  const protocol = input.protocol ?? (input.openapi_url && input.mcp_endpoint ? "hybrid" : input.openapi_url ? "openapi" : "mcp");
  const encrypted = await encryptCredentials(input.credentials ?? {}, encryptionKey);
  const now = new Date().toISOString();
  if (existing) {
    const sameSources = authType === existing.auth_type && input.endpoint === existing.endpoint
      && (input.openapi_url ?? null) === existing.openapi_url && (input.mcp_endpoint ?? null) === existing.mcp_endpoint;
    const encryptedMcp = input.mcp_credentials ? await encryptCredentials(input.mcp_credentials, encryptionKey) : existing.encrypted_mcp_credentials;
    const tools = input.tools ?? (sameSources ? existing.tools : []);
    const sources = input.catalog_sources ?? (sameSources ? existing.catalog_sources : {});
    await db.prepare(`UPDATE destinations SET name = ?, endpoint = ?, openapi_url = ?, mcp_endpoint = ?, auth_type = ?, mcp_auth_type = ?, encrypted_credentials = ?, encrypted_mcp_credentials = ?, protocol = ?, enabled = ?, tools_json = ?, catalog_sources_json = ?, catalog_revision = ?, mcp_catalog_revision = ?, protocol_version = ?, discovery_status = ?, read_allowlist_json = ?, last_discovery_at = ?, updated_at = ? WHERE user_id = ? AND id = ?`)
      .bind(input.name, input.endpoint, input.openapi_url ?? null, input.mcp_endpoint ?? null, authType,
        input.mcp_auth_type ?? existing.mcp_auth_type, encrypted, encryptedMcp, protocol,
        input.enabled ? 1 : 0, JSON.stringify(tools), JSON.stringify(sources),
        sameSources ? existing.catalog_revision : input.catalog_revision ?? null,
        sameSources ? existing.mcp_catalog_revision : input.mcp_catalog_revision ?? null,
        input.protocol_version ?? (sameSources ? existing.protocol_version : null),
        sameSources ? existing.discovery_status : input.discovery_status ?? "unknown",
        JSON.stringify(input.read_allowlist ?? (sameSources ? existing.read_allowlist : [])),
        input.last_discovery_at ?? (sameSources ? existing.last_discovery_at : null), now, userId, id).run();
  } else {
    const count = await db.prepare("SELECT COUNT(*) AS count FROM destinations WHERE user_id = ?").bind(userId).first("count");
    if (Number(count ?? 0) >= 50) throw new AppError(409, "DESTINATION_LIMIT", "A maximum of 50 destinations is allowed.");
    const encryptedMcp = input.mcp_credentials ? await encryptCredentials(input.mcp_credentials, encryptionKey) : null;
    await db.prepare(`INSERT INTO destinations (user_id, id, name, endpoint, openapi_url, mcp_endpoint, auth_type, mcp_auth_type, encrypted_credentials, encrypted_mcp_credentials, protocol, enabled, tools_json, catalog_sources_json, catalog_revision, protocol_version, discovery_status, read_allowlist_json, last_discovery_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(userId, id, input.name, input.endpoint, input.openapi_url ?? null, input.mcp_endpoint ?? null,
        authType, input.mcp_auth_type ?? null, encrypted, encryptedMcp, protocol, input.enabled ? 1 : 0,
        JSON.stringify(input.tools ?? []), JSON.stringify(input.catalog_sources ?? {}), input.catalog_revision ?? null,
        input.protocol_version ?? null, input.discovery_status ?? (input.tools?.length ? "fresh" : "unknown"),
        JSON.stringify(input.read_allowlist ?? []), input.last_discovery_at ?? (input.tools?.length ? now : null), now, now).run();
  }
  return getDestination(db, userId, id);
}

export async function deleteDestination(db, userId, id) {
  await db.batch([
    db.prepare("DELETE FROM destination_catalog_tools WHERE user_id = ? AND destination_id = ?").bind(userId, id),
    db.prepare("DELETE FROM destination_catalog_revisions WHERE user_id = ? AND destination_id = ?").bind(userId, id),
    db.prepare("DELETE FROM destinations WHERE user_id = ? AND id = ?").bind(userId, id),
  ]);
}

export async function updateDiscovery(db, userId, id, { sources: updates, errors = {}, endpoint, protocol_version, protocol, openapi_url, mcp_endpoint }) {
  const existing = await getDestination(db, userId, id);
  if (!existing) throw new AppError(404, "DESTINATION_NOT_FOUND", "Destination not found.");
  const sources = structuredClone(existing.catalog_sources);
  const changes = {};
  const invalidatedAuthorizations = new Set();
  for (const source of ["openapi", "mcp"]) {
    if (updates?.[source]) {
      const previous = sources[source]?.tools ?? [];
      const next = updates[source];
      const oldMap = new Map(previous.map((tool) => [tool.operation_id ?? `${source}:${tool.name}`, JSON.stringify(tool)]));
      const newMap = new Map(next.map((tool) => [tool.operation_id ?? `${source}:${tool.name}`, JSON.stringify(tool)]));
      changes[source] = {
        added: next.filter((tool) => !oldMap.has(tool.operation_id ?? `${source}:${tool.name}`)).map((tool) => tool.name),
        changed: next.filter((tool) => oldMap.has(tool.operation_id ?? `${source}:${tool.name}`) && oldMap.get(tool.operation_id ?? `${source}:${tool.name}`) !== JSON.stringify(tool)).map((tool) => tool.name),
        removed: previous.filter((tool) => !newMap.has(tool.operation_id ?? `${source}:${tool.name}`)).map((tool) => tool.name),
      };
      for (const tool of previous) {
        const id = tool.operation_id ?? `${source}:${tool.name}`;
        if (!newMap.has(id) || oldMap.get(id) !== newMap.get(id)) invalidatedAuthorizations.add(id);
      }
      sources[source] = { status: "fresh", updated_at: new Date().toISOString(), tools: next };
    } else if (errors[source]) {
      sources[source] = { ...(sources[source] ?? { tools: [] }), status: "stale", error_code: errors[source].code ?? "DISCOVERY_FAILED" };
      changes[source] = { error: errors[source] };
    } else if ((source === "openapi" && openapi_url === null) || (source === "mcp" && mcp_endpoint === null)) {
      for (const tool of sources[source]?.tools ?? []) invalidatedAuthorizations.add(tool.operation_id ?? `${source}:${tool.name}`);
      delete sources[source];
      changes[source] = {
        added: [], changed: [], removed: (existing.catalog_sources[source]?.tools ?? []).map((tool) => tool.name),
      };
    }
  }
  const tools = aggregateTools(sources);
  const status = Object.values(errors).some(Boolean) ? "stale" : "fresh";
  const revision = crypto.randomUUID();
  const readAllowlist = existing.read_allowlist.filter((operationId) => !invalidatedAuthorizations.has(operationId));
  const now = new Date().toISOString();
  const nextEndpoint = updates?.openapi ? (endpoint ?? existing.endpoint) : existing.endpoint;
  await db.prepare("UPDATE destinations SET endpoint = ?, protocol = COALESCE(?, protocol), tools_json = ?, catalog_sources_json = ?, catalog_revision = ?, protocol_version = ?, discovery_status = ?, read_allowlist_json = ?, last_discovery_at = ?, updated_at = ? WHERE user_id = ? AND id = ?")
    .bind(nextEndpoint, protocol ?? null, JSON.stringify(tools), JSON.stringify(sources), revision, protocol_version ?? existing.protocol_version, status, JSON.stringify(readAllowlist), now, now, userId, id).run();
  return { destination: await getDestination(db, userId, id), changes, catalog_revision: revision, last_discovery_at: now, authorization_invalidated: [...invalidatedAuthorizations] };
}

export async function updateDiscoveredTools(db, userId, id, tools, endpoint) {
  const destination = await getDestination(db, userId, id);
  const source = tools.some((tool) => tool.method) ? "openapi" : "mcp";
  const perSource = { [source]: tools.map((tool) => ({ ...tool, source, operation_id: tool.operation_id ?? `${source}:${tool.name}` })) };
  const updated = await updateDiscovery(db, userId, id, { sources: perSource, endpoint });
  return updated.destination;
}

export async function updateReadAllowlist(db, userId, id, names) {
  const destination = await getDestination(db, userId, id);
  if (!destination) throw new AppError(404, "DESTINATION_NOT_FOUND", "Destination not found.");
  const available = new Set(destination.tools.filter((tool) => !tool.method && !tool.catalog_stale && tool.annotations?.readOnlyHint === true).map((tool) => tool.operation_id));
  if (destination.mcp_catalog_revision && destination.catalog_sources?.mcp?.status === "fresh") {
    const { results = [] } = await db.prepare(`SELECT operation_id FROM destination_catalog_tools
      WHERE user_id = ? AND destination_id = ? AND source = 'mcp' AND revision = ? AND read_only = 1`)
      .bind(userId, id, destination.mcp_catalog_revision).all();
    for (const row of results) available.add(row.operation_id);
  }
  if (!Array.isArray(names) || names.length > 4096 || names.some((name) => typeof name !== "string" || !available.has(name))) {
    throw new AppError(400, "INVALID_ALLOWLIST", "The read allowlist can contain only current discovered MCP read operations.");
  }
  await db.prepare("UPDATE destinations SET read_allowlist_json = ?, updated_at = ? WHERE user_id = ? AND id = ?")
    .bind(JSON.stringify([...new Set(names)]), new Date().toISOString(), userId, id).run();
  return getDestination(db, userId, id);
}

export async function setMcpCredentials(db, userId, id, authType, credentials, encryptionKey) {
  const sealed = await encryptCredentials(credentials, encryptionKey);
  await db.prepare("UPDATE destinations SET mcp_auth_type = ?, encrypted_mcp_credentials = ?, updated_at = ? WHERE user_id = ? AND id = ?")
    .bind(authType, sealed, new Date().toISOString(), userId, id).run();
  return getDestination(db, userId, id);
}

export async function saveOAuthTransaction(db, { state, user_id, destination_id, callback_url, metadata_url, origin, credentials, expires_at }, encryptionKey) {
  const encrypted = await encryptCredentials(credentials, encryptionKey);
  await db.prepare("INSERT INTO oauth_transactions (state, user_id, destination_id, callback_url, metadata_url, origin, encrypted_data, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(state, user_id, destination_id, callback_url, metadata_url, origin, encrypted, expires_at).run();
}

export async function takeOAuthTransaction(db, state, encryptionKey) {
  const row = await db.prepare("SELECT * FROM oauth_transactions WHERE state = ?").bind(state).first();
  if (!row) return null;
  await db.prepare("DELETE FROM oauth_transactions WHERE state = ?").bind(state).run();
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  return { ...row, credentials: await decryptCredentials(row.encrypted_data, encryptionKey) };
}

export async function getCredentials(destination, encryptionKey) {
  return decryptCredentials(destination.encrypted_credentials, encryptionKey);
}

export async function getMcpCredentials(destination, encryptionKey) {
  return destination.encrypted_mcp_credentials
    ? decryptCredentials(destination.encrypted_mcp_credentials, encryptionKey)
    : getCredentials(destination, encryptionKey);
}

export function requireDatabase(env) {
  if (!env.DB) throw new AppError(503, "DATABASE_UNAVAILABLE", "Destination storage is not configured for this Site.");
  return env.DB;
}
