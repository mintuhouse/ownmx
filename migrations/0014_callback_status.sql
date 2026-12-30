-- Counts belong to a grant. Revocation removes them with the grant.
ALTER TABLE mcp_grants ADD COLUMN failed_callbacks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mcp_grants ADD COLUMN last_callback_failure INTEGER;
