-- Private attribution for Home wakes. Existing definitions and runs have no known caller.
ALTER TABLE cron_jobs ADD COLUMN work_actor_id TEXT;
ALTER TABLE cron_runs ADD COLUMN work_actor_id TEXT;
