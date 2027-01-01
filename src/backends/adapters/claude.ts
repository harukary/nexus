import type { AgentConversationClient } from "../contract.js";
import type { AgentBackendPort, BackendCapabilities } from "../port.js";
import { forwardAgentClientMethods } from "./shared.js";

const CLAUDE_CAPABILITIES: BackendCapabilities = {
  sessionFork: true,
  turnSteer: true,
  mcpStatus: false,
  remoteSkills: false,
  configReadWrite: false,
  requestUserInput: false
};

export function createClaudeBackendAdapter(client: AgentConversationClient): AgentBackendPort {
  return {
    kind: "claude",
    getCapabilities: () => ({ ...CLAUDE_CAPABILITIES, sessionFork: Boolean(client.forkThread), turnSteer: Boolean(client.steerTurn), perTurnPermissions: false }),
    listConfiguredBackends: () => ["claude"],
    sendUserMessage: (input) => client.sendUserMessage(input),
    resumeConversation: (input) => client.resumeConversation(input),
    waitUntilThreadIdle: (input) => client.waitUntilThreadIdle(input),
    submitApproval: (input) => client.submitApproval(input),
    listModels: (input) => client.listModels(input),
    close: () => client.close(),
    ...forwardAgentClientMethods(client, [
      "steerTurn",
      "forkThread",
      "askSide",
      "getThreadRunState",
      "getTaskDelegationMode",
      "observeTurn",
      "getActiveTurn",
      "interruptTurn",
      "clearConversationBinding",
      "getHealth"
    ])
  };
}
