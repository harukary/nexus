import { describe, expect, it, vi } from "vitest";
import type { NexusApiClient } from "@nexus/client/client";
import { classifyBotMessagingError } from "@nexus/client/bots";
import { operations } from "../src/main/operations";
import type { SendReceipts } from "../src/main/send-receipts";
import { unwrap } from "../src/shared/bridge";

describe("Desktop Bot messaging IPC operations", () => {
  const makeOps = () => {
    const client = {
      getBotMessagingRoutes: vi.fn().mockResolvedValue({ revision: 0, enabled: true, defaultAction: "deny", disabledBy: null, routes: [], updatedBy: null, updatedAt: null }),
      updateBotMessagingRoutes: vi.fn().mockResolvedValue({ revision: 1, enabled: true, defaultAction: "deny", disabledBy: null, routes: [], updatedBy: { type: "operator" }, updatedAt: "2026-12-30T00:00:00Z", changeId: "chg_1" }),
      listBotMessagingChanges: vi.fn().mockResolvedValue({ changes: [], proposals: [] }),
      approveBotMessageProposal: vi.fn().mockResolvedValue({ revision: 1, changeId: "chg_1" }),
      revertBotMessageChange: vi.fn().mockResolvedValue({ revision: 2, changeId: "chg_2" })
    };
    const ops = operations(client as unknown as NexusApiClient, "srv_1", "dev_1", {} as SendReceipts);
    return { client, ops };
  };

  it("forwards valid route reads, allow/deny/replace updates, approve and revert calls", async () => {
    const { client, ops } = makeOps();
    await ops.getBotMessagingRoutes();
    await ops.updateBotMessagingRoutes({
      action: "allow", requestId: "req-1", expectedRevision: 0,
      from: "bot_a", to: "bot_b", kinds: ["info", "handoff"], allowReply: true
    });
    await ops.updateBotMessagingRoutes({
      action: "deny", requestId: "req-2", expectedRevision: 1, from: "bot_a", to: "bot_b"
    });
    await ops.updateBotMessagingRoutes({
      action: "replace", requestId: "req-3", expectedRevision: 2, dryRun: true,
      enabled: false, defaultAction: "deny",
      routes: [{ from: "bot_a", to: "bot_b", enabled: false, kinds: ["info"], allowReply: false }]
    });
    await ops.listBotMessagingChanges();
    await ops.approveBotMessageProposal("prop_1", { expectedRevision: 2, requestId: "req-4" });
    await ops.revertBotMessageChange("chg_1", { expectedRevision: 3, requestId: "req-5" });

    expect(client.getBotMessagingRoutes).toHaveBeenCalledTimes(1);
    expect(client.updateBotMessagingRoutes).toHaveBeenCalledTimes(3);
    expect(client.listBotMessagingChanges).toHaveBeenCalledTimes(1);
    expect(client.approveBotMessageProposal).toHaveBeenCalledWith("prop_1", { expectedRevision: 2, requestId: "req-4" });
    expect(client.revertBotMessageChange).toHaveBeenCalledWith("chg_1", { expectedRevision: 3, requestId: "req-5" });
  });

  it("rejects server-generated fields, invalid kinds and unexpected keys before sending", () => {
    const { ops } = makeOps();
    expect(() => ops.updateBotMessagingRoutes({
      action: "replace", requestId: "r", expectedRevision: 0,
      routes: [{ from: "a", to: "b", kinds: ["info"], disabledBy: "operator" } as never]
    })).toThrow();
    expect(() => ops.updateBotMessagingRoutes({
      action: "allow", requestId: "r", expectedRevision: 0,
      from: "a", to: "b", kinds: ["invalid" as never]
    })).toThrow();
    expect(() => ops.updateBotMessagingRoutes({
      action: "allow", requestId: "r", expectedRevision: 0,
      from: "a", to: "b", kinds: ["info", "info"]
    })).toThrow();
    expect(() => ops.approveBotMessageProposal("p", { expectedRevision: -1, requestId: "r" })).toThrow();
    expect(() => ops.revertBotMessageChange("c", { expectedRevision: 1, requestId: "", extra: true } as never)).toThrow();
  });

  it("preserves safe API error codes through unwrap for compatibility classification", () => {
    const catchError = (result: Parameters<typeof unwrap>[0]) => {
      try { unwrap(result); return null; } catch (error) { return error; }
    };
    expect(classifyBotMessagingError(catchError({ ok: false, kind: "forbidden", code: "device_scope_forbidden", message: "Forbidden" }))).toBe("unsupported");
    expect(classifyBotMessagingError(catchError({ ok: false, kind: "not_found", message: "Not found" }))).toBe("unsupported");
    expect(classifyBotMessagingError(catchError({ ok: false, kind: "forbidden", code: "bot_caller_forbidden", message: "Forbidden" }))).toBe("operator_required");
    expect(classifyBotMessagingError(catchError({ ok: false, kind: "conflict", code: "bot_revision_conflict", message: "Conflict" }))).toBe("conflict");
    expect(classifyBotMessagingError(catchError({ ok: false, kind: "conflict", code: "bot_route_protected", message: "Protected" }))).toBe("protected");
  });
});
