import type {AgentBackendPort} from "../backends/port.js";
import type {TaskDelegationMode} from "../backends/contract.js";
import type {SqliteStore} from "../storage/sqlite.js";
import {APP_WORKSPACE_ID as WS} from "../config/workspace.js";

/** Derive the supported capability from the canonical current execution head
 * and a native observation, never from caller environment or approval claims.
 * The administrator credential remains a trusted same-OS-user boundary.
 */
export function taskDelegationMode(store:SqliteStore,agent:AgentBackendPort,id:string,requireRunning=false):TaskDelegationMode {
  const thread=store.conversations.get(WS,id);
  if(!thread||thread.archivedAt||thread.executionClosedAt||thread.nativeSessionUnavailable||
      thread.executionHeadGeneration!==thread.generation||!thread.executionHeadBackend||!thread.executionHeadSessionId)
    return "unverified";
  const turn=store.conversations.currentExecutionTurn(WS,id);
  if(!turn||turn.conversationId!==id||turn.generation!==thread.generation||turn.status==="unknown"||
      (requireRunning&&turn.status!=="running"))return "unverified";
  if(requireRunning&&store.conversations.currentTurnHasUnresolvedOrDeniedApproval(WS,id,turn))return "native_controlled";
  return agent.getTaskDelegationMode?.({workspaceId:WS,backend:turn.backendKind,
    threadId:turn.backendSessionId,turnId:turn.turnId})??"unverified";
}
