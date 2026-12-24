import type { ApprovalMethod } from "../approval/types.js";
import type { AgentConversationClient, BackendKind } from "./contract.js";
export { BACKEND_KINDS } from "./contract.js";
export type { BackendKind, BackendConversationPort, BackendSessionOperations, BackendRuntimeOperations } from "./contract.js";

export type BackendCapabilities = {
  turnInterrupt?: boolean;
  sessionStateRead?: boolean;
  perTurnPermissions?: boolean;
  approvalKinds: ApprovalMethod[];
  sessionFork: boolean;
  sessionRename: boolean;
  sessionArchive: boolean;
  sessionRollback: boolean;
  turnSteer: boolean;
  reviewStart: boolean;
  accountAuth: boolean;
  rateLimitRead: boolean;
  mcpStatus: boolean;
  remoteSkills: boolean;
  configReadWrite: boolean;
  configRequirementsRead: boolean;
  dynamicTools: boolean;
  requestUserInput: boolean;
  threadGoal: boolean;
};

export type BackendProviderAuthMethod = {
  type: "oauth" | "api";
  label: string;
};

export type BackendProviderInfo = {
  id: string;
  name: string;
  connected: boolean;
  defaultModel?: string;
  models: Array<{
    id: string;
    name: string;
    model: string;
    isDefault: boolean;
    reasoningEfforts?: string[];
    defaultReasoningEffort?: string | null;
  }>;
};

export type BackendProviderCatalog = {
  providers: BackendProviderInfo[];
  authMethods: Record<string, BackendProviderAuthMethod[]>;
};

export type BackendQuestionOption = {
  label: string;
  description: string;
};

export type BackendQuestionPrompt = {
  question: string;
  header: string;
  options: BackendQuestionOption[];
  multiple?: boolean;
  custom?: boolean;
};

export type BackendQuestionRequest = {
  id: string;
  threadId: string;
  prompts: BackendQuestionPrompt[];
};

/** Positive native acknowledgement of an exact previously attempted interaction. */
export type BackendInteractionReceipt = {
  backendKind: BackendKind;
  workspaceId: string;
  threadId: string;
  requestId: string;
} & (
  | {kind: "question"; status: "resolved" | "cancelled"; answers: string[][]}
  /* `observed` marks a native reply Nexus did not send, such as a cascaded rejection. */
  | {kind: "approval"; turnId: string; decision: "accept" | "decline"; observed?: true}
);

export interface AgentBackendPort extends AgentConversationClient {
  readonly kind?: BackendKind;
  getCapabilities?(input?: {
    workspaceId?: string;
    conversationId?: string;
    backend?: BackendKind;
  }): BackendCapabilities;
  listConfiguredBackends?(): BackendKind[];
  listPendingQuestions?(input?: {
    backend?: BackendKind;
  }): Promise<BackendQuestionRequest[]>;
  replyQuestion?(input: {
    backend?: BackendKind;
    requestId: string;
    answers: string[][];
  }): Promise<boolean>;
  rejectQuestion?(input: {
    backend?: BackendKind;
    requestId: string;
  }): Promise<boolean>;
}
