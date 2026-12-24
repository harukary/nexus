import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { SqliteStore } from "../../../src/storage/sqlite.js";
import { applyTestMigrations } from "../../helpers/migrations.js";

it("retains accepted automatic idle continuation charges across reopening",()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"goal-budget-")),dbPath=path.join(root,"state.sqlite");
  let store=new SqliteStore(dbPath);
  try{
    applyTestMigrations(store);
    store.conversations.ensure("default","conv");
    store.createNexusGoal({id:"goal",workspaceId:"default",conversationId:"conv",objective:"fixture",createdBy:"user"});
    const goal=store.markNexusGoalContinuationRequested({id:"goal",reason:"turn_completed"})!;
    const identity={workspaceId:"default",conversationId:"conv",actorId:"legacy:goal",requestId:`goal:goal:${goal.generation}:request:${goal.continuationRequestId}`};
    store.conversations.reserveSend({...identity,requestHash:"fixture"});
    store.conversations.acceptedSend({...identity,origin:"goal",inputKey:identity.requestId,text:"fixture",backendKind:"codex",backendSessionId:"native",turnId:"turn",mode:"start"});
    expect(store.getNexusGoalById("goal")?.idleContinuationCount).toBe(1);
    store.close();store=new SqliteStore(dbPath);
    expect(store.getNexusGoalById("goal")?.idleContinuationCount).toBe(1);
    const terminal={workspaceId:"default",backendKind:"codex" as const,backendSessionId:"native",turnId:"turn",status:"completed" as const};
    store.conversations.markTurn(terminal);
    const request=store.getNexusGoalById("goal")?.continuationRequestId;
    store.conversations.markTurn(terminal);
    expect(store.getNexusGoalById("goal")).toMatchObject({idleContinuationCount:1,continuationRequestId:request});
  }finally{store.close();fs.rmSync(root,{recursive:true,force:true});}
});

it("recovers expired goal and task claims after reopening SQLite and fences their old owners", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-leases-"));
  const dbPath = path.join(root, "state.sqlite");
  let store = new SqliteStore(dbPath);
  try {
    applyTestMigrations(store);
    store.createNexusGoal({ id: "goal", workspaceId: "default", conversationId: "conv", objective: "work", createdBy: "user" });
    store.createTask({ id: "task", workspaceId: "default", conversationId: "conv", command: ["true"], commandDisplay: "true", cwd: root, logPath: path.join(root, "log"), resultPath: path.join(root, "result") });
    store.attachTaskToCurrentNexusGoal({ workspaceId: "default", conversationId: "conv", taskId: "task" });
    store.markTaskFinished({ id: "task", status: "succeeded", exitCode: 0 });
    store.markNexusGoalTaskTerminal("task");
    store.migrate("UPDATE nexus_goals SET status = 'active' WHERE id = 'goal'");
    store.markNexusGoalContinuationRequested({ id: "goal", reason: "goal_resumed" });
    const requestId = store.getNexusGoalById("goal")?.continuationRequestId;
    expect(store.claimNexusGoalContinuation({ id: "goal", requestId: requestId!, token: "sending:old" })).toBe(true);
    expect(store.claimNexusGoalTaskResume({ taskId: "task", token: "sending:old" })).toBe(true);
    store.close();
    store = new SqliteStore(dbPath);
    expect(store.getNexusGoalById("goal")?.continuationRequestId).toBe(requestId);
    expect(store.listNexusGoalsWithPendingContinuation()).toHaveLength(0);
    expect(store.listNexusGoalTaskContinuationsReady()).toHaveLength(0);
    expect(store.claimNexusGoalContinuation({ id: "goal", requestId: requestId!, token: "sending:new" })).toBe(false);
    expect(store.claimNexusGoalTaskResume({ taskId: "task", token: "sending:new" })).toBe(false);
    store.migrate("UPDATE nexus_goals SET continuation_claimed_at = datetime('now', '-301 seconds'); UPDATE nexus_goal_task_attachments SET resume_claimed_at = datetime('now', '-301 seconds')");
    expect(store.listNexusGoalsWithPendingContinuation()).toHaveLength(1);
    expect(store.listNexusGoalTaskContinuationsReady()).toHaveLength(1);
    expect(store.getOldestUnsentTerminalNexusGoalTask({ goalId: "goal" })?.taskId).toBe("task");
    expect(store.claimNexusGoalContinuation({ id: "goal", requestId: requestId!, token: "sending:new" })).toBe(true);
    expect(store.claimNexusGoalTaskResume({ taskId: "task", token: "sending:new" })).toBe(true);
    expect(store.completeNexusGoalContinuation({ id: "goal", token: "sending:old" })).toBe(false);
    expect(store.releaseNexusGoalContinuation({ id: "goal", token: "sending:old" })).toBe(false);
    expect(store.completeNexusGoalTaskResume({ taskId: "task", token: "sending:old" })).toBe(false);
    expect(store.releaseNexusGoalTaskResume({ taskId: "task", token: "sending:old" })).toBe(false);
    expect(store.completeNexusGoalContinuation({ id: "goal", token: "sending:new" })).toBe(true);
    expect(store.completeNexusGoalTaskResume({ taskId: "task", token: "sending:new" })).toBe(true);
    expect(store.listNexusGoalsWithPendingContinuation()).toHaveLength(0);
    expect(store.listNexusGoalTaskContinuationsReady()).toHaveLength(0);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("cannot claim a replacement Goal request using a stale snapshot from another database connection", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-request-claim-"));
  const dbPath = path.join(root, "state.sqlite");
  const writer = new SqliteStore(dbPath);
  let poller: SqliteStore | undefined;
  try {
    applyTestMigrations(writer);
    writer.conversations.ensure("default", "conv");
    writer.createNexusGoal({ id: "goal", workspaceId: "default", conversationId: "conv", objective: "fixture", createdBy: "user" });
    const first = writer.markNexusGoalContinuationRequested({ id: "goal", reason: "goal_resumed" })!;
    poller = new SqliteStore(dbPath);
    const captured = poller.listNexusGoalsWithPendingContinuation()[0]!;
    expect(captured.continuationRequestId).toBe(first.continuationRequestId);
    const old = { id: "goal", requestId: captured.continuationRequestId!, token: "sending:earlier" };
    expect(poller.claimNexusGoalContinuation(old)).toBe(true);

    const next = writer.markNexusGoalContinuationRequested({ id: "goal", reason: "goal_resumed" })!;
    expect(next.continuationRequestId).not.toBe(old.requestId);
    expect(poller.completeNexusGoalContinuation({ id: old.id, token: old.token })).toBe(false);
    expect(poller.releaseNexusGoalContinuation({ id: old.id, token: old.token })).toBe(false);
    expect(poller.claimNexusGoalContinuation(old), "the old snapshot must not claim the replacement").toBe(false);
    expect(writer.listNexusGoalsWithPendingContinuation()[0]?.continuationRequestId).toBe(next.continuationRequestId);

    const current = { id: "goal", requestId: next.continuationRequestId!, token: "sending:current" };
    expect(writer.claimNexusGoalContinuation(current)).toBe(true);
    expect(poller.claimNexusGoalContinuation({ ...current, token: "sending:contender" })).toBe(false);
    expect(poller.completeNexusGoalContinuation({ id: old.id, token: old.token })).toBe(false);
    expect(writer.completeNexusGoalContinuation({ id: current.id, token: current.token })).toBe(true);
    expect(writer.listNexusGoalsWithPendingContinuation()).toEqual([]);
  } finally {
    poller?.close();
    writer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
