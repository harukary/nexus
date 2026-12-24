import type { BackendKind } from "../backends/contract.js";
import type { ConversationRecord, ConversationTurn } from "../storage/conversation-repository.js";

export interface ConversationExecutionContext {
  backend: BackendKind;
  model: string | null;
  reasoningEffort: string | null;
  usedTokens: number | null;
  windowTokens: number | null;
}

function isTerminal(turn: ConversationTurn): boolean {
  return turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted";
}

/** Keep the last valid terminal measurement within the current generation, session and model. */
export function readConversationExecutionContext(
  conversation: ConversationRecord, turns: ConversationTurn[]
): ConversationExecutionContext | null {
  if(conversation.executionClosedAt)return null;
  const current = turns.filter(turn =>
    turn.generation === conversation.generation &&
    (!conversation.executionHeadSessionId ||
      (turn.backendSessionId === conversation.executionHeadSessionId &&
       turn.backendKind === conversation.executionHeadBackend)));
  const latest = current.find(item => item.status === "running") ?? current[0];
  if (!latest) return null;

  const context = readTurnContext(latest);
  if (isTerminal(latest) && context.usedTokens !== null) return context;

  let model = context.model;
  for (const turn of current) {
    if (turn === latest || !isTerminal(turn) ||
        turn.backendKind !== latest.backendKind || turn.backendSessionId !== latest.backendSessionId) continue;
    const sample = readTurnContext(turn);
    if (model && sample.model && model !== sample.model) break;
    model ??= sample.model;
    if (sample.usedTokens !== null) return {...context,model:context.model??sample.model,
      reasoningEffort:context.reasoningEffort??sample.reasoningEffort,usedTokens:sample.usedTokens,windowTokens:sample.windowTokens};
  }
  return { ...context, usedTokens: null, windowTokens: null };
}

function readTurnContext(turn: ConversationTurn): ConversationExecutionContext {
  const metadata=turn.metadata;
  const model=metadata?.model??turn.requestedModel;
  const used=metadata?.contextUsedTokens;
  const window=metadata?.contextWindowTokens;
  const valid=typeof used==="number" && Number.isSafeInteger(used) && used>=0 &&
    typeof window==="number" && Number.isSafeInteger(window) && window>0 && used<=window &&
    (!metadata?.contextModel || metadata.contextModel===model);
  return {backend:turn.backendKind,model,reasoningEffort:metadata?.effort??turn.requestedEffort,
    usedTokens:valid?used:null,windowTokens:valid?window:null};
}
