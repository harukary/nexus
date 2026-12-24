import type { BackendKind } from "./port.js";

export interface BackendSessionBinding {
  workspaceId: string;
  conversationId: string;
  backendKind: BackendKind;
  backendSessionId: string;
  backendSessionDirectory?: string | null;
}

export interface BackendSessionStorePort {
  getPreferredBackendSession(input: {
    workspaceId: string;
    conversationId: string;
  }): { backendKind: BackendKind; backendSessionId: string; backendSessionDirectory?: string; updatedAt: string } | null;

  getBackendSession(input: {
    workspaceId: string;
    conversationId: string;
    backendKind: BackendKind;
  }): { backendSessionId: string; backendSessionDirectory?: string } | null;

  upsertBackendSession(input: BackendSessionBinding): void;

  deleteBackendSession(input: {
    workspaceId: string;
    conversationId: string;
    backendKind: BackendKind;
  }): void;

  listBackendSessions(input?: { workspaceId?: string; limit?: number }): Array<{
    conversationId: string;
    workspaceId: string;
    backendKind: BackendKind;
    backendSessionId: string;
    backendSessionDirectory?: string | null;
    updatedAt: string;
  }>;

  listBackendSessionsBySessionId(input: {
    workspaceId?: string;
    backendKind: BackendKind;
    backendSessionId: string;
  }): Array<{
    conversationId: string;
    workspaceId: string;
    backendSessionId: string;
    backendSessionDirectory?: string;
    updatedAt: string;
  }>;

  deleteBackendSessionsBySessionId(input: {
    workspaceId: string;
    backendKind: BackendKind;
    backendSessionId: string;
  }): number;
}
