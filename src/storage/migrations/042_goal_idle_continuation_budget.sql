-- Count accepted automatic idle continuations, not observations or retries.
ALTER TABLE nexus_goals ADD COLUMN idle_continuation_count INTEGER NOT NULL DEFAULT 0 CHECK(idle_continuation_count >= 0);
