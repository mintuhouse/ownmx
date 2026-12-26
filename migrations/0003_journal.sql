-- Store only the same allowlisted metadata we expose through MCP.
CREATE TABLE IF NOT EXISTS route_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  delivery_resource TEXT,
  payload TEXT NOT NULL CHECK (json_valid(payload))
);
CREATE INDEX IF NOT EXISTS event_time ON route_events(created_at);

-- The sequence is never reused, so old cursors stay valid after pruning.
CREATE TRIGGER IF NOT EXISTS cap_route_events AFTER INSERT ON route_events
BEGIN
  DELETE FROM route_events WHERE seq <= NEW.seq - 1000;
END;
