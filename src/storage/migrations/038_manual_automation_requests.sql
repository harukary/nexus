-- Caller-owned manual run IDs make lost acceptances recoverable.
ALTER TABLE cron_runs ADD COLUMN manual_request_hash TEXT;
