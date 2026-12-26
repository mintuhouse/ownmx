-- Only domains explicitly added by the owner. No OAuth tokens or zone inventory.
CREATE TABLE IF NOT EXISTS connected_domains (
  account_id TEXT NOT NULL,
  domain TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (account_id, domain)
) WITHOUT ROWID;
