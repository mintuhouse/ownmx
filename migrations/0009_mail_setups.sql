-- Only confirmed, fresh zone activations enter this table. Keep the exact
-- provider objects in D1, never OAuth tokens. Empty snapshots confer no rights.
CREATE TABLE mail_setups (
  domain TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  worker TEXT NOT NULL,
  zone_id TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL UNIQUE,
  destination TEXT NOT NULL,
  operation TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending','active','review','disconnecting')),
  lease TEXT NOT NULL DEFAULT '',
  expires INTEGER NOT NULL DEFAULT 0,
  dmarc TEXT NOT NULL DEFAULT '',
  sending TEXT NOT NULL DEFAULT '',
  routing TEXT NOT NULL DEFAULT '',
  sender TEXT NOT NULL DEFAULT '',
  settings TEXT NOT NULL DEFAULT '',
  catchall TEXT NOT NULL DEFAULT '',
  CHECK (substr(address,instr(address,'@')+1) = domain)
) STRICT;

-- Commit the local selection, alias and ownership reservation together.
CREATE TRIGGER mail_setup_create AFTER INSERT ON mail_setups BEGIN
  INSERT INTO connected_domains(account_id,domain) VALUES(NEW.account_id,NEW.domain);
  INSERT INTO aliases(address,destinations,enabled,provider)
    VALUES(NEW.address,json_array(NEW.destination),1,'cloudflare');
END;
CREATE TRIGGER mail_setup_remove AFTER DELETE ON mail_setups BEGIN
  DELETE FROM aliases WHERE address=OLD.address;
  DELETE FROM connected_domains WHERE domain=OLD.domain AND account_id=OLD.account_id;
END;

-- Block concurrent alias/rule changes during teardown, including requests
-- that loaded stale state before the owner requested disconnect.
CREATE TRIGGER mail_setup_no_alias BEFORE INSERT ON aliases
WHEN EXISTS (SELECT 1 FROM mail_setups WHERE domain=substr(NEW.address,instr(NEW.address,'@')+1)
  AND status='disconnecting') BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER mail_setup_no_edit BEFORE UPDATE ON aliases
WHEN EXISTS (SELECT 1 FROM mail_setups WHERE address=OLD.address
  AND (expires>unixepoch() OR status='disconnecting')) BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER mail_setup_no_rule BEFORE INSERT ON inbound_rules
WHEN EXISTS (SELECT 1 FROM mail_setups WHERE domain=NEW.domain
  AND status='disconnecting') BEGIN SELECT RAISE(IGNORE); END;
