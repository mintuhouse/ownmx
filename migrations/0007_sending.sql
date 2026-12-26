ALTER TABLE aliases ADD COLUMN send_api INTEGER NOT NULL DEFAULT 0
  CHECK (send_api IN (0, 1) AND (send_api = 0 OR provider IS NOT NULL));
ALTER TABLE aliases ADD COLUMN send_smtp INTEGER NOT NULL DEFAULT 0
  CHECK (send_smtp IN (0, 1) AND (send_smtp = 0 OR provider IS NOT NULL));

-- Before per-channel permissions, choosing a provider enabled both channels.
-- Retain that choice for paused aliases too. Pausing still blocks all sending.
UPDATE aliases SET send_api = 1, send_smtp = 1 WHERE provider IS NOT NULL;
