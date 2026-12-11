import { AppError, decryptCredentials, encryptCredentials } from "./security.js";

const PUBLIC_COLUMNS = "id, name, endpoint, openapi_url, mcp_endpoint, auth_type, enabled, tools_json, last_discovery_at, created_at, updated_at, encrypted_credentials, encrypted_mcp_credentials";

function destinationFromRow(row) {
  return {
    id: row.id,
    name: row.name,
    endpoint: row.endpoint,
    openapi_url: row.openapi_url ?? null,
    mcp_endpoint: row.mcp_endpoint ?? null,
    auth_type: row.auth_type,
    enabled: Boolean(row.enabled),
    tools: JSON.parse(row.tools_json || "[]"),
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
  return row ? { ...destinationFromRow(row), encrypted_credentials: row.encrypted_credentials, encrypted_mcp_credentials: row.encrypted_mcp_credentials ?? null } : null;
}

export async function saveDestination(db, userId, input, encryptionKey, id = crypto.randomUUID()) {
  const existing = id ? await getDestination(db, userId, id) : null;
  const authType = input.auth_type;
  const encrypted = await encryptCredentials(input.credentials ?? {}, encryptionKey);

  const now = new Date().toISOString();
  if (existing) {
    const keepDiscoveredTools = authType === existing.auth_type && input.endpoint === existing.endpoint && (input.openapi_url ?? null) === existing.openapi_url && (input.mcp_endpoint ?? null) === existing.mcp_endpoint;
    const encryptedMcp = input.mcp_credentials ? await encryptCredentials(input.mcp_credentials, encryptionKey) : existing.encrypted_mcp_credentials ?? null;
    await db.prepare(`UPDATE destinations SET name = ?, endpoint = ?, openapi_url = ?, mcp_endpoint = ?, auth_type = ?, encrypted_credentials = ?, encrypted_mcp_credentials = ?, enabled = ?, tools_json = ?, last_discovery_at = ?, updated_at = ? WHERE user_id = ? AND id = ?`)
      .bind(input.name, input.endpoint, input.openapi_url ?? null, input.mcp_endpoint ?? null, authType, encrypted, encryptedMcp, input.enabled ? 1 : 0, keepDiscoveredTools ? JSON.stringify(existing.tools) : JSON.stringify(input.tools ?? []), keepDiscoveredTools ? existing.last_discovery_at : input.tools?.length ? now : null, now, userId, id).run();
  } else {
    const count = await db.prepare("SELECT COUNT(*) AS count FROM destinations WHERE user_id = ?").bind(userId).first("count");
    if (Number(count ?? 0) >= 50) throw new AppError(409, "DESTINATION_LIMIT", "A maximum of 50 destinations is allowed.");
    const encryptedMcp = input.mcp_credentials ? await encryptCredentials(input.mcp_credentials, encryptionKey) : null;
    await db.prepare("INSERT INTO destinations (user_id, id, name, endpoint, openapi_url, mcp_endpoint, auth_type, encrypted_credentials, encrypted_mcp_credentials, enabled, tools_json, last_discovery_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(userId, id, input.name, input.endpoint, input.openapi_url ?? null, input.mcp_endpoint ?? null, authType, encrypted, encryptedMcp, input.enabled ? 1 : 0, JSON.stringify(input.tools ?? []), input.tools?.length ? now : null, now, now).run();
  }
  return getDestination(db, userId, id);
}

export async function deleteDestination(db, userId, id) {
  await db.prepare("DELETE FROM destinations WHERE user_id = ? AND id = ?").bind(userId, id).run();
}

export async function updateDiscoveredTools(db, userId, id, tools) {
  const now = new Date().toISOString();
  await db.prepare("UPDATE destinations SET tools_json = ?, last_discovery_at = ?, updated_at = ? WHERE user_id = ? AND id = ?")
    .bind(JSON.stringify(tools), now, now, userId, id).run();
  return getDestination(db, userId, id);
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
