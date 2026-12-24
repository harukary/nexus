import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { AppServerClient } from "../../src/backends/appserver/client.js";
import { EventBus } from "../../src/core/event-bus.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { HeartbeatRuntime } from "../../src/runtime/heartbeat-runtime.js";
import { applyTestMigrations } from "../helpers/migrations.js";

class MockClient implements AppServerClient {
  public calls: Array<{
    workspaceId: string;
    conversationId: string;
    message: string;
    overrides?: {
      model?: string;
      approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
      reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
      cwd?: string;
      sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
    };
  }> = [];
  public shouldFail = false;
  public failureMessages: string[] = [];
  public clearedBindings: Array<{ workspaceId: string; conversationId: string }> = [];

  async sendUserMessage(input: {
    workspaceId: string;
    conversationId: string;
    message: string;
    overrides?: {
      model?: string;
      approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
      reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
      cwd?: string;
      sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
    };
  }): Promise<{ turnId: string; threadId: string }> {
    this.calls.push({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      message: input.message,
      ...(input.overrides ? { overrides: input.overrides } : {})
    });
    if (this.failureMessages.length > 0) {
      const next = this.failureMessages.shift();
      throw new Error(next ?? "mock failure");
    }
    if (this.shouldFail) {
      throw new Error("mock failure");
    }
    return { turnId: `turn-${this.calls.length}`, threadId: "thread-heartbeat" };
  }

  async resumeConversation(): Promise<{ threadId: string }> {
    return { threadId: "thread-heartbeat" };
  }

  async waitUntilThreadIdle(): Promise<void> {
    return;
  }

  async submitApproval(): Promise<void> {
    return;
  }

  async listSkills() {
    return [];
  }

  async listMcpServerStatus() {
    return { data: [], nextCursor: null };
  }

  async reloadMcpServers(): Promise<void> {
    return;
  }

  async listModels() {
    return { data: [], nextCursor: null };
  }

  async readConfig() {
    return { config: {}, origins: {} };
  }

  async writeConfigValue() {
    return { status: "ok", version: "v1" };
  }

  clearConversationBinding(input: { workspaceId: string; conversationId: string }): void {
    this.clearedBindings.push(input);
  }

  async close(): Promise<void> {
    return;
  }
}

it("dispatches Heartbeat through the shared sender for an Antigravity conversation", async () => {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-acp-heartbeat-"));
  const heartbeatPlanPath = path.join(dir, "HEARTBEAT.md");
  fs.writeFileSync(heartbeatPlanPath, "- task\n");
  const client = new MockClient();
  const sendConversationMessage = vi.fn(async () => ({ threadId: "native-session", turnId: "native-turn", backend: "antigravity" as const, mode: "start" as const }));
  const runtime = new HeartbeatRuntime({
    enabled: true, intervalSec: 3600, workspaceId: "default", conversationId: "dm:existing",
    heartbeatPlanPath, runOnStartup: false, appServerClient: client, store, eventBus: new EventBus(),
    sendConversationMessage
  });
  try {
    await runtime["tick"]();
    expect(sendConversationMessage).toHaveBeenCalledOnce();
    expect(sendConversationMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "dm:existing", origin: "heartbeat" }));
    expect(client.calls).toHaveLength(0);
  } finally {
    await runtime.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("heartbeat runtime", () => {
  it.each(["startup", "scheduled", "restart", "shutdown"])("keeps timer ownership when stopping during %s", async (stage) => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const send = vi.spyOn(client, "sendUserMessage").mockImplementationOnce(async () => {
      await pending;
      return { threadId: "thread", turnId: "turn" };
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-stop-"));
    const planPath = path.join(dir, "HEARTBEAT.md");
    fs.writeFileSync(planPath, "- check progress\n");
    const runtime = new HeartbeatRuntime({ enabled: true, intervalSec: 5, workspaceId: "default",
      conversationId: "heartbeat", heartbeatPlanPath: planPath, runOnStartup: true,
      appServerClient: client, store, eventBus: new EventBus() });
    try {
      const scheduled = stage === "scheduled" || stage === "shutdown";
      const starting = runtime.start({ runStartupTick: !scheduled });
      if (scheduled) await vi.advanceTimersByTimeAsync(5_000);
      expect(send).toHaveBeenCalledTimes(1);
      const drained = vi.fn();
      const closing = stage === "shutdown" ? runtime.shutdown().then(drained) : undefined;
      if (!closing) await runtime.stop();
      else {
        await vi.advanceTimersByTimeAsync(0);
        expect(drained).not.toHaveBeenCalled();
        await runtime.start({runStartupTick: false});
      }
      expect(runtime.status().running).toBe(false);
      if (stage === "restart") {
        await runtime.start({ runStartupTick: false });
        await vi.advanceTimersByTimeAsync(3_000);
      }
      release();
      await starting;
      if (closing) {
        await closing;
        expect(drained).toHaveBeenCalledTimes(1);
        expect(store.listEventLogs({eventType:"heartbeat.sent", limit:1})).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(0);
      if (stage === "restart") {
        expect(runtime.status().running).toBe(true);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(send).toHaveBeenCalledTimes(2);
      } else {
        expect(runtime.status().running).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(send).toHaveBeenCalledTimes(1);
      }
    } finally { release(); await runtime.stop(); store.close(); vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("uses the shared sender for heartbeat input without direct backend dispatch",async()=>{
    const store=new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client=new MockClient();
    const planPath=path.join(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-hb-")),"HEARTBEAT.md");
    fs.writeFileSync(planPath,"- check progress\n","utf8");
    const sendConversationMessage=vi.fn(async()=>({threadId:"heartbeat-session",turnId:"heartbeat-turn"}));
    const runtime=new HeartbeatRuntime({
      enabled:true,intervalSec:3600,workspaceId:"default",conversationId:"heartbeat-main",
      heartbeatPlanPath:planPath,runOnStartup:true,appServerClient:client,
      sendConversationMessage,store,eventBus:new EventBus()
    });
    try {
      await runtime.start();
      expect(sendConversationMessage).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId:"default",conversationId:"heartbeat-main",origin:"heartbeat",requireStart:true,
        inputKey:expect.stringContaining("heartbeat:")
      }));
      expect(client.calls).toEqual([]);
    } finally {
      await runtime.stop();store.close();
      fs.rmSync(path.dirname(planPath),{recursive:true,force:true});
    }
  });

  it("updateConfig disables a running heartbeat and clears the scheduled timer", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const planPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-")), "HEARTBEAT.md");
    fs.writeFileSync(planPath, "- should not run after disable\n", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId: "heartbeat-main",
      heartbeatPlanPath: planPath,
      runOnStartup: false,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      await runtime.start();
      expect(runtime.status().running).toBe(true);
      runtime.updateConfig({
        enabled: false,
        intervalSec: 5,
        workspaceId: "default",
        conversationId: "heartbeat-main",
        runOnStartup: false
      });
      expect(runtime.status().enabled).toBe(false);
      expect(runtime.status().running).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(client.calls).toHaveLength(0);
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(path.dirname(planPath), { recursive: true, force: true });
    }
  });

  it("updateConfig while running re-arms without running startup tick", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const planPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-")), "HEARTBEAT.md");
    fs.writeFileSync(planPath, "- reconfigured check\n", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 60,
      workspaceId: "default",
      conversationId: "heartbeat-main",
      heartbeatPlanPath: planPath,
      runOnStartup: true,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      await runtime.start({ runStartupTick: false });
      runtime.updateConfig({
        enabled: true,
        intervalSec: 5,
        workspaceId: "default",
        conversationId: "heartbeat-main",
        runOnStartup: true
      });
      expect(client.calls).toHaveLength(0);
      expect(runtime.status()).toMatchObject({ enabled: true, running: true, intervalSec: 5, runOnStartup: true });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(client.calls).toHaveLength(1);
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(path.dirname(planPath), { recursive: true, force: true });
    }
  });

  it("sends heartbeat on interval and records success log", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const planPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-")), "HEARTBEAT.md");
    fs.writeFileSync(planPath, "# comment only heading is ignored\n- check inbox\n- summarize urgent items\n", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId: "heartbeat-main",
      heartbeatPlanPath: planPath,
      runOnStartup: false,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });
    try {
      await runtime.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]?.message).toContain("[HEARTBEAT_TASKS]");
      expect(client.calls[0]?.message).toContain("- check inbox");
      expect(client.calls[0]?.overrides).toBeUndefined();

      const logs = store.listEventLogs(10);
      expect(logs.some((log) => log.eventType === "heartbeat.plan_loaded")).toBe(true);
      expect(logs.some((log) => log.eventType === "heartbeat.sent")).toBe(true);
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(path.dirname(planPath), { recursive: true, force: true });
    }
  });

  it("retains the native conversation thread after successful heartbeat send", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const planPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-")), "HEARTBEAT.md");
    const conversationId = "heartbeat-main";
    fs.writeFileSync(planPath, "- inspect drift\n", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId,
      heartbeatPlanPath: planPath,
      runOnStartup: true,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId,
        backendKind: "codex",
        backendSessionId: "thread-heartbeat"
      });
      await runtime.start();
      expect(client.calls).toHaveLength(1);
      expect(
        store.getConversationThread({
          workspaceId: "default",
          conversationId
        })
      ).toEqual({
        threadId: "thread-heartbeat"
      });
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(path.dirname(planPath), { recursive: true, force: true });
    }
  });

  it("does not create discord binding for non-discord heartbeat conversation ids", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const planPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-")), "HEARTBEAT.md");
    fs.writeFileSync(planPath, "- inspect drift\n", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId: "heartbeat-main",
      heartbeatPlanPath: planPath,
      runOnStartup: true,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      store.upsertBackendSession({
        workspaceId: "default",
        conversationId: "heartbeat-main",
        backendKind: "codex",
        backendSessionId: "thread-heartbeat"
      });
      await runtime.start();
      expect(
        store.getConversationThread({
          workspaceId: "default",
          conversationId: "heartbeat-main"
        })
      ).toEqual({
        threadId: "thread-heartbeat"
      });
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(path.dirname(planPath), { recursive: true, force: true });
    }
  });

  it("does not keep opencode heartbeat threads in the codex thread projection", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const planPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-")), "HEARTBEAT.md");
    const conversationId = "dm:1472485974205403238";
    fs.writeFileSync(planPath, "- inspect drift\n", "utf8");
    store.upsertConversationThread({
      workspaceId: "default",
      conversationId,
      threadId: "thread-heartbeat"
    });
    store.upsertBackendSession({
      workspaceId: "default",
      conversationId,
      backendKind: "opencode",
      backendSessionId: "thread-heartbeat",
      backendSessionDirectory: "/Users/example/workspace"
    });
    (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
      .prepare(
        `UPDATE conversation_backend_sessions
         SET updated_at = CASE backend_kind
           WHEN 'codex' THEN '2026-05-01 00:00:00'
           WHEN 'opencode' THEN '2026-05-01 00:00:01'
           ELSE updated_at
         END
         WHERE workspace_id = ? AND conversation_id = ?`
      )
      .run("default", conversationId);
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId,
      heartbeatPlanPath: planPath,
      runOnStartup: true,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      await runtime.start();
      expect(
        store.getConversationThread({
          workspaceId: "default",
          conversationId
        })
      ).toBeNull();
      expect(
        store.getBackendSession({
          workspaceId: "default",
          conversationId,
          backendKind: "opencode"
        })
      ).toEqual({
        backendSessionId: "thread-heartbeat",
        backendSessionDirectory: "/Users/example/workspace"
      });
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(path.dirname(planPath), { recursive: true, force: true });
    }
  });

  it("records failure log when app-server call fails", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    client.shouldFail = true;
    const planPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-")), "HEARTBEAT.md");
    fs.writeFileSync(planPath, "- check alerts\n", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId: "heartbeat-main",
      heartbeatPlanPath: planPath,
      runOnStartup: true,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      await runtime.start();
      const logs = store.listEventLogs(10);
      expect(logs.some((log) => log.eventType === "heartbeat.failed")).toBe(true);
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(path.dirname(planPath), { recursive: true, force: true });
    }
  });

  it("preserves stale heartbeat binding and reports failure without resubmitting", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    client.failureMessages = [
      "existing conversation thread is unavailable: conversationId=1301396537766580265:1477828241900306587:1499178959462465560 threadId=stale-thread; JSON-RPC error -32600: no rollout found for thread id stale-thread"
    ];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-"));
    const planPath = path.join(tempDir, "HEARTBEAT.md");
    const conversationId = "1301396537766580265:1477828241900306587:1499178959462465560";
    fs.writeFileSync(planPath, "- recover stale binding\n", "utf8");
    store.upsertConversationThread({
      workspaceId: "default",
      conversationId,
      threadId: "stale-thread"
    });
    store.upsertBackendSession({
      workspaceId: "default",
      conversationId,
      backendKind: "codex",
      backendSessionId: "stale-thread"
    });
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId,
      heartbeatPlanPath: planPath,
      runOnStartup: true,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      await runtime.start();
      expect(client.calls).toHaveLength(1);
      expect(client.clearedBindings).toEqual([]);
      expect(store.getBackendSession({workspaceId:"default",conversationId,backendKind:"codex"})?.backendSessionId).toBe("stale-thread");
      const logs=store.listEventLogs(20);
      expect(logs.some(log=>log.eventType==="heartbeat.binding_recovered")).toBe(false);
      expect(logs.some(log=>log.eventType==="heartbeat.sent")).toBe(false);
      expect(logs.some(log=>log.eventType==="heartbeat.failed")).toBe(true);
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("dispatches on startup without waiting for the interval when requested", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const planPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-")), "HEARTBEAT.md");
    fs.writeFileSync(planPath, "- startup task\n", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId: "heartbeat-main",
      heartbeatPlanPath: planPath,
      runOnStartup: true,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      await runtime.start();
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]?.message).toContain("- startup task");
      const logs = store.listEventLogs(20);
      expect(logs.some((log) => log.eventType === "heartbeat.sent")).toBe(true);
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(path.dirname(planPath), { recursive: true, force: true });
    }
  });

  it("supports daily wall-clock heartbeat scheduling", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-16T00:29:00.000Z"));
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const planPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-")), "HEARTBEAT.md");
    fs.writeFileSync(planPath, "- daily check\n", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 24 * 3600,
      scheduleKind: "daily",
      dailyHour: 9,
      dailyMinute: 30,
      timeZone: "Asia/Tokyo",
      workspaceId: "default",
      conversationId: "heartbeat-main",
      heartbeatPlanPath: planPath,
      runOnStartup: false,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      await runtime.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.calls).toHaveLength(1);
      expect(runtime.status().scheduleKind).toBe("daily");
      expect(runtime.status().dailyHour).toBe(9);
      expect(runtime.status().dailyMinute).toBe(30);
      expect(runtime.status().timeZone).toBe("Asia/Tokyo");
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(path.dirname(planPath), { recursive: true, force: true });
    }
  });

  it("skips heartbeat when HEARTBEAT.md is missing or empty", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-"));
    const planPath = path.join(tempDir, "HEARTBEAT.md");
    fs.writeFileSync(planPath, "# comments only\n# still empty\n", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId: "heartbeat-main",
      heartbeatPlanPath: planPath,
      runOnStartup: true,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      await runtime.start();
      expect(client.calls).toHaveLength(0);
      const logs = store.listEventLogs(10);
      expect(logs.some((log) => log.eventType === "heartbeat.skipped")).toBe(true);
      expect(
        logs.some((log) => {
          if (log.eventType !== "heartbeat.skipped") {
            return false;
          }
          try {
            const payload = JSON.parse(log.payloadJson) as { reason?: string };
            return payload.reason === "heartbeat_plan_empty_or_missing";
          } catch (_error) {
            return false;
          }
        })
      ).toBe(true);
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects auto heartbeat targets even when the plan contains a target alias", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new MockClient();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hb-"));
    const planPath = path.join(tempDir, "HEARTBEAT.md");
    fs.writeFileSync(planPath, "- このタスクの報告先は `Discord` channel/conversation: `unknown-target`。", "utf8");
    const runtime = new HeartbeatRuntime({
      enabled: true,
      intervalSec: 5,
      workspaceId: "default",
      conversationId: "auto",
      heartbeatPlanPath: planPath,
      runOnStartup: true,
      appServerClient: client,
      store,
      eventBus: new EventBus()
    });

    try {
      await runtime.start();
      expect(client.calls).toHaveLength(0);
      const logs = store.listEventLogs(20);
      expect(
        logs.some((log) => {
          if (log.eventType !== "heartbeat.skipped") {
            return false;
          }
          try {
            const payload = JSON.parse(log.payloadJson) as { reason?: string };
            return payload.reason === "heartbeat_target_auto_not_supported";
          } catch (_error) {
            return false;
          }
        })
      ).toBe(true);
    } finally {
      await runtime.stop();
      store.close();
      vi.useRealTimers();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
