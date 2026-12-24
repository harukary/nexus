import type { ApprovalRequestEvent } from "../backends/appserver/client.js";
import type { EventBus } from "../core/event-bus.js";
import type { ApprovalManager } from "../approval/manager.js";
import type { SqliteStore } from "../storage/sqlite.js";

export type BackendApprovalRegistrationResult =
  | "pending"
  | "duplicate_ignored"
  | "resend_suppressed_after_decline";

/** Persist a backend approval for the authenticated clients, independently of delivery. */
export async function registerBackendApprovalRequest(input: {
  event: ApprovalRequestEvent;
  store: SqliteStore;
  approvalManager: ApprovalManager;
  eventBus: Pick<EventBus, "publish">;
  suppressResendAfterDecline?: boolean;
}): Promise<BackendApprovalRegistrationResult> {
  const { event, store, approvalManager, eventBus } = input;
  if (
    input.suppressResendAfterDecline &&
    approvalManager.hasDeclinedInSameTurn({
      workspaceId: event.workspaceId,
      threadId: event.threadId,
      turnId: event.turnId,
      method: event.method
    })
  ) {
    store.addEventLog({
      workspaceId: event.workspaceId,
      source: "system",
      eventType: "approval.resend_suppressed_after_decline",
      payloadJson: JSON.stringify({
        requestKey: event.requestKey,
        threadId: event.threadId,
        turnId: event.turnId,
        method: event.method
      })
    });
    eventBus.publish({
      type: "logs_changed",
      payload: { source: "system", action: "approval_resend_suppressed_after_decline" }
    });
    return "resend_suppressed_after_decline";
  }

  if (!approvalManager.registerPending(event)) {
    store.addEventLog({
      workspaceId: event.workspaceId,
      source: "system",
      eventType: "approval.duplicate_ignored",
      payloadJson: JSON.stringify({ requestKey: event.requestKey })
    });
    eventBus.publish({ type: "logs_changed", payload: { source: "system", action: "approval_duplicate_ignored" } });
    return "duplicate_ignored";
  }

  store.addEventLog({
    workspaceId: event.workspaceId,
    source: "app-server",
    eventType: "approval.pending",
    payloadJson: JSON.stringify(event)
  });
  eventBus.publish({ type: "approvals_changed", payload: { action: "pending" } });
  eventBus.publish({ type: "logs_changed", payload: { source: "app-server", action: "approval_pending" } });
  return "pending";
}
