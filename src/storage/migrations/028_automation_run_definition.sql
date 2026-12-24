-- Old receipts have no recorded definition snapshot; leave them unknown.
ALTER TABLE cron_runs ADD COLUMN definition_revision TEXT;
ALTER TABLE cron_runs ADD COLUMN definition_json TEXT;
ALTER TABLE cron_runs ADD COLUMN trigger_identity TEXT;
