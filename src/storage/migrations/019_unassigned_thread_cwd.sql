-- A No project thread may select a directory without registering a project.
ALTER TABLE conversations ADD COLUMN unassigned_cwd TEXT;
CREATE TRIGGER conversation_project_binding_clears_unassigned_cwd
AFTER INSERT ON conversation_project_bindings
BEGIN
  UPDATE conversations SET unassigned_cwd=NULL
  WHERE workspace_id=NEW.workspace_id AND conversation_id=NEW.conversation_id;
END;
CREATE TRIGGER conversation_project_rebinding_clears_unassigned_cwd
AFTER UPDATE ON conversation_project_bindings
BEGIN
  UPDATE conversations SET unassigned_cwd=NULL
  WHERE workspace_id=NEW.workspace_id AND conversation_id=NEW.conversation_id;
END;
