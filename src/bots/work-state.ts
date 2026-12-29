export type BotWorkState = "attention" | "running" | "failed" | "done" | "unknown";

/** The rule of `botWorkRows()` in `@nexus/client/bots`; a Mobile test keeps the two equal. */
export function botWorkState(row: {
  pendingApprovalCount: number; pendingQuestionCount: number; lastTurnStatus: string | null;
}): BotWorkState {
  return row.pendingApprovalCount > 0 || row.pendingQuestionCount > 0 ? "attention"
    : row.lastTurnStatus === "running" ? "running"
    : row.lastTurnStatus === "failed" ? "failed"
    : row.lastTurnStatus === "unknown" ? "unknown"
    : "done";
}
