ALTER TABLE destinations ADD COLUMN mcp_catalog_revision TEXT;

CREATE TABLE destination_catalog_revisions (
  user_id TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source = 'mcp'),
  revision TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('staging', 'active', 'retired')),
  tool_count INTEGER NOT NULL DEFAULT 0,
  catalog_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, destination_id, source, revision)
);

CREATE TABLE destination_catalog_tools (
  user_id TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source = 'mcp'),
  revision TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  search_text TEXT NOT NULL,
  annotations_json TEXT NOT NULL DEFAULT '{}',
  tool_hash TEXT NOT NULL,
  read_only INTEGER NOT NULL CHECK (read_only IN (0, 1)),
  ordinal INTEGER NOT NULL,
  tool_json TEXT NOT NULL,
  PRIMARY KEY (user_id, destination_id, source, revision, operation_id),
  UNIQUE (user_id, destination_id, source, revision, ordinal)
);

CREATE INDEX destination_catalog_tools_search
  ON destination_catalog_tools (user_id, destination_id, source, revision, name);
CREATE INDEX destination_catalog_tools_revision
  ON destination_catalog_tools (user_id, destination_id, source, revision, ordinal);
