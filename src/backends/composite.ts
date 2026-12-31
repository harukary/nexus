import type { ApprovalSubmission } from "../approval/capabilities.js";
import type {
  AgentBackendPort,
  BackendKind,
  BackendCapabilities,
  BackendQuestionRequest
} from "./port.js";
import type { BackendSessionStorePort } from "./session-store-port.js";
import { BACKEND_KINDS } from "./contract.js";
import { BackendMessageNotSentError } from "./send-error.js";
import type { BackendSessionReference, BackendSessionScope, BackendMessageInput, BackendSteerInput, ListModelsResponse, ThreadRunState, BackendTurnObservation, SessionTurnOverrides } from "./contract.js";

import { AntigravityPolicyError, assertAntigravityInput } from "./antigravity/policy.js";

export class CompositeBackendClient implements AgentBackendPort {
  private maintenance = new Set<BackendKind>();
  private admitting = new Map<BackendKind, number>();

  /** Maintenance and session admission are exclusive for the affected backend only. */
  acquireMaintenance(backend: BackendKind): (() => void) | null {
    if (this.maintenance.has(backend) || this.admitting.get(backend) || this.deps.backends[backend]?.getHealth?.().busy) return null;
    this.maintenance.add(backend);
    return () => { this.maintenance.delete(backend); };
  }

  get maintenanceActive(): boolean { return this.maintenance.size > 0; }

  private async admit<T>(client: AgentBackendPort, work: () => Promise<T>): Promise<T> {
    const backend = client.kind ?? BACKEND_KINDS.find(kind => this.deps.backends[kind] === client);
    if (!backend) throw new BackendMessageNotSentError("provider_not_configured");
    if (this.maintenance.has(backend)) throw new BackendMessageNotSentError("provider_maintenance_in_progress");
    this.admitting.set(backend, (this.admitting.get(backend) ?? 0) + 1);
    try { return await work(); }
    finally {
      const remaining = (this.admitting.get(backend) ?? 1) - 1;
      if (remaining) this.admitting.set(backend, remaining);
      else this.admitting.delete(backend);
    }
  }

  constructor(
    private readonly deps: {
      defaultBackend: BackendKind;
      backendSessionStore: BackendSessionStorePort;
      backends: Partial<Record<BackendKind, AgentBackendPort | undefined>>;
      resolveApprovalBackend?: (input: { requestKey: string }) => BackendKind | null;
      resolveConversationBackend?: (input: {
        workspaceId: string;
        conversationId: string;
      }) => BackendKind | null;
    }
  ) {}

  getCapabilities(input?: {
    workspaceId?: string;
    conversationId?: string;
    backend?: BackendKind;
  }): BackendCapabilities {
    const kind =
      input?.backend ??
      (input?.workspaceId && input?.conversationId
        ? this.resolveBackendKind({
            workspaceId: input.workspaceId,
            conversationId: input.conversationId
          })
        : this.deps.defaultBackend);
    return this.requireClient(kind).getCapabilities?.(input) ?? {
      approvalKinds: [],
      sessionFork: false,
      sessionRename: false,
      sessionArchive: false,
      sessionRollback: false,
      turnSteer: false,
      reviewStart: false,
      accountAuth: false,
      rateLimitRead: false,
      mcpStatus: false,
      remoteSkills: false,
      configReadWrite: false,
      configRequirementsRead: false,
      dynamicTools: false,
      requestUserInput: false,
      threadGoal: false
    };
  }

  listConfiguredBackends(): BackendKind[] {
    return BACKEND_KINDS.filter((kind) => Boolean(this.deps.backends[kind]));
  }

  resolveBackendKind(input: {
    workspaceId: string;
    conversationId: string;
    requestedBackend?: BackendKind;
  }): BackendKind {
    if (input.requestedBackend) {
      return input.requestedBackend;
    }
    const resolved = this.deps.resolveConversationBackend?.({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId
    });
    if (resolved) {
      return resolved;
    }
    const preferred = this.deps.backendSessionStore.getPreferredBackendSession({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId
    });
    return preferred?.backendKind ?? this.deps.defaultBackend;
  }

  getClientForConversation(input: {
    workspaceId: string;
    conversationId: string;
    requestedBackend?: BackendKind;
  }): AgentBackendPort {
    return this.requireClient(this.resolveBackendKind(input));
  }

  async start(): Promise<void> {
    for (const [kind, client] of Object.entries(this.deps.backends) as Array<[BackendKind, AgentBackendPort | undefined]>) {
      if (!client?.start) {
        continue;
      }
      try {
        await client.start();
      } catch (error) {
        if (kind === this.deps.defaultBackend) {
          throw error;
        }
        console.error(
          `[backend-start] optional backend start failed kind=${kind}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  async sendUserMessage(input: BackendMessageInput): Promise<{ turnId: string; threadId: string }> {
    const client = this.getClientForConversation({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      ...(input.backend ? { requestedBackend: input.backend } : {})
    });
    if (client.kind === "antigravity" || client === this.deps.backends.antigravity) assertAntigravityInput(input);
    return this.admit(client, () => client.sendUserMessage(input));
  }

  async resumeConversation(input: {
    workspaceId: string;
    conversationId: string;
    backend?: BackendKind;
    overrides?: SessionTurnOverrides;
  }): Promise<{ threadId: string }> {
    const client = this.getClientForConversation({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      ...(input.backend ? { requestedBackend: input.backend } : {})
    });
    return this.admit(client, () => client.resumeConversation(input));
  }

  async forkThread(input: BackendSessionScope & {
    sourceThreadId: string;
    persistExtendedHistory?: boolean;
  }): Promise<{ threadId: string; directory?: string }> {
    const client = this.resolveSessionClient({ ...input, threadId: input.sourceThreadId });
    if (client.kind === "antigravity") throw new AntigravityPolicyError("fork");
    if (!client.forkThread) {
      throw new Error(`backend does not support session fork: threadId=${input.sourceThreadId}`);
    }
    return this.admit(client, () => client.forkThread!(input));
  }

  async waitUntilThreadIdle(input: BackendSessionReference & { timeoutMs?: number; pollIntervalMs?: number }): Promise<void> {
    const client = this.resolveSessionClient(input);
    return client.waitUntilThreadIdle(input);
  }

  getTaskDelegationMode(input: BackendSessionReference & {turnId:string}) {
    try { return this.resolveSessionClient(input).getTaskDelegationMode?.(input)??"unverified"; }
    catch { return "unverified"; }
  }

  async getThreadRunState(input: BackendSessionReference): Promise<ThreadRunState> {
    const client = this.resolveSessionClient(input);
    if (!client.getThreadRunState) {
      throw new Error("backend does not support thread state reads");
    }
    return client.getThreadRunState(input);
  }

  async observeTurn(input: BackendSessionReference & { turnId: string }): Promise<BackendTurnObservation> {
    const client = this.resolveSessionClient(input);
    if (!client.observeTurn) return "unknown";
    return client.observeTurn(input);
  }

  async getActiveTurn(input: BackendSessionReference): Promise<{ turnId: string } | null> {
    const client = this.resolveSessionClient(input);
    if (!client.getActiveTurn) {
      throw new Error("backend does not support active turn reads");
    }
    return client.getActiveTurn(input);
  }

  async askSide(input: BackendSessionReference & { conversationId: string; question: string; model?: string }): Promise<{ answer: string }> {
    const client = this.resolveSessionClient(input);
    if (!client.askSide) throw new Error("side_question_not_supported");
    return this.admit(client, () => client.askSide!(input));
  }

  async compactThread(input: BackendSessionReference): Promise<void> {
    const client = this.resolveSessionClient(input);
    if (!client.compactThread) throw new Error("compaction_not_supported");
    await this.admit(client, () => client.compactThread!(input));
  }

  async interruptTurn(input: BackendSessionReference & { turnId: string }): Promise<void> {
    const client = this.resolveSessionClient(input);
    if (!client?.interruptTurn) throw new Error("backend does not support turn interruption");
    await client.interruptTurn(input);
  }

  async steerTurn(input: BackendSteerInput): Promise<{ turnId: string }> {
    const client = this.resolveSessionClient(input);
    if (!client.steerTurn) {
      throw new Error("backend does not support turn steer");
    }
    return client.steerTurn(input);
  }

  async getThreadGoal(input: BackendSessionReference): Promise<Awaited<ReturnType<NonNullable<AgentBackendPort["getThreadGoal"]>>>> {
    const client = this.resolveSessionClient(input);
    if (!client.getThreadGoal) {
      throw new Error(`backend does not support thread goal: threadId=${input.threadId}`);
    }
    return client.getThreadGoal(input);
  }

  async setThreadGoal(input: Parameters<NonNullable<AgentBackendPort["setThreadGoal"]>>[0]): Promise<Awaited<ReturnType<NonNullable<AgentBackendPort["setThreadGoal"]>>>> {
    const client = this.resolveSessionClient(input);
    if (!client.setThreadGoal) {
      throw new Error(`backend does not support thread goal: threadId=${input.threadId}`);
    }
    return client.setThreadGoal(input);
  }

  async clearThreadGoal(input: BackendSessionReference): Promise<Awaited<ReturnType<NonNullable<AgentBackendPort["clearThreadGoal"]>>>> {
    const client = this.resolveSessionClient(input);
    if (!client.clearThreadGoal) {
      throw new Error(`backend does not support thread goal: threadId=${input.threadId}`);
    }
    return client.clearThreadGoal(input);
  }

  async readAccountRateLimits(): Promise<Awaited<ReturnType<NonNullable<AgentBackendPort["readAccountRateLimits"]>>>> {
    const client = this.requireClient("codex");
    if (!client.readAccountRateLimits) {
      throw new Error("codex backend does not support account rate-limit reads");
    }
    return client.readAccountRateLimits();
  }

  async submitApproval(input: ApprovalSubmission): Promise<void> {
    const backend = this.deps.resolveApprovalBackend?.({ requestKey: input.requestKey });
    if (!backend) throw new Error("approval backend could not be resolved");
    return this.requireClient(backend).submitApproval(input);
  }

  async listModels(input: { cursor?: string; limit?: number; backend?: BackendKind }): Promise<ListModelsResponse> {
    return this.requireClient(input.backend ?? this.deps.defaultBackend).listModels(input);
  }

  async listPendingQuestions(input?: { backend?: BackendKind }): Promise<BackendQuestionRequest[]> {
    const client = this.requireClient(input?.backend ?? this.deps.defaultBackend);
    if (!client.listPendingQuestions) {
      throw new Error(`backend does not support question list: ${input?.backend ?? this.deps.defaultBackend}`);
    }
    return client.listPendingQuestions();
  }

  async replyQuestion(input: {
    backend?: BackendKind;
    requestId: string;
    answers: string[][];
  }): Promise<boolean> {
    const client = this.requireClient(input.backend ?? this.deps.defaultBackend);
    if (!client.replyQuestion) {
      throw new Error(`backend does not support question reply: ${input.backend}`);
    }
    return client.replyQuestion({
      requestId: input.requestId,
      answers: input.answers
    });
  }

  async rejectQuestion(input: {
    backend?: BackendKind;
    requestId: string;
  }): Promise<boolean> {
    const client = this.requireClient(input.backend ?? this.deps.defaultBackend);
    if (!client.rejectQuestion) {
      throw new Error(`backend does not support question reject: ${input.backend}`);
    }
    return client.rejectQuestion({
      requestId: input.requestId
    });
  }

  clearConversationBinding(input: { workspaceId: string; conversationId: string; backend?: BackendKind }): void {
    if (input.backend) {
      this.requireClient(input.backend).clearConversationBinding?.(input);
      return;
    }
    for (const client of Object.values(this.deps.backends)) client?.clearConversationBinding?.(input);
  }

  async restart(): Promise<{ processStarted: boolean }> {
    const client = this.requireClient("codex");
    if (!client.restart) {
      throw new Error("codex backend does not support app-server restart");
    }
    return client.restart();
  }

  getHealth(): { processStarted: boolean; busy?: boolean } {
    return this.requireClient(this.deps.defaultBackend).getHealth?.() ?? { processStarted: false };
  }

  async close(): Promise<void> {
    for (const client of Object.values(this.deps.backends)) {
      await client?.close();
    }
  }

  private requireClient(kind: BackendKind): AgentBackendPort {
    const client = this.deps.backends[kind];
    if (!client) {
      if (kind === "antigravity") throw new AntigravityPolicyError("unavailable");
      throw new BackendMessageNotSentError(`backend client is not configured: ${kind}`);
    }
    return client;
  }

  private resolveSessionClient(input: BackendSessionReference): AgentBackendPort {
    if (input.backend) return this.requireClient(input.backend);
    const matches = new Set<BackendKind>();
    const workspaces = new Set<string>();
    for (const kind of BACKEND_KINDS) {
      const rows = this.deps.backendSessionStore.listBackendSessionsBySessionId({
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        backendKind: kind,
        backendSessionId: input.threadId
      });
      if (rows.length > 0) {
        matches.add(kind);
        for (const row of rows) workspaces.add(row.workspaceId);
      }
    }
    if (matches.size !== 1 || workspaces.size !== 1) {
      throw new Error(`backend session is unresolved or ambiguous: threadId=${input.threadId}; specify workspaceId and backend`);
    }
    return this.requireClient([...matches][0]!);
  }
}
