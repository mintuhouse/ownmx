-- A reserved recipient is separate from aliases and never grants sending rights.
CREATE TABLE dmarc_collectors (
  domain TEXT PRIMARY KEY NOT NULL,
  generation TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE dmarc_reports (
  generation TEXT NOT NULL REFERENCES dmarc_collectors(generation) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  received INTEGER NOT NULL DEFAULT (unixepoch()),
  report TEXT NOT NULL CHECK (json_valid(report)),
  PRIMARY KEY (generation, fingerprint)
) STRICT;
CREATE INDEX dmarc_expiry ON dmarc_reports(received);

CREATE TRIGGER dmarc_no_alias BEFORE INSERT ON aliases
WHEN EXISTS (SELECT 1 FROM dmarc_collectors WHERE 'dmarc-reports@' || domain = NEW.address)
BEGIN SELECT RAISE(IGNORE); END;
