import type { ConversationMessage, ConversationSnapshot, ConversationTurn, TimelinePage, TimelineWorkGroup } from "./types";

const quotaText = {
  codex: /^You've hit your usage limit\b/i,
  claude: /^(?:You've hit your limit|You've hit your usage limit|Usage limit reached)\b/i,
  opencode: /^(?:insufficient_quota|You exceeded your current quota|Free usage exceeded|Free limit reached)\b/i,
  antigravity: /^(?:Model (?:usage )?quota exceeded\b|You have exhausted your (?:capacity|quota) (?:on|for) this model\b)/i
} satisfies Record<ConversationTurn["backendKind"], RegExp>;

function explicitResetTime(message: string): string | null {
  const reset = message.match(/\b(?:try again at|resets at) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2}))(?=\s|[.)]|$)/i)?.[1];
  return reset && Number.isFinite(Date.parse(reset)) ? reset : null;
}

/** A stopped, current turn needs a matching provider failure from durable history.
 * Account usage windows and reply text alone cannot establish why a turn stopped.
 */
export function findThreadQuotaStop(snapshot: ConversationSnapshot | undefined, timeline: TimelinePage | null | undefined) {
  if (!snapshot || !timeline || snapshot.conversation.archivedAt || snapshot.conversation.botId || snapshot.conversation.botRole ||
      snapshot.conversation.conversationId.startsWith("system:")) return null;
  const turns = snapshot.turns.filter(turn => turn.current);
  if (turns.some(turn => turn.status === "running")) return null;
  const latest = turns.reduce<ConversationTurn | undefined>(
    (result, turn) => !result || turn.updatedAt > result.updatedAt ? turn : result, undefined
  );
  // A tied timestamp does not establish which of the two turns is latest.
  if (latest?.status !== "failed" || turns.some(turn => turn !== latest && turn.updatedAt === latest.updatedAt)) return null;

  const backend = latest.backendKind;
  const messages = timeline.blocks.flatMap(block => block.parts.flatMap(part => part.kind === "message" ? [{ message: part.message, block }] : []));
  const failure = messages.findLast(({ message }) => {
    const execution = message.execution;
    if (message.conversationId !== latest.conversationId || message.direction !== "outbound" ||
        message.phase !== "final" || execution?.backendKind !== backend ||
        execution.backendSessionId !== latest.backendSessionId || execution.turnId !== latest.turnId) return false;
    const synthetic = message.kind === "assistant" && execution.itemId === "failure" &&
      (backend === "codex" || backend === "claude" || backend === "opencode") && message.text.startsWith(backend + " error: ");
    if (message.kind !== "error" && !synthetic) return false;
    const reason = synthetic ? message.text.slice(backend.length + " error: ".length) : message.text;
    return quotaText[backend].test(reason);
  });
  if (!failure) return null;

  const lastCompleted = turns.reduce<ConversationTurn | undefined>(
    (result, turn) => turn.status === "completed" && turn.updatedAt < latest.updatedAt &&
      (!result || turn.updatedAt > result.updatedAt) ? turn : result, undefined
  );
  return {
    backend,
    model: latest.metadata?.model ?? latest.requestedModel ?? null,
    turnId: latest.turnId,
    sessionId: latest.backendSessionId,
    conversationId: latest.conversationId,
    failureMessageId: failure.message.messageId,
    recentWork: failure.block.parts.findLast((part): part is TimelineWorkGroup =>
      part.kind === "work" && part.lastId < failure.message.messageId
    ) ?? null,
    lastCompletedAt: lastCompleted?.updatedAt ?? null,
    resetAt: explicitResetTime(failure.message.text)
  };
}

export type ThreadQuotaStop = NonNullable<ReturnType<typeof findThreadQuotaStop>>;

/** The Work API reads forwards, so start near the end of the group. */
export function quotaRecoveryWorkCursor(group: TimelineWorkGroup) {
  const after = group.lastId - 50;
  return { first: group.firstId, last: group.lastId, ...(after >= group.firstId ? { after } : {}) };
}

export function lastReportedQuotaWork(stop: ThreadQuotaStop, messages: ConversationMessage[]): string | null {
  const last = messages.findLast(message =>
    message.conversationId === stop.conversationId && message.direction === "outbound" &&
    message.kind === "tool" && message.phase === "final" &&
    message.execution?.backendKind === stop.backend && message.execution.backendSessionId === stop.sessionId &&
    message.execution.turnId === stop.turnId && message.text.split("\n", 1)[0]?.endsWith(" · Completed")
  );
  return last?.text.split("\n", 1)[0] ?? null;
}
