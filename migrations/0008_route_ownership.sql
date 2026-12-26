-- Existing Cloudflare rules remain external, even if they already target OwnMX.
-- A reservation serializes creates and protects the alias during the provider call.
CREATE TABLE route_ownership (
  address TEXT PRIMARY KEY NOT NULL REFERENCES aliases(address) ON DELETE RESTRICT,
  account_id TEXT NOT NULL,
  zone_id TEXT NOT NULL,
  worker TEXT NOT NULL,
  operation TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  rule_id TEXT,
  snapshot TEXT,
  CHECK ((rule_id IS NULL) = (snapshot IS NULL)),
  UNIQUE (zone_id, rule_id)
) STRICT;
