-- Explicit recovery keeps a range of committed context across execution generations.
ALTER TABLE conversations ADD COLUMN context_start_generation INTEGER NOT NULL DEFAULT 0 CHECK(context_start_generation>=0);
ALTER TABLE conversations ADD COLUMN native_session_unavailable INTEGER NOT NULL DEFAULT 0 CHECK(native_session_unavailable IN (0,1));
UPDATE conversations SET context_start_generation=generation;
