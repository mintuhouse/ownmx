CREATE TABLE IF NOT EXISTS inbound_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('wildcard', 'regex', 'catchall')),
  pattern TEXT NOT NULL COLLATE NOCASE CHECK (length(pattern) BETWEEN 1 AND 128),
  target TEXT NOT NULL REFERENCES aliases(address) ON DELETE CASCADE,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 9999),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  CHECK (substr(target, instr(target, '@') + 1) = domain),
  CHECK (kind <> 'catchall' OR pattern = '*'),
  UNIQUE (domain, kind, pattern)
);
CREATE INDEX IF NOT EXISTS inbound_rules_target ON inbound_rules(target);
