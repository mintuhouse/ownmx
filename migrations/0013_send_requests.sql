-- Reserve before submitting. An interrupted Worker leaves an unknown outcome.
CREATE TABLE send_requests (
  slot TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted','suppressed','unknown')),
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX send_expiry ON send_requests(expires_at);
