import { describe, expect, it } from "vitest";
import type { ApprovalRequestEvent } from "../../src/backends/appserver/client.js";
import { EventBus } from "../../src/core/event-bus.js";
import { ApprovalManager } from "../../src/approval/manager.js";
import { registerBackendApprovalRequest } from "../../src/server/approval-dispatch.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

describe("native backend approval registration", () => {
  it.each(["opencode", "antigravity"] as const)("persists and announces %s approvals without a channel binding", async backendKind => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const approvalManager = new ApprovalManager(store);
    const eventBus = new EventBus();
    const uiEvents: string[] = [];
    eventBus.subscribe(event => uiEvents.push(event.type));
    const event: ApprovalRequestEvent = {
      requestKey: `${backendKind}:permission:per-e2e-1`,
      workspaceId: "default",
      threadId: "thread-approval-1",
      turnId: "turn-approval-1",
      backendKind,
      method: "permission",
      payloadJson: JSON.stringify({ permission: "external_directory", itemId: "tool-call-1" })
    };
    try {
      expect(await registerBackendApprovalRequest({ event, store, approvalManager, eventBus })).toBe("pending");
      expect(store.getApprovalByRequestKey(event.requestKey)).toMatchObject({
        requestKey: event.requestKey, status: "pending", backendKind, method: "permission"
      });
      expect(store.listEventLogs({ limit: 20, eventType: "approval.pending" })).toHaveLength(1);
      expect(uiEvents).toContain("approvals_changed");
      expect(approvalManager.decline(event.requestKey)).toBe(true);
      expect(await registerBackendApprovalRequest({ event, store, approvalManager, eventBus, suppressResendAfterDecline: true })).toBe("resend_suppressed_after_decline");
      expect(store.listEventLogs({ limit: 20, eventType: "approval.pending" })).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
