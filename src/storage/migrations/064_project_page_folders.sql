-- Folders a user chose to open as Pages. Nothing else under a Project is scanned for HTML.
CREATE TABLE project_page_folders (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, project_id, root_id, path),
  FOREIGN KEY (workspace_id, project_id)
    REFERENCES projects(workspace_id, id)
    ON DELETE CASCADE
);
