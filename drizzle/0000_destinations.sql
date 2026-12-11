CREATE TABLE destinations (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  auth_type TEXT NOT NULL CHECK (auth_type IN ('none', 'bearer', 'api_key', 'basic', 'oauth2_client_credentials')),
  encrypted_credentials TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  tools_json TEXT NOT NULL DEFAULT '[]',
  last_discovery_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX destinations_user_updated ON destinations (user_id, updated_at DESC);
