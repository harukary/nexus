-- Pin the authorized checkout independently of a mutable working directory.
-- Historical bindings without a root are resolved against their registered project.
ALTER TABLE conversation_project_bindings ADD COLUMN checkout_root TEXT;
