import type { DatabaseSync } from "node:sqlite";

import type { BackendKind } from "../backends/port.js";

export interface BackendSessionRecord {
  backendSessionId: string;
  backendSessionDirectory?: string;
}

export interface PreferredBackendSessionRecord extends BackendSessionRecord {
  backendKind: BackendKind;
  updatedAt: string;
}

export interface BackendSessionLookupRecord extends BackendSessionRecord {
  conversationId: string;
  workspaceId: string;
  updatedAt: string;
}

export interface ListedBackendSessionRecord extends BackendSessionLookupRecord {
  backendKind: BackendKind;
}

export class BackendSessionRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly executeWithRetry: <T>(operation: () => T, operationName?: string) => T
  ) {}

  getBackendSession(input: {
    workspaceId: string;
    conversationId: string;
    backendKind: BackendKind;
  }): BackendSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT backend_session_id AS backendSessionId,
                backend_session_directory AS backendSessionDirectory
         FROM conversation_backend_sessions
         WHERE workspace_id = ? AND conversation_id = ? AND backend_kind = ?`
      )
      .get(input.workspaceId, input.conversationId, input.backendKind) as Record<string, unknown> | undefined;

    if (row) {
      return this.mapBackendSessionBinding(row);
    }
    return null;
  }

  getPreferredBackendSession(input: {
    workspaceId: string;
    conversationId: string;
  }): PreferredBackendSessionRecord | null {
    const rows = this.db
      .prepare(
        `SELECT backend_kind AS backendKind,
                backend_session_id AS backendSessionId,
                backend_session_directory AS backendSessionDirectory,
                updated_at AS updatedAt
         FROM conversation_backend_sessions
         WHERE workspace_id = ? AND conversation_id = ?
         ORDER BY updated_at DESC`
      )
      .all(input.workspaceId, input.conversationId) as Array<Record<string, unknown>>;

    if (rows.length > 0) {
      return this.mapPreferredBackendSessionRow(rows[0]!);
    }
    return null;
  }

  upsertBackendSession(input: {
    workspaceId: string;
    conversationId: string;
    backendKind: BackendKind;
    backendSessionId: string;
    backendSessionDirectory?: string | null;
  }): void {
    this.executeWithRetry(() => {
      this.db
        .prepare(
          `INSERT INTO conversation_backend_sessions
             (workspace_id, conversation_id, backend_kind, backend_session_id, backend_session_directory, updated_at)
           VALUES
             (@workspaceId, @conversationId, @backendKind, @backendSessionId, @backendSessionDirectory, CURRENT_TIMESTAMP)
           ON CONFLICT(workspace_id, conversation_id, backend_kind) DO UPDATE SET
             backend_session_id = excluded.backend_session_id,
             backend_session_directory = excluded.backend_session_directory,
             updated_at = CURRENT_TIMESTAMP`
        )
        .run({
          ...input,
          backendSessionDirectory: input.backendSessionDirectory ?? null
        });
    }, "upsertBackendSession");
  }

  deleteBackendSession(input: {
    workspaceId: string;
    conversationId: string;
    backendKind: BackendKind;
  }): void {
    this.executeWithRetry(() => {
      this.db
        .prepare(
          `DELETE FROM conversation_backend_sessions
           WHERE workspace_id = ? AND conversation_id = ? AND backend_kind = ?`
        )
        .run(input.workspaceId, input.conversationId, input.backendKind);
    }, "deleteBackendSession");
  }

  listConversationThreads(input?: { workspaceId?: string; limit?: number }): Array<{
    conversationId: string;
    workspaceId: string;
    threadId: string;
    updatedAt: string;
  }> {
    const limit = Math.max(1, input?.limit ?? 500);
    const rows =
      input?.workspaceId && input.workspaceId.length > 0
        ? (this.db
            .prepare(
              `SELECT conversation_id AS conversationId,
                      workspace_id AS workspaceId,
                      backend_session_id AS threadId,
                      updated_at AS updatedAt
               FROM conversation_backend_sessions
               WHERE workspace_id = ? AND backend_kind = 'codex'
               ORDER BY updated_at DESC
               LIMIT ?`
            )
            .all(input.workspaceId, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT conversation_id AS conversationId,
                      workspace_id AS workspaceId,
                      backend_session_id AS threadId,
                      updated_at AS updatedAt
               FROM conversation_backend_sessions
               WHERE backend_kind = 'codex'
               ORDER BY updated_at DESC
               LIMIT ?`
            )
            .all(limit) as Array<Record<string, unknown>>);

    return rows.map((row) => ({
      conversationId: String(row.conversationId),
      workspaceId: String(row.workspaceId),
      threadId: String(row.threadId),
      updatedAt: String(row.updatedAt)
    }));
  }

  listBackendSessions(input?: { workspaceId?: string; limit?: number }): ListedBackendSessionRecord[] {
    const limit = Math.max(1, input?.limit ?? 500);
    const rows =
      input?.workspaceId && input.workspaceId.length > 0
        ? (this.db
            .prepare(
              `SELECT conversation_id AS conversationId,
                      workspace_id AS workspaceId,
                      backend_kind AS backendKind,
                      backend_session_id AS backendSessionId,
                      backend_session_directory AS backendSessionDirectory,
                      updated_at AS updatedAt
               FROM conversation_backend_sessions
               WHERE workspace_id = ?
               ORDER BY updated_at DESC
               LIMIT ?`
            )
            .all(input.workspaceId, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT conversation_id AS conversationId,
                      workspace_id AS workspaceId,
                      backend_kind AS backendKind,
                      backend_session_id AS backendSessionId,
                      backend_session_directory AS backendSessionDirectory,
                      updated_at AS updatedAt
               FROM conversation_backend_sessions
               ORDER BY updated_at DESC
               LIMIT ?`
            )
            .all(limit) as Array<Record<string, unknown>>);

    return rows.map((row) => ({
      conversationId: String(row.conversationId),
      workspaceId: String(row.workspaceId),
      backendKind: String(row.backendKind) as BackendKind,
      backendSessionId: String(row.backendSessionId),
      ...(typeof row.backendSessionDirectory === "string" ? { backendSessionDirectory: row.backendSessionDirectory } : {}),
      updatedAt: String(row.updatedAt)
    }));
  }

  listBackendSessionsBySessionId(input: {
    workspaceId?: string;
    backendKind: BackendKind;
    backendSessionId: string;
  }): BackendSessionLookupRecord[] {
    const rows = this.db
      .prepare(
        `SELECT conversation_id AS conversationId,
                workspace_id AS workspaceId,
                backend_session_id AS backendSessionId,
                backend_session_directory AS backendSessionDirectory,
                updated_at AS updatedAt
         FROM conversation_backend_sessions
         WHERE ${input.workspaceId !== undefined ? "workspace_id = ? AND " : ""}backend_kind = ? AND backend_session_id = ?
         ORDER BY updated_at DESC`
      )
      .all(...(input.workspaceId !== undefined ? [input.workspaceId] : []), input.backendKind, input.backendSessionId) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      conversationId: String(row.conversationId),
      workspaceId: String(row.workspaceId),
      ...this.mapBackendSessionBinding(row),
      updatedAt: String(row.updatedAt)
    }));
  }

  deleteBackendSessionsBySessionId(input: {
    workspaceId: string;
    backendKind: BackendKind;
    backendSessionId: string;
  }): number {
    return this.executeWithRetry(() => {
      const conversationIds = new Set(
        this.listBackendSessionsBySessionId(input).map((row) => `${row.workspaceId}:${row.conversationId}`)
      );
      this.db
        .prepare(
          `DELETE FROM conversation_backend_sessions
           WHERE workspace_id = ? AND backend_kind = ? AND backend_session_id = ?`
        )
        .run(input.workspaceId, input.backendKind, input.backendSessionId);
      return conversationIds.size;
    }, "deleteBackendSessionsBySessionId");
  }

  private normalizeOptionalString(value: unknown): string | undefined {
    return value === null || value === undefined ? undefined : String(value);
  }

  private mapBackendSessionBinding(row: Record<string, unknown>): BackendSessionRecord {
    const backendSessionDirectory = this.normalizeOptionalString(row.backendSessionDirectory);
    return {
      backendSessionId: String(row.backendSessionId),
      ...(backendSessionDirectory ? { backendSessionDirectory } : {})
    };
  }

  private mapPreferredBackendSessionRow(row: Record<string, unknown>): PreferredBackendSessionRecord {
    return {
      backendKind: String(row.backendKind) as BackendKind,
      ...this.mapBackendSessionBinding(row),
      updatedAt: String(row.updatedAt)
    };
  }
}
