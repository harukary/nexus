-- Optional Decision filter: the definition, the output it last judged, and each run's verdict.
ALTER TABLE cron_jobs ADD COLUMN decision_json TEXT CHECK(decision_json IS NULL OR json_valid(decision_json));
ALTER TABLE cron_jobs ADD COLUMN last_probe_excerpt TEXT;
ALTER TABLE cron_runs ADD COLUMN decision_status TEXT CHECK(decision_status IN ('unconfigured','passed','filtered','error'));
ALTER TABLE cron_runs ADD COLUMN decision_reason TEXT;
