-- Opt in only during new activation. Existing collectors remain independent.
ALTER TABLE mail_setups ADD COLUMN reports INTEGER NOT NULL DEFAULT 0 CHECK (reports IN (0,1));
ALTER TABLE mail_setups ADD COLUMN report_route TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_setups ADD COLUMN report_started INTEGER NOT NULL DEFAULT 0;

-- Reserve the collector with the domain. Never claim a manual collector.
CREATE TRIGGER mail_setup_reports_create AFTER INSERT ON mail_setups
WHEN NEW.reports=1 BEGIN
  INSERT INTO dmarc_collectors(domain,generation) VALUES(NEW.domain, NEW.operation);
END;
CREATE TRIGGER mail_setup_reports_keep BEFORE DELETE ON dmarc_collectors
WHEN EXISTS (SELECT 1 FROM mail_setups WHERE domain=OLD.domain AND reports=1)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER mail_setup_reports_remove AFTER DELETE ON mail_setups
WHEN OLD.reports=1 BEGIN
  DELETE FROM dmarc_collectors WHERE domain=OLD.domain AND generation=OLD.operation;
END;

-- Don't introduce a wildcard or catch-all between the initial empty-domain
-- check and confirmation of the exact report route.
CREATE TRIGGER mail_setup_reports_no_rule BEFORE INSERT ON inbound_rules
WHEN EXISTS (SELECT 1 FROM mail_setups WHERE domain=NEW.domain AND reports=1
  AND report_route='' AND status IN ('pending','review'))
BEGIN SELECT RAISE(IGNORE); END;
