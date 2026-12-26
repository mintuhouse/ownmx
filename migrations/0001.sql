CREATE TABLE IF NOT EXISTS aliases (
  address TEXT PRIMARY KEY NOT NULL,
  destinations TEXT NOT NULL CHECK (json_valid(destinations) AND json_array_length(destinations) BETWEEN 1 AND 10),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  provider TEXT CHECK (provider IN ('cloudflare','ses')),
  secret TEXT CHECK (secret IS NULL OR (enabled = 1 AND provider IS NOT NULL))
);
