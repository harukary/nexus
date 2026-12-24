import type { DatabaseSync } from "node:sqlite";

type OperationKey = { workspaceId: string; actorId: string; id: string };
type OperationStage = "preparing" | "initializing" | "cloning" | "registering";
type OperationStatus = "running" | "succeeded" | "failed" | "interrupted";

export type ProjectCreationRecord = {
  id: string;
  fingerprint: string;
  destination: string;
  stage: OperationStage;
  status: OperationStatus;
  errorCode: string | null;
  retainedDirectory: number;
  projectId: string | null;
  projectName: string | null;
};

const TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAX_TERMINAL_OPERATIONS = 1000;

export class ProjectCreationRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly retry: <T>(operation: () => T, name?: string) => T
  ) {}

  transaction<T>(action: () => T): T {
    return this.retry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = action();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }, "projectCreationTransaction");
  }

  get({ workspaceId, actorId, id }: OperationKey): ProjectCreationRecord | null {
    const row = this.db.prepare(`
      SELECT id, fingerprint, destination, stage, status, error_code AS errorCode,
             retained_directory AS retainedDirectory, project_id AS projectId, project_name AS projectName
      FROM project_creation_operations WHERE workspace_id = ? AND actor_id = ? AND id = ?
    `).get(workspaceId, actorId, id);
    return (row as ProjectCreationRecord | undefined) ?? null;
  }

  isReserved(workspaceId: string, destination: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM project_creation_operations WHERE workspace_id = ? AND destination = ? AND status = 'running'
    `).get(workspaceId, destination));
  }

  reserve(key: OperationKey, fingerprint: string, destination: string): void {
    this.db.prepare(`
      INSERT INTO project_creation_operations
        (workspace_id, actor_id, id, fingerprint, destination, status, stage, updated_at)
      VALUES (?, ?, ?, ?, ?, 'running', 'preparing', ?)
    `).run(key.workspaceId, key.actorId, key.id, fingerprint, destination, Date.now());
  }

  setStage(key: OperationKey, stage: OperationStage): void {
    this.db.prepare(`
      UPDATE project_creation_operations SET stage = ?, updated_at = ?
      WHERE workspace_id = ? AND actor_id = ? AND id = ? AND status = 'running'
    `).run(stage, Date.now(), key.workspaceId, key.actorId, key.id);
  }

  succeed(key: OperationKey, project: { id: string; name: string }): void {
    const result = this.db.prepare(`
      UPDATE project_creation_operations
      SET status = 'succeeded', project_id = ?, project_name = ?, updated_at = ?
      WHERE workspace_id = ? AND actor_id = ? AND id = ? AND status = 'running'
    `).run(project.id, project.name, Date.now(), key.workspaceId, key.actorId, key.id);
    if (Number(result.changes) !== 1) throw new Error("Project creation operation is no longer running");
  }

  fail(key: OperationKey, code: string, retained: boolean): void {
    this.retry(() => this.db.prepare(`
      UPDATE project_creation_operations SET status = 'failed', error_code = ?, retained_directory = ?, updated_at = ?
      WHERE workspace_id = ? AND actor_id = ? AND id = ? AND status = 'running'
    `).run(code, Number(retained), Date.now(), key.workspaceId, key.actorId, key.id), "failProjectCreation");
  }

  interruptRunning(workspaceId: string): void {
    // Registration and success are committed together. Any remaining running row has no committed result.
    this.db.prepare(`
      UPDATE project_creation_operations SET status = 'interrupted', error_code = 'project_creation_interrupted',
        updated_at = ? WHERE workspace_id = ? AND status = 'running'
    `).run(Date.now(), workspaceId);
  }

  prune(workspaceId: string): void {
    this.db.prepare(`
      DELETE FROM project_creation_operations WHERE rowid IN (
        SELECT rowid FROM project_creation_operations
        WHERE workspace_id = ? AND status <> 'running'
          AND (updated_at < ? OR rowid NOT IN (
            SELECT rowid FROM project_creation_operations WHERE workspace_id = ? AND status <> 'running'
            ORDER BY updated_at DESC, rowid DESC LIMIT ?
          ))
      )
    `).run(workspaceId, Date.now() - TERMINAL_RETENTION_MS, workspaceId, MAX_TERMINAL_OPERATIONS);
  }
}
