-- All webhook times are Unix seconds. Deleting a grant or a journal entry also
-- drops pending deliveries, so the queue cannot outlive its source or permission.
CREATE TABLE IF NOT EXISTS mcp_subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT NOT NULL REFERENCES mcp_grants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  alias TEXT,
  callback_hash TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  credentials TEXT NOT NULL,
  previous TEXT,
  previous_until INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_callbacks ON mcp_subscriptions(grant_id, callback_hash);
CREATE TABLE IF NOT EXISTS mcp_deliveries (
  subscription_id TEXT NOT NULL REFERENCES mcp_subscriptions(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES route_events(event_id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,
  PRIMARY KEY(subscription_id, event_id)
);
CREATE INDEX IF NOT EXISTS mcp_due ON mcp_deliveries(due_at);
CREATE INDEX IF NOT EXISTS mcp_event_id ON mcp_deliveries(event_id);

-- Enqueue atomically with the journal row. A Worker interrupted before it
-- can deliver immediately leaves a durable job for the next scheduled run.
CREATE TRIGGER IF NOT EXISTS mcp_enqueue AFTER INSERT ON route_events
WHEN NEW.delivery_resource IS NOT NULL
BEGIN
  INSERT INTO mcp_deliveries(subscription_id,event_id,due_at)
    SELECT s.id, NEW.event_id, unixepoch()
    FROM mcp_subscriptions s JOIN mcp_grants g ON g.id = s.grant_id
    WHERE g.resource = NEW.delivery_resource AND g.access_hash IS NOT NULL
      AND g.expires_at > unixepoch() AND s.expires_at > unixepoch()
      AND s.name = json_extract(NEW.payload, '$.name')
      AND (s.alias IS NULL OR s.alias = json_extract(NEW.payload, '$.data.alias'));
END;
