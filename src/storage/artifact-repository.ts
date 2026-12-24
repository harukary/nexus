import type { DatabaseSync } from "node:sqlite";

export interface ArtifactRecord {
  id: string;
  workspaceId: string;
  conversationId: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  uploadedBy: string;
  referenced: boolean;
  createdAt: string;
}

export class ArtifactRepository {
  constructor(private readonly db: DatabaseSync) {}

  createArtifact(input: {
    id: string;
    workspaceId: string;
    conversationId: string;
    originalName: string;
    mimeType: string;
    sizeBytes: number;
    sha256: string;
    storageKey: string;
    uploadedBy: string;
  }): ArtifactRecord {
    this.db
      .prepare(
        `INSERT INTO artifacts
           (id, workspace_id, conversation_id, original_name, mime_type, size_bytes, sha256, storage_key, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.workspaceId,
        input.conversationId,
        input.originalName,
        input.mimeType,
        input.sizeBytes,
        input.sha256,
        input.storageKey,
        input.uploadedBy
      );
    return this.getArtifact(input.id)!;
  }

  getArtifact(id: string): ArtifactRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, conversation_id AS conversationId,
                original_name AS originalName, mime_type AS mimeType, size_bytes AS sizeBytes,
                sha256, storage_key AS storageKey, uploaded_by AS uploadedBy,
                EXISTS (SELECT 1 FROM conversation_message_artifacts r WHERE r.artifact_id = artifacts.id) AS referenced, created_at AS createdAt
         FROM artifacts WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  getArtifactsByIds(workspaceId: string, ids: string[]): ArtifactRecord[] {
    const unique = [...new Set(ids)].filter(Boolean);
    if (!unique.length) return [];
    const placeholders = unique.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, conversation_id AS conversationId,
                original_name AS originalName, mime_type AS mimeType, size_bytes AS sizeBytes,
                sha256, storage_key AS storageKey, uploaded_by AS uploadedBy,
                EXISTS (SELECT 1 FROM conversation_message_artifacts r WHERE r.artifact_id = artifacts.id) AS referenced, created_at AS createdAt
         FROM artifacts WHERE workspace_id = ? AND id IN (${placeholders})`
      )
      .all(workspaceId, ...unique) as Array<Record<string, unknown>>;
    const byId = new Map(rows.map((row) => [String(row.id), this.mapRow(row)]));
    return unique.flatMap((id) => {
      const record = byId.get(id);
      return record ? [record] : [];
    });
  }

  listByConversation(workspaceId: string, conversationId: string, limit = 100): ArtifactRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, conversation_id AS conversationId,
                original_name AS originalName, mime_type AS mimeType, size_bytes AS sizeBytes,
                sha256, storage_key AS storageKey, uploaded_by AS uploadedBy,
                EXISTS (SELECT 1 FROM conversation_message_artifacts r WHERE r.artifact_id = artifacts.id) AS referenced, created_at AS createdAt
         FROM artifacts
         WHERE workspace_id = ? AND (conversation_id = ? OR EXISTS (
           SELECT 1 FROM conversation_fork_input_artifacts f WHERE f.artifact_id=artifacts.id
             AND f.workspace_id=artifacts.workspace_id AND f.conversation_id=?
         ) OR EXISTS (
           SELECT 1 FROM conversation_message_artifacts r JOIN conversation_messages m ON m.id=r.message_id
           WHERE r.artifact_id=artifacts.id AND m.workspace_id=artifacts.workspace_id AND m.conversation_id=?
         ))
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(workspaceId, conversationId, conversationId, conversationId, Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row));
  }

  canUseArtifact(workspaceId: string, conversationId: string, id: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM artifacts a WHERE a.id = ? AND a.workspace_id = ? AND (
        a.conversation_id = ? OR EXISTS (
          SELECT 1 FROM conversation_message_artifacts r JOIN conversation_messages m ON m.id = r.message_id
          WHERE r.artifact_id = a.id AND m.workspace_id = a.workspace_id AND m.conversation_id = ?
        ) OR EXISTS (
          SELECT 1 FROM conversation_fork_input_artifacts f
          WHERE f.artifact_id=a.id AND f.workspace_id=a.workspace_id AND f.conversation_id=?
        )
      )
    `).get(id, workspaceId, conversationId, conversationId, conversationId));
  }

  /** Called inside the fork transaction, after resolving its exact input boundary. */
  grantForkInputArtifacts(workspaceId:string,sourceId:string,childId:string,ids:string[]):void {
    const insert=this.db.prepare("INSERT OR IGNORE INTO conversation_fork_input_artifacts(workspace_id,conversation_id,artifact_id) VALUES(?,?,?)");
    for(const id of new Set(ids)){
      if(!this.canUseArtifact(workspaceId,sourceId,id))throw new Error("artifact_not_found");
      insert.run(workspaceId,childId,id);
    }
  }

  listUnreferencedOlderThan(cutoffIso: string, limit = 200): ArtifactRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, conversation_id AS conversationId,
                original_name AS originalName, mime_type AS mimeType, size_bytes AS sizeBytes,
                sha256, storage_key AS storageKey, uploaded_by AS uploadedBy,
                EXISTS (SELECT 1 FROM conversation_message_artifacts r WHERE r.artifact_id = artifacts.id) AS referenced, created_at AS createdAt
         FROM artifacts
         WHERE created_at < ?
           AND NOT EXISTS (SELECT 1 FROM conversation_message_artifacts r WHERE r.artifact_id = artifacts.id)
           AND NOT EXISTS (SELECT 1 FROM conversation_send_request_artifacts r WHERE r.artifact_id = artifacts.id)
           AND NOT EXISTS (SELECT 1 FROM conversation_fork_input_artifacts r WHERE r.artifact_id = artifacts.id)
           AND NOT EXISTS (SELECT 1 FROM conversation_queue_artifacts r WHERE r.artifact_id=artifacts.id)
         ORDER BY created_at ASC LIMIT ?`
      )
      .all(cutoffIso, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row));
  }

  deleteArtifact(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM artifacts WHERE id = ? AND NOT EXISTS
      (SELECT 1 FROM conversation_message_artifacts r WHERE r.artifact_id = artifacts.id)
      AND NOT EXISTS (SELECT 1 FROM conversation_send_request_artifacts r WHERE r.artifact_id=artifacts.id)
      AND NOT EXISTS (SELECT 1 FROM conversation_fork_input_artifacts r WHERE r.artifact_id=artifacts.id)
      AND NOT EXISTS (SELECT 1 FROM conversation_queue_artifacts r WHERE r.artifact_id=artifacts.id)`).run(id);
    return Number(res.changes) > 0;
  }

  listAllStorageKeys(): Set<string> {
    const rows = this.db.prepare("SELECT storage_key AS storageKey FROM artifacts").all() as Array<{ storageKey: string }>;
    return new Set(rows.map((row) => String(row.storageKey)));
  }

  private mapRow(row: Record<string, unknown>): ArtifactRecord {
    return {
      id: String(row.id),
      workspaceId: String(row.workspaceId),
      conversationId: String(row.conversationId),
      originalName: String(row.originalName),
      mimeType: String(row.mimeType),
      sizeBytes: Number(row.sizeBytes),
      sha256: String(row.sha256),
      storageKey: String(row.storageKey),
      uploadedBy: String(row.uploadedBy),
      referenced: Boolean(Number(row.referenced)),
      createdAt: String(row.createdAt)
    };
  }
}
