const NON_PERSISTED_CODEX_MONITORING_EVENTS = new Set([
  // This event contains a cumulative working-tree diff and can reach multiple MiB per notification.
  // It is not consumed by assistant-output projection, context usage, review, or session browsing.
  "turn/diff/updated",
]);

export function shouldPersistCodexMonitoringRawEvent(input: {
  method: string;
  payloadJson: string;
}): boolean {
  if (NON_PERSISTED_CODEX_MONITORING_EVENTS.has(input.method)) {
    return false;
  }

  // Live text is checkpointed in the canonical Thread store, not in diagnostic rows.
  return input.method !== "item/updated" && !input.method.toLowerCase().includes("delta");
}
