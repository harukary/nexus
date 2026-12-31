import type { ApprovalSubmission } from "../approval/capabilities.js";
import type { InputOrigin } from "./antigravity/policy.js";

/**
 * Shared backend contract. Keep this independent of any individual backend SDK.
 *
 * New backends implement the required conversation operations and expose only the
 * optional session/runtime operations that their native agent loop supports.
 */
export const BACKEND_KINDS = ["codex", "claude", "antigravity", "opencode"] as const;
export type BackendKind = (typeof BACKEND_KINDS)[number];

export const BACKEND_DISPLAY_NAMES: Record<BackendKind, string> = {
  codex: "Codex",
  claude: "Claude",
  antigravity: "Antigravity",
  opencode: "OpenCode"
};

export interface BackendSessionScope {
  workspaceId?: string;
  backend?: BackendKind;
}

export interface BackendSessionReference extends BackendSessionScope {
  threadId: string;
}

export interface SessionMcpOverrides {
  strictConfig?: boolean;
  configPaths?: readonly string[];
  disallowedTools?: readonly string[];
  allowedServers?: readonly string[];
  disabledServers?: readonly string[];
}

/** Skill names a session may use. Each backend applies it to the Skills it can control. */
export interface SessionSkillFilter {
  allow?: readonly string[];
  deny?: readonly string[];
}

export interface SessionOpencodePermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface SessionTurnOverrides {
  model?: string;
  approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
  cwd?: string;
  /** Canonical, authenticated Bot Home directory, supplied for Home turns only. */
  botHome?: string;
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  mcp?: SessionMcpOverrides;
  skills?: SessionSkillFilter;
  opencodePermissions?: readonly SessionOpencodePermissionRule[];
}

/** Supported Host Task delegation, not an OS isolation guarantee. */
export type TaskDelegationMode = "direct" | "native_controlled" | "unverified";

export interface ThreadRunState {
  running: boolean;
  turnId?: string;
  compacting?: boolean;
}

/** Observation of an exact turn, not an inference from whether its session is idle. */
export type BackendTurnObservation = "running" | "completed" | "failed" | "interrupted" | "unknown";

export type ThreadGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

export interface ThreadGoal {
  threadId: string;
  objective: string;
  status: ThreadGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface AccountRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface AccountRateLimitSnapshot {
  primary: AccountRateLimitWindow | null;
  secondary: AccountRateLimitWindow | null;
  limitId?: string | null | undefined;
  limitName?: string | null | undefined;
  planType?: string | null | undefined;
}

export interface AccountRateLimitsResponse {
  rateLimits: AccountRateLimitSnapshot;
  rateLimitsByLimitId: Record<string, AccountRateLimitSnapshot> | null;
}

export interface ModelInfo {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  upgrade?: string | null;
  supportsPersonality?: boolean;
  supportedReasoningEfforts?: Array<{
    reasoningEffort: string;
    description: string;
  }>;
  defaultReasoningEffort?: string;
}

export interface ListModelsResponse {
  data: ModelInfo[];
  nextCursor: string | null;
}

export type CodexSkillInput = { name: string; path: string };

export interface BackendLocalAttachment {
  id: string;
  name: string;
  mimeType: string;
  path: string;
  sizeBytes: number;
}

export interface BackendMessageInput {
  workspaceId: string;
  conversationId: string;
  message: string;
  codexSkill?: CodexSkillInput;
  overrides?: SessionTurnOverrides;
  backend?: BackendKind;
  requireStart?: boolean;
  /** Revalidate the sender's state synchronously immediately before native submission. */
  beforeDispatch?: () => void;
  origin?: InputOrigin;
  /** Validated server-local files uploaded for this turn (images or documents). */
  localAttachments?: BackendLocalAttachment[];
}

/** Operations every backend must support. */
export interface BackendConversationPort {
  sendUserMessage(input: BackendMessageInput): Promise<{ turnId: string; threadId: string }>;

  resumeConversation(input: {
    workspaceId: string;
    conversationId: string;
    backend?: BackendKind;
    /** Session-scoped settings a backend must reapply when it reloads a session. */
    overrides?: SessionTurnOverrides;
  }): Promise<{ threadId: string }>;

  waitUntilThreadIdle(input: {
    threadId: string;
    workspaceId?: string;
    backend?: BackendKind;
    timeoutMs?: number;
    pollIntervalMs?: number;
  }): Promise<void>;

  submitApproval(input: ApprovalSubmission): Promise<void>;

  listModels(input: {
    cursor?: string;
    limit?: number;
    backend?: BackendKind;
  }): Promise<ListModelsResponse>;

  close(): Promise<void>;
}

export type BackendSteerInput = BackendSessionReference & { turnId: string } & Pick<BackendMessageInput,
  "message" | "codexSkill" | "origin" | "localAttachments" | "overrides" | "beforeDispatch">;

/** Optional operations, exposed according to the backend's actual capabilities. */
export interface BackendSessionOperations {
  forkThread?(input: BackendSessionScope & {
    sourceThreadId: string;
    persistExtendedHistory?: boolean;
  }): Promise<{ threadId: string; directory?: string }>;
  getThreadRunState?(input: BackendSessionReference): Promise<ThreadRunState>;
  getTaskDelegationMode?(input: BackendSessionReference & {turnId:string}): TaskDelegationMode;
  observeTurn?(input: BackendSessionReference & { turnId: string }): Promise<BackendTurnObservation>;
  getActiveTurn?(input: BackendSessionReference): Promise<{ turnId: string } | null>;
  interruptTurn?(input: BackendSessionReference & { turnId: string }): Promise<void>;
  /** One transient answer from the session's context; see side-question.ts. */
  askSide?(input: BackendSessionReference & { conversationId: string; question: string; model?: string }): Promise<{ answer: string }>;
  /** Native history compaction for backends that expose it outside of message input. */
  compactThread?(input: BackendSessionReference): Promise<void>;
  steerTurn?(input: BackendSteerInput): Promise<{ turnId: string }>;
  getThreadGoal?(input: BackendSessionReference): Promise<{ goal: ThreadGoal | null }>;
  setThreadGoal?(input: BackendSessionReference & {
    threadId: string;
    objective?: string;
    status?: ThreadGoalStatus;
    tokenBudget?: number | null;
  }): Promise<{ goal: ThreadGoal }>;
  clearThreadGoal?(input: BackendSessionReference): Promise<{ cleared: boolean }>;
  clearConversationBinding?(input: { workspaceId: string; conversationId: string; backend?: BackendKind }): void;
}

export interface BackendRuntimeOperations {
  start?(): Promise<void>;
  restart?(): Promise<{ processStarted: boolean }>;
  readAccountRateLimits?(): Promise<AccountRateLimitsResponse>;
  getHealth?(): { processStarted: boolean; busy?: boolean };
}

export interface AgentConversationClient
  extends BackendConversationPort, BackendSessionOperations, BackendRuntimeOperations {}
