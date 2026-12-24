-- A normal Task can be identified by a caller-owned UUID, like a managed worker.
ALTER TABLE tasks ADD COLUMN request_hash TEXT;
