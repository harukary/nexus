import type { DatabaseSync } from "node:sqlite";

import type {
  ConversationProjectBindingEntry,
  NexusProjectEntry,
  ProjectPageFolderEntry,
  ProjectRootEntry,
  ProjectRootAccess
} from "./types.js";

export class ProjectRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly executeWithRetry: <T>(operation: () => T, operationName?: string) => T
  ) {}

  createProject(input: {
    workspaceId: string;
    id: string;
    name: string;
    primaryRoot: string;
  }): NexusProjectEntry {
    this.executeWithRetry(() => {
      this.db
        .prepare(
          `INSERT INTO projects
             (workspace_id, id, name, primary_root, created_at, updated_at)
           VALUES
             (@workspaceId, @id, @name, @primaryRoot, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
        )
        .run(input);
    }, "createProject");
    return this.getProject({ workspaceId: input.workspaceId, projectId: input.id }) as NexusProjectEntry;
  }

  getProject(input: { workspaceId: string; projectId: string }): NexusProjectEntry | null {
    const row = this.db
      .prepare(
        `SELECT workspace_id AS workspaceId,
                id,
                name,
                primary_root AS primaryRoot,
                icon_path AS iconPath,
                pinned,
                created_at AS createdAt,
                updated_at AS updatedAt
         FROM projects
         WHERE workspace_id = ? AND id = ?`
      )
      .get(input.workspaceId, input.projectId) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  getProjectByPrimaryRoot(input: { workspaceId: string; primaryRoot: string }): NexusProjectEntry | null {
    const row = this.db
      .prepare(
        `SELECT workspace_id AS workspaceId,
                id,
                name,
                primary_root AS primaryRoot,
                icon_path AS iconPath,
                pinned,
                created_at AS createdAt,
                updated_at AS updatedAt
         FROM projects
         WHERE workspace_id = ? AND primary_root = ?`
      )
      .get(input.workspaceId, input.primaryRoot) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  listProjects(input: { workspaceId: string; limit?: number }): NexusProjectEntry[] {
    const limit = Math.max(1, input.limit ?? 500);
    const rows = this.db
      .prepare(
        `SELECT workspace_id AS workspaceId,
                id,
                name,
                primary_root AS primaryRoot,
                icon_path AS iconPath,
                pinned,
                created_at AS createdAt,
                updated_at AS updatedAt
         FROM projects
         WHERE workspace_id = ?
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(input.workspaceId, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapProject(row));
  }

  updateProject(input: { workspaceId: string; projectId: string; name: string; primaryRoot: string; iconPath?: string | null }): NexusProjectEntry {
    this.executeWithRetry(() => {
      if (input.iconPath !== undefined) {
        this.db
          .prepare(
            `UPDATE projects
             SET name = @name, primary_root = @primaryRoot, icon_path = @iconPath, updated_at = CURRENT_TIMESTAMP
             WHERE workspace_id = @workspaceId AND id = @projectId`
          )
          .run({ workspaceId: input.workspaceId, projectId: input.projectId, name: input.name, primaryRoot: input.primaryRoot, iconPath: input.iconPath });
      } else {
        this.db
          .prepare(
            `UPDATE projects
             SET name = @name, primary_root = @primaryRoot, updated_at = CURRENT_TIMESTAMP
             WHERE workspace_id = @workspaceId AND id = @projectId`
          )
          .run({ workspaceId: input.workspaceId, projectId: input.projectId, name: input.name, primaryRoot: input.primaryRoot });
      }
    }, "updateProject");
    return this.getProject(input) as NexusProjectEntry;
  }

  /** Leaves updated_at alone: pinning is not a change to the Project itself. */
  setProjectPinned(input: { workspaceId: string; projectId: string; pinned: boolean }): void {
    this.executeWithRetry(
      () =>
        this.db
          .prepare(`UPDATE projects SET pinned = ? WHERE workspace_id = ? AND id = ?`)
          .run(input.pinned ? 1 : 0, input.workspaceId, input.projectId),
      "setProjectPinned"
    );
  }

  /** Removes the registration. Secondary roots and conversation bindings cascade; conversations remain. */
  deleteProject(input: { workspaceId: string; projectId: string }): boolean {
    return this.executeWithRetry(
      () =>
        Number(
          this.db
            .prepare(`DELETE FROM projects WHERE workspace_id = ? AND id = ?`)
            .run(input.workspaceId, input.projectId).changes
        ) > 0,
      "deleteProject"
    );
  }

  countProjectConversations(input: { workspaceId: string; projectId: string }): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM conversation_project_bindings WHERE workspace_id = ? AND project_id = ?`
      )
      .get(input.workspaceId, input.projectId) as { count: number };
    return Number(row.count);
  }

  countActiveProjectConversations(input: { workspaceId: string; projectId: string }): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM conversation_project_bindings b JOIN conversations c ON c.workspace_id = b.workspace_id AND c.conversation_id = b.conversation_id WHERE b.workspace_id = ? AND b.project_id = ? AND c.archived_at IS NULL`
      )
      .get(input.workspaceId, input.projectId) as { count: number };
    return Number(row.count);
  }

  upsertProjectRoot(input: {
    workspaceId: string;
    projectId: string;
    path: string;
    access: ProjectRootAccess;
    position?: number;
  }): ProjectRootEntry {
    this.executeWithRetry(() => {
      this.db
        .prepare(
          `INSERT INTO project_roots
             (workspace_id, project_id, path, access, position, created_at, updated_at)
           VALUES
             (@workspaceId, @projectId, @path, @access, @position, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           ON CONFLICT(workspace_id, project_id, path) DO UPDATE SET
             access = excluded.access,
             position = excluded.position,
             updated_at = CURRENT_TIMESTAMP`
        )
        .run({ ...input, position: input.position ?? 0 });
    }, "upsertProjectRoot");
    const roots = this.listProjectRoots({ workspaceId: input.workspaceId, projectId: input.projectId });
    return roots.find((root) => root.path === input.path) as ProjectRootEntry;
  }

  listProjectRoots(input: { workspaceId: string; projectId: string }): ProjectRootEntry[] {
    const rows = this.db
      .prepare(
        `SELECT workspace_id AS workspaceId,
                project_id AS projectId,
                path,
                access,
                position,
                created_at AS createdAt,
                updated_at AS updatedAt
         FROM project_roots
         WHERE workspace_id = ? AND project_id = ?
         ORDER BY position ASC, path ASC`
      )
      .all(input.workspaceId, input.projectId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      workspaceId: String(row.workspaceId),
      projectId: String(row.projectId),
      path: String(row.path),
      access: String(row.access) as ProjectRootAccess,
      position: Number(row.position),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt)
    }));
  }

  /** Folders shown as Pages, across every Project unless one is given. */
  listPageFolders(input: { workspaceId: string; projectId?: string }): ProjectPageFolderEntry[] {
    const rows = this.db
      .prepare(
        `SELECT project_id AS projectId, root_id AS rootId, path
         FROM project_page_folders
         WHERE workspace_id = ? AND (? IS NULL OR project_id = ?)
         ORDER BY project_id ASC, root_id ASC, path ASC`
      )
      .all(input.workspaceId, input.projectId ?? null, input.projectId ?? null) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ projectId: String(row.projectId), rootId: String(row.rootId), path: String(row.path) }));
  }

  /** Returns false when the folder was already registered. */
  addPageFolder(input: { workspaceId: string } & ProjectPageFolderEntry): boolean {
    return this.executeWithRetry(
      () =>
        Number(
          this.db
            .prepare(
              `INSERT INTO project_page_folders (workspace_id, project_id, root_id, path)
               VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`
            )
            .run(input.workspaceId, input.projectId, input.rootId, input.path).changes
        ) > 0,
      "addPageFolder"
    );
  }

  /** Removes the registration only; the files stay. */
  removePageFolder(input: { workspaceId: string } & ProjectPageFolderEntry): boolean {
    return this.executeWithRetry(
      () =>
        Number(
          this.db
            .prepare(
              `DELETE FROM project_page_folders WHERE workspace_id = ? AND project_id = ? AND root_id = ? AND path = ?`
            )
            .run(input.workspaceId, input.projectId, input.rootId, input.path).changes
        ) > 0,
      "removePageFolder"
    );
  }

  /** Paths owned by registered projects, Thread history/bindings or live task/session state. */
  listReferencedWorkPaths():string[] {
    const rows=this.db.prepare(`
      SELECT primary_root AS value FROM projects
      UNION SELECT path FROM project_roots
      UNION SELECT unassigned_cwd FROM conversations
      UNION SELECT working_dir FROM conversation_project_bindings
      UNION SELECT checkout_root FROM conversation_project_bindings
      UNION SELECT backend_session_directory FROM conversation_backend_sessions
      UNION SELECT cwd FROM tasks WHERE status IN ('queued','running')
      UNION SELECT json_extract(work_target_json,'$.workingDir') FROM conversation_turns WHERE json_valid(work_target_json)
      UNION SELECT json_extract(source_work_target_json,'$.workingDir') FROM conversation_messages WHERE json_valid(source_work_target_json)
    `).all() as Array<{value:unknown}>;
    return rows.flatMap(row=>typeof row.value==="string"&&row.value.startsWith("/")?[row.value]:[]);
  }

  bindConversation(input: {
    workspaceId: string;
    conversationId: string;
    projectId: string;
    workingDir: string;
    checkoutRoot?: string;
  }): ConversationProjectBindingEntry {
    this.executeWithRetry(() => {
      this.db
        .prepare(
          `INSERT INTO conversation_project_bindings
             (workspace_id, conversation_id, project_id, working_dir, checkout_root, updated_at)
           VALUES
             (@workspaceId, @conversationId, @projectId, @workingDir, @checkoutRoot, CURRENT_TIMESTAMP)
           ON CONFLICT(workspace_id, conversation_id) DO UPDATE SET
             project_id = excluded.project_id,
             working_dir = excluded.working_dir,
             checkout_root = excluded.checkout_root,
             updated_at = CURRENT_TIMESTAMP`
        )
        .run({...input,checkoutRoot:input.checkoutRoot??null});
    }, "bindConversationProject");
    return this.getConversationBinding({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId
    }) as ConversationProjectBindingEntry;
  }

  getConversationBinding(input: {
    workspaceId: string;
    conversationId: string;
  }): ConversationProjectBindingEntry | null {
    const row = this.db
      .prepare(
        `SELECT workspace_id AS workspaceId,
                conversation_id AS conversationId,
                project_id AS projectId,
                working_dir AS workingDir,
                checkout_root AS checkoutRoot,
                updated_at AS updatedAt
         FROM conversation_project_bindings
         WHERE workspace_id = ? AND conversation_id = ?`
      )
      .get(input.workspaceId, input.conversationId) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    return {
      workspaceId: String(row.workspaceId),
      conversationId: String(row.conversationId),
      projectId: String(row.projectId),
      workingDir: String(row.workingDir),
      ...(typeof row.checkoutRoot==="string"?{checkoutRoot:row.checkoutRoot}:{}),
      updatedAt: String(row.updatedAt)
    };
  }

  deleteConversationBinding(input: { workspaceId: string; conversationId: string }): number {
    return this.executeWithRetry(() => {
      const result = this.db
        .prepare(`DELETE FROM conversation_project_bindings WHERE workspace_id = ? AND conversation_id = ?`)
        .run(input.workspaceId, input.conversationId);
      return Number(result.changes);
    }, "deleteConversationProjectBinding");
  }

  private mapProject(row: Record<string, unknown>): NexusProjectEntry {
    return {
      workspaceId: String(row.workspaceId),
      id: String(row.id),
      name: String(row.name),
      primaryRoot: String(row.primaryRoot),
      iconPath: typeof row.iconPath === "string" && row.iconPath.length > 0 ? row.iconPath : null,
      pinned: Boolean(row.pinned),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt)
    };
  }
}
