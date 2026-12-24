import type { AgentConversationClient } from "../contract.js";
import type { AgentBackendPort, BackendCapabilities } from "../port.js";
import { forwardAgentClientMethods } from "./shared.js";

const OPENCODE_CAPABILITIES: BackendCapabilities = {
  approvalKinds: ["command", "file_change", "permission"],
  sessionFork: true,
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
  requestUserInput: true,
  threadGoal: false
};

type OpencodeConversationClient = AgentConversationClient & Pick<
  AgentBackendPort,
  | "listPendingQuestions"
  | "replyQuestion"
  | "rejectQuestion"
>;

export function createOpencodeBackendAdapter(client: OpencodeConversationClient): AgentBackendPort {
  return {
    kind: "opencode",
    getCapabilities: () => ({ ...OPENCODE_CAPABILITIES, turnInterrupt: Boolean(client.interruptTurn),
      sessionStateRead: Boolean(client.getThreadRunState), perTurnPermissions: false }),
    listConfiguredBackends: () => ["opencode"],
    sendUserMessage: (input) => client.sendUserMessage(input),
    resumeConversation: (input) => client.resumeConversation(input),
    waitUntilThreadIdle: (input) => client.waitUntilThreadIdle(input),
    submitApproval: (input) => client.submitApproval(input),
    listModels: (input) => client.listModels(input),
    listPendingQuestions: () => client.listPendingQuestions!(),
    replyQuestion: (input) => client.replyQuestion!({ requestId: input.requestId, answers: input.answers }),
    rejectQuestion: (input) => client.rejectQuestion!({ requestId: input.requestId }),
    close: () => client.close(),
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
      "clearConversationBinding",
      "getHealth"
    ])
  };
}
