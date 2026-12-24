import { afterEach, describe, expect, it } from "vitest";

import { ApprovalManager } from "../../../src/approval/manager.js";
import { createTestStore } from "../../helpers/createTestStore.js";
import type { SqliteStore } from "../../../src/storage/sqlite.js";

function seed(store: SqliteStore, overrides: Partial<{ requestKey: string; turnId: string; method: "command" | "file_change" | "permission" }> = {}): string {
  const requestKey = overrides.requestKey ?? "req-1";
  const ok = store.addPendingApproval({
    requestKey,
    workspaceId: "default",
    threadId: "thread-1",
    turnId: overrides.turnId ?? "turn-1",
    backendKind: "codex",
    method: overrides.method ?? "command",
    payloadJson: JSON.stringify({ method: "command" })
  });
  expect(ok).toBe(true);
  return requestKey;
}

describe("PendingApprovalRepository (via SqliteStore facade)", () => {
  const stores: SqliteStore[] = [];

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  function setup(): SqliteStore {
    const store = createTestStore();
    stores.push(store);
    return store;
  }

  describe("addPendingApproval", () => {
    it("inserts a new approval in pending status", async () => {
      const store = setup();
      const key = seed(store);
      const stored = store.getApprovalByRequestKey(key);
      expect(stored).not.toBeNull();
      expect(stored?.status).toBe("pending");
      expect(stored?.attemptCount).toBe(0);
      expect(stored?.backendKind).toBe("codex");
      expect(stored?.method).toBe("command");
    });

    it("re-inserting the same requestKey preserves the original terminal decision", async () => {
      const store = setup();
      const key = seed(store);
      // Resolve first
      expect(store.resolveApproval(key, "declined")).toBe(true);
      expect(store.getApprovalByRequestKey(key)?.status).toBe("declined");

      // Re-insert with same key
      const ok = store.addPendingApproval({
        requestKey: key,
        workspaceId: "other",
        threadId: "thread-2",
        turnId: "turn-2",
        backendKind: "opencode",
        method: "permission",
        payloadJson: JSON.stringify({ method: "permission", round: 2 })
      });
      expect(ok).toBe(false);
      const stored = store.getApprovalByRequestKey(key);
      expect(stored).toMatchObject({ status: "declined", workspaceId: "default", threadId: "thread-1", turnId: "turn-1", backendKind: "codex", payloadJson: JSON.stringify({ method: "command" }) });
      expect(stored?.resolvedAt).toBeDefined();
    });
  });

  describe("forwarding state machine", () => {
    it("keeps an old unanswered approval answerable", () => {
      const store = setup();
      const key = seed(store);
      store.migrate("UPDATE pending_approvals SET created_at = datetime('now', '-30 days')");
      expect(new ApprovalManager(store).beginForwarding(key, "accept")).toBe(true);
    });

    it("beginApprovalForwarding moves pending -> forwarding (only once)", () => {
      const store = setup();
      const key = seed(store);
      expect(store.beginApprovalForwarding(key, "accept")).toBe(true);
      expect(store.getApprovalByRequestKey(key)?.status).toBe("forwarding");

      // Re-claim returns false because no row is in pending status.
      expect(store.beginApprovalForwarding(key, "accept")).toBe(false);
    });

    it("preserves the attempted decision without allowing retries on uncertainty", () => {
      const store = setup();
      const key = seed(store);
      expect(store.finishApprovalForwarding(key,"uncertain")).toBe(false);
      expect(store.beginApprovalForwarding(key, "accept")).toBe(true);
      expect(store.finishApprovalForwarding(key,"declined")).toBe(false);
      expect(store.finishApprovalForwarding(key,"uncertain")).toBe(true);
      expect(store.getApprovalByRequestKey(key)).toMatchObject({status:"uncertain",attemptedDecision:"accept"});
      expect(store.beginApprovalForwarding(key, "decline")).toBe(false);
      expect(store.resolveApproval(key,"declined")).toBe(false);
      expect(store.finishApprovalForwarding(key,"accepted")).toBe(false);
    });

    it("finishApprovalForwarding accepts only from forwarding and sets terminal status", () => {
      const store = setup();
      const key = seed(store);
      // Direct finish without begin is a no-op.
      expect(store.finishApprovalForwarding(key, "accepted")).toBe(false);

      store.beginApprovalForwarding(key, "accept");
      expect(store.finishApprovalForwarding(key, "accepted")).toBe(true);
      const stored = store.getApprovalByRequestKey(key);
      expect(stored?.status).toBe("accepted");
      expect(stored?.resolvedAt).toBeDefined();
    });

    it("does not allow re-finishing an already-terminal approval", () => {
      const store = setup();
      const key = seed(store);
      store.beginApprovalForwarding(key, "accept");
      store.finishApprovalForwarding(key, "accepted");
      expect(store.finishApprovalForwarding(key, "declined")).toBe(false);
      expect(store.getApprovalByRequestKey(key)?.status).toBe("accepted");
    });
  });

  describe("resolveApproval", () => {
    it("transitions pending -> accepted | declined | expired", () => {
      const store = setup();
      seed(store, { requestKey: "k1" });
      expect(store.resolveApproval("k1", "accepted")).toBe(true);
      expect(store.getApprovalByRequestKey("k1")?.status).toBe("accepted");

      seed(store, { requestKey: "k2" });
      expect(store.resolveApproval("k2", "declined")).toBe(true);

      seed(store, { requestKey: "k3" });
      expect(store.resolveApproval("k3", "expired")).toBe(true);
    });

    it("returns false when the approval is not currently pending", () => {
      const store = setup();
      const key = seed(store);
      store.resolveApproval(key, "accepted");
      expect(store.resolveApproval(key, "declined")).toBe(false);
    });
  });

  describe("hasDeclinedApprovalInSameTurn", () => {
    it("returns true after a decline within the same (workspace, thread, turn, method)", () => {
      const store = setup();
      const key = seed(store, { method: "command" });
      store.resolveApproval(key, "declined");

      expect(
        store.hasDeclinedApprovalInSameTurn({
          workspaceId: "default",
          threadId: "thread-1",
          turnId: "turn-1",
          method: "command"
        })
      ).toBe(true);
    });

    it("scopes by turn: a different turnId returns false", () => {
      const store = setup();
      const key = seed(store, { method: "command", turnId: "turn-1" });
      store.resolveApproval(key, "declined");
      expect(
        store.hasDeclinedApprovalInSameTurn({
          workspaceId: "default",
          threadId: "thread-1",
          turnId: "turn-2",
          method: "command"
        })
      ).toBe(false);
    });

    it("scopes by method: a different method returns false", () => {
      const store = setup();
      const key = seed(store, { method: "command" });
      store.resolveApproval(key, "declined");
      expect(
        store.hasDeclinedApprovalInSameTurn({
          workspaceId: "default",
          threadId: "thread-1",
          turnId: "turn-1",
          method: "file_change"
        })
      ).toBe(false);
    });
  });

  describe("listPendingApprovals + counts", () => {
    it("listPendingApprovals returns only pending rows", () => {
      const store = setup();
      seed(store, { requestKey: "p1" });
      seed(store, { requestKey: "p2" });
      const a3 = seed(store, { requestKey: "p3" });
      store.resolveApproval(a3, "accepted");

      const pending = store.listPendingApprovals(50);
      const keys = pending.map((row) => row.requestKey).sort();
      expect(keys).toEqual(["p1", "p2"]);
    });

    it("listPendingApprovals respects the limit", () => {
      const store = setup();
      for (let i = 0; i < 5; i += 1) {
        seed(store, { requestKey: `p${i}` });
      }
      const limited = store.listPendingApprovals(2);
      expect(limited).toHaveLength(2);
    });

    it("countPendingApprovalsByStatus counts each status independently", () => {
      const store = setup();
      const a = seed(store, { requestKey: "p1" });
      seed(store, { requestKey: "p2" });
      seed(store, { requestKey: "p3" });
      store.beginApprovalForwarding(a, "accept");

      expect(store.countPendingApprovalsByStatus("pending")).toBe(2);
      expect(store.countPendingApprovalsByStatus("forwarding")).toBe(1);
      expect(store.countPendingApprovalsByStatus("accepted")).toBe(0);
    });
  });

  describe("startup recovery", () => {
    it("recovers interrupted and legacy timeout submissions as uncertain", () => {
      const store = setup();
      const manual = seed(store,{requestKey:"manual"});
      const legacy = seed(store,{requestKey:"legacy"});
      store.beginApprovalForwarding(manual, "accept");
      store.migrate("UPDATE pending_approvals SET status='timing_out', attempted_decision='decline' WHERE request_key='legacy'");
      expect(store.markInterruptedApprovalSubmissionsUncertain("other")).toBe(0);
      expect(store.markInterruptedApprovalSubmissionsUncertain("default")).toBe(2);
      expect(store.getApprovalByRequestKey(manual)).toMatchObject({status:"uncertain",attemptedDecision:"accept"});
      expect(store.getApprovalByRequestKey(legacy)).toMatchObject({status:"uncertain",attemptedDecision:"decline"});
      expect(store.markInterruptedApprovalSubmissionsUncertain("default")).toBe(0);
    });
  });
});
