import { describe, expect, it, vi } from "vitest";

import type { AppServerClient } from "../../src/backends/appserver/client.js";
import type { BackendKind } from "../../src/backends/port.js";
import { CronRuntime } from "../../src/runtime/cron-runtime.js";
import {localHostCliEnvironment} from "../../src/config/child-env.js";
import { EventBus } from "../../src/core/event-bus.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

it("runs a conditional probe with the daemon's actual installation coordinates, not inherited host selection or secrets",async()=>{
  const store=new SqliteStore(":memory:");
  applyTestMigrations(store);
  store.conversations.ensure("default","probe-owner");
  const client=new SpyClient();
  const send=vi.fn(async()=>{throw new Error("Probe must not dispatch");});
  const env=localHostCliEnvironment({nexusHome:"/tmp/fixture-home",contextHome:"/tmp/fixture-context",
    repoRoot:"/tmp/fixture-repo",workspaceDir:"/tmp/fixture-workspace",gatewayPort:23456,
    source:{PATH:"/usr/bin:/bin",HOME:"/tmp",SHELL:"/bin/sh",NEXUS_HOME:"/wrong-home",NEXUS_CONTEXT_HOME:"/wrong-context",
      NEXUS_BASE_URL:"https://wrong-host.example",GATEWAY_AUTH_TOKEN:"synthetic-not-for-child",
      NEXUS_CONVERSATION_ID:"stale",NEXUS_EXECUTION_ID:"stale"}});
  const runtime=new CronRuntime({enabled:false,workspaceId:"default",store,eventBus:new EventBus(),
    appServerClient:client,sendConversationMessage:send,probeEnvironment:env});
  try{
    const command='test "$NEXUS_HOME" = /tmp/fixture-home && test "$NEXUS_CONTEXT_HOME" = /tmp/fixture-context && test "$NEXUS_BASE_URL" = http://127.0.0.1:23456 && test "$NEXUS_REPO_ROOT" = /tmp/fixture-repo && test "$NEXUS_WORKSPACE_DIR" = /tmp/fixture-workspace && test -z "${GATEWAY_AUTH_TOKEN-}" && test -z "${NEXUS_CONVERSATION_ID-}" && test -z "${NEXUS_EXECUTION_ID-}" && printf READY';
    const job=runtime.createJob({name:"Host fixture",enabled:false,schedule:{kind:"every",everySec:60},
      target:{kind:"conversation",conversationId:"probe-owner"},message:"Never dispatch",deleteAfterRun:false,
      probe:{kind:"command",command,cwd:"/tmp",timeoutSec:5},condition:{kind:"stdout_contains",value:"READY"}});
    expect(await runtime.testJobProbe(job.id)).toEqual({status:"tested",matched:true,exitCode:0});
    expect(store.listCronRuns({workspaceId:"default",limit:10})).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  }finally{runtime.stop();store.close();}
});

class SpyClient implements AppServerClient {
  public sent: Array<{
    conversationId: string;
    message: string;
    backend?: BackendKind;
    overrides?: {
      model?: string;
      approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
      reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
      cwd?: string;
      sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
    };
  }> = [];
  public failConversationOnce = new Set<string>();
  public failConversationOnceWithMessage = new Map<string, string>();
  public clearedBindings: string[] = [];

  async sendUserMessage(input: {
    workspaceId: string;
    conversationId: string;
    message: string;
    backend?: BackendKind;
    overrides?: {
      model?: string;
      approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
      reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
      cwd?: string;
      sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
    };
  }): Promise<{ turnId: string; threadId: string }> {
    const customFailure = this.failConversationOnceWithMessage.get(input.conversationId);
    if (customFailure) {
      this.failConversationOnceWithMessage.delete(input.conversationId);
      throw new Error(customFailure);
    }
    if (this.failConversationOnce.has(input.conversationId)) {
      this.failConversationOnce.delete(input.conversationId);
      throw new Error(`thread not found for conversationId: ${input.conversationId}`);
    }
    this.sent.push({
      conversationId: input.conversationId,
      message: input.message,
      ...(input.backend ? { backend: input.backend } : {}),
      ...(input.overrides ? { overrides: input.overrides } : {})
    });
    return { turnId: "turn-1", threadId: "thread-1" };
  }

  async resumeConversation(): Promise<{ threadId: string }> {
    return { threadId: "thread-1" };
  }

  clearConversationBinding(input: { conversationId: string }): void {
    this.clearedBindings.push(input.conversationId);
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

  async close(): Promise<void> {
    return;
  }
}

class SpyProbeRunner {
  public calls: Array<{ command: string; cwd?: string; timeoutSec?: number }> = [];
  public nextResult = {
    exitCode: 0,
    stdout: "",
    stderr: ""
  };

  async run(input: { probe: { kind: "command"; command: string; cwd?: string; timeoutSec?: number } }) {
    this.calls.push(input.probe);
    return this.nextResult;
  }
}

describe("registered probe claim", () => {
  it("holds the exclusive Cron claim while a paused probe is tested", async () => {
    const store=new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client=new SpyClient();
    let complete!: (r:{exitCode:number;stdout:string;stderr:string})=>void;
    const probeRunner={run:vi.fn(()=>new Promise<{exitCode:number;stdout:string;stderr:string}>(resolve=>{complete=resolve;}))};
    const runtime=new CronRuntime({enabled:true,workspaceId:"default",appServerClient:client,sendConversationMessage: input => client.sendUserMessage(input),store,eventBus:new EventBus(),probeRunner});
    const input={name:"Probe",enabled:false,schedule:{kind:"every" as const,everySec:60},target:{kind:"conversation" as const,conversationId:"conv_test"},probe:{kind:"command" as const,command:"echo READY",timeoutSec:300},condition:{kind:"stdout_contains" as const,value:"READY"},message:"Run",deleteAfterRun:false};
    try {
      const job=runtime.createJob(input);
      const pending=runtime.testJobProbe(job.id);
      expect(store.getCronJob(job.id)?.running).toBe(true);
      expect(await runtime.testJobProbe(job.id)).toEqual({status:"already_running"});
      expect(await runtime.runJobNow(job.id)).toEqual({status:"already_running"});
      expect(runtime.removeJob(job.id)).toBe("already_running");
      expect(runtime.updateJob(job.id,input)).toEqual({status:"already_running"});
      complete({exitCode:0,stdout:"WAIT",stderr:""});
      expect(await pending).toEqual({status:"tested",matched:false,exitCode:0});
      expect(store.getCronJob(job.id)?.running).toBe(false);
      expect(probeRunner.run).toHaveBeenCalledWith(expect.objectContaining({probe:expect.objectContaining({timeoutSec:60})}));
      expect(client.sent).toEqual([]);
      const active=runtime.createJob({...input,enabled:true});
      expect(await runtime.testJobProbe(active.id)).toEqual({status:"pause_required"});
    } finally {store.close();}
  });
});

describe("cron runtime", () => {
  it("leaves backend sessions intact when dispatch fails", async () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new SpyClient();
    const conversationId = "conv_recovery";
    for (const backendKind of ["codex", "claude"] as const) store.upsertBackendSession({
      workspaceId: "default", conversationId, backendKind, backendSessionId: `${backendKind}-session`
    });
    const send = vi.spyOn(client, "sendUserMessage");
    client.failConversationOnceWithMessage.set(conversationId, "request timed out: turn/start");
    const runtime = new CronRuntime({ enabled: true, workspaceId: "default", appServerClient: client,
      resolveAutomationBackend: () => "claude",
      sendConversationMessage: input => client.sendUserMessage(input), store, eventBus: new EventBus() });
    try {
      const job = runtime.createJob({ name: "recovery",
        enabled: true, schedule: { kind: "every", everySec: 60 }, target: { kind: "conversation", conversationId },
        message: "recover", deleteAfterRun: false });
      await runtime.runJobNow(job.id);
      await vi.waitFor(() => expect(store.getCronJob(job.id)?.lastStatus).toBe("error"));
      expect(send.mock.calls.map(([input]) => input.backend)).toEqual(["claude"]);
      expect(client.clearedBindings).toEqual([]);
      for (const backendKind of ["codex", "claude"] as const) {
        expect(store.getBackendSession({ workspaceId: "default", conversationId, backendKind })?.backendSessionId).toBe(`${backendKind}-session`);
      }
    } finally { runtime.stop(); store.close(); }
  });

  it.each(["dedicated", "new_each_run"] as const)("dispatches native %s targets only after the probe succeeds", async kind => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new SpyClient();
    const probeRunner = new SpyProbeRunner();
    const send = vi.spyOn(client, "sendUserMessage");
    const runtime = new CronRuntime({ enabled: true, workspaceId: "default", appServerClient: client,
      sendConversationMessage: input => client.sendUserMessage(input), probeRunner, store, eventBus: new EventBus() });
    try {
      const job = runtime.createJob({ name: "native target", enabled: true,
        schedule: { kind: "every", everySec: 60 }, target: { kind },
        probe: { kind: "command", command: "check" }, message: "work", deleteAfterRun: false });
      probeRunner.nextResult.exitCode = 1;
      await runtime.runJobNow(job.id);
      await vi.waitFor(() => expect(store.getCronJob(job.id)?.lastStatus).toBe("skipped"));
      expect(send).not.toHaveBeenCalled();
      probeRunner.nextResult.exitCode = 0;
      for (let i = 0; i < 2; i++) {
        expect((await runtime.runJobNow(job.id)).status).toBe("queued");
        await vi.waitFor(() => expect(store.getCronJob(job.id)?.running).toBe(false));
      }
      const ids = client.sent.map(x => x.conversationId);
      expect(ids).toHaveLength(2);
      expect(ids.every(id => id.startsWith("conv_"))).toBe(true);
      if (kind === "dedicated") expect(ids).toEqual([job.conversationId, job.conversationId]);
      else { expect(job.conversationId).toBeNull(); expect(new Set(ids).size).toBe(2); }
    } finally { runtime.stop(); store.close(); }
  });

  it("uses the shared conversation sender instead of bypassing it",async()=>{
    const store=new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client=new SpyClient();
    const sendConversationMessage=vi.fn(async()=>({threadId:"common-session",turnId:"common-turn"}));
    const runtime=new CronRuntime({
      enabled:true,workspaceId:"default",appServerClient:client,
      sendConversationMessage,
      store,eventBus:new EventBus()
    });
    try {
      const job=runtime.createJob({
        name:"common sender",enabled:true,schedule:{kind:"every",everySec:60},
        target:{kind:"conversation",conversationId:"cron-common"},message:"task",
        deleteAfterRun:false
      });
      expect((await runtime.runJobNow(job.id)).status).toBe("queued");
      await vi.waitFor(()=>expect(store.getCronJob(job.id)?.running).toBe(false));
      expect(sendConversationMessage).toHaveBeenCalledWith(expect.objectContaining({
        origin:"cron",workspaceId:"default",conversationId:"cron-common",
        inputKey:expect.stringContaining(`cron:${job.id}:manual:`)
      }));
      expect(client.sent).toEqual([]);
    } finally {
      runtime.stop();store.close();
    }
  });

  it("updateConfig disables a running cron runtime and clears the interval", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new SpyClient();
    const runtime = new CronRuntime({
      enabled: true,
      workspaceId: "default",
      appServerClient: client,
      sendConversationMessage: input => client.sendUserMessage(input),
      store,
      eventBus: new EventBus(),
      tickMs: 1000
    });

    try {
      runtime.createJob({
        name: "scheduled",
        enabled: true,
        schedule: { kind: "every", everySec: 1 },
        target: { kind: "conversation", conversationId: "cron-main" },
        message: "should not run after disable",
        deleteAfterRun: false
      });
      runtime.start({ recoverStale: false });
      expect(runtime.status().running).toBe(true);
      runtime.updateConfig({ enabled: false, tickSec: 1 });
      expect(runtime.status().enabled).toBe(false);
      expect(runtime.status().running).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(client.sent).toHaveLength(0);
    } finally {
      runtime.stop();
      store.close();
      vi.useRealTimers();
    }
  });

  it("start recovers stale running jobs and logs cron.run_recovered", () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const runtime = new CronRuntime({
      enabled: true,
      workspaceId: "default",
      appServerClient: new SpyClient(),
      sendConversationMessage: async () => ({ threadId: "session", turnId: "turn" }),
      store,
      eventBus: new EventBus(),
      tickMs: 1000
    });
    const job = runtime.createJob({
      name: "stale-running",
      enabled: true,
      schedule: { kind: "every", everySec: 60 },
      target: { kind: "conversation", conversationId: "cron-main" },
      message: "recover me",
      deleteAfterRun: false
    });
    expect(store.claimCronJobForManualRun(job.id)).not.toBeNull();
    (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
      .prepare(`UPDATE cron_jobs SET updated_at = datetime('now', '-120 seconds') WHERE id = ?`)
      .run(job.id);

    try {
      runtime.start();
      expect(store.getCronJob(job.id)?.running).toBe(false);
      expect(store.listEventLogsByTypes({ eventTypes: ["cron.run_recovered"], limit: 10 }).map((log) => log.eventType)).toEqual([
        "cron.run_recovered"
      ]);
    } finally {
      runtime.stop();
      store.close();
    }
  });

  it("stops new admission but drains the pending manual receipt before final shutdown", async () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new SpyClient();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn(async () => { await pending; return {threadId: "thread", turnId: "turn"}; });
    const runtime = new CronRuntime({enabled: true, workspaceId: "default", appServerClient: client,
      sendConversationMessage: send, store, eventBus: new EventBus()});
    try {
      const job = runtime.createJob({name: "drain", enabled: true, schedule: {kind: "every", everySec: 60},
        target: {kind: "conversation", conversationId: "cron-main"}, message: "only once", deleteAfterRun: false});
      expect((await runtime.runJobNow(job.id)).status).toBe("queued");
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      const drained = vi.fn();
      const closing = runtime.shutdown().then(drained);
      runtime.start();
      expect(runtime.status().running).toBe(false);
      expect((await runtime.runJobNow(job.id)).status).toBe("maintenance");
      expect(drained).not.toHaveBeenCalled();
      release();
      await closing;
      expect(drained).toHaveBeenCalledTimes(1);
      expect(store.getCronJob(job.id)?.running).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
    } finally { release(); await runtime.shutdown(); store.close(); }
  });

  it("runs job immediately via runJobNow", async () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new SpyClient();
    const runtime = new CronRuntime({
      enabled: true,
      workspaceId: "default",
      appServerClient: client,
      sendConversationMessage: input => client.sendUserMessage(input),
      store,
      eventBus: new EventBus()
    });

    const job = runtime.createJob({
      name: "manual",
      enabled: true,
      schedule: { kind: "every", everySec: 60 },
      target: { kind: "conversation", conversationId: "cron-main" },
      message: "hello cron",
      deleteAfterRun: false
    });
    const queued = await runtime.runJobNow(job.id);
    expect(queued.status).toBe("queued");

    await vi.waitFor(() => {
      expect(client.sent).toHaveLength(1);
    });
    expect(client.sent[0]?.conversationId).toBe("cron-main");
    expect(client.sent[0]?.message).toContain("[CRON RUN CONTRACT]");
    expect(client.sent[0]?.message).toContain("cron_job_name: manual");
    expect(client.sent[0]?.message).toContain("[CRON TASK]");
    expect(client.sent[0]?.message).toContain("hello cron");

    const updated = store.getCronJob(job.id);
    expect(updated?.lastStatus).toBe("ok");
    expect(updated?.running).toBe(false);

    store.close();
  });

  it("does not remove running job", async () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new SpyClient();
    const runtime = new CronRuntime({
      enabled: true,
      workspaceId: "default",
      appServerClient: client,
      sendConversationMessage: input => client.sendUserMessage(input),
      store,
      eventBus: new EventBus()
    });

    const job = runtime.createJob({
      name: "remove-running",
      enabled: true,
      schedule: { kind: "every", everySec: 60 },
      target: { kind: "conversation", conversationId: "cron-main" },
      message: "hello cron",
      deleteAfterRun: false
    });

    expect(store.claimCronJobForManualRun(job.id)).not.toBeNull();
    expect(runtime.removeJob(job.id)).toBe("already_running");
    expect(store.getCronJob(job.id)).not.toBeNull();

    store.close();
  });

  it("logs tick failures instead of letting timer errors escape", async () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new SpyClient();
    const runtime = new CronRuntime({
      enabled: true,
      workspaceId: "default",
      appServerClient: client,
      sendConversationMessage: input => client.sendUserMessage(input),
      store,
      eventBus: new EventBus(),
      tickMs: 10
    });

    const claimSpy = vi.spyOn(store, "claimDueCronJobs").mockImplementation(() => {
      throw new Error("database is locked");
    });

    runtime.start({ recoverStale: false });
    await vi.waitFor(() => {
      expect(store.listEventLogs({ eventType: "cron.tick_failed", limit: 10 }).length).toBeGreaterThan(0);
    });

    runtime.stop();
    claimSpy.mockRestore();
    store.close();
  });

  it("records enabled state transitions when a cron job is updated", () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const runtime = new CronRuntime({
      enabled: true,
      workspaceId: "default",
      appServerClient: new SpyClient(),
      sendConversationMessage: async () => ({ threadId: "session", turnId: "turn" }),
      store,
      eventBus: new EventBus()
    });

    const job = runtime.createJob({
      name: "toggle-enabled",
      enabled: true,
      schedule: { kind: "every", everySec: 60 },
      target: { kind: "conversation", conversationId: "cron-main" },
      message: "toggle me",
      deleteAfterRun: false
    });

    const updated = runtime.updateJob(job.id, {
      name: "toggle-enabled",
      enabled: false,
      schedule: { kind: "every", everySec: 60 },
      target: { kind: "conversation", conversationId: "cron-main" },
      message: "toggle me",
      deleteAfterRun: false
    });

    expect(updated.status).toBe("updated");
    expect(store.getCronJob(job.id)?.enabled).toBe(false);

    const log = store.listEventLogs({ limit: 20, eventType: "cron.job_updated" })[0];
    expect(log).toBeDefined();
    expect(JSON.parse(String(log?.payloadJson))).toMatchObject({
      id: job.id,
      name: "toggle-enabled",
      previousEnabled: true,
      nextEnabled: false
    });

    store.close();
  });

  it("runs probe command before dispatch and sends when condition matches", async () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new SpyClient();
    const probeRunner = new SpyProbeRunner();
    probeRunner.nextResult = {
      exitCode: 0,
      stdout: "status=ready",
      stderr: ""
    };
    const runtime = new CronRuntime({
      enabled: true,
      workspaceId: "default",
      appServerClient: client,
      sendConversationMessage: input => client.sendUserMessage(input),
      store,
      eventBus: new EventBus(),
      probeRunner
    });

    const job = runtime.createJob({
      name: "probe-match",
      enabled: true,
      schedule: { kind: "every", everySec: 60 },
      target: { kind: "conversation", conversationId: "cron-main" },
      probe: { kind: "command", command: "echo status=ready", cwd: "/tmp", timeoutSec: 30 },
      condition: { kind: "stdout_contains", value: "ready" },
      message: "dispatch only on match",
      deleteAfterRun: false
    });

    expect((await runtime.runJobNow(job.id)).status).toBe("queued");

    await vi.waitFor(() => {
      expect(client.sent).toHaveLength(1);
    });
    expect(probeRunner.calls).toEqual([{ kind: "command", command: "echo status=ready", cwd: "/tmp", timeoutSec: 30 }]);
    expect(client.sent[0]?.message).toContain("[CRON PROBE]");
    expect(client.sent[0]?.message).toContain("stdout:");
    expect(client.sent[0]?.message).toContain("status=ready");
    expect(store.getCronJob(job.id)?.lastStatus).toBe("ok");

    store.close();
  });

  it("skips dispatch when probe condition does not match", async () => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const client = new SpyClient();
    const probeRunner = new SpyProbeRunner();
    probeRunner.nextResult = {
      exitCode: 1,
      stdout: "status=pending",
      stderr: ""
    };
    const runtime = new CronRuntime({
      enabled: true,
      workspaceId: "default",
      appServerClient: client,
      sendConversationMessage: input => client.sendUserMessage(input),
      store,
      eventBus: new EventBus(),
      probeRunner
    });

    const job = runtime.createJob({
      name: "probe-skip",
      enabled: true,
      schedule: { kind: "every", everySec: 60 },
      target: { kind: "conversation", conversationId: "cron-main" },
      probe: { kind: "command", command: "check status" },
      condition: { kind: "command_success" },
      message: "should not send",
      deleteAfterRun: false
    });

    expect((await runtime.runJobNow(job.id)).status).toBe("queued");

    await vi.waitFor(() => {
      expect(store.getCronJob(job.id)?.lastStatus).toBe("skipped");
    });
    expect(client.sent).toHaveLength(0);
    const logs = store.listEventLogs(20);
    expect(logs.some((log) => log.eventType === "cron.run_skipped")).toBe(true);

    store.close();
  });
});
it("dispatches a retained Cron job after its target switches to Antigravity", async () => {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  const client = new SpyClient();
  const send = vi.spyOn(client, "sendUserMessage");
  const probe = vi.fn(async () => ({ exitCode: 0, stdout: "ready", stderr: "" }));
  let backend: BackendKind = "codex";
  const runtime = new CronRuntime({
    enabled: true, workspaceId: "default", repoRoot: "/tmp", appServerClient: client,
    sendConversationMessage: input => client.sendUserMessage(input), store, eventBus: new EventBus(),
    resolveAutomationBackend: () => backend, probeRunner: { run: probe }
  });
  const makeJob = () => runtime.createJob({
    name: "scheduled probe", enabled: true, schedule: { kind: "at", atMs: Date.now() - 1000 },
    target: { kind: "conversation", conversationId: "dm:cron" }, probe: { kind: "command", command: "fake-probe" },
    message: "run", deleteAfterRun: true
  });
  try {
    const job = makeJob();
    backend = "antigravity";
    expect((await runtime.runJobNow(job.id)).status).toBe("queued");
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ backend: "antigravity", origin: "cron", conversationId: "dm:cron" }));
    expect(probe).toHaveBeenCalledOnce();
  } finally {
    runtime.stop();
    store.close();
  }
});
