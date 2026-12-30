-- Optional scheduled re-evaluation timestamp (epoch ms).
-- NULL preserves existing behavior; consumed (cleared to NULL) when a due revisit fires.
ALTER TABLE cron_jobs ADD COLUMN revisit_at_ms INTEGER CHECK(revisit_at_ms IS NULL OR revisit_at_ms > 0);
