import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createTaskReconciler, createTaskNotifier } from "../../src/runtime/task-reconciler.js";
import { ConversationService } from "../../src/conversations/service.js";
import { createTestStore } from "../helpers/createTestStore.js";

describe("task reconciler", () => {
  it("recovers a missing launcher registration from the runner receipt", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-task-start-receipt-"));
    const store = createTestStore();
    try {
      const id = "task-start-receipt";
      const resultPath = path.join(root, "result.json");
      const startedAt = new Date().toISOString();
      store.createTask({ id, workspaceId: "default", conversationId: "thread", command: ["true"],
        commandDisplay: "true", cwd: root, logPath: path.join(root, "task.log"), resultPath });
      fs.writeFileSync(path.join(root, "started.json"), JSON.stringify({ taskId: id, pid: process.pid, startedAt }));
      fs.writeFileSync(resultPath, JSON.stringify({ exitCode: 0, finishedAt: startedAt }));
      const notifyTask = vi.fn(async () => {});
      const reconciler = createTaskReconciler({ store, workspaceId: "default", notifyTask, retryGoalContinuations: async () => {}, onFailure: vi.fn() });
      await reconciler.pollTasks();
      expect(store.getTask(id)).toMatchObject({ status: "succeeded", pid: process.pid, startedAt });
      expect(notifyTask.mock.calls).toHaveLength(2);
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("observes a result published just before the runner exits", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-task-result-race-"));
    const store = createTestStore();
    const pid = 991_991;
    const resultPath = path.join(root, "result.json");
    const kill = process.kill;
    const probe = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target !== pid || signal !== 0) return kill(target, signal);
      fs.writeFileSync(resultPath, JSON.stringify({ exitCode: 0, finishedAt: new Date().toISOString() }));
      throw Object.assign(new Error("runner exited"), { code: "ESRCH" });
    });
    try {
      const id = "task-result-race";
      store.createTask({ id, workspaceId: "default", conversationId: "thread", command: ["true"],
        commandDisplay: "true", cwd: root, logPath: path.join(root, "task.log"), resultPath });
      store.markTaskStarted({ id, pid });
      const reconciler = createTaskReconciler({ store, workspaceId: "default", notifyTask: async () => {},
        retryGoalContinuations: async () => {}, onFailure: vi.fn() });
      await expect(reconciler.reconcileTask(id)).resolves.toMatchObject({ status: "succeeded", exitCode: 0 });
    } finally {
      probe.mockRestore();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("defers ordinary result claims during recovery and settles accepted receipts without dispatch", async () => {
    const store = createTestStore();
    try {
      const ws = "default", repo = store.conversations;
      const forward = vi.fn(async () => ({threadId:"native",turnId:"turn",mode:"start" as const,backend:"codex" as const}));
      const service = new ConversationService({store,workspaceId:ws,forward});
      const notify = createTaskNotifier({store,maybeSendGoalTaskContinuation:async()=>false,
        sendRuntimeInput:service.sendRuntimeInput.bind(service),resolveSessionSendOverrides:()=>undefined});
      const notifyTask = vi.fn(notify);
      const claim = vi.spyOn(store,"claimTaskFinishNotification");
      const reconciler = createTaskReconciler({store,workspaceId:ws,notifyTask,retryGoalContinuations:async()=>{},onFailure:vi.fn()});
      function create(id:string,workerGeneration?:number,automation=false) {
        const conversationId="thread-"+id;
        repo.ensure(ws,conversationId);
        const settings={backend:"codex",model:"fixture",reasoningEffort:null,sandbox:"read-only"} as const;
        store.createTask({id,workspaceId:ws,conversationId,command:["true"],commandDisplay:"true",
          cwd:process.cwd(),logPath:"unused",resultPath:"unused",
          ...(workerGeneration!==undefined?{subagent:{selection:{kind:"model",settings},settings,
            parentGeneration:workerGeneration,projectId:null,checkoutRoot:null,requestHash:"a".repeat(64)}}:{}),
          ...(automation?{automationRunId:"run-"+id}:{})});
        store.markTaskFinished({id,status:"succeeded",exitCode:0});
        return conversationId;
      }
      const missing=create("missing");
      repo.markNativeSessionUnavailable(ws,missing,0);
      const worker=create("worker",0);
      repo.markNativeSessionUnavailable(ws,worker,0);
      const stale=create("stale",1);
      repo.markNativeSessionUnavailable(ws,stale,0);
      const automation=create("automation",undefined,true);
      repo.markNativeSessionUnavailable(ws,automation,0);
      const uncertain=create("uncertain");
      const identity={workspaceId:ws,conversationId:uncertain,actorId:"legacy:task",requestId:"task:uncertain:finished"};
      repo.reserveSend({...identity,requestHash:"hash"});
      repo.markSendUncertain(identity);
      const accepted=create("accepted");
      // A native send succeeded, but its outer notification claim was not acknowledged.
      await notify({task:store.getTask("accepted")!,phase:"finished"});
      expect(forward).toHaveBeenCalledTimes(1);
      repo.markNativeSessionUnavailable(ws,accepted,0);

      expect(store.listTasksNeedingReconciliation({limit:10}).map(t=>t.id)).toEqual(["accepted","automation","stale"]);
      // A direct task read must use the same fence as the periodic selector.
      await reconciler.reconcileTask("missing");
      await reconciler.reconcileTask("worker");
      await reconciler.reconcileTask("uncertain");
      await reconciler.pollTasks();
      await reconciler.pollTasks();
      expect(claim.mock.calls.map(([input])=>input.id)).toEqual(["accepted","automation","stale"]);
      expect(notifyTask).toHaveBeenCalledTimes(3);
      expect(forward).toHaveBeenCalledTimes(1);
      for(const id of ["accepted","automation","stale"]) expect(store.getTask(id)?.notifiedFinishedAt).toBeTruthy();
      expect(store.listTasksNeedingReconciliation({limit:10})).toHaveLength(0);
      for(const id of ["missing","uncertain","worker"]){
        expect(store.getTask(id)).toMatchObject({status:"succeeded",exitCode:0});
        expect(store.getTask(id)?.notifiedFinishedAt).toBeUndefined();
        expect(store.getTask(id)?.finishNotificationAbandonedAt).toBeUndefined();
      }
      expect(repo.getSendRequest(identity)?.status).toBe("uncertain");
      expect(store.listEventLogs({eventType:"task.finish_notify_failed",limit:10})).toHaveLength(0);
    } finally {store.close();}
  });

  it("resumes pending result delivery when a previously unknown turn is settled",async()=>{
    const store=createTestStore();
    try{
      const ws="default", id="task", conversationId="thread";
      const repo=store.conversations;
      repo.ensure(ws,conversationId);
      const identity={workspaceId:ws,conversationId,actorId:"user",requestId:"previous"};
      repo.reserveSend({...identity,requestHash:"hash"});
      repo.acceptedSend({...identity,origin:"human",inputKey:"previous",text:"Run",backendKind:"codex",
        backendSessionId:"native",turnId:"turn",mode:"start"});
      const turn={workspaceId:ws,backendKind:"codex" as const,backendSessionId:"native",turnId:"turn"};
      repo.markTurn({...turn,status:"unknown"});
      store.createTask({id,workspaceId:ws,conversationId,command:["true"],commandDisplay:"true",
        cwd:process.cwd(),logPath:"unused",resultPath:"unused"});
      store.markTaskFinished({id,status:"succeeded",exitCode:0});
      const notifyTask=vi.fn(async()=>{});
      const reconciler=createTaskReconciler({store,workspaceId:ws,notifyTask,retryGoalContinuations:async()=>{},onFailure:vi.fn()});
      expect(repo.requiresRecovery(ws,conversationId)).toBe(true);
      expect(store.listTasksNeedingReconciliation({limit:10})).toHaveLength(0);
      await reconciler.pollTasks();
      expect(notifyTask).not.toHaveBeenCalled();
      repo.markTurn({...turn,status:"completed"});
      expect(repo.requiresRecovery(ws,conversationId)).toBe(false);
      expect(store.listTasksNeedingReconciliation({limit:10}).map(t=>t.id)).toEqual([id]);
      await reconciler.pollTasks();
      await reconciler.pollTasks();
      expect(notifyTask).toHaveBeenCalledTimes(1);
      expect(store.getTask(id)?.notifiedFinishedAt).toBeTruthy();
    }finally{store.close();}
  });

  it("reaches completed tasks beyond a full batch of unchanged running tasks", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-task-fairness-"));
    const store = createTestStore();
    try {
      for (let i = 0; i <= 200; i++) {
        const id = `task-${String(i).padStart(3, "0")}`;
        store.createTask({ id, workspaceId: "default", conversationId: "conv", command: ["true"], commandDisplay: "true", cwd: root, logPath: path.join(root, `${id}.log`), resultPath: path.join(root, `${id}.result`) });
        store.markTaskStarted({ id, pid: process.pid });
        store.markTaskStartNotified(id);
      }
      store.markTaskFinished({ id: "task-200", status: "succeeded", exitCode: 0 });
      const notifyTask = vi.fn(async () => {});
      const reconciler = createTaskReconciler({ store, workspaceId: "default", notifyTask, retryGoalContinuations: async () => {}, onFailure: vi.fn() });
      await reconciler.pollTasks();
      expect(store.getTask("task-200")?.notifiedFinishedAt).toBeUndefined();
      await reconciler.pollTasks();
      expect(store.getTask("task-200")?.notifiedFinishedAt).toBeDefined();
      expect(notifyTask).toHaveBeenCalledWith(expect.objectContaining({ task: expect.objectContaining({ id: "task-200" }), phase: "finished" }));
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("recovers a persisted result and delivers start/finish notifications exactly once", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-task-reconcile-"));
    const store = createTestStore();
    try {
      const taskId = "task-recovered";
      const resultPath = path.join(root, "result.json");
      store.createTask({
        id: taskId,
        workspaceId: "default",
        conversationId: "conversation-1",
        command: ["true"],
        commandDisplay: "true",
        cwd: root,
        logPath: path.join(root, "task.log"),
        resultPath
      });
      store.markTaskStarted({ id: taskId, pid: process.pid });
      fs.writeFileSync(resultPath, JSON.stringify({ exitCode: 0, finishedAt: new Date().toISOString() }));
      const notifyTask = vi.fn(async (_input: { phase: "started" | "finished" }) => {});
      const retryGoalContinuations = vi.fn(async () => {});
      const onFailure = vi.fn();
      const { pollTasks } = createTaskReconciler({
        store,
        workspaceId: "default",
        notifyTask,
        retryGoalContinuations,
        onFailure
      });

      await pollTasks();
      expect(store.getTask(taskId)).toMatchObject({
        status: "succeeded",
        exitCode: 0,
        notifiedStartedAt: expect.any(String),
        notifiedFinishedAt: expect.any(String)
      });
      expect(notifyTask.mock.calls.map(([input]) => input.phase)).toEqual(["started", "finished"]);

      await pollTasks();
      expect(notifyTask).toHaveBeenCalledTimes(2);
      expect(retryGoalContinuations).toHaveBeenCalledTimes(2);
      expect(onFailure).not.toHaveBeenCalled();
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
