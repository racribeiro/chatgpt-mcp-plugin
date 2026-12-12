-- Additive migration: the Worker also applies these changes lazily at startup
-- so existing Sites can deploy without a separate D1 console operation.
ALTER TABLE destinations ADD COLUMN protocol TEXT NOT NULL DEFAULT 'mcp' CHECK (protocol IN ('openapi', 'mcp', 'hybrid'));
ALTER TABLE destinations ADD COLUMN mcp_auth_type TEXT;
ALTER TABLE destinations ADD COLUMN catalog_sources_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE destinations ADD COLUMN catalog_revision TEXT;
ALTER TABLE destinations ADD COLUMN protocol_version TEXT;
ALTER TABLE destinations ADD COLUMN discovery_status TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE destinations ADD COLUMN read_allowlist_json TEXT NOT NULL DEFAULT '[]';

UPDATE destinations SET
  protocol = CASE WHEN openapi_url IS NOT NULL AND mcp_endpoint IS NOT NULL THEN 'hybrid'
                  WHEN openapi_url IS NOT NULL THEN 'openapi' ELSE 'mcp' END,
  mcp_auth_type = CASE WHEN encrypted_mcp_credentials IS NOT NULL THEN 'bearer' ELSE NULL END,
  discovery_status = CASE WHEN last_discovery_at IS NULL THEN 'unknown' ELSE 'fresh' END;

CREATE TABLE oauth_transactions (
  state TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  callback_url TEXT NOT NULL,
  metadata_url TEXT NOT NULL,
  origin TEXT NOT NULL,
  encrypted_data TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX oauth_transactions_expiry ON oauth_transactions (expires_at);
