-- One grant per connection. Only token digests are persisted. Expiries are Unix seconds.
CREATE TABLE IF NOT EXISTS mcp_grants (
  id TEXT PRIMARY KEY NOT NULL,
  resource TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  code_hash TEXT UNIQUE,
  challenge TEXT,
  access_hash TEXT UNIQUE,
  access_expires_at INTEGER,
  refresh_hash TEXT UNIQUE
);

-- Remember consumed refresh tokens until their grant expires or is revoked.
-- The trigger keeps rotation and replay detection atomic in a single D1 statement.
CREATE TABLE IF NOT EXISTS mcp_used_refresh (
  token_hash TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT NOT NULL REFERENCES mcp_grants(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mcp_used_refresh_grant ON mcp_used_refresh(grant_id);

CREATE TRIGGER IF NOT EXISTS mcp_rotate_refresh
BEFORE UPDATE OF refresh_hash ON mcp_grants
WHEN OLD.refresh_hash IS NOT NULL
BEGIN
  INSERT INTO mcp_used_refresh(token_hash, grant_id) VALUES(OLD.refresh_hash, OLD.id);
END;
