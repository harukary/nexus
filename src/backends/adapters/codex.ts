import type { AgentConversationClient } from "../contract.js";
import type { AgentBackendPort, BackendCapabilities } from "../port.js";
import { forwardAgentClientMethods } from "./shared.js";

const CODEX_CAPABILITIES: BackendCapabilities = {
  approvalKinds: ["command", "file_change", "permission"],
  sessionFork: true,
  sessionRename: false,
  sessionArchive: false,
  sessionRollback: true,
  turnSteer: true,
  reviewStart: true,
  accountAuth: true,
  rateLimitRead: true,
  mcpStatus: true,
  remoteSkills: true,
  configReadWrite: true,
  configRequirementsRead: true,
  dynamicTools: true,
  requestUserInput: true,
  threadGoal: false
};

type CodexConversationClient = AgentConversationClient & Pick<AgentBackendPort,
  "listPendingQuestions" | "replyQuestion" | "rejectQuestion">;

export function createCodexBackendAdapter(client: CodexConversationClient): AgentBackendPort {
  return {
    kind: "codex",
    getCapabilities: () => ({ ...CODEX_CAPABILITIES, sessionFork: Boolean(client.forkThread), turnSteer: Boolean(client.steerTurn), turnInterrupt: Boolean(client.interruptTurn),
      sessionStateRead: Boolean(client.getThreadRunState), perTurnPermissions: true,
      requestUserInput: Boolean(client.listPendingQuestions && client.replyQuestion && client.rejectQuestion) }),
    listConfiguredBackends: () => ["codex"],
    sendUserMessage: (input) => client.sendUserMessage(input),
    resumeConversation: (input) => client.resumeConversation(input),
    waitUntilThreadIdle: (input) => client.waitUntilThreadIdle(input),
    submitApproval: (input) => client.submitApproval(input),
    listModels: (input) => client.listModels(input),
    close: () => client.close(),
    ...(client.listPendingQuestions ? { listPendingQuestions: () => client.listPendingQuestions!() } : {}),
    ...(client.replyQuestion ? { replyQuestion: (input) => client.replyQuestion!({requestId:input.requestId,answers:input.answers}) } : {}),
    ...(client.rejectQuestion ? { rejectQuestion: (input) => client.rejectQuestion!({requestId:input.requestId}) } : {}),
    ...forwardAgentClientMethods(client, [
      "start",
      "forkThread",
      "getThreadRunState",
      "getTaskDelegationMode",
      "observeTurn",
      "getActiveTurn",
      "interruptTurn",
      "compactThread",
      "askSide",
      "steerTurn",
      "getThreadGoal",
      "setThreadGoal",
      "clearThreadGoal",
      "readAccountRateLimits",
      "clearConversationBinding",
      "restart",
      "getHealth"
    ])
  };
}
