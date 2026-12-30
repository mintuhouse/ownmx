-- Keep the exact address reserved after expiry. A delete could release it
-- to a catch-all. No deadline on existing aliases or new setup aliases.
ALTER TABLE aliases ADD COLUMN expires_at INTEGER
  CHECK (expires_at IS NULL OR
    (typeof(expires_at) = 'integer' AND expires_at BETWEEN 1 AND 253402300799));

-- The scheduled job can run late. Check the clock on every lookup, including
-- an SMTP submission from a client authenticated before the deadline.
CREATE VIEW effective_aliases AS
SELECT address, destinations, provider, send_api, send_smtp, expires_at,
  CASE WHEN expires_at <= unixepoch() THEN 0 ELSE enabled END AS enabled,
  CASE WHEN expires_at <= unixepoch() THEN NULL ELSE secret END AS secret
FROM aliases;

CREATE INDEX aliases_expiring ON aliases(expires_at)
  WHERE expires_at IS NOT NULL AND enabled = 1;
