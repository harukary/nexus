import { afterEach, describe, expect, it, vi } from "vitest";

import type { CodexControlClient } from "../../src/backends/appserver/client.js";
import type { AgentBackendPort } from "../../src/backends/port.js";
import { ApprovalManager } from "../../src/approval/manager.js";
import { loadEnv } from "../../src/config/env.js";
import { EventBus } from "../../src/core/event-bus.js";
import { createApp } from "../../src/server/http/app.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

function createStore(): SqliteStore {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  return store;
}

function createBackendStub(): AgentBackendPort {
  return {
    async sendUserMessage() {
      return { turnId: "turn-1", threadId: "thread-1" };
    },
    async resumeConversation() {
      return { threadId: "thread-1" };
    },
    async waitUntilThreadIdle() {},
    async submitApproval() {},
    async listModels() {
      return { data: [], hasMore: false, nextCursor: null };
    },
    async close() {}
  };
}

function createCodexControlStub(): CodexControlClient {
  return {
    async listSkills() {
      return [];
    },
    async listMcpServerStatus() {
      return { data: [], nextCursor: null };
    },
    async reloadMcpServers() {},
    async readConfig() {
      return { config: {}, origins: {}, layers: [], merged: {} };
    },
    async writeConfigValue() {
      return {};
    }
  };
}

describe("task poll lock handling", () => {
  const apps: Array<{ close: () => Promise<unknown> }> = [];
  const stores: SqliteStore[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  it("backs off goal continuation polling after a sqlite lock without crashing the app", async () => {
    vi.useFakeTimers();
    const store = createStore();
    stores.push(store);
    const env = loadEnv({
      GATEWAY_AUTH_TOKEN: "test-token",
      DISCORD_ADMIN_USER_ID: "admin-user",
      DISCORD_ENABLED: "false"
    });

    const goal = store.createNexusGoal({
      id: "goal-lock-1",
      workspaceId: "default",
      conversationId: "conv-lock-1",
      objective: "resume after lock",
      createdBy: "user"
    });
    store.markNexusGoalContinuationRequested({ id: goal.id, reason: "goal_resumed" });

    const claimSpy = vi.spyOn(store, "claimNexusGoalContinuation").mockImplementation(() => {
      throw new Error("database is locked");
    });

    const { app, runtime } = createApp({
      env,
      repoRoot: "/tmp/nexus-test",
      store,
      approvalManager: new ApprovalManager(store),
      appServerClient: createBackendStub(),
      codexControlClient: createCodexControlStub(),
      eventBus: new EventBus()
    });
    apps.push(app);
    await app.ready();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(claimSpy).not.toHaveBeenCalled();
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(503);
    await runtime.start();
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);

    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => {
      expect(store.listEventLogs({ eventType: "system.goal_continuation_locked", limit: 10 }).length).toBeGreaterThan(0);
    });
    expect(claimSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(claimSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(claimSpy).toHaveBeenCalledTimes(2);
  });
});
